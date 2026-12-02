'use strict';

// Offline tests for bridge/panel/logic.js, the pure logic of the Lead Panel:
// who may send us data, what the data means, which request is made, what to
// warn about. No DOM, no network, no Chatwoot. Fixtures copy the shapes of
// Chatwoot v4.20.2 (the dashboard's appContext message, the cw_d_session_info
// cookie, the label API).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const L = require('../panel/logic');

// --- fixtures ---------------------------------------------------------------

function contextData(overrides = {}) {
  return {
    conversation: {
      id: 42,
      account_id: 1,
      inbox_id: 3,
      channel: 'Channel::Whatsapp',
      additional_attributes: {},
      labels: ['order', 'follow-up-due'],
      custom_attributes: {
        meta_lead_stage: 'Qualified',
        follow_up_date: '2026-12-05',
        follow_up_note: 'Call back',
        ctwa_clid: 'secret-click-id'
      },
      meta: {
        sender: {
          id: 501,
          name: 'Rahim',
          phone_number: '+8801712345678',
          custom_attributes: { order_value_bdt: 1500, lead_source: 'Facebook Ads' }
        },
        assignee: null
      },
      ...(overrides.conversation || {})
    },
    contact: overrides.contact || {},
    currentAgent: { id: 7, name: 'Agent A', email: 'agent@example.com' },
    customAttributes: [],
    theme: overrides.theme || 'light'
  };
}

const message = (data) => JSON.stringify({ event: 'appContext', data });

// --- 1. who may talk to us -----------------------------------------------------

test('isAllowedMessage needs BOTH the right origin and the right window', () => {
  const parent = { name: 'parent' };
  const stranger = { name: 'stranger' };
  const expected = { origin: 'https://crm.example.com', source: parent };

  assert.equal(L.isAllowedMessage({ origin: 'https://crm.example.com', source: parent }, expected), true);
  assert.equal(L.isAllowedMessage({ origin: 'https://evil.example.com', source: parent }, expected), false);
  assert.equal(L.isAllowedMessage({ origin: 'https://crm.example.com', source: stranger }, expected), false);
  assert.equal(L.isAllowedMessage({ origin: 'https://crm.example.com', source: null }, expected), false);
  assert.equal(L.isAllowedMessage({ origin: 'null', source: parent }, expected), false);
  assert.equal(L.isAllowedMessage({ origin: 'https://crm.example.com.evil.com', source: parent }, expected), false);
});

test('isAllowedMessage refuses when what we expect is missing or meaningless', () => {
  const parent = {};
  const event = { origin: 'https://crm.example.com', source: parent };
  assert.equal(L.isAllowedMessage(event, null), false);
  assert.equal(L.isAllowedMessage(null, { origin: event.origin, source: parent }), false);
  assert.equal(L.isAllowedMessage(event, { origin: '', source: parent }), false);
  assert.equal(L.isAllowedMessage(event, { origin: 'null', source: parent }), false);
  assert.equal(L.isAllowedMessage(event, { origin: event.origin, source: null }), false);
  assert.equal(L.isAllowedMessage({ origin: undefined, source: undefined }, { origin: 'https://x.test', source: undefined }), false);
});

// --- 2. what the data means ----------------------------------------------------

test('parseContextMessage reads a real appContext message', () => {
  const result = L.parseContextMessage(message(contextData({ theme: 'dark' })));
  assert.equal(result.ok, true);
  assert.deepEqual(result.context, {
    accountId: 1,
    conversationId: 42,
    contactId: 501,
    contactName: 'Rahim',
    phone: '+8801712345678',
    labels: ['order', 'follow-up-due'],
    stage: 'Qualified',
    followUpDate: '2026-12-05',
    followUpNote: 'Call back',
    orderValue: 1500,
    channel: 'Channel::Whatsapp',
    instagramDm: false,
    agentName: 'Agent A',
    theme: 'dark'
  });
});

test('the context never carries the click id or any other attribute the panel does not use', () => {
  const result = L.parseContextMessage(message(contextData()));
  assert.equal(JSON.stringify(result.context).includes('secret-click-id'), false);
});

test('the dashboard contact record wins over the conversation sender', () => {
  const data = contextData({
    contact: { id: 501, name: 'Rahim K', phone_number: '+8801999999999', custom_attributes: { order_value_bdt: '2500' } }
  });
  const { context } = L.parseContextMessage(message(data));
  assert.equal(context.contactName, 'Rahim K');
  assert.equal(context.phone, '+8801999999999');
  assert.equal(context.orderValue, 2500);
});

test('an empty dashboard contact falls back to the sender', () => {
  const { context } = L.parseContextMessage(message(contextData({ contact: {} })));
  assert.equal(context.contactName, 'Rahim');
  assert.equal(context.orderValue, 1500);
});

test('the stage is matched without regard to case; an unknown value is kept as text', () => {
  const lower = L.parseContextMessage(message(contextData({
    conversation: { custom_attributes: { meta_lead_stage: 'qualified' } }
  })));
  assert.equal(lower.context.stage, 'Qualified');

  const odd = L.parseContextMessage(message(contextData({
    conversation: { custom_attributes: { meta_lead_stage: 'Mystery' } }
  })));
  assert.equal(odd.context.stage, 'Mystery');

  const none = L.parseContextMessage(message(contextData({ conversation: { custom_attributes: {} } })));
  assert.equal(none.context.stage, '');
});

test('a follow-up date with a time part is cut to the date', () => {
  const { context } = L.parseContextMessage(message(contextData({
    conversation: { custom_attributes: { follow_up_date: '2026-12-05T00:00:00.000Z' } }
  })));
  assert.equal(context.followUpDate, '2026-12-05');
});

test('a stored order value that is not a positive number reads as null', () => {
  for (const raw of [0, -3, 'abc', '', null, undefined, {}]) {
    const data = contextData();
    data.conversation.meta.sender.custom_attributes = { order_value_bdt: raw };
    assert.equal(L.parseContextMessage(message(data)).context.orderValue, null, String(raw));
  }
});

test('an Instagram DM that arrives through a Facebook Page inbox is flagged', () => {
  const { context } = L.parseContextMessage(message(contextData({
    conversation: { channel: 'Channel::FacebookPage', additional_attributes: { type: 'instagram_direct_message' } }
  })));
  assert.equal(context.instagramDm, true);
});

test('the account id can come from the page path when the context has none', () => {
  const data = contextData();
  delete data.conversation.account_id;
  assert.equal(L.parseContextMessage(message(data)).ok, false);
  const result = L.parseContextMessage(message(data), { fallbackAccountId: 3 });
  assert.equal(result.ok, true);
  assert.equal(result.context.accountId, 3);
});

test('the account id is read from /app/accounts/N/ only', () => {
  assert.equal(L.accountIdFromPath('/app/accounts/12/conversations/5'), 12);
  assert.equal(L.accountIdFromPath('/app/accounts/12'), 12);
  assert.equal(L.accountIdFromPath('/app/accounts/abc/x'), null);
  assert.equal(L.accountIdFromPath('/app/accounts/0/x'), null);
  assert.equal(L.accountIdFromPath('/api/v1/accounts/3'), null);
  assert.equal(L.accountIdFromPath(''), null);
  assert.equal(L.accountIdFromPath(undefined), null);
});

test('parseContextMessage refuses everything that is not a clean appContext', () => {
  const reasonOf = (input, options) => L.parseContextMessage(input, options).reason;

  assert.equal(reasonOf({ event: 'appContext' }), 'not_a_string');
  assert.equal(reasonOf(undefined), 'not_a_string');
  assert.equal(reasonOf('{not json'), 'not_json');
  assert.equal(reasonOf('null'), 'not_context');
  assert.equal(reasonOf(JSON.stringify({ event: 'somethingElse', data: contextData() })), 'not_context');
  assert.equal(reasonOf(JSON.stringify({ data: contextData() })), 'not_context');
  assert.equal(reasonOf(JSON.stringify({ event: 'appContext' })), 'incomplete');
  assert.equal(reasonOf(JSON.stringify({ event: 'appContext', data: { conversation: {} } })), 'incomplete');
});

test('ids that are not plain positive whole numbers are refused', () => {
  for (const id of ['1/../../x', '0', 0, -1, 1.5, 'abc', '', null, '1 2', '01', 12345678901234567890]) {
    const data = contextData({ conversation: { id } });
    assert.equal(L.parseContextMessage(message(data)).ok, false, `conversation id ${String(id)}`);
  }
  const badAccount = contextData({ conversation: { account_id: '1/../x' } });
  assert.equal(L.parseContextMessage(message(badAccount)).ok, false);

  const noContact = contextData();
  noContact.conversation.meta.sender.id = 'x/y';
  assert.equal(L.parseContextMessage(message(noContact)).context.contactId, null);
});

test('a string id of plain digits is accepted', () => {
  const data = contextData({ conversation: { id: '42', account_id: '1' } });
  const { context } = L.parseContextMessage(message(data));
  assert.equal(context.conversationId, 42);
  assert.equal(context.accountId, 1);
});

// --- 3. the agent's own session --------------------------------------------------

const SESSION = {
  'access-token': 'tok-123',
  'token-type': 'Bearer',
  client: 'client-1',
  expiry: '1790000000',
  uid: 'agent@example.com'
};

// js-cookie stores the value URL-encoded.
const cookieFor = (session) => `cw_d_session_info=${encodeURIComponent(JSON.stringify(session))}`;

test('readSession reads the dashboard cookie among other cookies', () => {
  const header = `theme=dark; ${cookieFor(SESSION)}; other=1`;
  assert.deepEqual(L.readSession(header), {
    accessToken: 'tok-123',
    client: 'client-1',
    uid: 'agent@example.com',
    expiry: '1790000000',
    tokenType: 'Bearer'
  });
});

test('readSession returns null when there is no usable session', () => {
  assert.equal(L.readSession(''), null);
  assert.equal(L.readSession(undefined), null);
  assert.equal(L.readSession('theme=dark'), null);
  assert.equal(L.readSession(`x${cookieFor(SESSION)}`), null);
  assert.equal(L.readSession('cw_d_session_info={not-json'), null);
  assert.equal(L.readSession('cw_d_session_info=%E0%A4%A'), null);
  assert.equal(L.readSession(cookieFor({ ...SESSION, uid: '' })), null);
  assert.equal(L.readSession(cookieFor({ ...SESSION, 'access-token': undefined })), null);
  assert.equal(L.readSession(cookieFor({ client: 'c' })), null);
  assert.equal(L.readSession(`cw_d_session_info=${encodeURIComponent('"a string"')}`), null);
});

test('authHeaders sends exactly what devise-token-auth needs', () => {
  const session = L.readSession(cookieFor(SESSION));
  assert.deepEqual(L.authHeaders(session), {
    'access-token': 'tok-123',
    client: 'client-1',
    uid: 'agent@example.com',
    'token-type': 'Bearer',
    expiry: '1790000000',
    'content-type': 'application/json',
    accept: 'application/json'
  });

  const noExpiry = L.readSession(cookieFor({ ...SESSION, expiry: undefined }));
  assert.equal('expiry' in L.authHeaders(noExpiry), false);
});

test('the token-type defaults to Bearer', () => {
  const session = L.readSession(cookieFor({ ...SESSION, 'token-type': undefined }));
  assert.equal(session.tokenType, 'Bearer');
});

// --- 4. requests ---------------------------------------------------------------

test('every request is a relative /api/v1/accounts/N/ path on this origin', () => {
  const requests = [
    L.buildRequest('accountLabels', { accountId: 1 }),
    L.buildRequest('conversationLabels', { accountId: 1, conversationId: 42 }),
    L.buildRequest('setConversationLabels', { accountId: 1, conversationId: 42, labels: ['a'] }),
    L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42, attributes: { meta_lead_stage: 'Lost' } }),
    L.buildRequest('removeConversationAttributes', { accountId: 1, conversationId: 42, keys: ['follow_up_date'] }),
    L.buildRequest('setContactAttributes', { accountId: 1, contactId: 501, attributes: { order_value_bdt: 1 } })
  ];
  for (const request of requests) {
    assert.match(request.path, /^\/api\/v1\/accounts\/1\/[a-z_]+\/?/);
    assert.doesNotMatch(request.path, /\.\.|\/\/|https?:|\s/);
  }
});

test('account labels and conversation labels are plain GETs', () => {
  assert.deepEqual(L.buildRequest('accountLabels', { accountId: 1 }), {
    method: 'GET',
    path: '/api/v1/accounts/1/labels'
  });
  assert.deepEqual(L.buildRequest('conversationLabels', { accountId: 1, conversationId: 42 }), {
    method: 'GET',
    path: '/api/v1/accounts/1/conversations/42/labels'
  });
});

test('writing labels sends the FULL list', () => {
  assert.deepEqual(L.buildRequest('setConversationLabels', { accountId: 1, conversationId: 42, labels: ['order', 'vip'] }), {
    method: 'POST',
    path: '/api/v1/accounts/1/conversations/42/labels',
    body: { labels: ['order', 'vip'] }
  });
  assert.throws(() => L.buildRequest('setConversationLabels', { accountId: 1, conversationId: 42, labels: 'order' }));
  assert.throws(() => L.buildRequest('setConversationLabels', { accountId: 1, conversationId: 42, labels: ['a', 5] }));
});

test('conversation attributes are always written with merge: true', () => {
  assert.deepEqual(
    L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42, attributes: { meta_lead_stage: 'Converted' } }),
    {
      method: 'POST',
      path: '/api/v1/accounts/1/conversations/42/custom_attributes',
      body: { custom_attributes: { meta_lead_stage: 'Converted' }, merge: true }
    }
  );
  const followUp = L.buildRequest('setConversationAttributes', {
    accountId: 1, conversationId: 42, attributes: { follow_up_date: '2026-12-05', follow_up_note: 'x' }
  });
  assert.equal(followUp.body.merge, true);
});

test('only the three conversation attributes the panel owns can be written', () => {
  for (const key of ['status', 'ctwa_clid', 'fb_ad_id', 'lead_source', 'order_value_bdt', '__proto__x']) {
    assert.throws(
      () => L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42, attributes: { [key]: 'x' } }),
      /not allowed/,
      key
    );
  }
  assert.throws(
    () => L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42, attributes: { meta_lead_stage: 'Lost', status: 'resolved' } }),
    /not allowed/
  );
  assert.throws(() => L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42, attributes: {} }));
  assert.throws(() => L.buildRequest('setConversationAttributes', { accountId: 1, conversationId: 42 }));
});

test('a follow-up is cleared with destroy_custom_attributes, never with an empty string', () => {
  assert.deepEqual(
    L.buildRequest('removeConversationAttributes', { accountId: 1, conversationId: 42, keys: ['follow_up_date', 'follow_up_note'] }),
    {
      method: 'POST',
      path: '/api/v1/accounts/1/conversations/42/destroy_custom_attributes',
      body: { custom_attributes: ['follow_up_date', 'follow_up_note'] }
    }
  );
  // the stage is never removable
  assert.throws(() => L.buildRequest('removeConversationAttributes', { accountId: 1, conversationId: 42, keys: ['meta_lead_stage'] }));
  assert.throws(() => L.buildRequest('removeConversationAttributes', { accountId: 1, conversationId: 42, keys: [] }));
  assert.throws(() => L.buildRequest('removeConversationAttributes', { accountId: 1, conversationId: 42, keys: 'follow_up_date' }));
});

test('the order value is a contact PATCH of order_value_bdt only', () => {
  assert.deepEqual(L.buildRequest('setContactAttributes', { accountId: 1, contactId: 501, attributes: { order_value_bdt: 1500 } }), {
    method: 'PATCH',
    path: '/api/v1/accounts/1/contacts/501',
    body: { custom_attributes: { order_value_bdt: 1500 } }
  });
  for (const key of ['lead_source', 'protishthan', 'email']) {
    assert.throws(
      () => L.buildRequest('setContactAttributes', { accountId: 1, contactId: 501, attributes: { [key]: 'x' } }),
      /not allowed/,
      key
    );
  }
});

test('an id that is not a plain positive number can never reach a URL', () => {
  for (const bad of ['1/../../x', '../1', 0, -2, 1.5, 'abc', '', null, undefined, '1?x=1', '1#a', '1 2']) {
    assert.throws(() => L.buildRequest('accountLabels', { accountId: bad }), /invalid account id/, `account ${String(bad)}`);
    assert.throws(() => L.buildRequest('conversationLabels', { accountId: 1, conversationId: bad }), /invalid conversation id/, `conversation ${String(bad)}`);
    assert.throws(() => L.buildRequest('setContactAttributes', { accountId: 1, contactId: bad, attributes: { order_value_bdt: 1 } }), /invalid contact id/, `contact ${String(bad)}`);
  }
  assert.throws(() => L.buildRequest('accountLabels'));
  assert.throws(() => L.buildRequest('somethingElse', { accountId: 1 }), /unknown operation/);
});

test('parseResponseBody copes with empty, JSON and junk bodies', () => {
  assert.equal(L.parseResponseBody(''), null);
  assert.equal(L.parseResponseBody(null), null);
  assert.equal(L.parseResponseBody('   '), null);
  assert.equal(L.parseResponseBody('<html>500</html>'), null);
  assert.deepEqual(L.parseResponseBody('{"payload":["a","b"]}'), { payload: ['a', 'b'] });
});

test('describeHttpError turns a status into a code', () => {
  const table = [
    [0, 'network'], [undefined, 'network'], [401, 'session_expired'], [403, 'forbidden'], [404, 'not_found'],
    [400, 'invalid'], [422, 'invalid'], [500, 'server'], [502, 'server'], [418, 'unknown']
  ];
  for (const [status, code] of table) assert.equal(L.describeHttpError(status), code, String(status));
});

// --- 5. order value ----------------------------------------------------------------

test('parseOrderValue accepts what agents really type', () => {
  const accepted = [
    ['1500', 1500], [' 1,500 ', 1500], ['১৫০০', 1500], ['৳ 1,50,000', 150000],
    ['1500.5', 1500.5], ['1500.50', 1500.5], ['১২.৫০', 12.5], ['1 500', 1500], ['1000000000', 1000000000], ['0.5', 0.5]
  ];
  for (const [input, value] of accepted) {
    assert.deepEqual(L.parseOrderValue(input), { ok: true, value }, input);
  }
});

test('parseOrderValue refuses what is not a usable amount', () => {
  const refused = [
    ['', 'empty'], ['   ', 'empty'], [undefined, 'empty'], [null, 'empty'],
    ['abc', 'invalid'], ['12.345', 'invalid'], ['-5', 'invalid'], ['1e5', 'invalid'], ['12abc', 'invalid'],
    ['1.2.3', 'invalid'], ['+5', 'invalid'],
    ['0', 'not_positive'], ['0.00', 'not_positive'], ['000', 'not_positive'],
    ['1000000001', 'too_big']
  ];
  for (const [input, reason] of refused) {
    assert.deepEqual(L.parseOrderValue(input), { ok: false, reason }, String(input));
  }
});

// --- 6. stage ----------------------------------------------------------------------

test('there are exactly the five stages, in order, each with a valid colour', () => {
  assert.deepEqual(L.STAGES.map((stage) => stage.key), ['Intake', 'Qualified', 'Not qualified', 'Converted', 'Lost']);
  for (const stage of L.STAGES) {
    assert.match(stage.color, /^#[0-9a-f]{6}$/, stage.key);
    assert.equal(Object.isFrozen(stage), true);
  }
  assert.equal(new Set(L.STAGES.map((stage) => stage.color)).size, 5, 'colours must differ');
});

test('the stage list matches the meta_lead_stage list in the setup script', () => {
  const ruby = fs.readFileSync(path.join(__dirname, '..', '..', 'setup', 'part_f_meta_lead_stage.rb'), 'utf8');
  const match = /STAGES\s*=\s*\[([^\]]*)\]/.exec(ruby);
  assert.ok(match, 'could not find STAGES in part_f_meta_lead_stage.rb');
  const values = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(L.STAGES.map((stage) => stage.key), values);
});

test('the Meta events shown for each stage match what bridge/stage.js really sends', () => {
  const stage = require('../stage');
  for (const item of L.STAGES) {
    const sent = stage.STAGE_MAP[item.key.toLowerCase()] || null;
    assert.equal(item.metaEvent, sent, item.key);
  }
});

test('planStageChange: a plain stage is just saved', () => {
  for (const stage of ['Intake', 'Qualified', 'Not qualified', 'Lost']) {
    assert.deepEqual(L.planStageChange({ stage, currentStage: '', typedText: '', storedValue: null }), { action: 'save_stage' }, stage);
  }
});

test('planStageChange: choosing the current stage again does nothing', () => {
  assert.deepEqual(L.planStageChange({ stage: 'Intake', currentStage: 'Intake', typedText: '', storedValue: null }), { action: 'none' });
  assert.deepEqual(L.planStageChange({ stage: 'Qualified', currentStage: 'qualified', typedText: '', storedValue: null }), { action: 'none' });
  assert.deepEqual(L.planStageChange({ stage: 'Converted', currentStage: 'Converted', typedText: '', storedValue: null }), { action: 'none' });
});

test('planStageChange: Converted with a typed new value saves the value FIRST', () => {
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '1,500', storedValue: null }),
    { action: 'save_value_then_stage', value: 1500 }
  );
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '2000', storedValue: 1500 }),
    { action: 'save_value_then_stage', value: 2000 }
  );
});

test('planStageChange: Converted with the value already saved just saves the stage', () => {
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '1500', storedValue: 1500 }),
    { action: 'save_stage' }
  );
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '', storedValue: 1500 }),
    { action: 'save_stage' }
  );
});

test('planStageChange: Converted with no order value warns first', () => {
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '', storedValue: null }),
    { action: 'warn_no_value' }
  );
  assert.deepEqual(
    L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText: '   ', storedValue: 0 }),
    { action: 'warn_no_value' }
  );
});

test('planStageChange: Converted with an unusable typed value is not saved', () => {
  for (const typedText of ['abc', '0', '-4', '12.345']) {
    assert.deepEqual(
      L.planStageChange({ stage: 'Converted', currentStage: 'Qualified', typedText, storedValue: 1500 }),
      { action: 'invalid_value' },
      typedText
    );
  }
});

test('planStageChange: Lost needs no order value, and an unknown stage is refused', () => {
  assert.deepEqual(L.planStageChange({ stage: 'Lost', currentStage: 'Converted', typedText: '', storedValue: null }), { action: 'save_stage' });
  assert.deepEqual(L.planStageChange({ stage: 'Won', currentStage: '', typedText: '', storedValue: null }), { action: 'invalid_stage' });
  assert.deepEqual(L.planStageChange({ stage: '', currentStage: '', typedText: '', storedValue: null }), { action: 'invalid_stage' });
});

test('channelSupport follows the same rule as the bridge', () => {
  assert.equal(L.channelSupport({ channel: 'Channel::FacebookPage', instagramDm: false }), 'messenger');
  assert.equal(L.channelSupport({ channel: 'Channel::FacebookPage', instagramDm: true }), null);
  assert.equal(L.channelSupport({ channel: 'Channel::Whatsapp' }), 'whatsapp');
  for (const channel of ['Channel::WebWidget', 'Channel::Email', 'Channel::Instagram', 'Channel::Sms', '', undefined]) {
    assert.equal(L.channelSupport({ channel }), null, String(channel));
  }
  assert.equal(L.channelSupport(undefined), null);
});

test('metaInfo says what a stage means for Meta in this inbox', () => {
  const whatsapp = { channel: 'Channel::Whatsapp' };
  const web = { channel: 'Channel::WebWidget' };
  assert.deepEqual(L.metaInfo('Intake', whatsapp), { code: 'event', event: 'LeadSubmitted' });
  assert.deepEqual(L.metaInfo('Qualified', { channel: 'Channel::FacebookPage' }), { code: 'event', event: 'QualifiedLead' });
  assert.deepEqual(L.metaInfo('Converted', whatsapp), { code: 'event', event: 'Purchase' });
  assert.deepEqual(L.metaInfo('Qualified', web), { code: 'unsupported_channel', event: 'QualifiedLead' });
  assert.deepEqual(L.metaInfo('Lost', whatsapp), { code: 'no_event', event: null });
  assert.deepEqual(L.metaInfo('Not qualified', web), { code: 'no_event', event: null });
  assert.deepEqual(L.metaInfo('', whatsapp), { code: 'none', event: null });
  assert.deepEqual(L.metaInfo('Whatever', whatsapp), { code: 'none', event: null });
});

// --- 7. follow-up ---------------------------------------------------------------------

test('isIsoDate accepts real calendar dates only', () => {
  for (const good of ['2026-12-05', '2024-02-29', '2026-01-01']) assert.equal(L.isIsoDate(good), true, good);
  for (const bad of ['2026-02-30', '2026-13-01', '2026-02-29', '26-12-05', '2026-1-5', '', null, undefined, '2026-12-05T00:00', 20261205]) {
    assert.equal(L.isIsoDate(bad), false, String(bad));
  }
});

test('todayInDhaka uses Dhaka time, not UTC', () => {
  assert.equal(L.todayInDhaka(new Date('2026-12-01T20:30:00Z')), '2026-12-02');
  assert.equal(L.todayInDhaka(new Date('2026-12-01T10:00:00Z')), '2026-12-01');
});

test('planFollowUp: a date and a note are both written', () => {
  assert.deepEqual(L.planFollowUp({ date: '2026-12-05', note: ' Call back ', today: '2026-12-01' }), {
    ok: true,
    set: { follow_up_date: '2026-12-05', follow_up_note: 'Call back' },
    remove: [],
    warning: null
  });
});

test('planFollowUp: a date with no note removes the old note', () => {
  for (const note of ['', '   ', undefined, null]) {
    assert.deepEqual(L.planFollowUp({ date: '2026-12-05', note, today: '2026-12-01' }), {
      ok: true,
      set: { follow_up_date: '2026-12-05' },
      remove: ['follow_up_note'],
      warning: null
    });
  }
});

test('planFollowUp: no date and no note clears the follow-up', () => {
  assert.deepEqual(L.planFollowUp({ date: '', note: '' }), {
    ok: true,
    set: {},
    remove: ['follow_up_date', 'follow_up_note'],
    warning: null
  });
  assert.deepEqual(L.planFollowUp({}), {
    ok: true,
    set: {},
    remove: ['follow_up_date', 'follow_up_note'],
    warning: null
  });
});

test('planFollowUp: a note needs a date, and a bad date is refused', () => {
  assert.deepEqual(L.planFollowUp({ date: '', note: 'call' }), { ok: false, reason: 'note_without_date' });
  assert.deepEqual(L.planFollowUp({ date: '2026-02-30', note: '' }), { ok: false, reason: 'bad_date' });
  assert.deepEqual(L.planFollowUp({ date: 'tomorrow', note: '' }), { ok: false, reason: 'bad_date' });
});

test('planFollowUp: the note is limited to 500 characters', () => {
  assert.equal(L.planFollowUp({ date: '2026-12-05', note: 'x'.repeat(500) }).ok, true);
  assert.deepEqual(L.planFollowUp({ date: '2026-12-05', note: 'x'.repeat(501) }), { ok: false, reason: 'note_too_long' });
});

test('planFollowUp: a date in the past is allowed but flagged', () => {
  assert.equal(L.planFollowUp({ date: '2026-11-30', note: '', today: '2026-12-01' }).warning, 'past_date');
  assert.equal(L.planFollowUp({ date: '2026-12-01', note: '', today: '2026-12-01' }).warning, null);
  assert.equal(L.planFollowUp({ date: '2026-11-30', note: '' }).warning, null);
});

// --- 8. labels -------------------------------------------------------------------------

test('toggleLabel adds a missing label and removes a present one', () => {
  assert.deepEqual(L.toggleLabel(['order'], 'vip'), ['order', 'vip']);
  assert.deepEqual(L.toggleLabel(['order', 'vip'], 'vip'), ['order']);
  assert.deepEqual(L.toggleLabel([], 'vip'), ['vip']);
});

test('toggleLabel ignores case, does not change its input, and keeps the rest', () => {
  const current = ['Order', 'follow-up-due'];
  assert.deepEqual(L.toggleLabel(current, 'order'), ['follow-up-due']);
  assert.deepEqual(current, ['Order', 'follow-up-due']);
  assert.deepEqual(L.toggleLabel(current, ''), ['Order', 'follow-up-due']);
  assert.deepEqual(L.toggleLabel(undefined, 'vip'), ['vip']);
  assert.deepEqual(L.toggleLabel(['a', 5, null, 'b'], 'c'), ['a', 'b', 'c']);
});

test('safeColor accepts #rrggbb only', () => {
  assert.equal(L.safeColor('#1F93FF', '#000000'), '#1f93ff');
  for (const bad of ['red', '#12345', '#12345g', '#1234567', 'javascript:alert(1)', 'url(x)', '', undefined, null, 5]) {
    assert.equal(L.safeColor(bad, '#abcdef'), '#abcdef', String(bad));
  }
});

test('contrastText picks readable text', () => {
  assert.equal(L.contrastText('#ffffff'), '#1b1b1b');
  assert.equal(L.contrastText('#ffe066'), '#1b1b1b');
  assert.equal(L.contrastText('#000000'), '#ffffff');
  assert.equal(L.contrastText('#1f93ff'), '#ffffff');
  assert.equal(L.contrastText('not a colour'), '#ffffff');
});

test('labelChips shows the account labels with their colours and which are on', () => {
  const chips = L.labelChips(
    [
      { id: 1, title: 'order', color: '#1F93FF' },
      { id: 2, title: 'Cancelled', color: 'bad-colour' },
      { id: 3, title: 'order', color: '#000000' },
      null,
      { id: 4, title: '' }
    ],
    ['ORDER', 'ghost']
  );
  assert.deepEqual(chips, [
    { title: 'order', color: '#1f93ff', on: true },
    { title: 'Cancelled', color: '#1f93ff', on: false },
    { title: 'ghost', color: '#6b7785', on: true }
  ]);
});

test('labelChips without an account list still shows the conversation labels', () => {
  assert.deepEqual(L.labelChips(null, ['order']), [{ title: 'order', color: '#6b7785', on: true }]);
  assert.deepEqual(L.labelChips(undefined, undefined), []);
});

// --- 9. contact links ---------------------------------------------------------------------

test('phoneLinks: an international number gets both a tel: and a wa.me link', () => {
  const expected = { tel: 'tel:+8801712345678', wa: 'https://wa.me/8801712345678' };
  assert.deepEqual(L.phoneLinks('+8801712345678'), expected);
  assert.deepEqual(L.phoneLinks('+880 1712-345678'), expected);
  assert.deepEqual(L.phoneLinks('+880 (1712) 345.678'), expected);
  assert.deepEqual(L.phoneLinks('008801712345678'), expected);
});

test('phoneLinks: a local number gets a tel: link only, because the country code is unknown', () => {
  assert.deepEqual(L.phoneLinks('01712345678'), { tel: 'tel:01712345678', wa: null });
});

test('phoneLinks: junk gives no link at all', () => {
  for (const bad of ['', '   ', undefined, null, 'abc', '+12', '+0123456789', '+8801712345678x', '12345', 'javascript:alert(1)', '+88017<script>']) {
    assert.deepEqual(L.phoneLinks(bad), { tel: null, wa: null }, String(bad));
  }
});

test('phoneLinks only ever produces tel: and https://wa.me/ with digits', () => {
  for (const phone of ['+8801712345678', '01712345678', '+14155550123']) {
    const links = L.phoneLinks(phone);
    if (links.tel) assert.match(links.tel, /^tel:\+?\d+$/);
    if (links.wa) assert.match(links.wa, /^https:\/\/wa\.me\/\d+$/);
  }
});

// --- 10. WhatsApp call permission (Phase 1) -------------------------------------------------

test('the channel is read from conversation.meta.channel, where real Chatwoot puts it', () => {
  const data = contextData();
  delete data.conversation.channel;
  data.conversation.meta.channel = 'Channel::Whatsapp';
  assert.equal(L.parseContextMessage(message(data)).context.channel, 'Channel::Whatsapp');
});

test('a top-level conversation.channel still works, and wins when both are there', () => {
  assert.equal(L.parseContextMessage(message(contextData())).context.channel, 'Channel::Whatsapp');

  const both = contextData();
  both.conversation.channel = 'Channel::Whatsapp';
  both.conversation.meta.channel = 'Channel::FacebookPage';
  assert.equal(L.parseContextMessage(message(both)).context.channel, 'Channel::Whatsapp');
});

test('with no channel anywhere the channel is empty, not guessed', () => {
  const data = contextData();
  delete data.conversation.channel;
  assert.equal(L.parseContextMessage(message(data)).context.channel, '');
});

test('supportsCallPermission is true for a WhatsApp inbox only', () => {
  assert.equal(L.supportsCallPermission('Channel::Whatsapp'), true);
  for (const other of ['Channel::FacebookPage', 'Channel::Email', 'Channel::TwilioSms', 'whatsapp', '', null, undefined]) {
    assert.equal(L.supportsCallPermission(other), false, String(other));
  }
});

test('callPermissionStatus asks the bridge by ids only', () => {
  assert.deepEqual(L.buildRequest('callPermissionStatus', { accountId: 1, conversationId: 42 }), {
    method: 'GET',
    path: '/panel/api/whatsapp/call-permission?account_id=1&conversation_id=42'
  });
  assert.equal(L.CALL_PERMISSION_PATH, '/panel/api/whatsapp/call-permission');
});

test('callPermissionRequest sends the two ids and nothing else', () => {
  assert.deepEqual(L.buildRequest('callPermissionRequest', { accountId: 1, conversationId: 42, phone: '+8801712345678', to: '8801712345678' }), {
    method: 'POST',
    path: '/panel/api/whatsapp/call-permission',
    body: { account_id: 1, conversation_id: 42 }
  });
});

test('the call-permission requests refuse bad ids', () => {
  for (const operation of ['callPermissionStatus', 'callPermissionRequest']) {
    for (const bad of [{}, { accountId: 1 }, { conversationId: 42 }, { accountId: 0, conversationId: 42 }, { accountId: 1, conversationId: '42; DROP' }, { accountId: -1, conversationId: 42 }]) {
      assert.throws(() => L.buildRequest(operation, bad), /invalid/, `${operation} ${JSON.stringify(bad)}`);
    }
  }
});

test('describeCallPermission: a feature that is off, or an answer that is not clearly "enabled", hides the box', () => {
  for (const payload of [{ enabled: false }, {}, null, undefined, 'x', [], { enabled: 'true' }, { enabled: 1 }]) {
    assert.deepEqual(L.describeCallPermission(payload), { enabled: false }, JSON.stringify(payload));
  }
});

test('describeCallPermission reads the bridge\'s answer', () => {
  assert.deepEqual(L.describeCallPermission({
    enabled: true,
    permission: { status: 'temporary', expiresAt: 1790000000000 },
    canRequest: false,
    blocked: 'cooldown',
    retryAt: 1790086400000,
    replyWindow: { open: false, template: true },
    lastRequestedAt: 1789999000000,
    meta: 'unavailable',
    metaError: 'network'
  }), {
    enabled: true,
    status: 'temporary',
    expiresAt: 1790000000000,
    canRequest: false,
    blocked: 'cooldown',
    retryAt: 1790086400000,
    lastRequestedAt: 1789999000000,
    windowOpen: false,
    templateConfigured: true,
    metaUnavailable: true
  });
});

test('describeCallPermission never allows a request unless the bridge said canRequest is exactly true', () => {
  for (const canRequest of [undefined, 'true', 1, null, 'yes']) {
    assert.equal(L.describeCallPermission({ enabled: true, canRequest }).canRequest, false, String(canRequest));
  }
  assert.equal(L.describeCallPermission({ enabled: true, canRequest: true }).canRequest, true);
});

test('describeCallPermission: an unknown status or junk numbers read as "unknown" and nothing', () => {
  const view = L.describeCallPermission({
    enabled: true,
    permission: { status: 'weird', expiresAt: -5 },
    retryAt: 'soon',
    lastRequestedAt: 0,
    blocked: 7
  });
  assert.equal(view.status, 'unknown');
  assert.equal(view.expiresAt, null);
  assert.equal(view.retryAt, null);
  assert.equal(view.lastRequestedAt, null);
  assert.equal(view.blocked, null);
  assert.equal(view.canRequest, false);
  assert.equal(view.windowOpen, false);
  assert.equal(view.metaUnavailable, false);
});

test('describeCallError: the bridge\'s own code wins, then the HTTP status decides', () => {
  assert.equal(L.describeCallError(429, { error: 'cooldown' }), 'cooldown');
  assert.equal(L.describeCallError(422, { error: 'uncallable' }), 'uncallable');
  assert.equal(L.describeCallError(502, { error: 'network' }), 'network');
  // an unknown code, a non-JSON body or nothing at all falls back to the status
  assert.equal(L.describeCallError(500, { error: 'something_new' }), 'server');
  assert.equal(L.describeCallError(502, null), 'server');
  assert.equal(L.describeCallError(401, undefined), 'session_expired');
  assert.equal(L.describeCallError(0, null), 'network');
  assert.equal(L.describeCallError(403, { error: { nested: true } }), 'forbidden');
});

test('formatDhakaTime shows Dhaka time (UTC+6) as yyyy-mm-dd HH:MM, and nothing for junk', () => {
  assert.equal(L.formatDhakaTime(Date.UTC(2026, 11, 8, 6, 0)), '2026-12-08 12:00');
  assert.equal(L.formatDhakaTime(Date.UTC(2026, 11, 1, 18, 30)), '2026-12-02 00:30');
  assert.equal(L.formatDhakaTime(Date.UTC(2026, 0, 1, 0, 0)), '2026-01-01 06:00');
  for (const bad of [0, -1, NaN, null, undefined, 'x', '1790000000000', Infinity]) {
    assert.equal(L.formatDhakaTime(bad), '', String(bad));
  }
});

// --- WhatsApp calling: requests, SSE, timer ------------------------------------------------------

const CALL_ID_FIXTURE = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const SDP_FIXTURE = 'v=0\r\no=- 1 1 IN IP4 203.0.113.9\r\ns=x\r\n';

test('calling requests: paths, bodies and the account-wide vs conversation stream', () => {
  assert.deepEqual(L.buildRequest('callsConfig', { accountId: 1 }), {
    method: 'GET', path: '/panel/api/whatsapp/calls/config?account_id=1'
  });
  assert.equal(L.buildRequest('callsStream', { accountId: 1 }).path, '/panel/api/whatsapp/calls/stream?account_id=1');
  assert.equal(
    L.buildRequest('callsStream', { accountId: 1, conversationId: 42 }).path,
    '/panel/api/whatsapp/calls/events?account_id=1&conversation_id=42'
  );
  assert.deepEqual(L.buildRequest('callsStart', { accountId: 1, conversationId: 42, sdp: SDP_FIXTURE }).body, {
    account_id: 1, conversation_id: 42, sdp_offer: SDP_FIXTURE
  });
  for (const [operation, path] of [['callsPreAccept', 'pre_accept'], ['callsAccept', 'accept']]) {
    const request = L.buildRequest(operation, { accountId: 1, conversationId: 42, callId: CALL_ID_FIXTURE, sdp: SDP_FIXTURE });
    assert.equal(request.path, `/panel/api/whatsapp/calls/${path}`);
    assert.deepEqual(request.body, { account_id: 1, conversation_id: 42, call_id: CALL_ID_FIXTURE, sdp_answer: SDP_FIXTURE });
  }
});

test('calling requests refuse a bad call id, a bad SDP and a missing conversation', () => {
  assert.throws(() => L.buildRequest('callsAccept', { accountId: 1, conversationId: 42, callId: 'x', sdp: SDP_FIXTURE }));
  assert.throws(() => L.buildRequest('callsAccept', { accountId: 1, conversationId: 42, callId: CALL_ID_FIXTURE, sdp: 'hello' }));
  assert.throws(() => L.buildRequest('callsStart', { accountId: 1, conversationId: 42, sdp: 'v=0' }));
  assert.throws(() => L.buildRequest('callsActive', { accountId: 1 }));
});

test('parseSse: whole frames, split frames, comments, bad JSON and CRLF', () => {
  const one = L.parseSse('event: hello\ndata: {"a":1}\n\n: ping\n\nevent: call\ndata: {"b":2');
  assert.deepEqual(one.frames, [{ event: 'hello', data: { a: 1 } }]);
  assert.equal(one.rest, 'event: call\ndata: {"b":2');

  const two = L.parseSse(`${one.rest}}\r\n\r\nevent: x\r\ndata: nope\r\n\r\n`);
  assert.deepEqual(two.frames, [{ event: 'call', data: { b: 2 } }]);
  assert.equal(two.rest, '');
  assert.deepEqual(L.parseSse('').frames, []);
});

test('formatTimer: m:ss under an hour, h:mm:ss after, never negative or NaN', () => {
  assert.equal(L.formatTimer(0), '0:00');
  assert.equal(L.formatTimer(65), '1:05');
  assert.equal(L.formatTimer(3600), '1:00:00');
  assert.equal(L.formatTimer(3725), '1:02:05');
  assert.equal(L.formatTimer(-4), '0:00');
  assert.equal(L.formatTimer('x'), '0:00');
});

test('describeCallError keeps the bridge\'s calling codes and falls back to the HTTP status', () => {
  for (const code of ['calling_disabled', 'no_call_permission', 'call_in_progress', 'bad_state', 'bad_sdp', 'too_many_streams']) {
    assert.equal(L.describeCallError(403, { error: code }), code);
  }
  assert.ok(L.CALL_ERROR_CODES.includes('calling_limit'));
  assert.equal(typeof L.describeCallError(0, null), 'string');
});

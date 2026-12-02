'use strict';

// Offline tests for bridge/stage.js (meta_lead_stage -> Meta Conversions API
// for Business Messaging). Run from bridge/:
//   node --test test/stage.test.js
//
// Nothing here touches the network. The global fetch is replaced with a
// function that throws, and the Meta send, the dataset lookup and the Chatwoot
// API calls are replaced with recorders before any test runs.
//
// The fake payloads copy the shape of a real Chatwoot v4.20.2
// conversation_updated webhook:
//   app/listeners/webhook_listener.rb  #conversation_updated
//     payload = conversation.webhook_data.merge(event:, changed_attributes:)
//   app/presenters/conversations/event_data_presenter.rb  #webhook_data
//     id (display_id), inbox_id, channel (inbox channel_type), contact_inbox
//     (the whole record), additional_attributes, labels, custom_attributes,
//     meta.sender (the contact), account { id, name }, ...
//   app/listeners/base_listener.rb  #extract_changed_attributes
//     changed_attributes.map { |k, v| { k => { previous_value: v[0], current_value: v[1] } } }
// so changed_attributes is an ARRAY of one-key objects, not a single object.
// Instagram DMs that arrive through a Facebook Page inbox carry
// additional_attributes.type = "instagram_direct_message"
// (app/builders/messages/instagram/messenger/message_builder.rb).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// --- environment: must be set before stage.js and its imports load --------

const ENV_PAGE_ID = '100000000000001';
const INBOX_PAGE_ID = '300000000000003';
const WABA_ID = '200000000000002';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stage-test-'));
process.on('exit', () => fs.rmSync(stateDir, { recursive: true, force: true }));
process.env.STATE_FILE = path.join(stateDir, 'sent.json');
process.env.STAGE_CAPI_ENABLED = 'true';
process.env.DRY_RUN = 'false';
process.env.PAGE_ID = ENV_PAGE_ID;
process.env.WHATSAPP_BUSINESS_ACCOUNT_ID = WABA_ID;
delete process.env.PURCHASE_CURRENCY;
delete process.env.META_TEST_EVENT_CODE;

globalThis.fetch = async () => {
  throw new Error('network access is disabled in tests');
};

const capi = require('../capi');
const cw = require('../chatwoot');
const stage = require('../stage');

// A second copy of stage.js loaded with different env values. capi, store and
// chatwoot stay cached, so the copy uses the same recorders as the first.
function loadStageWith(envOverrides) {
  const modulePath = require.resolve('../stage');
  const saved = {};
  for (const [name, value] of Object.entries(envOverrides)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  delete require.cache[modulePath];
  try {
    return require('../stage');
  } finally {
    delete require.cache[modulePath];
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// --- recorders in place of every outside call ----------------------------

const ACCOUNT_ID = 1;
const CONTACT_ID = 501;
const PSID = 'PSID-TEST-0001';
const CTWA_CLID = 'CTWA-CLID-TEST-0001';
const DATASET_ID = 'TEST-DATASET';
const PHONE = '+8801700000000';

const calls = { send: [], notes: [], inboxLookups: [] };
const behavior = {};

function resetBehavior() {
  behavior.sendDelayMs = 0;
  behavior.sendFailuresLeft = 0;
  behavior.inbox = 'facebook';
}

capi.send = async (datasetId, body) => {
  calls.send.push({ datasetId, body });
  if (behavior.sendDelayMs) await new Promise((resolve) => setTimeout(resolve, behavior.sendDelayMs));
  if (behavior.sendFailuresLeft > 0) {
    behavior.sendFailuresLeft -= 1;
    return { ok: false, status: 500, response: { error: { message: 'test failure' } } };
  }
  return { ok: true, status: 200, response: { events_received: 1 } };
};
capi.datasetFor = () => DATASET_ID;

cw.postPrivateNote = async (conversationId, content) => {
  calls.notes.push({ conversationId, content });
  return { id: 1 };
};
cw.getInbox = async (inboxId) => {
  calls.inboxLookups.push(inboxId);
  if (behavior.inbox === 'error') throw new Error('GET inbox -> HTTP 500 (test)');
  if (behavior.inbox === 'no_page_id') return { id: inboxId, channel_type: 'Channel::FacebookPage', page_id: null };
  return { id: inboxId, channel_type: 'Channel::FacebookPage', page_id: INBOX_PAGE_ID };
};

const logs = [];
const log = (level, fields) => logs.push({ level, ...fields });

// Tests in one file run one after another, so shared recorders are safe.
function reset() {
  calls.send.length = 0;
  calls.notes.length = 0;
  calls.inboxLookups.length = 0;
  logs.length = 0;
  resetBehavior();
}
resetBehavior();

// --- payload builders -----------------------------------------------------

let lastConversationId = 100;
const newConversationId = () => ++lastConversationId;

const UPDATED_AT_CHANGE = {
  updated_at: { previous_value: '2026-12-01T10:00:00.000Z', current_value: '2026-12-01T10:05:00.000Z' }
};

const CHANNELS = {
  messenger: { channel: 'Channel::FacebookPage', inboxId: 7, sourceId: PSID },
  whatsapp: { channel: 'Channel::Whatsapp', inboxId: 3, sourceId: '8801700000000' },
  instagram_via_facebook_page: {
    channel: 'Channel::FacebookPage',
    inboxId: 7,
    sourceId: 'IGSID-TEST-0001',
    conversationType: 'instagram_direct_message'
  },
  instagram: { channel: 'Channel::Instagram', inboxId: 11, sourceId: 'IGSID-TEST-0002' },
  website: { channel: 'Channel::WebWidget', inboxId: 12, sourceId: '7f1c2a9e-web-widget' },
  email: { channel: 'Channel::Email', inboxId: 13, sourceId: 'customer@example.com' }
};

function contact(customAttributes, fields) {
  return {
    additional_attributes: {},
    custom_attributes: customAttributes || {},
    email: null,
    id: CONTACT_ID,
    identifier: null,
    name: 'Test Customer',
    phone_number: PHONE,
    thumbnail: '',
    blocked: false,
    contact_type: 'lead',
    type: 'contact',
    ...(fields || {})
  };
}

function conversationUpdated({
  id,
  channel = 'whatsapp',
  inboxId,
  labels = [],
  currentAttrs,
  contactAttrs,
  contactFields,
  contactInbox,
  changed
}) {
  const ch = CHANNELS[channel];
  const resolvedInboxId = inboxId ?? ch.inboxId;
  const now = Math.floor(Date.now() / 1000);
  return {
    event: 'conversation_updated',
    additional_attributes: ch.conversationType ? { type: ch.conversationType } : {},
    anonymous_caller: false,
    can_reply: true,
    channel: ch.channel,
    contact_inbox: contactInbox !== undefined ? contactInbox : {
      id: 900,
      contact_id: CONTACT_ID,
      inbox_id: resolvedInboxId,
      source_id: ch.sourceId,
      created_at: '2026-12-01T09:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      hmac_verified: false,
      pubsub_token: 'test-pubsub-token'
    },
    id,
    inbox_id: resolvedInboxId,
    messages: [],
    labels,
    meta: {
      sender: contact(contactAttrs, contactFields),
      assignee: null,
      assignee_type: null,
      team: null,
      hmac_verified: false
    },
    status: 'open',
    custom_attributes: currentAttrs,
    snoozed_until: null,
    unread_count: 0,
    first_reply_created_at: null,
    priority: null,
    waiting_since: 0,
    agent_last_seen_at: now,
    contact_last_seen_at: 0,
    last_activity_at: now,
    last_message_at: now,
    timestamp: now,
    created_at: now - 3600,
    updated_at: now,
    account: { id: ACCOUNT_ID, name: 'Test Account' },
    changed_attributes: changed
  };
}

// The stage was changed in the conversation sidebar: custom_attributes is the
// real change, plus updated_at, which Rails always touches.
function stageChange({ from, to, extraAttrs = {}, ...rest }) {
  const previousAttrs = { ...extraAttrs };
  if (from !== undefined) previousAttrs.meta_lead_stage = from;
  const currentAttrs = { ...extraAttrs, meta_lead_stage: to };
  return conversationUpdated({
    ...rest,
    currentAttrs,
    changed: [
      { custom_attributes: { previous_value: previousAttrs, current_value: currentAttrs } },
      UPDATED_AT_CHANGE
    ]
  });
}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// --- 1. changed_attributes is an array ------------------------------------

test('reads meta_lead_stage from the changed_attributes array Chatwoot sends', () => {
  const payload = stageChange({ id: newConversationId(), to: 'Intake' });
  assert.equal(Array.isArray(payload.changed_attributes), true);
  assert.equal(stage.extractStageChange(payload), 'Intake');
});

test('reads the NEW stage from current_value, not previous_value', () => {
  const payload = stageChange({ id: newConversationId(), from: 'Intake', to: 'Qualified' });
  assert.equal(stage.extractStageChange(payload), 'Qualified');
});

test('first stage ever set (previous custom_attributes null) is read', () => {
  const current = { meta_lead_stage: 'Intake' };
  const payload = conversationUpdated({
    id: newConversationId(),
    currentAttrs: current,
    changed: [{ custom_attributes: { previous_value: null, current_value: current } }, UPDATED_AT_CHANGE]
  });
  assert.equal(stage.extractStageChange(payload), 'Intake');
});

// --- stage -> event mapping -----------------------------------------------

test('Intake -> LeadSubmitted (WhatsApp, ctwa_clid from the conversation)', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } }),
    'delivery-intake',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const { datasetId, body } = calls.send[0];
  assert.equal(datasetId, DATASET_ID);
  assert.equal(body.data.length, 1);
  const event = body.data[0];
  assert.equal(event.event_name, 'LeadSubmitted');
  assert.equal(event.action_source, 'business_messaging');
  assert.equal(event.messaging_channel, 'whatsapp');
  assert.equal(event.event_id, `cw-${ACCOUNT_ID}-${id}-stage-intake`);
  // Exactly the fields in Meta's WhatsApp sample, nothing more.
  assert.deepEqual(event.user_data, { whatsapp_business_account_id: WABA_ID, ctwa_clid: CTWA_CLID });
  assert.equal(event.custom_data, undefined);
  assert.equal(calls.notes.length, 0);
  assert.equal(calls.inboxLookups.length, 0);
});

test('Qualified -> QualifiedLead (Messenger: page_id from the inbox, PSID from the payload)', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, from: 'Intake', to: 'Qualified', channel: 'messenger', inboxId: 70 }),
    'delivery-qualified',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const event = calls.send[0].body.data[0];
  assert.equal(event.event_name, 'QualifiedLead');
  assert.equal(event.action_source, 'business_messaging');
  assert.equal(event.messaging_channel, 'messenger');
  // The inbox's page_id wins over env PAGE_ID.
  assert.deepEqual(event.user_data, { page_id: INBOX_PAGE_ID, page_scoped_user_id: PSID });
  assert.equal(event.custom_data, undefined);
  assert.deepEqual(calls.inboxLookups, [70]);
});

test('Converted with order_value_bdt -> Purchase with value and currency BDT', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({
      id,
      from: 'Qualified',
      to: 'Converted',
      channel: 'whatsapp',
      extraAttrs: { ctwa_clid: CTWA_CLID },
      contactAttrs: { order_value_bdt: 1500 }
    }),
    'delivery-converted',
    log
  );

  assert.equal(outcome, 'sent');
  assert.equal(calls.send.length, 1);
  const event = calls.send[0].body.data[0];
  assert.equal(event.event_name, 'Purchase');
  assert.deepEqual(event.custom_data, { value: 1500, currency: 'BDT' });
  assert.equal(calls.notes.length, 0);
});

test('Converted without order_value_bdt -> nothing sent, private note posted', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({
      id,
      from: 'Qualified',
      to: 'Converted',
      channel: 'whatsapp',
      extraAttrs: { ctwa_clid: CTWA_CLID },
      contactAttrs: {}
    }),
    'delivery-converted-no-value',
    log
  );

  assert.equal(outcome, 'purchase_no_value');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 1);
  assert.equal(calls.notes[0].conversationId, id);
  assert.match(calls.notes[0].content, /order_value_bdt/);
});

for (const noEventStage of ['Lost', 'Not qualified']) {
  test(`${noEventStage} -> no event`, async () => {
    reset();
    const id = newConversationId();
    const outcome = await stage.handleStageChange(
      stageChange({
        id,
        from: 'Intake',
        to: noEventStage,
        channel: 'whatsapp',
        extraAttrs: { ctwa_clid: CTWA_CLID },
        contactAttrs: { order_value_bdt: 1500 }
      }),
      'delivery-no-event',
      log
    );

    assert.equal(outcome, 'no_event_for_stage');
    assert.equal(calls.send.length, 0);
    assert.equal(calls.notes.length, 0);
  });
}

test('same stage twice (same webhook delivered again) -> sent once', async () => {
  reset();
  const id = newConversationId();
  const payload = stageChange({ id, from: 'Intake', to: 'Qualified', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } });

  const first = await stage.handleStageChange(payload, 'delivery-a', log);
  const second = await stage.handleStageChange(payload, 'delivery-b', log);

  assert.deepEqual([first, second], ['sent', 'already_sent']);
  assert.equal(calls.send.length, 1);
});

test('same stage twice (moved away and back) -> sent once', async () => {
  reset();
  const id = newConversationId();
  const attrs = { ctwa_clid: CTWA_CLID };
  const outcomes = [
    await stage.handleStageChange(stageChange({ id, to: 'Intake', extraAttrs: attrs }), 'd1', log),
    await stage.handleStageChange(stageChange({ id, from: 'Intake', to: 'Lost', extraAttrs: attrs }), 'd2', log),
    await stage.handleStageChange(stageChange({ id, from: 'Lost', to: 'Intake', extraAttrs: attrs }), 'd3', log)
  ];

  assert.deepEqual(outcomes, ['sent', 'no_event_for_stage', 'already_sent']);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].body.data[0].event_name, 'LeadSubmitted');
});

test('label change alone -> nothing sent, even with a stage already set', async () => {
  reset();
  const id = newConversationId();
  const payload = conversationUpdated({
    id,
    channel: 'whatsapp',
    labels: ['kotha-hoyeche', 'confirmed'],
    currentAttrs: { meta_lead_stage: 'Converted', ctwa_clid: CTWA_CLID },
    contactAttrs: { order_value_bdt: 1500 },
    changed: [
      { label_list: { previous_value: ['kotha-hoyeche'], current_value: ['kotha-hoyeche', 'confirmed'] } },
      UPDATED_AT_CHANGE
    ]
  });

  const outcome = await stage.handleStageChange(payload, 'delivery-label', log);

  assert.equal(outcome, 'no_stage_change');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 0);
});

test('another conversation attribute changes, stage unchanged -> nothing sent', async () => {
  reset();
  const id = newConversationId();
  const before = { meta_lead_stage: 'Qualified', follow_up_date: '2026-12-01' };
  const after = { meta_lead_stage: 'Qualified', follow_up_date: '2026-12-05' };
  const payload = conversationUpdated({
    id,
    channel: 'whatsapp',
    currentAttrs: after,
    changed: [{ custom_attributes: { previous_value: before, current_value: after } }, UPDATED_AT_CHANGE]
  });

  const outcome = await stage.handleStageChange(payload, 'delivery-other-attr', log);

  assert.equal(outcome, 'no_stage_change');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notes.length, 0);
});

// --- 2. channel from the payload ------------------------------------------

test('the channel is read from the payload: no inbox-id list and no contact_inboxes API call', () => {
  assert.equal(typeof cw.getContactInboxes, 'undefined');
  assert.equal(stage.detectChannel(stageChange({ id: 1, to: 'Intake', channel: 'messenger', inboxId: 999 })).channel, 'messenger');
  assert.equal(stage.detectChannel(stageChange({ id: 1, to: 'Intake', channel: 'whatsapp', inboxId: 7 })).channel, 'whatsapp');
});

for (const otherChannel of ['website', 'instagram', 'instagram_via_facebook_page', 'email']) {
  test(`${otherChannel} inbox -> nothing sent, logged`, async () => {
    reset();
    const id = newConversationId();
    const outcome = await stage.handleStageChange(
      stageChange({
        id,
        to: 'Converted',
        channel: otherChannel,
        extraAttrs: { ctwa_clid: CTWA_CLID },
        contactAttrs: { order_value_bdt: 1500 }
      }),
      'delivery-other-channel',
      log
    );

    assert.equal(outcome, 'unsupported_channel');
    assert.equal(calls.send.length, 0);
    assert.equal(calls.notes.length, 0);
    assert.equal(calls.inboxLookups.length, 0);
    assert.ok(logs.some((entry) => entry.msg === 'stage: not sent, unsupported channel'));
  });
}

test('Messenger without contact_inbox.source_id -> nothing sent (no PSID)', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'messenger', inboxId: 71, contactInbox: null }),
    'delivery-no-psid',
    log
  );

  assert.equal(outcome, 'no_psid');
  assert.equal(calls.send.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.outcome === 'no_psid'));
});

// --- 3. page_id: inbox first, env PAGE_ID as fallback ---------------------

test('page_id: inbox lookup fails -> env PAGE_ID is used', async () => {
  reset();
  behavior.inbox = 'error';
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'messenger', inboxId: 72 }),
    'delivery-page-env',
    log
  );

  assert.equal(outcome, 'sent');
  assert.deepEqual(calls.send[0].body.data[0].user_data, { page_id: ENV_PAGE_ID, page_scoped_user_id: PSID });
});

test('page_id: neither the inbox nor PAGE_ID has one -> nothing sent, warning logged', async () => {
  reset();
  behavior.inbox = 'no_page_id';
  const stageNoEnvPage = loadStageWith({ PAGE_ID: '' });
  const id = newConversationId();
  const outcome = await stageNoEnvPage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'messenger', inboxId: 73 }),
    'delivery-no-page',
    log
  );

  assert.equal(outcome, 'no_page_id');
  assert.equal(calls.send.length, 0);
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.outcome === 'no_page_id'));
});

test('page_id: a successful inbox lookup is reused, not repeated', async () => {
  reset();
  const first = await stage.handleStageChange(
    stageChange({ id: newConversationId(), to: 'Intake', channel: 'messenger', inboxId: 74 }), 'd1', log);
  const second = await stage.handleStageChange(
    stageChange({ id: newConversationId(), to: 'Intake', channel: 'messenger', inboxId: 74 }), 'd2', log);

  assert.deepEqual([first, second], ['sent', 'sent']);
  assert.deepEqual(calls.inboxLookups, [74]);
});

// --- 4. required identifiers ----------------------------------------------

test('WhatsApp without WHATSAPP_BUSINESS_ACCOUNT_ID -> nothing sent', async () => {
  reset();
  const stageNoWaba = loadStageWith({ WHATSAPP_BUSINESS_ACCOUNT_ID: '' });
  const id = newConversationId();
  const outcome = await stageNoWaba.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } }),
    'delivery-no-waba',
    log
  );

  assert.equal(outcome, 'no_waba_id');
  assert.equal(calls.send.length, 0);
});

test('WhatsApp without ctwa_clid -> hashed phone + WABA id + page_id, no ctwa_clid', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'whatsapp' }),
    'delivery-hashed',
    log
  );

  assert.equal(outcome, 'sent');
  assert.deepEqual(calls.send[0].body.data[0].user_data, {
    whatsapp_business_account_id: WABA_ID,
    ph: [sha256('8801700000000')],
    page_id: ENV_PAGE_ID
  });
});

test('WhatsApp without ctwa_clid, phone without country code, no email -> nothing sent', async () => {
  reset();
  const id = newConversationId();
  const outcome = await stage.handleStageChange(
    stageChange({ id, to: 'Intake', channel: 'whatsapp', contactFields: { phone_number: '01700000000', email: null } }),
    'delivery-no-identifier',
    log
  );

  assert.equal(outcome, 'no_identifier');
  assert.equal(calls.send.length, 0);
});

// --- 5. claim before sending ----------------------------------------------

test('two webhooks for the same change at the same time -> sent once', async () => {
  reset();
  behavior.sendDelayMs = 20;
  const id = newConversationId();
  const payload = stageChange({ id, from: 'Intake', to: 'Qualified', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } });

  const outcomes = await Promise.all([
    stage.handleStageChange(payload, 'delivery-x', log),
    stage.handleStageChange(payload, 'delivery-y', log)
  ]);

  assert.deepEqual([...outcomes].sort(), ['in_progress', 'sent']);
  assert.equal(calls.send.length, 1);
});

test('a failed send releases the claim, so the next webhook retries', async () => {
  reset();
  behavior.sendFailuresLeft = 1;
  const id = newConversationId();
  const payload = stageChange({ id, to: 'Intake', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } });

  const outcomes = [
    await stage.handleStageChange(payload, 'delivery-1', log),
    await stage.handleStageChange(payload, 'delivery-2', log),
    await stage.handleStageChange(payload, 'delivery-3', log)
  ];

  assert.deepEqual(outcomes, ['failed', 'sent', 'already_sent']);
  assert.equal(calls.send.length, 2);
});

// --- settings changed while running (bridge/settings.js, the Settings page) ----------------------------

test('DRY_RUN and the test event code set on the Settings page apply at once, and the events are logged', async () => {
  reset();
  const settingsModule = require('../settings');
  const previous = settingsModule.getShared();
  const store = settingsModule.setShared(settingsModule.createSettings({
    file: path.join(stateDir, 'settings-runtime.json'),
    env: { DRY_RUN: 'false', TEST_MODE: 'true', META_TEST_EVENT_CODE: '' }
  }));
  try {
    const ctwa = { ctwa_clid: CTWA_CLID };

    // dry run ON: nothing goes to Meta, the event is only logged
    assert.equal(store.update({ dry_run: true }, 'admin@example.test').ok, true);
    const first = await stage.handleStageChange(stageChange({ id: newConversationId(), to: 'Intake', channel: 'whatsapp', extraAttrs: ctwa }), 'd-1', log);
    assert.equal(first, 'dry_run');
    assert.equal(calls.send.length, 0);
    assert.equal(store.recentEvents()[0].mode, 'dry_run');
    assert.equal(store.recentEvents()[0].event_name, 'LeadSubmitted');
    assert.equal(store.recentEvents()[0].stage, 'Intake');

    // dry run OFF again, test code set: sent, with the test code in the body
    assert.equal(store.update({ dry_run: false, test_mode: true, test_event_code: 'TEST4242' }, 'admin@example.test').ok, true);
    const second = await stage.handleStageChange(stageChange({ id: newConversationId(), to: 'Intake', channel: 'whatsapp', extraAttrs: ctwa }), 'd-2', log);
    assert.equal(second, 'sent');
    assert.equal(calls.send.length, 1);
    assert.equal(calls.send[0].body.test_event_code, 'TEST4242');
    assert.equal(store.recentEvents()[0].mode, 'sent');
    assert.match(store.recentEvents()[0].result, /test event/);

    // test mode OFF: the code is no longer sent
    assert.equal(store.update({ test_mode: false }, 'admin@example.test').ok, true);
    const third = await stage.handleStageChange(stageChange({ id: newConversationId(), to: 'Intake', channel: 'whatsapp', extraAttrs: ctwa }), 'd-3', log);
    assert.equal(third, 'sent');
    assert.equal(calls.send[1].body.test_event_code, undefined);
  } finally {
    settingsModule.setShared(previous);
  }
});

test('a failed send is logged as failed in the last-events list', async () => {
  reset();
  behavior.sendFailuresLeft = 1;
  const settingsModule = require('../settings');
  const previous = settingsModule.getShared();
  const store = settingsModule.setShared(settingsModule.createSettings({
    file: path.join(stateDir, 'settings-failed.json'),
    env: { DRY_RUN: 'false', TEST_MODE: 'false' }
  }));
  try {
    const outcome = await stage.handleStageChange(stageChange({ id: newConversationId(), to: 'Intake', channel: 'whatsapp', extraAttrs: { ctwa_clid: CTWA_CLID } }), 'd-f', log);
    assert.equal(outcome, 'failed');
    assert.equal(store.recentEvents()[0].mode, 'failed');
    assert.match(store.recentEvents()[0].result, /failed/);
  } finally {
    settingsModule.setShared(previous);
  }
});

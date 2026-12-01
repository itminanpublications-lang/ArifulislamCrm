'use strict';

// Tests for bridge/panel-api.js, the API behind the Lead Panel's WhatsApp
// call-permission box. The REAL handler runs behind a throwaway HTTP server;
// Chatwoot and Meta are replaced by recording fakes, so nothing touches a
// network. What is proved:
//   - the agent's own session is checked against Chatwoot before anything else
//   - the customer's number comes from Chatwoot, never from the request
//   - Meta is not called when it must not be (feature off, no access, limits)
//   - a double click sends once; a failure can be retried; the limits hold

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createPanelApi, handles } = require('../panel-api');
const { createRequestLog, createWindowLimiter, HOUR_MS, DAY_MS, WEEK_MS } = require('../call-requests');

const NUMBER = '+8801712345678';
const DIGITS = '8801712345678';
const PATH = '/panel/api/whatsapp/call-permission';
const SESSION = { 'access-token': 'tok-123', client: 'client-1', uid: 'agent@example.com' };
const JSON_HEADERS = { 'content-type': 'application/json' };

function memoryFs() {
  const files = new Map();
  return {
    files,
    readFileSync: (file) => {
      if (!files.has(file)) throw new Error('ENOENT');
      return files.get(file);
    },
    writeFileSync: (file, content) => files.set(file, content),
    renameSync: (from, to) => {
      files.set(to, files.get(from));
      files.delete(from);
    },
    mkdirSync: () => {}
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function conversationBody(edit) {
  const body = {
    id: 42,
    account_id: 1,
    inbox_id: 3,
    can_reply: true,
    meta: { channel: 'Channel::Whatsapp', sender: { id: 501, name: 'Rahim', phone_number: NUMBER } }
  };
  if (edit) edit(body);
  return body;
}

const NO_PERMISSION = { ok: true, permission: { status: 'no_permission', expiresAt: null, canRequest: true, canCall: false, limits: [] } };

// One API with all its collaborators faked. `state` is what the fakes answer.
function makeApi({ config: configEdit = {}, agentMax = 20, hasBotToken = true } = {}) {
  const calls = { chatwoot: [], permission: [], send: [], template: [], notes: [], logs: [] };
  const state = {
    conversation: { status: 200, body: conversationBody() },
    permission: NO_PERMISSION,
    permissionThrows: false,
    sendResult: { ok: true, mode: 'free_form', messageId: 'wamid.TEST', status: 200 },
    sendDelayMs: 0,
    noteFails: false
  };
  let clock = 1700000000000;

  const chatwoot = {
    ACCOUNT_ID: 1,
    hasBotToken,
    async getConversationAsAgent(session, conversationId) {
      calls.chatwoot.push({ session, conversationId });
      return state.conversation;
    },
    async postPrivateNote(conversationId, text) {
      calls.notes.push({ conversationId, text });
      if (state.noteFails) throw new Error('note failed');
      return {};
    }
  };
  const client = {
    async getPermission(waId) {
      calls.permission.push(waId);
      if (state.permissionThrows) throw new Error('boom');
      return state.permission;
    },
    async sendPermissionRequest(args) {
      calls.send.push(args);
      if (state.sendDelayMs) await sleep(state.sendDelayMs);
      return state.sendResult;
    },
    async sendTemplatePermissionRequest(args) {
      calls.template.push(args);
      return { ...state.sendResult, mode: 'template' };
    }
  };

  const config = {
    flag: true,
    enabled: true,
    problems: [],
    inboxId: null,
    text: 'PERMISSION TEXT',
    template: '',
    templateLanguage: 'en',
    ...configEdit
  };
  const fsImpl = memoryFs();
  const requests = createRequestLog({ file: '/state/call_permission_requests.json', now: () => clock, fsImpl });
  const agentLimiter = createWindowLimiter({ max: agentMax, windowMs: HOUR_MS, now: () => clock });
  const api = createPanelApi({
    config,
    client,
    chatwoot,
    requests,
    agentLimiter,
    log: (level, fields) => calls.logs.push({ level, ...fields }),
    now: () => clock
  });

  return { api, calls, state, config, fsImpl, advance: (ms) => { clock += ms; }, clock: () => clock };
}

// --- a server around one API ----------------------------------------------------

let server;
let port;
let current;

before(async () => {
  server = http.createServer((req, res) => {
    if (current.api.handles(req.url)) {
      current.api.handle(req, res);
      return;
    }
    res.writeHead(404);
    res.end('OTHER');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function use(options) {
  current = makeApi(options);
  return current;
}

function call(method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const get = (query = 'account_id=1&conversation_id=42', headers = SESSION) => call('GET', `${PATH}?${query}`, { headers });
const post = (body = { account_id: 1, conversation_id: 42 }, headers = { ...SESSION, ...JSON_HEADERS }) =>
  call('POST', PATH, { headers, body });

// --- feature off ------------------------------------------------------------------

test('with the feature off, GET says so and POST is refused, and nobody is called', async () => {
  const t = use({ config: { flag: false, enabled: false } });

  const read = await get();
  assert.equal(read.status, 200);
  assert.deepEqual(read.json, { enabled: false });

  const write = await post();
  assert.equal(write.status, 403);
  assert.equal(write.json.error, 'feature_disabled');

  assert.equal(t.calls.chatwoot.length, 0);
  assert.equal(t.calls.permission.length, 0);
  assert.equal(t.calls.send.length, 0);
});

test('the feature-off answer needs no session at all', async () => {
  use({ config: { enabled: false } });
  const read = await call('GET', `${PATH}?account_id=1&conversation_id=42`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.json, { enabled: false });
});

// --- routing and plumbing ------------------------------------------------------------

test('handles() claims everything under /panel/api/ and nothing else', () => {
  assert.equal(handles('/panel/api/whatsapp/call-permission?x=1'), true);
  assert.equal(handles('/panel/api/'), true);
  assert.equal(handles('/panel/api'), true);
  assert.equal(handles('/panel/'), false);
  assert.equal(handles('/panel/index.html'), false);
  assert.equal(handles('/panelapi'), false);
  assert.equal(handles('/webhook'), false);
  assert.equal(handles('/healthz'), false);
});

test('an unknown API path is a JSON 404 and a wrong method is a 405', async () => {
  use();
  const unknown = await call('GET', '/panel/api/nothing', { headers: SESSION });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, 'not_found');

  const put = await call('PUT', PATH, { headers: SESSION });
  assert.equal(put.status, 405);
  assert.equal(put.headers.allow, 'GET, POST');

  const del = await call('DELETE', PATH, { headers: SESSION });
  assert.equal(del.status, 405);
});

test('every answer is no-store JSON with no CORS header', async () => {
  const t = use();
  const answers = [
    await get(),
    await get('account_id=1&conversation_id=abc'),
    await call('GET', `${PATH}?account_id=1&conversation_id=42`),
    await post(),
    await call('GET', '/panel/api/nothing')
  ];
  assert.equal(t.calls.send.length, 1);
  for (const answer of answers) {
    assert.match(answer.headers['content-type'], /^application\/json/);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    assert.equal(Object.keys(answer.headers).some((name) => name.startsWith('access-control-')), false);
  }
});

// --- who is asking --------------------------------------------------------------------

test('without the session headers nothing is asked of Chatwoot or Meta', async () => {
  const t = use();
  const read = await call('GET', `${PATH}?account_id=1&conversation_id=42`);
  assert.equal(read.status, 401);
  assert.equal(read.json.error, 'no_session');

  const write = await call('POST', PATH, { headers: JSON_HEADERS, body: { account_id: 1, conversation_id: 42 } });
  assert.equal(write.status, 401);

  assert.equal(t.calls.chatwoot.length, 0);
  assert.equal(t.calls.permission.length, 0);
  assert.equal(t.calls.send.length, 0);
});

test('a missing or odd session header counts as no session', async () => {
  const t = use();
  const bad = [
    { client: 'c', uid: 'u' },
    { 'access-token': 'a', uid: 'u' },
    { 'access-token': 'a', client: 'c' },
    { 'access-token': 'has a space', client: 'c', uid: 'u' },
    { 'access-token': 'x'.repeat(513), client: 'c', uid: 'u' },
    { 'access-token': '', client: 'c', uid: 'u' }
  ];
  for (const headers of bad) {
    const answer = await get('account_id=1&conversation_id=42', headers);
    assert.equal(answer.status, 401, JSON.stringify(Object.keys(headers)));
  }
  assert.equal(t.calls.chatwoot.length, 0);
});

test('the agent\'s own session is what is forwarded to Chatwoot', async () => {
  const t = use();
  await get('account_id=1&conversation_id=42', { ...SESSION, expiry: '1790000000' });
  assert.equal(t.calls.chatwoot.length, 1);
  assert.equal(t.calls.chatwoot[0].conversationId, 42);
  assert.deepEqual({ ...t.calls.chatwoot[0].session }, {
    accessToken: 'tok-123',
    client: 'client-1',
    uid: 'agent@example.com',
    expiry: '1790000000',
    tokenType: 'Bearer'
  });
});

test('if Chatwoot refuses the session, nothing else happens', async () => {
  for (const status of [401, 403]) {
    const t = use();
    t.state.conversation = { status, body: { error: 'nope' } };

    const read = await get();
    assert.equal(read.status, 401, `GET ${status}`);
    assert.equal(read.json.error, 'session_rejected');
    const write = await post();
    assert.equal(write.status, 401, `POST ${status}`);

    assert.equal(t.calls.permission.length, 0);
    assert.equal(t.calls.send.length, 0);
    assert.equal(t.calls.notes.length, 0);
  }
});

test('a conversation Chatwoot does not know is a 404; an unreachable Chatwoot is a 502', async () => {
  const t = use();
  t.state.conversation = { status: 404, body: null };
  assert.equal((await get()).status, 404);
  assert.equal((await get()).json.error, 'conversation_not_found');

  for (const status of [0, 500, 502]) {
    t.state.conversation = { status, body: null };
    const answer = await post();
    assert.equal(answer.status, 502, String(status));
    assert.equal(answer.json.error, 'chatwoot_unreachable');
  }
  t.state.conversation = { status: 200, body: null };
  assert.equal((await get()).status, 502);
  assert.equal(t.calls.send.length, 0);
});

test('an answer about a different conversation is refused', async () => {
  const t = use();
  t.state.conversation = { status: 200, body: conversationBody((b) => { b.id = 43; }) };
  const answer = await get();
  assert.equal(answer.status, 502);
  assert.equal(answer.json.error, 'chatwoot_mismatch');
});

// --- other websites -----------------------------------------------------------------------

test('a cross-site browser request is refused before anything is asked', async () => {
  const t = use();
  for (const site of ['cross-site', 'same-site', 'none']) {
    const answer = await get('account_id=1&conversation_id=42', { ...SESSION, 'sec-fetch-site': site });
    assert.equal(answer.status, 403, site);
    assert.equal(answer.json.error, 'cross_origin');
  }
  const foreign = await post(undefined, { ...SESSION, ...JSON_HEADERS, origin: 'https://evil.example', host: 'crm.example.com' });
  assert.equal(foreign.status, 403);
  const junk = await post(undefined, { ...SESSION, ...JSON_HEADERS, origin: 'not a url', host: 'crm.example.com' });
  assert.equal(junk.status, 403);

  assert.equal(t.calls.chatwoot.length, 0);
  assert.equal(t.calls.send.length, 0);
});

test('a same-origin browser request is accepted (Origin host = Host, or X-Forwarded-Host)', async () => {
  const t = use();
  const direct = await post(undefined, {
    ...SESSION, ...JSON_HEADERS, origin: 'https://crm.example.com', host: 'crm.example.com', 'sec-fetch-site': 'same-origin'
  });
  assert.equal(direct.status, 200);

  t.advance(2 * DAY_MS);
  const proxied = await post(undefined, {
    ...SESSION, ...JSON_HEADERS, origin: 'https://crm.example.com', host: 'bridge:3000', 'x-forwarded-host': 'crm.example.com'
  });
  assert.equal(proxied.status, 200);
});

// --- which conversation --------------------------------------------------------------------

test('the account and conversation ids must be plain and the account must be ours', async () => {
  const t = use();
  for (const query of [
    'account_id=1', 'conversation_id=42', 'account_id=1&conversation_id=abc', 'account_id=1&conversation_id=0',
    'account_id=1&conversation_id=42/../1', 'account_id=1&conversation_id=-4', 'account_id=1&conversation_id='
  ]) {
    const answer = await get(query);
    assert.ok([400].includes(answer.status), `${query} -> ${answer.status}`);
  }
  const otherAccount = await get('account_id=2&conversation_id=42');
  assert.equal(otherAccount.status, 400);
  assert.equal(otherAccount.json.error, 'wrong_account');
  assert.equal(t.calls.chatwoot.length, 0);
});

test('only a WhatsApp conversation can be asked about', async () => {
  const t = use();
  for (const channel of ['Channel::WebWidget', 'Channel::FacebookPage', 'Channel::Email', '', undefined]) {
    t.state.conversation = { status: 200, body: conversationBody((b) => { b.meta.channel = channel; }) };
    const answer = await post();
    assert.equal(answer.status, 400, String(channel));
    assert.equal(answer.json.error, 'not_whatsapp');
  }
  assert.equal(t.calls.permission.length, 0);
  assert.equal(t.calls.send.length, 0);
});

test('with WHATSAPP_INBOX_ID set, a conversation of another inbox is refused', async () => {
  const t = use({ config: { inboxId: 3 } });
  t.state.conversation = { status: 200, body: conversationBody((b) => { b.inbox_id = 9; }) };
  const refused = await post();
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, 'wrong_inbox');
  assert.equal(t.calls.send.length, 0);

  t.state.conversation = { status: 200, body: conversationBody() };
  assert.equal((await post()).status, 200);
});

test('a contact without a usable phone number gets nothing', async () => {
  const t = use();
  for (const phone of [null, '', 'abc', '+12', '01712345678', '+0123456789']) {
    t.state.conversation = { status: 200, body: conversationBody((b) => { b.meta.sender.phone_number = phone; }) };
    const answer = await post();
    assert.equal(answer.status, 422, String(phone));
    assert.equal(answer.json.error, 'no_phone');
  }
  t.state.conversation = { status: 200, body: conversationBody((b) => { delete b.meta.sender; }) };
  assert.equal((await post()).status, 422);
  assert.equal(t.calls.send.length, 0);
});

// --- reading the state ------------------------------------------------------------------------

test('GET shows what Meta says plus our own view, and never the number or the token', async () => {
  const t = use({ config: { template: 'cpr_template' } });
  const answer = await get();

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, {
    enabled: true,
    permission: { status: 'no_permission', expiresAt: null },
    canRequest: true,
    blocked: null,
    retryAt: null,
    replyWindow: { open: true, template: true },
    lastRequestedAt: null,
    meta: 'ok',
    metaError: null
  });
  assert.deepEqual(t.calls.permission, [DIGITS]);
  assert.equal(t.calls.send.length, 0, 'GET never sends');
  assert.equal(answer.raw.includes(DIGITS), false);
  assert.equal(answer.raw.includes('tok-123'), false);
});

test('GET: a temporary permission carries its expiry in milliseconds', async () => {
  const t = use();
  t.state.permission = { ok: true, permission: { status: 'temporary', expiresAt: 1790000000, canRequest: true, canCall: true, limits: [] } };
  const answer = await get();
  assert.equal(answer.json.permission.status, 'temporary');
  assert.equal(answer.json.permission.expiresAt, 1790000000000);
  assert.equal(answer.json.canRequest, true);
});

test('GET: when Meta cannot be reached the answer says so and our own limit still decides', async () => {
  const t = use();
  t.state.permission = { ok: false, status: 0, code: 'network', metaCode: null };
  const answer = await get();
  assert.equal(answer.status, 200);
  assert.equal(answer.json.meta, 'unavailable');
  assert.equal(answer.json.metaError, 'network');
  assert.equal(answer.json.permission.status, 'unknown');
  assert.equal(answer.json.canRequest, true);
});

test('GET: a closed 24 hour window with no template blocks the request', async () => {
  const t = use();
  t.state.conversation = { status: 200, body: conversationBody((b) => { b.can_reply = false; }) };
  const answer = await get();
  assert.equal(answer.json.canRequest, false);
  assert.equal(answer.json.blocked, 'window_closed');
  assert.deepEqual(answer.json.replyWindow, { open: false, template: false });
});

test('GET: a permanent permission, or Meta\'s own limit, blocks the request', async () => {
  const t = use();
  t.state.permission = { ok: true, permission: { status: 'permanent', expiresAt: null, canRequest: true, canCall: true, limits: [] } };
  const permanent = await get();
  assert.equal(permanent.json.blocked, 'permanent');
  assert.equal(permanent.json.canRequest, false);

  t.state.permission = {
    ok: true,
    permission: {
      status: 'no_permission', expiresAt: null, canRequest: false, canCall: false,
      limits: [{ period: 'PT24H', max: 1, used: 1, expiresAt: 1700086400 }, { period: 'P7D', max: 2, used: 1, expiresAt: null }]
    }
  };
  const limited = await get();
  assert.equal(limited.json.blocked, 'limit');
  assert.equal(limited.json.retryAt, 1700086400000);
});

// --- sending -------------------------------------------------------------------------------------

test('POST sends to the number Chatwoot has, whatever the request says', async () => {
  const t = use();
  const answer = await post({
    account_id: 1, conversation_id: 42, to: '8801999999999', phone: '+8801999999999', phone_number: '+8801999999999', wa_id: '8801999999999'
  });

  assert.equal(answer.status, 200);
  assert.equal(t.calls.send.length, 1);
  assert.equal(t.calls.send[0].to, DIGITS);
  assert.equal(t.calls.send[0].text, 'PERMISSION TEXT');
  assert.equal(t.calls.template.length, 0);
  assert.deepEqual(t.calls.permission, [DIGITS]);
});

test('POST answers with the mode and leaves a private note naming the agent', async () => {
  const t = use();
  const answer = await post();

  assert.equal(answer.status, 200);
  assert.equal(answer.json.ok, true);
  assert.equal(answer.json.mode, 'free_form');
  assert.equal(answer.json.noted, true);
  assert.equal(answer.json.sentAt, t.clock());
  assert.equal(answer.raw.includes(DIGITS), false);

  assert.equal(t.calls.notes.length, 1);
  assert.equal(t.calls.notes[0].conversationId, 42);
  assert.match(t.calls.notes[0].text, /agent@example\.com/);
  assert.match(t.calls.notes[0].text, /free-form/);
  assert.equal(t.calls.notes[0].text.includes('tok-123'), false);

  const logged = t.calls.logs.find((entry) => entry.msg === 'call permission requested');
  assert.ok(logged);
  assert.equal(JSON.stringify(t.calls.logs).includes(DIGITS), false, 'the number must not be logged');
  assert.equal(JSON.stringify(t.calls.logs).includes('tok-123'), false, 'the session must not be logged');
});

test('a failing private note does not fail the request', async () => {
  const t = use();
  t.state.noteFails = true;
  const answer = await post();
  assert.equal(answer.status, 200);
  assert.equal(answer.json.noted, false);
  assert.ok(t.calls.logs.some((entry) => entry.level === 'warn' && /private note/.test(entry.msg)));
});

test('without a bot token the request is still sent, but no note is attempted', async () => {
  const t = use({ hasBotToken: false });
  const answer = await post();
  assert.equal(answer.status, 200);
  assert.equal(answer.json.noted, false);
  assert.equal(t.calls.send.length, 1);
  assert.equal(t.calls.notes.length, 0);
});

test('the same customer cannot be asked twice in a day, or three times in a week', async () => {
  const t = use();
  assert.equal((await post()).status, 200);

  const again = await post();
  assert.equal(again.status, 429);
  assert.equal(again.json.error, 'cooldown');
  assert.equal(again.json.retryAt, t.clock() + DAY_MS);
  assert.equal(t.calls.send.length, 1);
  assert.equal((await get()).json.blocked, 'cooldown');

  t.advance(DAY_MS + 60000);
  assert.equal((await post()).status, 200);
  assert.equal(t.calls.send.length, 2);

  t.advance(DAY_MS + 60000);
  const third = await post();
  assert.equal(third.status, 429, 'two requests inside 7 days is the most');
  assert.equal(third.json.error, 'cooldown');
  assert.equal(t.calls.send.length, 2);

  t.advance(WEEK_MS);
  assert.equal((await post()).status, 200);
});

test('GET reports when the last request was made', async () => {
  const t = use();
  await post();
  const afterwards = await get();
  assert.equal(afterwards.json.lastRequestedAt, t.clock());
});

test('if Meta says it may not be asked again, nothing is sent', async () => {
  const t = use();
  t.state.permission = {
    ok: true,
    permission: { status: 'no_permission', expiresAt: null, canRequest: false, canCall: false, limits: [{ period: 'PT24H', max: 1, used: 1, expiresAt: 1700086400 }] }
  };
  const answer = await post();
  assert.equal(answer.status, 429);
  assert.equal(answer.json.error, 'limit');
  assert.equal(answer.json.retryAt, 1700086400000);
  assert.equal(t.calls.send.length, 0);
});

test('a permanent permission needs no request', async () => {
  const t = use();
  t.state.permission = { ok: true, permission: { status: 'permanent', expiresAt: null, canRequest: true, canCall: true, limits: [] } };
  const answer = await post();
  assert.equal(answer.status, 409);
  assert.equal(answer.json.error, 'already_permanent');
  assert.equal(t.calls.send.length, 0);
});

test('outside the 24 hour window, with no template, nothing is sent', async () => {
  const t = use();
  t.state.conversation = { status: 200, body: conversationBody((b) => { b.can_reply = false; }) };
  const answer = await post();
  assert.equal(answer.status, 409);
  assert.equal(answer.json.error, 'window_closed');
  assert.equal(t.calls.send.length, 0);
  assert.equal(t.calls.template.length, 0);
});

test('outside the 24 hour window, with a template, the template is sent', async () => {
  const t = use({ config: { template: 'cpr_template', templateLanguage: 'bn' } });
  t.state.conversation = { status: 200, body: conversationBody((b) => { b.can_reply = false; }) };
  const answer = await post();

  assert.equal(answer.status, 200);
  assert.equal(answer.json.mode, 'template');
  assert.equal(t.calls.send.length, 0);
  assert.equal(t.calls.template.length, 1);
  assert.deepEqual({ ...t.calls.template[0] }, { to: DIGITS, template: 'cpr_template', language: 'bn', text: 'PERMISSION TEXT' });
  assert.match(t.calls.notes[0].text, /template/);
});

test('when Meta cannot be checked for credentials, nothing is sent', async () => {
  const t = use();
  t.state.permission = { ok: false, status: 401, code: 'auth', metaCode: 190 };
  const answer = await post();
  assert.equal(answer.status, 502);
  assert.equal(answer.json.error, 'meta_auth');
  assert.equal(t.calls.send.length, 0);
});

test('a Meta refusal is explained by code, is not remembered, and can be retried', async () => {
  const cases = [
    ['limit', 429, 'limit'], ['rate_limited', 429, 'rate_limited'], ['already_permanent', 409, 'already_permanent'],
    ['uncallable', 422, 'uncallable'], ['old_app', 422, 'old_app'], ['not_allowed_recipient', 422, 'not_allowed_recipient'],
    ['calling_not_enabled', 422, 'calling_not_enabled'], ['messaging_limit', 422, 'messaging_limit'],
    ['window_closed', 422, 'window_closed'], ['auth', 502, 'meta_auth'], ['network', 502, 'network'], ['meta_error', 502, 'meta_error']
  ];
  for (const [code, status, shown] of cases) {
    const t = use();
    t.state.sendResult = { ok: false, status: 400, code, metaCode: 138009 };
    const refused = await post();
    assert.equal(refused.status, status, code);
    assert.equal(refused.json.error, shown, code);
    assert.equal(refused.json.metaCode, 138009);

    // not recorded: the next try is not blocked by our own limit
    t.state.sendResult = { ok: true, mode: 'free_form', messageId: 'wamid.2', status: 200 };
    const retry = await post();
    assert.equal(retry.status, 200, `retry after ${code}`);
    assert.equal(t.calls.send.length, 2);
  }
});

test('two clicks at the same moment send one request', async () => {
  const t = use();
  t.state.sendDelayMs = 60;

  const [first, second] = await Promise.all([post(), post()]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = first.status === 409 ? first : second;
  assert.equal(loser.json.error, 'in_progress');
  assert.equal(t.calls.send.length, 1);

  assert.equal((await post()).status, 429, 'and it is now remembered');
});

test('an agent can only send so many requests an hour', async () => {
  const t = use({ agentMax: 2 });
  const numbers = ['+8801711111111', '+8801722222222', '+8801733333333'];
  const statuses = [];
  for (const phone of numbers) {
    t.state.conversation = { status: 200, body: conversationBody((b) => { b.meta.sender.phone_number = phone; }) };
    statuses.push((await post()).status);
  }
  assert.deepEqual(statuses, [200, 200, 429]);
  assert.equal(t.calls.send.length, 2);

  t.state.conversation = { status: 200, body: conversationBody((b) => { b.meta.sender.phone_number = '+8801733333333'; }) };
  const limited = await post();
  assert.equal(limited.json.error, 'rate_limited');

  t.advance(HOUR_MS + 1000);
  assert.equal((await post()).status, 200);
});

// --- the request itself ------------------------------------------------------------------------------

test('a bad body is refused before anything is asked of Chatwoot', async () => {
  const t = use();
  const headers = { ...SESSION, ...JSON_HEADERS };

  assert.equal((await call('POST', PATH, { headers, body: '{not json' })).status, 400);
  assert.equal((await call('POST', PATH, { headers, body: '[1,2]' })).status, 400);
  assert.equal((await call('POST', PATH, { headers, body: 'null' })).status, 400);
  assert.equal((await call('POST', PATH, { headers: { ...SESSION, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await call('POST', PATH, { headers: { ...SESSION, 'content-type': 'application/x-www-form-urlencoded' }, body: 'conversation_id=42' })).status, 415);
  const large = await call('POST', PATH, { headers, body: JSON.stringify({ account_id: 1, conversation_id: 42, pad: 'x'.repeat(5000) }) });
  assert.equal(large.status, 413);

  assert.equal(t.calls.chatwoot.length, 0);
  assert.equal(t.calls.send.length, 0);
});

test('a crash inside the handler is a JSON 500, never a hang', async () => {
  const brokenChatwoot = use();
  brokenChatwoot.state.conversation = null; // reading .status of null throws
  const first = await get();
  assert.equal(first.status, 500);
  assert.equal(first.json.error, 'internal_error');
  assert.ok(brokenChatwoot.calls.logs.some((entry) => entry.level === 'error'));

  const brokenMeta = use();
  brokenMeta.state.permissionThrows = true;
  const second = await post();
  assert.equal(second.status, 500);
  assert.equal(second.json.error, 'internal_error');
  assert.equal(brokenMeta.calls.send.length, 0);
});

test('status() never contains a secret', () => {
  const t = use({ config: { token: 'SECRET-TOKEN-ABCDEF', template: 'cpr' } });
  const text = JSON.stringify(t.api.status());
  assert.equal(text.includes('SECRET-TOKEN-ABCDEF'), false);
  assert.match(text, /"enabled":true/);
  assert.match(text, /"template_configured":true/);
});

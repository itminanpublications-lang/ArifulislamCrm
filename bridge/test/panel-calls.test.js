'use strict';

// Tests for bridge/panel-calls.js (the Lead Panel's calling API), through the real
// panel-api.js over real HTTP. Chatwoot, Meta and the clock are fakes; the call store
// is the real one (in memory). Nothing leaves this machine.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createPanelApi, handles } = require('../panel-api');
const { createRequestLog, createWindowLimiter, HOUR_MS } = require('../call-requests');
const { createCalls } = require('../calls');
const wa = require('../whatsapp');

const NUMBER = '+8801712345678';
const DIGITS = '8801712345678';
const BASE = '/panel/api/whatsapp/calls';
const CALL_ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const CALL_ID_2 = 'wacid.HBgLMTIxODU1NTI4MjgVAgARGCAyODRQIAFRoA';
const OFFER = 'v=0\r\no=- 1 1 IN IP4 203.0.113.9\r\ns=browser-offer\r\n';
const ANSWER = 'v=0\r\no=- 2 2 IN IP4 203.0.113.9\r\ns=browser-answer\r\n';
const AGENT = { 'access-token': 'tok-123', client: 'client-1', uid: 'agent@example.com' };

const config = wa.configFromEnv({
  WHATSAPP_CALLS_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'token-for-tests-123',
  WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
  WHATSAPP_APP_SECRET: 'secret',
  WHATSAPP_INBOX_ID: '3',
  WHATSAPP_CALL_ICE_SERVERS: '[{"urls":"stun:stun.example.org:3478"}]',
  CALL_RING_SECONDS: '30'
});

let server;
let port;
let state;
let api;

function memoryFs() {
  const files = new Map();
  return {
    readFileSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return files.get(f); },
    writeFileSync: (f, c) => files.set(f, c),
    renameSync: (a, b) => { files.set(b, files.get(a)); files.delete(a); },
    mkdirSync: () => {}
  };
}

function conversationBody({ id = 42, inboxId = 3, channel = 'Channel::Whatsapp', phone = NUMBER } = {}) {
  return { id, inbox_id: inboxId, can_reply: true, meta: { channel, sender: { phone_number: phone } } };
}

// A fresh world for every test.
function reset() {
  state = {
    clock: 1700000000000,
    chatwootStatus: 200,
    conversations: { 42: conversationBody(), 43: conversationBody({ id: 43 }) },
    notes: [],
    inboxes: [
      { id: 3, channel_type: 'Channel::Whatsapp' },
      { id: 5, channel_type: 'Channel::Whatsapp' },
      { id: 9, channel_type: 'Channel::Api' }
    ],
    inboxesStatus: 200,
    permission: { ok: true, permission: { status: 'temporary', expiresAt: 1800000000, canRequest: true, canCall: true, limits: [] } },
    metaCalls: [],
    metaResult: null,
    nextCallId: CALL_ID,
    log: []
  };
  state.client = {
    getPermission: async (to) => { state.metaCalls.push(['getPermission', to]); return state.permission; },
    startCall: async (args) => { state.metaCalls.push(['startCall', args.to, args.sdpOffer]); return state.metaResult || { ok: true, callId: state.nextCallId }; },
    preAcceptCall: async (args) => { state.metaCalls.push(['preAcceptCall', args.callId, args.sdpAnswer]); return state.metaResult || { ok: true }; },
    acceptCall: async (args) => { state.metaCalls.push(['acceptCall', args.callId, args.sdpAnswer]); return state.metaResult || { ok: true }; },
    rejectCall: async (args) => { state.metaCalls.push(['rejectCall', args.callId]); return state.metaResult || { ok: true }; },
    terminateCall: async (args) => { state.metaCalls.push(['terminateCall', args.callId]); return state.metaResult || { ok: true }; }
  };
  state.calls = createCalls({
    file: ':memory:',
    now: () => state.clock,
    ringSeconds: 30,
    resolveConversation: async (waId) => (waId === DIGITS ? { accountId: 1, conversationId: 42, inboxId: 3 } : null),
    postNote: async (conversationId, text) => { state.notes.push({ conversationId, text }); },
    log: () => {}
  });
}

function makeApi(overrides = {}) {
  const chatwoot = {
    ACCOUNT_ID: 1,
    hasBotToken: true,
    getConversationAsAgent: async (session, id) => {
      if (state.chatwootStatus !== 200) return { status: state.chatwootStatus, body: null };
      const body = state.conversations[id];
      return body ? { status: 200, body } : { status: 404, body: null };
    },
    getInboxesAsAgent: async () => (
      state.inboxesStatus === 200 ? { status: 200, body: { payload: state.inboxes } } : { status: state.inboxesStatus, body: null }
    ),
    postPrivateNote: async () => {}
  };
  return createPanelApi({
    config: overrides.config || config,
    client: state.client,
    chatwoot,
    requests: createRequestLog({ file: '/state/x.json', fsImpl: memoryFs() }),
    agentLimiter: createWindowLimiter({ max: 20, windowMs: HOUR_MS }),
    calls: overrides.calls === undefined ? state.calls : overrides.calls,
    now: () => state.clock,
    log: (level, fields) => state.log.push({ level, ...fields })
  });
}

function useApi(instance) {
  server.removeAllListeners('request');
  server.on('request', (req, res) => (handles(req.url) ? instance.handle(req, res) : res.end('other')));
}

before(async () => {
  reset();
  api = makeApi();
  server = http.createServer();
  useApi(api);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  });
});

beforeEach(() => {
  reset();
  api = makeApi();
  useApi(api);
});

function call(method, path, { body, headers = AGENT, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { ...(payload !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const get = (name, query = 'account_id=1&conversation_id=42', options) => call('GET', `${BASE}/${name}?${query}`, options);
const post = (name, body, options) => call('POST', `${BASE}/${name}`, { body: { account_id: 1, conversation_id: 42, ...body }, ...options });

async function incomingCall(id = CALL_ID, extra = {}) {
  await state.calls.handleWebhookEvent({ kind: 'call', id, event: 'connect', direction: 'USER_INITIATED', waId: DIGITS, sdp: OFFER, timestamp: '1', ...extra });
}

const endEvent = (id, extra = {}) => ({
  kind: 'call', id, event: 'terminate', direction: 'USER_INITIATED', waId: DIGITS, status: 'completed',
  startTime: null, endTime: null, duration: null, errors: [], timestamp: '9', ...extra
});

// --- off ---------------------------------------------------------------------------------------------

test('calling off: the config says so, everything else is refused, and Meta is never contacted', async () => {
  const off = makeApi({
    config: wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-for-tests-123', WHATSAPP_PHONE_NUMBER_ID: '123456789012345' })
  });
  useApi(off);

  const answer = await get('config');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { enabled: false, calling: false });
  for (const [method, path] of [['GET', 'active'], ['GET', 'events'], ['POST', 'start'], ['POST', 'accept']]) {
    const res = method === 'GET' ? await get(path) : await post(path, { sdp_offer: OFFER, call_id: CALL_ID });
    assert.equal(res.status, 403, path);
    assert.equal(res.json.error, 'calling_disabled', path);
  }
  assert.equal(state.metaCalls.length, 0);
});

test('no call store at all: the calling routes do not exist', async () => {
  useApi(makeApi({ calls: null }));
  assert.equal((await get('config')).status, 404);
});

// --- who may ask -------------------------------------------------------------------------------------

test('a cross-site request is refused before anything else', async () => {
  const answer = await post('start', { sdp_offer: OFFER }, { headers: { ...AGENT, 'sec-fetch-site': 'cross-site' } });
  assert.equal(answer.status, 403);
  assert.equal(answer.json.error, 'cross_origin');
  const foreign = await get('active', undefined, { headers: { ...AGENT, origin: 'https://evil.example.test' } });
  assert.equal(foreign.json.error, 'cross_origin');
});

test('no login headers: 401; headers Chatwoot rejects: 401; no such conversation: 404', async () => {
  assert.equal((await get('active', undefined, { headers: {} })).json.error, 'no_session');
  state.chatwootStatus = 401;
  assert.equal((await get('active')).json.error, 'session_rejected');
  state.chatwootStatus = 200;
  assert.equal((await get('active', 'account_id=1&conversation_id=999')).json.error, 'conversation_not_found');
  state.chatwootStatus = 500;
  assert.equal((await get('active')).json.error, 'chatwoot_unreachable');
});

test('bad ids, a wrong account, another channel and another inbox are refused', async () => {
  assert.equal((await get('active', 'account_id=1&conversation_id=abc')).json.error, 'bad_request');
  assert.equal((await get('active', 'account_id=7&conversation_id=42')).json.error, 'wrong_account');
  state.conversations[42] = conversationBody({ channel: 'Channel::FacebookPage' });
  assert.equal((await get('active')).json.error, 'not_whatsapp');
  state.conversations[42] = conversationBody({ inboxId: 9 });
  assert.equal((await get('active')).json.error, 'wrong_inbox');
});

test('a POST must be JSON, small, and an object', async () => {
  assert.equal((await call('POST', `${BASE}/start`, { raw: 'x', headers: { ...AGENT, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('POST', `${BASE}/start`, { raw: '{bad', headers: AGENT })).json.error, 'bad_request');
  assert.equal((await call('POST', `${BASE}/start`, { raw: '[]', headers: AGENT })).json.error, 'bad_request');
});

test('unknown routes and methods', async () => {
  assert.equal((await call('GET', `${BASE}/nothing?account_id=1&conversation_id=42`)).status, 404);
  assert.equal((await call('POST', `${BASE}/events`, { body: {} })).status, 404);
  assert.equal((await call('GET', `${BASE}/start?account_id=1&conversation_id=42`)).status, 404);
  assert.equal((await call('DELETE', `${BASE}/start`)).status, 405);
  assert.equal((await call('GET', `${BASE}/__proto__`)).status, 404);
  assert.equal((await call('GET', `${BASE}/constructor`)).status, 404);
});

// --- config and active ---------------------------------------------------------------------------------

test('the config gives the ICE servers, the ring time and the limits, and no secret', async () => {
  const answer = await get('config');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.iceServers, [{ urls: 'stun:stun.example.org:3478' }]);
  assert.equal(answer.json.ringSeconds, 30);
  assert.deepEqual(answer.json.limits, { agentPerHour: 20, customerPerDay: 5 });
  assert.equal(answer.text.includes('secret'), false);
  assert.equal(answer.text.includes('token-for-tests-123'), false);
});

test('active: none, then a ringing incoming call with its offer', async () => {
  assert.deepEqual((await get('active')).json, { enabled: true, call: null });
  await incomingCall();
  const answer = await get('active');
  assert.equal(answer.json.call.id, CALL_ID);
  assert.equal(answer.json.call.status, 'ringing');
  assert.equal(answer.json.call.direction, 'incoming');
  assert.equal(answer.json.offer, OFFER);
  assert.equal(answer.text.includes(DIGITS), false, 'no phone number');
});

test('another conversation does not see this conversation\'s call', async () => {
  await incomingCall();
  assert.equal((await get('active', 'account_id=1&conversation_id=43')).json.call, null);
});

// --- start ----------------------------------------------------------------------------------------------

test('start: the number comes from Chatwoot, never from the browser, and the call is stored', async () => {
  const answer = await post('start', { sdp_offer: OFFER, to: '8809999999999', phone: '8809999999999', wa_id: '8809999999999' });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { ok: true, call_id: CALL_ID });
  assert.deepEqual(state.metaCalls, [['getPermission', DIGITS], ['startCall', DIGITS, OFFER]]);
  const row = state.calls.get(CALL_ID);
  assert.equal(row.status, 'dialing');
  assert.equal(row.conversation_id, 42);
  assert.equal(row.agent_uid, 'agent@example.com');
  assert.equal(JSON.stringify(row).includes(DIGITS), false);
});

test('start needs a real SDP offer', async () => {
  for (const bad of [undefined, '', 'hello', 'x'.repeat(100), 5, { sdp: 'v=0' }, `v=0${"a".repeat(20000)}`]) {
    assert.equal((await post('start', { sdp_offer: bad })).json.error, 'bad_sdp', String(bad).slice(0, 20));
  }
  assert.equal(state.metaCalls.length, 0);
});

test('start needs the customer\'s permission: none, unknown or "cannot call" are refused', async () => {
  state.permission = { ok: true, permission: { status: 'no_permission', canCall: false, limits: [] } };
  let answer = await post('start', { sdp_offer: OFFER });
  assert.equal(answer.status, 409);
  assert.equal(answer.json.error, 'no_call_permission');

  state.permission = { ok: true, permission: { status: 'permanent', canCall: false, limits: [] } };
  assert.equal((await post('start', { sdp_offer: OFFER })).json.error, 'no_call_permission');

  state.permission = { ok: true, permission: { status: 'unknown', canCall: null, limits: [] } };
  assert.equal((await post('start', { sdp_offer: OFFER })).json.error, 'no_call_permission');

  state.permission = { ok: false, status: 0, code: 'network', metaCode: null };
  answer = await post('start', { sdp_offer: OFFER });
  assert.equal(answer.status, 502);
  assert.equal(answer.json.error, 'meta_unavailable');

  assert.equal(state.metaCalls.some((c) => c[0] === 'startCall'), false, 'Meta was never asked to place the call');
});

test('permanent permission, and a temporary one with canCall unknown, are enough', async () => {
  state.permission = { ok: true, permission: { status: 'permanent', canCall: true, limits: [] } };
  assert.equal((await post('start', { sdp_offer: OFFER })).status, 200);

  reset();
  api = makeApi();
  useApi(api);
  state.permission = { ok: true, permission: { status: 'temporary', canCall: null, limits: [] } };
  assert.equal((await post('start', { sdp_offer: OFFER })).status, 200);
});

test('only one call at a time per conversation and per customer', async () => {
  assert.equal((await post('start', { sdp_offer: OFFER })).status, 200);
  state.nextCallId = CALL_ID_2;
  const second = await post('start', { sdp_offer: OFFER });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, 'call_in_progress');

  // the same customer from another conversation (a duplicate contact) is also blocked
  const other = await post('start', { sdp_offer: OFFER, conversation_id: 43 });
  assert.equal(other.json.error, 'call_in_progress');
  assert.equal(state.metaCalls.filter((c) => c[0] === 'startCall').length, 1);
});

test('an incoming call in progress also blocks a new outgoing one', async () => {
  await incomingCall();
  assert.equal((await post('start', { sdp_offer: OFFER })).json.error, 'call_in_progress');
});

test('a double click sends one request to Meta', async () => {
  state.client.startCall = async (args) => {
    state.metaCalls.push(['startCall', args.to]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    return { ok: true, callId: CALL_ID };
  };
  const [a, b] = await Promise.all([post('start', { sdp_offer: OFFER }), post('start', { sdp_offer: OFFER })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(state.metaCalls.filter((c) => c[0] === 'startCall').length, 1);
});

test('per-agent limit: 20 calls an hour, then 429; an hour later it works again', async () => {
  for (let i = 0; i < 20; i += 1) {
    const id = `wacid.AGENTLIMIT${String(i).padStart(4, '0')}ABCD`;
    // a different customer each time, so only the agent limit can stop the 21st
    state.calls.startOutgoing({
      callId: id,
      conversation: { accountId: 1, conversationId: 100 + i },
      waId: `88017000${String(i).padStart(5, '0')}`,
      agentUid: 'agent@example.com'
    });
    await state.calls.handleWebhookEvent(endEvent(id, { direction: 'BUSINESS_INITIATED', timestamp: String(i) }));
  }
  const refused = await post('start', { sdp_offer: OFFER });
  assert.equal(refused.status, 429);
  assert.equal(refused.json.error, 'rate_limited');
  assert.equal(state.metaCalls.length, 0);

  state.clock += HOUR_MS + 1000;
  assert.equal((await post('start', { sdp_offer: OFFER })).status, 200);
});

test('per-customer limit: 5 calls in 24 hours, even from different agents', async () => {
  for (let i = 0; i < 5; i += 1) {
    const id = `wacid.CUSTLIMIT${String(i).padStart(4, '0')}ABCDE`;
    state.calls.startOutgoing({ callId: id, conversation: { accountId: 1, conversationId: 42 }, waId: DIGITS, agentUid: `agent${i}@example.com` });
    await state.calls.handleWebhookEvent(endEvent(id, { direction: 'BUSINESS_INITIATED', timestamp: String(i) }));
  }
  const refused = await post('start', { sdp_offer: OFFER });
  assert.equal(refused.status, 429);
  assert.equal(refused.json.error, 'customer_limit');
  state.clock += 24 * HOUR_MS + 1000;
  assert.equal((await post('start', { sdp_offer: OFFER })).status, 200);
});

test('Meta\'s refusals become short codes and nothing is stored', async () => {
  for (const [result, status, code] of [
    [{ ok: false, status: 400, code: 'no_call_permission', metaCode: 138006 }, 409, 'no_call_permission'],
    [{ ok: false, status: 400, code: 'calling_limit', metaCode: 138037 }, 429, 'calling_limit'],
    [{ ok: false, status: 400, code: 'uncallable', metaCode: 138001 }, 422, 'uncallable'],
    [{ ok: false, status: 401, code: 'auth', metaCode: 190 }, 502, 'meta_auth'],
    [{ ok: false, status: 0, code: 'network', metaCode: null }, 502, 'network']
  ]) {
    state.metaResult = result;
    const answer = await post('start', { sdp_offer: OFFER });
    assert.equal(answer.status, status, code);
    assert.equal(answer.json.error, code);
    assert.equal(state.calls.active().length, 0);
  }
});

// --- accept, reject, terminate ---------------------------------------------------------------------------

test('an incoming call: pre_accept, then accept, with the browser\'s SDP answer', async () => {
  await incomingCall();
  let answer = await post('pre_accept', { call_id: CALL_ID, sdp_answer: ANSWER });
  assert.deepEqual(answer.json, { ok: true, status: 'pre_accepted' });
  answer = await post('accept', { call_id: CALL_ID, sdp_answer: ANSWER });
  assert.deepEqual(answer.json, { ok: true, status: 'connected' });
  assert.deepEqual(state.metaCalls, [['preAcceptCall', CALL_ID, ANSWER], ['acceptCall', CALL_ID, ANSWER]]);
  assert.equal(state.calls.get(CALL_ID).agent_uid, 'agent@example.com');
});

test('accept without pre_accept works; the SDP answer is required', async () => {
  await incomingCall();
  assert.equal((await post('accept', { call_id: CALL_ID })).json.error, 'bad_sdp');
  assert.equal((await post('pre_accept', { call_id: CALL_ID, sdp_answer: 'nope' })).json.error, 'bad_sdp');
  assert.equal((await post('accept', { call_id: CALL_ID, sdp_answer: ANSWER })).json.status, 'connected');
});

test('reject ends the call and the note is posted', async () => {
  await incomingCall();
  const answer = await post('reject', { call_id: CALL_ID });
  assert.deepEqual(answer.json, { ok: true, status: 'rejected' });
  assert.deepEqual(state.metaCalls, [['rejectCall', CALL_ID]]);
  assert.equal(state.notes.length, 1);
  assert.match(state.notes[0].text, /incoming\): rejected\. Handled by: agent@example\.com/);
});

test('terminate asks Meta; the final state comes with Meta\'s webhook', async () => {
  await incomingCall();
  await post('accept', { call_id: CALL_ID, sdp_answer: ANSWER });
  const answer = await post('terminate', { call_id: CALL_ID });
  assert.deepEqual(answer.json, { ok: true, status: 'connected' });
  assert.equal(state.calls.get(CALL_ID).end_requested, 1);
  assert.equal(state.notes.length, 0, 'no note until Meta says the call ended');

  await state.calls.handleWebhookEvent(endEvent(CALL_ID, { startTime: 1700000001000, endTime: 1700000031000, duration: 30 }));
  assert.equal(state.notes.length, 1);
  assert.match(state.notes[0].text, /Duration: 30s/);
});

test('terminate works on an outgoing call that is still dialing', async () => {
  await post('start', { sdp_offer: OFFER });
  assert.equal((await post('terminate', { call_id: CALL_ID })).status, 200);
  assert.deepEqual(state.metaCalls.slice(-1), [['terminateCall', CALL_ID]]);
});

test('actions that do not fit the call are refused with bad_state and never reach Meta', async () => {
  await post('start', { sdp_offer: OFFER }); // outgoing
  state.metaCalls.length = 0;
  for (const name of ['pre_accept', 'accept', 'reject']) {
    assert.equal((await post(name, { call_id: CALL_ID, sdp_answer: ANSWER })).json.error, 'bad_state', name);
  }

  await state.calls.handleWebhookEvent(endEvent(CALL_ID, { direction: 'BUSINESS_INITIATED' }));
  await incomingCall(CALL_ID_2);
  await post('accept', { call_id: CALL_ID_2, sdp_answer: ANSWER });
  state.metaCalls.length = 0;
  assert.equal((await post('accept', { call_id: CALL_ID_2, sdp_answer: ANSWER })).json.error, 'bad_state');
  assert.equal((await post('pre_accept', { call_id: CALL_ID_2, sdp_answer: ANSWER })).json.error, 'bad_state');
  assert.equal((await post('reject', { call_id: CALL_ID_2 })).json.error, 'bad_state');

  await state.calls.handleWebhookEvent(endEvent(CALL_ID_2, { startTime: 1, endTime: 2, duration: 1 }));
  assert.equal((await post('terminate', { call_id: CALL_ID_2 })).json.error, 'bad_state');
  assert.equal(state.metaCalls.length, 0);
});

test('an agent who may see conversation 43 cannot act on a call of conversation 42', async () => {
  await incomingCall(); // belongs to conversation 42
  for (const name of ['accept', 'pre_accept', 'reject', 'terminate']) {
    const answer = await post(name, { call_id: CALL_ID, sdp_answer: ANSWER, conversation_id: 43 });
    assert.equal(answer.status, 404, name);
    assert.equal(answer.json.error, 'call_not_found', name);
  }
  assert.equal(state.metaCalls.length, 0);
  assert.equal(state.calls.get(CALL_ID).status, 'ringing');
});

test('an unknown or malformed call id is call_not_found', async () => {
  for (const id of [undefined, 5, '', 'wacid.UNKNOWNCALL12345', '../../x', { a: 1 }]) {
    assert.equal((await post('reject', { call_id: id })).json.error, 'call_not_found', String(id));
  }
});

test('Meta refusing an accept leaves the call as it was', async () => {
  await incomingCall();
  state.metaResult = { ok: false, status: 400, code: 'invalid_parameter', metaCode: 100 };
  const answer = await post('accept', { call_id: CALL_ID, sdp_answer: ANSWER });
  assert.equal(answer.status, 422);
  assert.equal(answer.json.error, 'invalid_parameter');
  assert.equal(state.calls.get(CALL_ID).status, 'ringing');
});

// --- the event stream ----------------------------------------------------------------------------------------

function openStream(query = 'account_id=1&conversation_id=42', headers = AGENT) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `${BASE}/events?${query}`, headers }, (res) => {
      const stream = { res, req, text: '', status: res.statusCode, headers: res.headers };
      res.setEncoding('utf8');
      res.on('data', (chunk) => { stream.text += chunk; });
      resolve(stream);
    });
    req.on('error', reject);
  });
}

const until = async (predicate, what) => {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return assert.fail(`timed out waiting for ${what}`);
};

test('the event stream: SSE headers that work through a proxy, a hello, then call events', async () => {
  const stream = await openStream();
  try {
    assert.equal(stream.status, 200);
    assert.match(stream.headers['content-type'], /^text\/event-stream/);
    assert.match(stream.headers['cache-control'], /no-cache/);
    assert.match(stream.headers['cache-control'], /no-transform/);
    assert.equal(stream.headers['x-accel-buffering'], 'no');
    assert.equal(stream.headers['content-length'], undefined, 'streamed, not buffered');

    await until(() => stream.text.includes('event: hello'), 'the hello');
    assert.match(stream.text, /^retry: 3000\n\n/);
    assert.match(stream.text, /event: hello\ndata: \{"enabled":true,"call":null\}/);

    await incomingCall();
    await until(() => stream.text.includes('event: call'), 'the call event');
    const frame = stream.text.split('\n\n').find((part) => part.startsWith('event: call'));
    const data = JSON.parse(frame.split('\n')[1].slice('data: '.length));
    assert.equal(data.kind, 'connect');
    assert.equal(data.call.id, CALL_ID);
    assert.equal(data.call.status, 'ringing');
    assert.equal(data.offer, OFFER);
    assert.equal(frame.includes(DIGITS), false, 'no phone number on the wire');
  } finally {
    stream.req.destroy();
  }
});

test('a stream opened during a call starts with that call in the hello', async () => {
  await incomingCall();
  const stream = await openStream();
  try {
    await until(() => stream.text.includes('event: hello'), 'the hello');
    const hello = JSON.parse(stream.text.split('\n\n').find((p) => p.startsWith('event: hello')).split('\n')[1].slice(6));
    assert.equal(hello.call.id, CALL_ID);
    assert.equal(hello.offer, OFFER);
  } finally {
    stream.req.destroy();
  }
});

test('a stream only carries its own conversation\'s calls', async () => {
  const other = await openStream('account_id=1&conversation_id=43');
  try {
    await until(() => other.text.includes('event: hello'), 'the hello');
    await incomingCall(); // conversation 42
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(other.text.includes('event: call'), false);
  } finally {
    other.req.destroy();
  }
});

test('the stream is checked like everything else: no login, no stream', async () => {
  const stream = await openStream('account_id=1&conversation_id=42', {});
  assert.equal(stream.status, 401);
  stream.req.destroy();
  state.chatwootStatus = 401;
  const rejected = await openStream();
  assert.equal(rejected.status, 401);
  rejected.req.destroy();
});

test('closing the stream removes its listener, and an agent has at most 5 streams', async () => {
  const baseline = state.calls.emitter.listenerCount('call');
  const open = [];
  for (let i = 0; i < 5; i += 1) open.push(await openStream());
  try {
    await until(() => state.calls.emitter.listenerCount('call') === baseline + 5, 'five listeners');
    const sixth = await openStream();
    assert.equal(sixth.status, 429);
    sixth.req.destroy();
  } finally {
    for (const stream of open) stream.req.destroy();
  }
  await until(() => state.calls.emitter.listenerCount('call') === baseline, 'the listeners to be removed');
  const again = await openStream();
  assert.equal(again.status, 200, 'the slots are free again');
  again.req.destroy();
});

// --- privacy --------------------------------------------------------------------------------------------------

test('nothing in the log holds a phone number or an SDP', async () => {
  await post('start', { sdp_offer: OFFER });
  await post('terminate', { call_id: CALL_ID });
  state.metaResult = { ok: false, status: 400, code: 'calling_limit', metaCode: 138037 };
  await post('terminate', { call_id: CALL_ID });
  const text = JSON.stringify(state.log);
  assert.equal(text.includes(DIGITS), false);
  assert.equal(text.includes('203.0.113.9'), false);
  assert.equal(text.includes('browser-offer'), false);
  assert.ok(state.log.length > 0);
});

test('the panel API status holds the call counters and no secret', () => {
  const status = api.status();
  assert.equal(status.calling, true);
  assert.equal(status.webhook_secret_set, true);
  assert.equal(status.calls.limits.agentPerHour, 20);
  assert.equal(JSON.stringify(status).includes('secret-'), false);
  assert.equal(JSON.stringify(status).includes('token-for-tests-123'), false);
});

// --- the account-wide stream and the config without a conversation (the call widget) -------------

function openAccountStream(query = 'account_id=1', headers = AGENT) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `${BASE}/stream?${query}`, headers }, (res) => {
      const stream = { res, req, text: '', status: res.statusCode, headers: res.headers };
      res.setEncoding('utf8');
      res.on('data', (chunk) => { stream.text += chunk; });
      resolve(stream);
    });
    req.on('error', reject);
  });
}

test('the config can be read with no conversation (the widget does not know one)', async () => {
  const answer = await get('config', 'account_id=1');
  assert.equal(answer.status, 200);
  assert.equal(answer.json.enabled, true);
  assert.deepEqual(answer.json.iceServers, [{ urls: 'stun:stun.example.org:3478' }]);
});

test('the config with no conversation is still refused for another account, and with calling off says so', async () => {
  const wrong = await get('config', 'account_id=2');
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.error, 'wrong_account');

  const off = makeApi({
    config: wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-for-tests-123', WHATSAPP_PHONE_NUMBER_ID: '123456789012345' })
  });
  useApi(off);
  assert.deepEqual((await get('config', 'account_id=1')).json, { enabled: false, calling: false });
});

test('the account stream: SSE, a hello with the live calls of the agent\'s WhatsApp inboxes, then call events', async () => {
  await incomingCall();
  const stream = await openAccountStream();
  try {
    assert.equal(stream.status, 200);
    assert.match(stream.headers['content-type'], /^text\/event-stream/);
    await until(() => stream.text.includes('event: hello'), 'the hello');
    const hello = JSON.parse(stream.text.split('\n\n').find((p) => p.startsWith('event: hello')).split('\n')[1].slice(6));
    assert.equal(hello.enabled, true);
    assert.equal(hello.calls.length, 1);
    assert.equal(hello.calls[0].call.id, CALL_ID);
    assert.equal(hello.calls[0].offer, OFFER);
    assert.equal(stream.text.includes(DIGITS), false, 'no phone number on the wire');

    await state.calls.handleWebhookEvent(endEvent(CALL_ID));
    await until(() => stream.text.includes('event: call'), 'a call event');
  } finally {
    stream.req.destroy();
  }
});

test('the account stream skips calls of inboxes the agent cannot see, and of other numbers', async () => {
  state.inboxes = [{ id: 5, channel_type: 'Channel::Whatsapp' }, { id: 9, channel_type: 'Channel::Api' }];
  const stream = await openAccountStream();
  try {
    await until(() => stream.text.includes('event: hello'), 'the hello');
    await incomingCall(); // inbox 3: not in this agent's list
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(stream.text.includes('event: call'), false);
    const hello = JSON.parse(stream.text.split('\n\n').find((p) => p.startsWith('event: hello')).split('\n')[1].slice(6));
    assert.deepEqual(hello.calls, []);
  } finally {
    stream.req.destroy();
  }
});

test('WHATSAPP_INBOX_ID narrows the account stream to the one inbox', async () => {
  state.inboxes = [{ id: 5, channel_type: 'Channel::Whatsapp' }];
  const stream = await openAccountStream();
  try {
    await until(() => stream.text.includes('event: hello'), 'the hello');
    await incomingCall(); // inbox 3 is the configured one, but this agent has only inbox 5
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(stream.text.includes('event: call'), false);
  } finally {
    stream.req.destroy();
  }
});

test('the account stream is checked: no login, a rejected session, another account, calling off', async () => {
  const noLogin = await openAccountStream('account_id=1', {});
  assert.equal(noLogin.status, 401);
  noLogin.req.destroy();

  state.inboxesStatus = 401;
  const rejected = await openAccountStream();
  assert.equal(rejected.status, 401);
  rejected.req.destroy();
  state.inboxesStatus = 200;

  const wrong = await openAccountStream('account_id=2');
  assert.equal(wrong.status, 400);
  wrong.req.destroy();

  useApi(makeApi({
    config: wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: 'token-for-tests-123', WHATSAPP_PHONE_NUMBER_ID: '123456789012345' })
  }));
  const off = await openAccountStream();
  assert.equal(off.status, 403);
  off.req.destroy();
});

test('the inbox list failing is a bad gateway, not an empty stream', async () => {
  state.inboxesStatus = 500;
  const stream = await openAccountStream();
  assert.equal(stream.status, 502);
  stream.req.destroy();
});

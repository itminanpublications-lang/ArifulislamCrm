'use strict';

// Tests for bridge/webhook-tee.js: Meta's webhooks are passed through to Chatwoot byte for
// byte, Meta gets Chatwoot's own answer, and our handling of `calls` happens afterwards and
// can never change that answer. A fake Chatwoot ("rails") and a fake Meta (hand-built
// payloads, signed with a test secret) on random local ports; nothing else is contacted.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { createWebhookTee, handles, dedupKey, MAX_BODY_BYTES } = require('../webhook-tee');
const { createCalls } = require('../calls');
const wa = require('../whatsapp');

const APP_SECRET = 'test-app-secret-value';
const NUMBER_ID = '436666719526789';
const NUMBER = '8801712345678';
const CALL_ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const SDP = 'v=0\r\no=- 1 1 IN IP4 203.0.113.9\r\ns=x\r\n';

const sign = (body, secret = APP_SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

// --- the fake Chatwoot -------------------------------------------------------------------------------

let rails;
let railsPort;
let railsSeen;
let railsAnswer;

// --- the bridge side -------------------------------------------------------------------------------

let bridge;
let bridgePort;
let tee;
let calls;
let notes;
let teeLog;

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function makeTee(configOverride = {}) {
  teeLog = [];
  notes = [];
  calls = createCalls({
    file: ':memory:',
    resolveConversation: async (waId) => (waId === NUMBER ? { accountId: 1, conversationId: 42 } : null),
    postNote: async (conversationId, text) => { notes.push({ conversationId, text }); },
    log: () => {}
  });
  tee = createWebhookTee({
    railsBase: `http://127.0.0.1:${railsPort}`,
    config: { calling: true, appSecret: APP_SECRET, phoneNumberId: NUMBER_ID, ...configOverride },
    calls,
    log: (level, fields) => teeLog.push({ level, ...fields })
  });
}

before(async () => {
  const r = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      railsSeen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(railsAnswer.status, railsAnswer.headers || { 'content-type': 'text/plain' });
      res.end(railsAnswer.body);
    });
  });
  rails = r.server;
  railsPort = r.port;

  makeTee();
  const b = await startServer((req, res) => {
    if (handles(req.url)) tee.handle(req, res);
    else { res.writeHead(404); res.end('other'); }
  });
  bridge = b.server;
  bridgePort = b.port;
});

after(async () => {
  await new Promise((resolve) => bridge.close(resolve));
  await new Promise((resolve) => rails.close(resolve));
});

beforeEach(() => {
  railsSeen = [];
  railsAnswer = { status: 200, headers: { 'content-type': 'text/plain', 'x-rails': 'yes' }, body: 'EVENT_RECEIVED' };
  makeTee();
});

function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: bridgePort, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// The tee is rebuilt per test, so the bridge side delegates to whatever `tee` is now.
const post = (body, headers = {}, path = '/webhooks/whatsapp/8801700000000') =>
  request('POST', path, body, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers });

function payload(call, extra = {}) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: '1', changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: NUMBER_ID }, contacts: [{ wa_id: NUMBER }], calls: [call], ...extra } }] }]
  });
}

const connect = (extra = {}) => ({ id: CALL_ID, to: '13175551399', from: NUMBER, event: 'connect', timestamp: '1671644824', direction: 'USER_INITIATED', session: { sdp_type: 'offer', sdp: SDP }, ...extra });

// --- the pass-through ----------------------------------------------------------------------------------

test('only POST-able webhook paths under the exact prefix are handled', () => {
  assert.equal(handles('/webhooks/whatsapp/8801700000000'), true);
  assert.equal(handles('/webhooks/whatsapp/8801700000000?x=1'), true);
  for (const no of ['/webhooks/whatsapp', '/webhooks/whatsapp/', '/webhooks/whatsappx/1', '/Webhooks/whatsapp/1', '/webhook', '/panel/', '/webhooks/telegram/1', '']) {
    assert.equal(handles(no), false, no);
  }
});

test('Chatwoot gets the exact bytes, the same path and the same signature header', async () => {
  // spaces, a newline, unicode and a stray byte sequence: any re-serialising would change these
  const body = Buffer.from('{ "entry" : [ ]  ,\n "note": "বাংলা ✓ é" }  \n');
  const signature = sign(body);
  const answer = await post(body, { 'x-hub-signature-256': signature, 'user-agent': 'facebookexternalua', 'x-forwarded-for': '203.0.113.5' }, '/webhooks/whatsapp/8801700000000?a=1&b=%20');

  assert.equal(railsSeen.length, 1);
  const seen = railsSeen[0];
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/webhooks/whatsapp/8801700000000?a=1&b=%20');
  assert.ok(seen.body.equals(body), 'the bytes are identical');
  assert.equal(seen.headers['x-hub-signature-256'], signature);
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.headers['user-agent'], 'facebookexternalua');
  assert.equal(seen.headers['x-forwarded-for'], '203.0.113.5');
  assert.equal(seen.headers['content-length'], String(body.length));
  assert.equal(answer.status, 200);
});

test('Meta gets Chatwoot\'s own status, headers and body', async () => {
  railsAnswer = { status: 202, headers: { 'content-type': 'application/json', 'x-rails': 'seen', 'set-cookie': 'a=b' }, body: '{"from":"rails"}' };
  const answer = await post('{}');
  assert.equal(answer.status, 202);
  assert.equal(answer.headers['x-rails'], 'seen');
  assert.equal(answer.headers['content-type'], 'application/json');
  assert.equal(answer.body.toString(), '{"from":"rails"}');
});

test('Chatwoot\'s error is Meta\'s error: a 500 and a 401 pass through unchanged', async () => {
  for (const status of [401, 404, 500, 503]) {
    railsAnswer = { status, headers: { 'content-type': 'text/plain' }, body: `rails said ${status}` };
    const answer = await post('{}');
    assert.equal(answer.status, status);
    assert.equal(answer.body.toString(), `rails said ${status}`);
  }
});

test('when Chatwoot cannot be reached Meta gets 502, never 200', async () => {
  const dead = createWebhookTee({ railsBase: 'http://127.0.0.1:9', config: { calling: false }, log: () => {} });
  const answer = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => dead.handle(req, res));
    server.listen(0, '127.0.0.1', () => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/webhooks/whatsapp/1' }, (res) => {
        res.resume();
        res.on('end', () => server.close(() => resolve(res.statusCode)));
      });
      req.on('error', reject);
      req.end('{}');
    });
  });
  assert.equal(answer, 502);
  assert.equal(dead.stats.forward_failed, 1);
});

test('GET (the verification handshake) is passed through untouched', async () => {
  railsAnswer = { status: 200, headers: { 'content-type': 'text/plain' }, body: '123456' };
  const answer = await request('GET', '/webhooks/whatsapp/8801700000000?hub.mode=subscribe&hub.challenge=123456&hub.verify_token=t');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.toString(), '123456');
  assert.equal(railsSeen[0].method, 'GET');
  assert.equal(railsSeen[0].url, '/webhooks/whatsapp/8801700000000?hub.mode=subscribe&hub.challenge=123456&hub.verify_token=t');
  assert.equal(railsSeen[0].body.length, 0);
  assert.equal(tee.stats.calls_payloads, 0);
});

test('a body up to 3 MB is forwarded whole; a bigger one is refused with 413 and not forwarded', async () => {
  assert.equal(MAX_BODY_BYTES, 3 * 1024 * 1024);
  const big = Buffer.alloc(MAX_BODY_BYTES - 10, 0x61);
  const ok = await post(big);
  assert.equal(ok.status, 200);
  assert.equal(railsSeen[0].body.length, big.length);

  railsSeen = [];
  const tooBig = await post(Buffer.alloc(MAX_BODY_BYTES + 10, 0x61));
  assert.equal(tooBig.status, 413);
  assert.equal(railsSeen.length, 0);
  assert.equal(tee.stats.too_large, 1);
});

// --- our own handling, afterwards ---------------------------------------------------------------------------------

test('a signed incoming call is handled AFTER Meta was answered', async () => {
  const body = Buffer.from(payload(connect()));
  const answer = await post(body, { 'x-hub-signature-256': sign(body) });
  assert.equal(answer.status, 200);
  await tee.idle();
  assert.equal(calls.get(CALL_ID).status, 'ringing');
  assert.equal(calls.get(CALL_ID).conversation_id, 42);
  assert.equal(tee.stats.calls_payloads, 1);
  assert.equal(tee.stats.events, 1);
});

test('a wrong or missing signature: Chatwoot still gets it, our calls handling ignores it', async () => {
  const body = Buffer.from(payload(connect()));
  for (const headers of [{}, { 'x-hub-signature-256': sign(body, 'another-secret') }, { 'x-hub-signature-256': 'sha256=zzz' }]) {
    const answer = await post(body, headers);
    assert.equal(answer.status, 200);
  }
  await tee.idle();
  assert.equal(railsSeen.length, 3, 'all three were passed through');
  assert.equal(calls.get(CALL_ID), null, 'and none was believed');
  assert.equal(tee.stats.bad_signature, 3);
  assert.ok(teeLog.some((line) => line.level === 'warn' && /signature did not match/.test(line.msg)));
  assert.equal(JSON.stringify(teeLog).includes(NUMBER), false, 'no number in the log');
  assert.equal(JSON.stringify(teeLog).includes(SDP.trim()), false, 'no SDP in the log');
});

test('the same webhook sent twice is handled once (call id + event + time)', async () => {
  const body = Buffer.from(payload(connect()));
  await post(body, { 'x-hub-signature-256': sign(body) });
  await post(body, { 'x-hub-signature-256': sign(body) });
  await tee.idle();
  assert.equal(railsSeen.length, 2, 'both go to Chatwoot');
  assert.equal(tee.stats.events, 1);
  assert.equal(tee.stats.duplicates, 1);
  assert.equal(calls.active().length, 1);
});

test('dedupKey tells connect, terminate and statuses of one call apart', () => {
  const keys = new Set([
    dedupKey({ kind: 'call', id: CALL_ID, event: 'connect', timestamp: '1' }),
    dedupKey({ kind: 'call', id: CALL_ID, event: 'terminate', timestamp: '1' }),
    dedupKey({ kind: 'status', id: CALL_ID, status: 'RINGING', timestamp: '1' }),
    dedupKey({ kind: 'status', id: CALL_ID, status: 'ACCEPTED', timestamp: '1' }),
    dedupKey({ kind: 'call', id: CALL_ID, event: 'connect', timestamp: '2' })
  ]);
  assert.equal(keys.size, 5);
});

test('a whole call through the webhooks: connect, terminate with a duration, one note', async () => {
  const connectBody = Buffer.from(payload(connect()));
  await post(connectBody, { 'x-hub-signature-256': sign(connectBody) });
  const endBody = Buffer.from(payload({
    id: CALL_ID, to: '13175551399', from: NUMBER, event: 'terminate', direction: 'USER_INITIATED', timestamp: '1671644999',
    status: 'COMPLETED', start_time: '1671644830', end_time: '1671644950', duration: 120
  }));
  await post(endBody, { 'x-hub-signature-256': sign(endBody) });
  await tee.idle();
  assert.equal(calls.get(CALL_ID).status, 'ended');
  assert.equal(calls.get(CALL_ID).duration, 120);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /Duration: 2m 0s/);
});

test('call status webhooks are handled too', async () => {
  calls.startOutgoing({ callId: CALL_ID, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' });
  const body = Buffer.from(JSON.stringify({
    entry: [{ changes: [{ field: 'calls', value: { metadata: { phone_number_id: NUMBER_ID }, statuses: [{ id: CALL_ID, type: 'call', status: 'RINGING', timestamp: '5', recipient_id: NUMBER }] } }] }]
  }));
  await post(body, { 'x-hub-signature-256': sign(body) });
  await tee.idle();
  assert.equal(calls.get(CALL_ID).status, 'ringing');
});

test('events for another phone number id of the same app are not ours', async () => {
  const body = Buffer.from(JSON.stringify({
    entry: [{ changes: [{ field: 'calls', value: { metadata: { phone_number_id: '999' }, contacts: [{ wa_id: NUMBER }], calls: [connect()] } }] }]
  }));
  await post(body, { 'x-hub-signature-256': sign(body) });
  await tee.idle();
  assert.equal(calls.get(CALL_ID), null);
});

test('ordinary message webhooks (no calls) are passed through and not touched', async () => {
  const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [{ id: 'wamid.1', text: { body: 'hello' } }] } }] }] }));
  const answer = await post(body, { 'x-hub-signature-256': sign(body) });
  await tee.idle();
  assert.equal(answer.status, 200);
  assert.equal(railsSeen.length, 1);
  assert.equal(tee.stats.calls_payloads, 0);
  assert.equal(calls.active().length, 0);
});

test('a body that is not JSON, even with a valid signature, is passed through and does not crash anything', async () => {
  const body = Buffer.from('this is not json {{{');
  const answer = await post(body, { 'x-hub-signature-256': sign(body) });
  await tee.idle();
  assert.equal(answer.status, 200);
  assert.equal(railsSeen[0].body.toString(), 'this is not json {{{');
  assert.equal(tee.stats.errors, 0);
});

// --- our bugs never reach Meta ------------------------------------------------------------------------------------

test('a crash inside our handling does not change Meta\'s answer, and the next webhook still works', async () => {
  let explode = true;
  const original = calls.handleWebhookEvent;
  calls.handleWebhookEvent = async (ev) => {
    if (explode) throw new Error('boom in our code');
    return original(ev);
  };
  const body = Buffer.from(payload(connect()));
  const answer = await post(body, { 'x-hub-signature-256': sign(body) });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.toString(), 'EVENT_RECEIVED');
  await tee.idle();
  assert.equal(tee.stats.errors, 1);
  assert.equal(tee.stats.last_error, 'boom in our code');
  assert.ok(teeLog.some((line) => line.level === 'error' && /handling failed/.test(line.msg)));

  explode = false;
  const again = await post(body, { 'x-hub-signature-256': sign(body) });
  assert.equal(again.status, 200);
  await tee.idle();
  assert.equal(calls.get(CALL_ID).status, 'ringing', 'the event that crashed is handled when Meta sends it again');
});

test('a store that throws on every call still leaves Meta\'s answer alone', async () => {
  calls.seen = () => { throw new Error('database is locked'); };
  const body = Buffer.from(payload(connect()));
  const answer = await post(body, { 'x-hub-signature-256': sign(body) });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.toString(), 'EVENT_RECEIVED');
  await tee.idle();
  assert.equal(tee.stats.errors, 1);
});

test('a log function that throws is not Meta\'s problem either', async () => {
  const noisy = createWebhookTee({
    railsBase: `http://127.0.0.1:${railsPort}`, config: { calling: true, appSecret: APP_SECRET, phoneNumberId: NUMBER_ID }, calls,
    log: () => { throw new Error('log failed'); }
  });
  const server = http.createServer((req, res) => noisy.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const body = Buffer.from(payload(connect({ id: 'wacid.OTHERCALLID12345' })));
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/webhooks/whatsapp/1', headers: { 'x-hub-signature-256': sign(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(status, 200);
    await noisy.idle();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- the switch -----------------------------------------------------------------------------------------------------------

test('with calling off (flag false or no app secret) the route only forwards', async () => {
  for (const off of [{ calling: false }, { calling: true, appSecret: '' }]) {
    makeTee(off.appSecret === '' ? { calling: false, appSecret: '' } : off);
    const body = Buffer.from(payload(connect()));
    const answer = await post(body, { 'x-hub-signature-256': sign(body) });
    assert.equal(answer.status, 200);
    await tee.idle();
    assert.equal(calls.get(CALL_ID), null);
    assert.equal(tee.stats.calls_payloads, 0);
    assert.equal(tee.stats.bad_signature, 0);
  }
});

test('with no call store at all it is a plain pass-through', async () => {
  const plain = createWebhookTee({ railsBase: `http://127.0.0.1:${railsPort}`, config: { calling: false }, log: () => {} });
  const server = http.createServer((req, res) => plain.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/webhooks/whatsapp/1' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 200);
    assert.equal(plain.stats.forwarded, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the signature check the tee uses is the same one the tests sign with', () => {
  const body = Buffer.from('x');
  assert.equal(wa.verifySignature(body, sign(body), APP_SECRET), true);
});

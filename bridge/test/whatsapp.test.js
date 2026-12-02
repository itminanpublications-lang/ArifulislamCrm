'use strict';

// Tests for bridge/whatsapp.js (Meta WhatsApp Cloud API, call permission,
// Phase 1). The request bodies are checked against the JSON in Meta's
// user-call-permissions page; the client runs against a fake fetch, so nothing
// reaches the network.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const wa = require('../whatsapp');

const TOKEN = 'SECRET-WHATSAPP-TOKEN-123456';
const NUMBER_ID = '1234567890';
const DIGITS = '8801712345678';

// --- settings ------------------------------------------------------------------------

test('everything is off by default', () => {
  const config = wa.configFromEnv({});
  assert.equal(config.flag, false);
  assert.equal(config.enabled, false);
  assert.deepEqual(config.problems, []);
  assert.equal(config.inboxId, null);
  assert.equal(config.template, '');
  assert.equal(config.templateLanguage, 'en');
  assert.equal(config.apiVersion, 'v27.0');
  assert.equal(config.text, wa.DEFAULT_TEXT);
});

test('a token and a number id do nothing while the flag is false', () => {
  const config = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'false', WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID });
  assert.equal(config.enabled, false);
  assert.equal(config.flag, false);
  for (const value of ['', 'no', '0', 'yes', '1']) {
    assert.equal(wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: value, WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID }).enabled, false, value);
  }
});

test('the flag alone is not enough: the token and a numeric phone number id are needed', () => {
  const none = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true' });
  assert.equal(none.flag, true);
  assert.equal(none.enabled, false);
  assert.deepEqual(none.problems, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']);

  const noToken = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID });
  assert.deepEqual(noToken.problems, ['WHATSAPP_ACCESS_TOKEN']);

  for (const bad of ['abc', '12', '123/../x', '12 34', 'CHANGE_ME']) {
    const config = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: bad });
    assert.equal(config.enabled, false, bad);
    assert.deepEqual(config.problems, ['WHATSAPP_PHONE_NUMBER_ID'], bad);
  }
});

test('with the flag, the token and a number id the feature is on', () => {
  for (const flag of ['true', 'TRUE', 'True', ' true ']) {
    const config = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: flag, WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID });
    assert.equal(config.enabled, true, flag);
    assert.deepEqual(config.problems, []);
    assert.equal(config.phoneNumberId, NUMBER_ID);
  }
});

test('the inbox id, template, language, text and API version are read carefully', () => {
  const config = wa.configFromEnv({
    WHATSAPP_INBOX_ID: '3',
    WHATSAPP_CALL_PERMISSION_TEMPLATE: ' cpr_template ',
    WHATSAPP_CALL_PERMISSION_TEMPLATE_LANG: 'bn',
    WHATSAPP_CALL_PERMISSION_TEXT: '  Please   allow\n a call  ',
    META_API_VERSION: 'v28.0'
  });
  assert.equal(config.inboxId, 3);
  assert.equal(config.template, 'cpr_template');
  assert.equal(config.templateLanguage, 'bn');
  assert.equal(config.text, 'Please allow a call');
  assert.equal(config.apiVersion, 'v28.0');

  for (const bad of ['x', '0', '-1', '3.5', '']) {
    assert.equal(wa.configFromEnv({ WHATSAPP_INBOX_ID: bad }).inboxId, null, bad);
  }
  assert.equal(wa.configFromEnv({ META_API_VERSION: 'latest' }).apiVersion, 'v27.0');
  assert.equal(wa.configFromEnv({ WHATSAPP_CALL_PERMISSION_TEXT: 'x'.repeat(5000) }).text.length, 1024);
});

test('publicStatus never holds the token', () => {
  const config = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID, WHATSAPP_INBOX_ID: '3' });
  const status = wa.publicStatus(config);
  assert.equal(JSON.stringify(status).includes(TOKEN), false);
  assert.equal(JSON.stringify(status).includes(NUMBER_ID), false);
  assert.deepEqual(status, { flag: true, enabled: true, missing: [], inbox_restricted: true, template_configured: false, calling: false, webhook_secret_set: false });
});

// --- the number --------------------------------------------------------------------------

test('toWaId turns an E.164 number into digits and refuses anything else', () => {
  for (const [input, expected] of [
    ['+8801712345678', DIGITS], ['8801712345678', DIGITS], ['+880 1712-345678', DIGITS], ['+880 (1712) 345.678', DIGITS],
    ['+14155550123', '14155550123']
  ]) {
    assert.equal(wa.toWaId(input), expected, input);
  }
  for (const bad of ['', '  ', null, undefined, 'abc', '+12', '01712345678', '+0123456789', '+8801712345678x', '123456789012345678', {}]) {
    assert.equal(wa.toWaId(bad), null, String(bad));
  }
});

// --- request bodies (Meta's documented JSON) ----------------------------------------------

test('the free-form request is exactly the documented body', () => {
  assert.deepEqual(wa.buildPermissionRequest({ to: DIGITS, text: 'May we call you?' }), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: DIGITS,
    type: 'interactive',
    interactive: {
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
      body: { text: 'May we call you?' }
    }
  });
});

test('the free-form request has no header and no footer, which Meta does not allow', () => {
  const body = wa.buildPermissionRequest({ to: DIGITS, text: 'x' });
  assert.deepEqual(Object.keys(body.interactive).sort(), ['action', 'body', 'type']);
});

test('an empty or huge context text is replaced or cut', () => {
  assert.equal(wa.buildPermissionRequest({ to: DIGITS, text: '   ' }).interactive.body.text, wa.DEFAULT_TEXT);
  assert.equal(wa.buildPermissionRequest({ to: DIGITS, text: undefined }).interactive.body.text, wa.DEFAULT_TEXT);
  assert.equal(wa.buildPermissionRequest({ to: DIGITS, text: 'y'.repeat(4000) }).interactive.body.text.length, 1024);
});

test('the template request names the template, its language and the one body variable', () => {
  assert.deepEqual(wa.buildTemplateRequest({ to: DIGITS, template: 'cpr_template', language: 'bn', text: 'May we call you?' }), {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: DIGITS,
    type: 'template',
    template: {
      name: 'cpr_template',
      language: { code: 'bn' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'May we call you?' }] }]
    }
  });
});

// --- reading Meta's answer ------------------------------------------------------------------

const TEMPORARY = {
  messaging_product: 'whatsapp',
  permission: { status: 'temporary', expiration_time: 1745343479 },
  actions: [
    {
      action_name: 'send_call_permission_request',
      can_perform_action: true,
      limits: [
        { time_period: 'PT24H', max_allowed: 1, current_usage: 0 },
        { time_period: 'P7D', max_allowed: 2, current_usage: 1 }
      ]
    },
    { action_name: 'start_call', can_perform_action: true, limits: [{ time_period: 'PT24H', max_allowed: 100, current_usage: 2 }] }
  ]
};

test('a temporary permission is read, with its expiry and Meta\'s own answer about asking again', () => {
  assert.deepEqual(wa.parsePermission(TEMPORARY), {
    status: 'temporary',
    expiresAt: 1745343479,
    canRequest: true,
    canCall: true,
    limits: [
      { period: 'PT24H', max: 1, used: 0, expiresAt: null },
      { period: 'P7D', max: 2, used: 1, expiresAt: null }
    ]
  });
});

test('the expiry is read from "expiration" too, because the doc uses both names', () => {
  const parsed = wa.parsePermission({ permission: { status: 'temporary', expiration: '1745343479' } });
  assert.equal(parsed.expiresAt, 1745343479);
});

test('no permission, a permanent one, and a limit that has been reached', () => {
  assert.equal(wa.parsePermission({ permission: { status: 'no_permission' } }).status, 'no_permission');

  const permanent = wa.parsePermission({ permission: { status: 'permanent' } });
  assert.equal(permanent.status, 'permanent');
  assert.equal(permanent.expiresAt, null);

  const reached = wa.parsePermission({
    permission: { status: 'no_permission' },
    actions: [{
      action_name: 'send_call_permission_request',
      can_perform_action: false,
      limits: [{ time_period: 'PT24H', max_allowed: 1, current_usage: 1, limit_expiration_time: 1700086400 }]
    }]
  });
  assert.equal(reached.canRequest, false);
  assert.equal(reached.limits[0].expiresAt, 1700086400);
});

test('anything unexpected reads as "unknown" with nothing guessed', () => {
  for (const raw of [null, undefined, 'text', 42, [], {}, { permission: 'temporary' }, { permission: { status: 'weird' } }]) {
    const parsed = wa.parsePermission(raw);
    assert.equal(parsed.status, 'unknown', JSON.stringify(raw));
    assert.equal(parsed.expiresAt, null);
    assert.equal(parsed.canRequest, null);
    assert.equal(parsed.canCall, null);
    assert.deepEqual(parsed.limits, []);
  }
  assert.equal(wa.parsePermission({ actions: [{ action_name: 'send_call_permission_request', can_perform_action: 'yes' }] }).canRequest, null);
  assert.equal(wa.parsePermission({ permission: { status: 'temporary', expiration_time: -5 } }).expiresAt, null);
});

// --- Meta errors -----------------------------------------------------------------------------

test('Meta error codes become short codes', () => {
  const table = [
    [138009, 'limit'], [138017, 'already_permanent'], [138001, 'uncallable'], [131026, 'old_app'],
    [131030, 'not_allowed_recipient'], [138000, 'calling_not_enabled'], [138015, 'messaging_limit'],
    [138013, 'not_available'], [138014, 'quality'], [613, 'rate_limited'], [131047, 'window_closed'],
    [100, 'invalid_parameter'], [190, 'auth']
  ];
  for (const [metaCode, code] of table) {
    assert.deepEqual(wa.mapMetaError({ status: 400, body: { error: { code: metaCode, message: 'x' } } }), { code, metaCode }, String(metaCode));
  }
});

test('an unknown error is "meta_error"; credentials and rate limits are told by status', () => {
  assert.deepEqual(wa.mapMetaError({ status: 500, body: { error: { code: 99999 } } }), { code: 'meta_error', metaCode: 99999 });
  assert.deepEqual(wa.mapMetaError({ status: 401, body: null }), { code: 'auth', metaCode: null });
  assert.deepEqual(wa.mapMetaError({ status: 403, body: {} }), { code: 'auth', metaCode: null });
  assert.deepEqual(wa.mapMetaError({ status: 429, body: 'slow down' }), { code: 'rate_limited', metaCode: null });
  assert.deepEqual(wa.mapMetaError({ status: 502, body: '<html>' }), { code: 'meta_error', metaCode: null });
  assert.deepEqual(wa.mapMetaError(undefined), { code: 'meta_error', metaCode: null });
});

// --- the client --------------------------------------------------------------------------------

function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method, headers: { ...options.headers }, body: options.body === undefined ? null : JSON.parse(options.body) });
    const result = respond(calls[calls.length - 1]);
    if (result instanceof Error) throw result;
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => result.body };
  };
  return { fetchImpl, calls };
}

const client = (fetchImpl) => wa.createClient({ token: TOKEN, phoneNumberId: NUMBER_ID, apiVersion: 'v27.0', fetchImpl });

test('reading the permission is a GET on call_permissions, with the token in a header only', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: JSON.stringify(TEMPORARY) }));
  const result = await client(fetchImpl).getPermission(DIGITS);

  assert.equal(result.ok, true);
  assert.equal(result.permission.status, 'temporary');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, `https://graph.facebook.com/v27.0/${NUMBER_ID}/call_permissions?user_wa_id=${DIGITS}`);
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].url.includes(TOKEN), false, 'the token must not be in the URL');
  assert.equal(calls[0].body, null);
});

test('a free-form request is a POST on messages with the documented body', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.ABC' }] }) }));
  const result = await client(fetchImpl).sendPermissionRequest({ to: DIGITS, text: 'May we call you?' });

  assert.deepEqual(result, { ok: true, mode: 'free_form', messageId: 'wamid.ABC' });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `https://graph.facebook.com/v27.0/${NUMBER_ID}/messages`);
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(calls[0].body, wa.buildPermissionRequest({ to: DIGITS, text: 'May we call you?' }));
});

test('a template request is a POST on messages with the template body', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: JSON.stringify({ messages: [{ id: 'wamid.T' }] }) }));
  const result = await client(fetchImpl).sendTemplatePermissionRequest({ to: DIGITS, template: 'cpr_template', language: 'en', text: 'Hello' });

  assert.deepEqual(result, { ok: true, mode: 'template', messageId: 'wamid.T' });
  assert.deepEqual(calls[0].body, wa.buildTemplateRequest({ to: DIGITS, template: 'cpr_template', language: 'en', text: 'Hello' }));
});

test('a Meta refusal comes back as a code and a status, never as Meta\'s text or the token', async () => {
  const { fetchImpl } = fakeFetch(() => ({
    status: 400,
    body: JSON.stringify({ error: { code: 138009, message: `Limit hit for ${DIGITS} using ${TOKEN}`, type: 'OAuthException' } })
  }));
  const result = await client(fetchImpl).sendPermissionRequest({ to: DIGITS, text: 'x' });

  assert.deepEqual(result, { ok: false, status: 400, code: 'limit', metaCode: 138009 });
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes(DIGITS), false);
});

test('a failing network, a timeout and a page that is not JSON are all handled', async () => {
  const down = fakeFetch(() => new Error('connect ECONNREFUSED'));
  assert.deepEqual(await client(down.fetchImpl).getPermission(DIGITS), { ok: false, status: 0, code: 'network', metaCode: null });

  const html = fakeFetch(() => ({ status: 502, body: '<html>Bad gateway</html>' }));
  assert.deepEqual(await client(html.fetchImpl).sendPermissionRequest({ to: DIGITS, text: 'x' }), { ok: false, status: 502, code: 'meta_error', metaCode: null });

  const empty = fakeFetch(() => ({ status: 200, body: '' }));
  const ok = await client(empty.fetchImpl).sendPermissionRequest({ to: DIGITS, text: 'x' });
  assert.equal(ok.ok, true);
  assert.equal(ok.messageId, null);
});

test('a number that is not valid never reaches Meta', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: '{}' }));
  const api = client(fetchImpl);
  for (const bad of ['', 'abc', '01712345678', null, '+12']) {
    assert.equal((await api.getPermission(bad)).code, 'no_phone');
    assert.equal((await api.sendPermissionRequest({ to: bad, text: 'x' })).code, 'no_phone');
    assert.equal((await api.sendTemplatePermissionRequest({ to: bad, template: 't', language: 'en', text: 'x' })).code, 'no_phone');
  }
  assert.equal(calls.length, 0);
});

test('the API version in the URL is the one given', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: '{}' }));
  await wa.createClient({ token: TOKEN, phoneNumberId: NUMBER_ID, apiVersion: 'v28.0', fetchImpl }).getPermission(DIGITS);
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v28\.0\//);
});

// --- Phase 2: calling ----------------------------------------------------------------------------

const crypto = require('node:crypto');

const CALL_ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

test('calling is on only with the flag, the token, the number id AND the app secret', () => {
  const base = { WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID };
  assert.equal(wa.configFromEnv(base).calling, false, 'no app secret');
  assert.equal(wa.configFromEnv({ ...base, WHATSAPP_APP_SECRET: 'app-secret-value' }).calling, true);
  assert.equal(wa.configFromEnv({ ...base, WHATSAPP_CALLS_ENABLED: 'false', WHATSAPP_APP_SECRET: 'x' }).calling, false, 'flag off');
  assert.equal(wa.configFromEnv({ ...base, WHATSAPP_PHONE_NUMBER_ID: 'bad', WHATSAPP_APP_SECRET: 'x' }).calling, false);
  assert.equal(wa.configFromEnv({ WHATSAPP_APP_SECRET: 'x' }).calling, false);
});

test('the app secret is never in the public status', () => {
  const config = wa.configFromEnv({ WHATSAPP_CALLS_ENABLED: 'true', WHATSAPP_ACCESS_TOKEN: TOKEN, WHATSAPP_PHONE_NUMBER_ID: NUMBER_ID, WHATSAPP_APP_SECRET: 'super-secret-app-value' });
  const status = wa.publicStatus(config);
  assert.equal(status.calling, true);
  assert.equal(status.webhook_secret_set, true);
  assert.equal(JSON.stringify(status).includes('super-secret-app-value'), false);
});

test('CALL_RING_SECONDS is a whole number kept between 10 and 120, 45 when unset or odd', () => {
  assert.equal(wa.configFromEnv({}).ringSeconds, 45);
  assert.equal(wa.configFromEnv({ CALL_RING_SECONDS: '30' }).ringSeconds, 30);
  assert.equal(wa.configFromEnv({ CALL_RING_SECONDS: '2' }).ringSeconds, 10);
  assert.equal(wa.configFromEnv({ CALL_RING_SECONDS: '9999' }).ringSeconds, 120);
  assert.equal(wa.configFromEnv({ CALL_RING_SECONDS: 'abc' }).ringSeconds, 45);
  assert.equal(wa.configFromEnv({ CALL_RING_SECONDS: '12.5' }).ringSeconds, 45);
});

test('the ICE servers are optional JSON, cleaned, and never throw', () => {
  assert.deepEqual(wa.parseIceServers(undefined), []);
  assert.deepEqual(wa.parseIceServers(''), []);
  assert.deepEqual(wa.parseIceServers('not json'), []);
  assert.deepEqual(wa.parseIceServers('{"urls":"stun:a.example"}'), [], 'must be a list');
  assert.deepEqual(wa.parseIceServers('[{"urls":"stun:stun.example.org:3478"}]'), [{ urls: 'stun:stun.example.org:3478' }]);
  assert.deepEqual(
    wa.parseIceServers('[{"urls":["turn:t.example:3478","javascript:alert(1)"],"username":"u","credential":"c"},{"urls":"http://evil"},null,"x"]'),
    [{ urls: 'turn:t.example:3478', username: 'u', credential: 'c' }]
  );
});

test('the call actions are the documented bodies', () => {
  assert.deepEqual(wa.buildCallAction('connect', { to: DIGITS, sdp: SDP, sdpType: 'offer', callbackData: 'conv:5' }), {
    messaging_product: 'whatsapp', action: 'connect', to: DIGITS, session: { sdp_type: 'offer', sdp: SDP }, biz_opaque_callback_data: 'conv:5'
  });
  assert.deepEqual(wa.buildCallAction('pre_accept', { callId: CALL_ID, sdp: SDP, sdpType: 'answer' }), {
    messaging_product: 'whatsapp', action: 'pre_accept', call_id: CALL_ID, session: { sdp_type: 'answer', sdp: SDP }
  });
  assert.deepEqual(wa.buildCallAction('accept', { callId: CALL_ID, sdp: SDP, sdpType: 'answer' }).action, 'accept');
  assert.deepEqual(wa.buildCallAction('reject', { callId: CALL_ID }), { messaging_product: 'whatsapp', action: 'reject', call_id: CALL_ID });
  assert.deepEqual(wa.buildCallAction('terminate', { callId: CALL_ID }), { messaging_product: 'whatsapp', action: 'terminate', call_id: CALL_ID });
  assert.equal(wa.buildCallAction('connect', { to: DIGITS, sdp: SDP, sdpType: 'offer', callbackData: 'x'.repeat(900) }).biz_opaque_callback_data.length, 512);
});

test('only well-formed call ids are accepted', () => {
  assert.equal(wa.isCallId(CALL_ID), true);
  assert.equal(wa.isCallId('wacid.HBgLMTIxODU1NTI4MjgVAgARGCAyODRQIAFRoA'), true);
  for (const bad of ['', 'abc', 'wacid.', 'wacid.a b', '../x', null, undefined, 5, 'wacid.' + 'x'.repeat(300)]) assert.equal(wa.isCallId(bad), false, String(bad));
});

function callsClient(respond) {
  const fake = fakeFetch(respond);
  return { ...fake, api: client(fake.fetchImpl) };
}

test('startCall posts connect to /calls and returns the call id from Meta\'s answer', async () => {
  const { api, calls } = callsClient(() => ({ status: 200, body: JSON.stringify({ messaging_product: 'whatsapp', calls: [{ id: CALL_ID }] }) }));
  const result = await api.startCall({ to: DIGITS, sdpOffer: SDP, callbackData: 'conv:1' });
  assert.deepEqual(result, { ok: true, callId: CALL_ID });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, `https://graph.facebook.com/v27.0/${NUMBER_ID}/calls`);
  assert.equal(calls[0].body.action, 'connect');
  assert.equal(calls[0].body.to, DIGITS);
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].url.includes(TOKEN), false);
});

test('pre_accept, accept, reject and terminate each post their action', async () => {
  const { api, calls } = callsClient(() => ({ status: 200, body: JSON.stringify({ messaging_product: 'whatsapp', success: true }) }));
  assert.deepEqual(await api.preAcceptCall({ callId: CALL_ID, sdpAnswer: SDP }), { ok: true });
  assert.deepEqual(await api.acceptCall({ callId: CALL_ID, sdpAnswer: SDP }), { ok: true });
  assert.deepEqual(await api.rejectCall({ callId: CALL_ID }), { ok: true });
  assert.deepEqual(await api.terminateCall({ callId: CALL_ID }), { ok: true });
  assert.deepEqual(calls.map((c) => c.body.action), ['pre_accept', 'accept', 'reject', 'terminate']);
  assert.ok(calls.every((c) => c.body.call_id === CALL_ID));
  assert.ok(calls.every((c) => c.url.endsWith(`/${NUMBER_ID}/calls`)));
});

test('a bad number or call id never reaches Meta', async () => {
  const { api, calls } = callsClient(() => ({ status: 200, body: '{}' }));
  assert.equal((await api.startCall({ to: 'abc', sdpOffer: SDP })).code, 'no_phone');
  assert.equal((await api.acceptCall({ callId: '../x', sdpAnswer: SDP })).code, 'bad_request');
  assert.equal((await api.terminateCall({ callId: undefined })).code, 'bad_request');
  assert.equal(calls.length, 0);
});

test('a start whose answer has no call id is an error, not a success', async () => {
  const { api } = callsClient(() => ({ status: 200, body: '{"messaging_product":"whatsapp"}' }));
  assert.equal((await api.startCall({ to: DIGITS, sdpOffer: SDP })).ok, false);
});

test('Meta\'s calling errors become short codes, without Meta\'s text', async () => {
  for (const [metaCode, code] of [[138006, 'no_call_permission'], [138037, 'calling_limit'], [138001, 'uncallable']]) {
    const { api } = callsClient(() => ({ status: 400, body: JSON.stringify({ error: { code: metaCode, message: `bad ${DIGITS}` } }) }));
    const result = await api.startCall({ to: DIGITS, sdpOffer: SDP });
    assert.deepEqual(result, { ok: false, status: 400, code, metaCode });
  }
});

// --- the signature -----------------------------------------------------------------------------------

const sign = (body, secret) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

test('verifySignature accepts the HMAC of the exact bytes and refuses everything else', () => {
  const body = Buffer.from('{"entry":[{"id":"1"}]}   \n', 'utf8');
  const secret = 'the-app-secret';
  assert.equal(wa.verifySignature(body, sign(body, secret), secret), true);
  assert.equal(wa.verifySignature(body, sign(body, secret).toUpperCase().replace('SHA256=', 'sha256='), secret), true, 'hex case does not matter');
  assert.equal(wa.verifySignature(body, sign(body, 'another-secret'), secret), false);
  assert.equal(wa.verifySignature(Buffer.from(`${body}x`), sign(body, secret), secret), false, 'one byte more');
  assert.equal(wa.verifySignature(Buffer.from(body.toString().trim()), sign(body, secret), secret), false, 'whitespace counts: the bytes must be exact');
  for (const bad of [undefined, null, '', 'sha256=', 'sha256=abc', `sha1=${'0'.repeat(40)}`, sign(body, secret).slice(7), `sha256=${'z'.repeat(64)}`, 42]) {
    assert.equal(wa.verifySignature(body, bad, secret), false, String(bad));
  }
  assert.equal(wa.verifySignature(body, sign(body, ''), ''), false, 'no secret, no trust');
  assert.equal(wa.verifySignature(body, sign(body, secret), undefined), false);
});

// --- reading `calls` webhooks ------------------------------------------------------------------------------

function callsPayload(call, extra = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: '366634483210360',
      changes: [{
        field: 'calls',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: NUMBER_ID, display_phone_number: '13175551399' },
          contacts: [{ profile: { name: 'Rahim' }, wa_id: DIGITS }],
          calls: [call],
          ...extra
        }
      }]
    }]
  };
}

test('an incoming connect carries the SDP offer, the caller and the direction', () => {
  const events = wa.extractCallEvents(callsPayload({
    id: CALL_ID, to: '13175551399', from: DIGITS, event: 'connect', timestamp: '1671644824', direction: 'USER_INITIATED',
    session: { sdp_type: 'offer', sdp: SDP }
  }));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    kind: 'call', id: CALL_ID, event: 'connect', direction: 'USER_INITIATED', waId: DIGITS, phoneNumberId: NUMBER_ID,
    sdpType: 'offer', sdp: SDP, status: null, startTime: null, endTime: null, duration: null, errors: [], timestamp: '1671644824'
  });
});

test('a connect for a call we started carries the SDP answer, and the customer is the callee', () => {
  const [event] = wa.extractCallEvents(callsPayload({
    id: CALL_ID, to: DIGITS, from: '13175551399', event: 'connect', timestamp: '1749196895', direction: 'BUSINESS_INITIATED',
    session: { sdp_type: 'answer', sdp: SDP }
  }));
  assert.equal(event.direction, 'BUSINESS_INITIATED');
  assert.equal(event.waId, DIGITS);
  assert.equal(event.sdpType, 'answer');
});

test('a terminate carries status, times, duration and errors', () => {
  const [event] = wa.extractCallEvents(callsPayload({
    id: CALL_ID, to: '13175551399', from: DIGITS, event: 'terminate', direction: 'USER_INITIATED', timestamp: '1749197480',
    status: 'COMPLETED', start_time: '1671644824', end_time: '1671644944', duration: 120
  }, { errors: [{ code: 131000, message: 'Something failed', href: 'x', error_data: { details: 'd' } }] }));
  assert.equal(event.event, 'terminate');
  assert.equal(event.status, 'completed');
  assert.equal(event.startTime, 1671644824000);
  assert.equal(event.endTime, 1671644944000);
  assert.equal(event.duration, 120);
  assert.deepEqual(event.errors, [{ code: 131000, message: 'Something failed' }]);
});

test('the terminate status may be a string or a list, and FAILED wins', () => {
  const statusOf = (status) => wa.extractCallEvents(callsPayload({ id: CALL_ID, from: DIGITS, event: 'terminate', direction: 'USER_INITIATED', timestamp: '1', status }))[0].status;
  assert.equal(statusOf('COMPLETED'), 'completed');
  assert.equal(statusOf('FAILED'), 'failed');
  assert.equal(statusOf(['Failed', 'Completed']), 'failed');
  assert.equal(statusOf(['Completed']), 'completed');
  assert.equal(statusOf(undefined), 'completed');
});

test('call status webhooks (RINGING, ACCEPTED, REJECTED) are read from statuses[]', () => {
  const payload = {
    entry: [{ changes: [{ field: 'calls', value: {
      metadata: { phone_number_id: NUMBER_ID },
      statuses: [
        { id: CALL_ID, type: 'call', status: 'RINGING', timestamp: '1', recipient_id: DIGITS },
        { id: CALL_ID, type: 'call', status: 'accepted', timestamp: '2', recipient_id: DIGITS },
        { id: CALL_ID, type: 'call', status: 'REJECTED', timestamp: '3', recipient_id: DIGITS },
        { id: CALL_ID, type: 'call', status: 'SOMETHING', timestamp: '4' },
        { id: 'wamid.x', type: 'message', status: 'delivered' }
      ]
    } }] }]
  };
  const events = wa.extractCallEvents(payload);
  assert.deepEqual(events.map((e) => [e.kind, e.status, e.waId]), [['status', 'RINGING', DIGITS], ['status', 'ACCEPTED', DIGITS], ['status', 'REJECTED', DIGITS]]);
});

test('anything that is not a calls webhook is skipped, and nothing throws', () => {
  const junk = [
    null, undefined, 'text', 5, [], {}, { entry: 'x' }, { entry: [null] }, { entry: [{ changes: 'x' }] },
    { entry: [{ changes: [{ field: 'messages', value: { calls: [{ id: CALL_ID, event: 'connect' }] } }] }] },
    { entry: [{ changes: [{ field: 'calls', value: { calls: [{ event: 'connect' }, null, 'x'] } }] }] },
    { entry: [{ changes: [{ field: 'calls', value: null }] }] }
  ];
  for (const payload of junk) assert.deepEqual(wa.extractCallEvents(payload), [], JSON.stringify(payload));
});

test('the customer number is read from the contact when the call has none', () => {
  const [event] = wa.extractCallEvents(callsPayload({ id: CALL_ID, event: 'connect', direction: 'USER_INITIATED', timestamp: '1' }));
  assert.equal(event.waId, DIGITS);
  const none = wa.extractCallEvents({ entry: [{ changes: [{ field: 'calls', value: { calls: [{ id: CALL_ID, event: 'connect', direction: 'USER_INITIATED', timestamp: '1' }] } }] }] });
  assert.equal(none[0].waId, null, 'a username-only user has no number; nothing is guessed');
});

'use strict';

// Tests for the Meta settings page: bridge/settings.js (stored settings and the last events) and
// bridge/panel-settings.js (the administrator-only API), behind the real panel-api router, with a
// fake Chatwoot (who is an administrator) and a fake Meta. Nothing leaves this machine.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const realCapi = require('../capi');
const { createSettings, setShared, getShared } = require('../settings');
const { createPanelApi } = require('../panel-api');
const panelStatic = require('../panel');
const L = require('../panel/logic');

const SECRET_TOKEN = 'EAAG-super-secret-meta-token-0123456789';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-settings-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

// --- fakes -------------------------------------------------------------------------------------------------------

// Chatwoot's /api/v1/profile: which role this session has in which account.
const PROFILES = {
  'admin@example.test': { status: 200, body: { accounts: [{ id: 1, role: 'administrator' }] } },
  'agent@example.test': { status: 200, body: { accounts: [{ id: 1, role: 'agent' }] } },
  'otheradmin@example.test': { status: 200, body: { accounts: [{ id: 2, role: 'administrator' }] } },
  'stale@example.test': { status: 401, body: null },
  'down@example.test': { status: 0, body: null }
};
const profileCalls = [];
const fakeChatwoot = {
  ACCOUNT_ID: 1,
  getProfileAsAgent: async (session) => {
    profileCalls.push(session.uid);
    return PROFILES[session.uid] || { status: 401, body: null };
  }
};

// A fake Meta: records every send, answers like Graph does.
const metaCalls = [];
let metaAnswer = null;
const fakeMeta = async (datasetId, body) => {
  metaCalls.push({ datasetId, body: JSON.parse(JSON.stringify(body)) });
  return metaAnswer ? metaAnswer() : { ok: true, status: 200, response: { events_received: 1, messages: [], fbtrace_id: 'TRACE123' } };
};

// the real capi helpers, but with a token and a dataset so no env or global state is needed
function fakeCapi({ token = true, dataset = 'DATASET-1' } = {}) {
  return {
    API_VERSION: 'v27.0',
    CURRENCY: 'BDT',
    hasToken: token,
    datasets: { default: dataset, byInboxId: {} },
    buildEvent: realCapi.buildEvent,
    sha256Hex: realCapi.sha256Hex,
    maskSecrets: (line) => String(line).split(SECRET_TOKEN).join('****')
  };
}

let clock = Date.parse('2026-12-02T10:00:00Z');
const now = () => clock;

let server;
let port;
let store;
let settingsFile;
let previousShared;

async function startServer(capiOverrides) {
  settingsFile = path.join(tmp, `settings-${Math.random().toString(36).slice(2)}.json`);
  store = createSettings({ file: settingsFile, env: { DRY_RUN: 'false', TEST_MODE: 'true', META_TEST_EVENT_CODE: '' }, now });
  const api = createPanelApi({
    config: { enabled: false },
    client: null,
    chatwoot: fakeChatwoot,
    requests: {},
    agentLimiter: {},
    log: () => {},
    now,
    adminSettings: { store, capi: capiOverrides || fakeCapi(), sendEvent: fakeMeta }
  });
  server = http.createServer((req, res) => api.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
}

before(() => { previousShared = getShared(); });
after(async () => {
  setShared(previousShared);
  if (server) await new Promise((resolve) => server.close(resolve));
});

function call(method, urlPath, { uid, body, headers = {} } = {}) {
  const sessionHeaders = uid === null ? {} : { 'access-token': 'tok-abc-123', client: 'client-1', uid: uid || 'admin@example.test' };
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: { ...sessionHeaders, ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function fresh(capiOverrides) {
  if (server) await new Promise((resolve) => server.close(resolve));
  metaCalls.length = 0;
  metaAnswer = null;
  profileCalls.length = 0;
  clock += 60000;
  await startServer(capiOverrides);
  setShared(store);
}

// --- who may use it ----------------------------------------------------------------------------------------------

test('an administrator is allowed: me, read and the page data', async () => {
  await fresh();
  const me = await call('GET', '/panel/api/settings/me?account_id=1');
  assert.equal(me.status, 200);
  assert.deepEqual(me.json, { admin: true });

  const got = await call('GET', '/panel/api/settings?account_id=1');
  assert.equal(got.status, 200);
  assert.equal(got.json.settings.dryRun, false);
  assert.equal(got.json.settings.testMode, true);
  assert.equal(got.json.settings.testEventCode, '');
  assert.equal(got.json.meta.tokenSet, true);
  assert.equal(got.json.meta.datasetSet, true);
  assert.deepEqual(got.json.events, []);
  // the answer says whether a token exists, never what it is, and no dataset id either
  assert.doesNotMatch(got.text, /EAAG|DATASET-1|Bearer|access_token/i);
});

test('an agent is refused with 404 on every route, and nothing is saved or sent', async () => {
  await fresh();
  const agent = { uid: 'agent@example.test' };
  for (const [method, url, body] of [
    ['GET', '/panel/api/settings/me?account_id=1'],
    ['GET', '/panel/api/settings?account_id=1'],
    ['POST', '/panel/api/settings', { account_id: 1, dry_run: true }],
    ['POST', '/panel/api/settings/test-purchase', { account_id: 1 }]
  ]) {
    const answer = await call(method, url, { ...agent, body });
    assert.equal(answer.status, 404, `${method} ${url}`);
    assert.deepEqual(answer.json, { error: 'not_found' });
  }
  assert.equal(fs.existsSync(settingsFile), false, 'nothing was written');
  assert.equal(store.current().dryRun, false);
  assert.equal(metaCalls.length, 0, 'nothing was sent to Meta');
});

test('no session, a stale session, an admin of another account, a cross-site request and a wrong account', async () => {
  await fresh();
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=1', { uid: null })).status, 401);
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=1', { uid: 'stale@example.test' })).status, 401);
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=1', { uid: 'down@example.test' })).status, 502);
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=1', { uid: 'otheradmin@example.test' })).status, 404);
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=1', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call('GET', '/panel/api/settings/me?account_id=2')).status, 400);
  assert.equal((await call('GET', '/panel/api/settings/me')).status, 400);
  assert.equal((await call('POST', '/panel/api/settings', { body: { account_id: 1, dry_run: true }, headers: { 'content-type': 'text/plain' } })).status, 415);
});

// --- saving and applying -----------------------------------------------------------------------------------------

test('settings are saved to the file and applied at once, overriding the environment values', async () => {
  await fresh();
  const saved = await call('POST', '/panel/api/settings', { body: { account_id: 1, dry_run: true, test_mode: false, test_event_code: 'TEST9988' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.settings.dryRun, true);
  assert.equal(saved.json.settings.testMode, false);
  assert.equal(saved.json.settings.testEventCode, 'TEST9988');
  assert.equal(saved.json.settings.updatedBy, 'admin@example.test');
  assert.equal(saved.json.settings.overridden.dryRun, true);

  // in memory, at once, without a restart
  assert.deepEqual(store.current(), { dryRun: true, testMode: false, testEventCode: 'TEST9988' });
  // on disk, and a fresh process would read the same (the file wins over the environment)
  const onDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(onDisk.dry_run, true);
  assert.equal(onDisk.test_event_code, 'TEST9988');
  const reborn = createSettings({ file: settingsFile, env: { DRY_RUN: 'false', TEST_MODE: 'true', META_TEST_EVENT_CODE: 'FROM-ENV' } });
  assert.deepEqual(reborn.current(), { dryRun: true, testMode: false, testEventCode: 'TEST9988' });
  // a key that was never saved still follows the environment
  fs.writeFileSync(settingsFile, JSON.stringify({ dry_run: true }));
  const partial = createSettings({ file: settingsFile, env: { DRY_RUN: 'false', TEST_MODE: 'false', META_TEST_EVENT_CODE: 'FROM-ENV' } });
  assert.deepEqual(partial.current(), { dryRun: true, testMode: false, testEventCode: 'FROM-ENV' });
});

test('capi uses the saved test mode and code on the next event, with no restart', async () => {
  await fresh();
  const event = realCapi.buildEvent({ eventName: 'Lead', eventId: 'e1', eventTime: 1, userData: {}, custom: {} });
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_mode: true, test_event_code: 'TESTLIVE1' } });
  assert.equal(realCapi.buildBody(event).test_event_code, 'TESTLIVE1');
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_mode: false } });
  assert.equal(realCapi.buildBody(event).test_event_code, undefined);
  assert.equal(realCapi.TEST_MODE, false);
});

test('bad input is refused and changes nothing', async () => {
  await fresh();
  for (const body of [
    { account_id: 1, dry_run: 'yes' },
    { account_id: 1, test_mode: 1 },
    { account_id: 1, test_event_code: 'has space' },
    { account_id: 1, test_event_code: 'x'.repeat(65) },
    { account_id: 1, test_event_code: 12345 },
    { account_id: 1 }
  ]) {
    const answer = await call('POST', '/panel/api/settings', { body });
    assert.equal(answer.status, 400, JSON.stringify(body));
  }
  assert.equal(fs.existsSync(settingsFile), false);
});

// --- the test event -----------------------------------------------------------------------------------------------

test('"Send a test Purchase" sends one test event with the saved test code and shows Meta\'s answer', async () => {
  await fresh();
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST5555', dry_run: false } });

  const result = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.status, 200);
  assert.deepEqual(result.json.response, { events_received: 1, messages: [], fbtrace_id: 'TRACE123' });
  assert.equal(result.json.value, 1500);
  // the page shows Meta's own answer, and whether the test code was used
  assert.equal(result.json.sent, true);
  assert.equal(result.json.dryRun, false);
  assert.equal(result.json.usedTestCode, true);
  assert.equal(result.json.testCode, 'TEST5555');
  assert.equal(result.json.eventsReceived, 1);
  assert.equal(result.json.fbtraceId, 'TRACE123');
  assert.deepEqual(result.json.messages, []);
  assert.equal(result.json.errorDetail, null);

  assert.equal(metaCalls.length, 1, 'exactly one event went out');
  const { datasetId, body } = metaCalls[0];
  assert.equal(datasetId, 'DATASET-1');
  assert.equal(body.test_event_code, 'TEST5555', 'it is a TEST event');
  assert.equal(body.data.length, 1);
  assert.equal(body.data[0].event_name, 'Purchase');
  assert.equal(body.data[0].custom_data.value, 1500);
  assert.equal(body.data[0].custom_data.currency, 'BDT');
  assert.match(body.data[0].event_id, /^cw-test-/);
  assert.doesNotMatch(JSON.stringify(body), /tok-abc|EAAG/);

  // the page's list shows it
  assert.equal(result.json.events[0].mode, 'test');
  assert.equal(result.json.events[0].event_name, 'Purchase');
  assert.match(result.json.events[0].result, /accepted/);
});

test('a Meta error is shown as it is; no code, no token, no dataset and too-fast clicks send nothing', async () => {
  await fresh();
  // no test code saved yet
  let answer = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.equal(answer.status, 400);
  assert.equal(answer.json.error, 'no_test_code');
  assert.equal(metaCalls.length, 0);

  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST1' } });
  metaAnswer = () => ({ ok: false, status: 400, response: { error: { message: `Invalid parameter ${SECRET_TOKEN}`, code: 100 } } });
  answer = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.ok, false);
  assert.equal(answer.json.status, 400);
  assert.equal(answer.json.response.error.code, 100);
  assert.equal(answer.json.errorDetail.code, 100);
  assert.match(answer.json.errorDetail.message, /Invalid parameter \*\*\*\*/);
  assert.equal(answer.json.eventsReceived, null);
  assert.equal(answer.json.usedTestCode, true);
  assert.doesNotMatch(answer.text, /EAAG/, 'a secret echoed by Meta is masked');
  assert.equal(answer.json.events[0].mode, 'test');
  assert.match(answer.json.events[0].result, /failed/);

  // a second click at once is refused
  answer = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.equal(answer.status, 429);
  assert.equal(metaCalls.length, 1);

  await fresh(fakeCapi({ token: false }));
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST1' } });
  assert.equal((await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } })).json.error, 'no_token');
  await fresh(fakeCapi({ dataset: '' }));
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST1' } });
  assert.equal((await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } })).json.error, 'no_dataset');
  assert.equal(metaCalls.length, 0);
});

test('with Dry run ON the test button sends nothing to Meta and says so', async () => {
  await fresh();
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST7777', dry_run: true } });
  const result = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.equal(result.status, 200);
  assert.equal(metaCalls.length, 0, 'nothing went out');
  assert.equal(result.json.sent, false);
  assert.equal(result.json.dryRun, true);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.usedTestCode, false);
  assert.equal(result.json.eventsReceived, null);
  assert.equal(result.json.fbtraceId, null);
  assert.equal(result.json.events[0].mode, 'dry_run');
  assert.match(result.json.events[0].result, /not sent to Meta/);
  // the page's settings view carries the flag the warning banner follows
  const view = await call('GET', '/panel/api/settings?account_id=1');
  assert.equal(view.json.settings.dryRun, true);
});

test('Meta messages and the trace id of a refusal are passed on, nothing else is invented', async () => {
  await fresh();
  await call('POST', '/panel/api/settings', { body: { account_id: 1, test_event_code: 'TEST8', dry_run: false } });
  metaAnswer = () => ({ ok: true, status: 200, response: { events_received: 1, messages: ['Test event received', 7], fbtrace_id: 'TR-9' } });
  const accepted = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.deepEqual(accepted.json.messages, ['Test event received']);
  assert.equal(accepted.json.fbtraceId, 'TR-9');
  clock += 10000;
  metaAnswer = () => ({ ok: false, status: 400, response: { error: { message: 'Bad', type: 'OAuthException', code: 190, error_subcode: 463, fbtrace_id: 'TR-ERR', error_user_msg: 'Token expired' } } });
  const refused = await call('POST', '/panel/api/settings/test-purchase', { body: { account_id: 1 } });
  assert.deepEqual(refused.json.errorDetail, { message: 'Token expired', type: 'OAuthException', code: 190, subcode: 463, fbtraceId: 'TR-ERR' });
  assert.equal(refused.json.fbtraceId, 'TR-ERR');
  assert.equal(refused.json.eventsReceived, null);
  assert.match(refused.json.events[0].result, /Token expired/);
});

// --- the last 20 events ----------------------------------------------------------------------------------------------

test('the last 20 events are kept, newest first, and survive a restart', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'events-'));
  const s = createSettings({ file: path.join(dir, 'settings.json'), env: {}, now });
  for (let i = 1; i <= 25; i += 1) {
    clock += 1000;
    s.recordEvent({ event_name: 'LeadSubmitted', stage: 'Intake', mode: i % 2 ? 'sent' : 'dry_run', result: `n${i}`, conversation_id: i });
  }
  const list = s.recentEvents();
  assert.equal(list.length, 20);
  assert.equal(list[0].result, 'n25');
  assert.equal(list[19].result, 'n6');
  assert.deepEqual(Object.keys(list[0]).sort(), ['at', 'conversation_id', 'event_name', 'mode', 'result', 'stage']);

  const again = createSettings({ file: path.join(dir, 'settings.json'), env: {} });
  assert.equal(again.recentEvents().length, 20);
  assert.equal(again.recentEvents()[0].result, 'n25');
});

// --- the page, the paths and the sidebar link ---------------------------------------------------------------------

test('logic.js builds the settings requests and refuses bad ones', () => {
  assert.deepEqual(L.buildRequest('settingsAccess', { accountId: 1 }), { method: 'GET', path: '/panel/api/settings/me?account_id=1' });
  assert.deepEqual(L.buildRequest('settingsGet', { accountId: 1 }), { method: 'GET', path: '/panel/api/settings?account_id=1' });
  assert.deepEqual(L.buildRequest('settingsTestPurchase', { accountId: 1 }), { method: 'POST', path: '/panel/api/settings/test-purchase', body: { account_id: 1 } });
  assert.deepEqual(
    L.buildRequest('settingsSave', { accountId: 1, dryRun: true, testMode: false, testEventCode: ' TEST1 ' }),
    { method: 'POST', path: '/panel/api/settings', body: { account_id: 1, dry_run: true, test_mode: false, test_event_code: 'TEST1' } }
  );
  assert.throws(() => L.buildRequest('settingsSave', { accountId: 1 }), /nothing to save/);
  assert.throws(() => L.buildRequest('settingsSave', { accountId: 1, testEventCode: 'bad code' }), /invalid test event code/);
  assert.throws(() => L.buildRequest('settingsGet', { accountId: 'x' }), /invalid account id/);
});

test('/panel/settings serves the settings page and nothing else is reachable through it', () => {
  const page = panelStatic.resolveFile('/panel/settings');
  assert.ok(page && page.full.endsWith('settings.html'));
  assert.ok(fs.existsSync(page.full));
  assert.equal(panelStatic.resolveFile('/panel/settings/'), null);
  assert.equal(panelStatic.resolveFile('/panel/settings/../server.js'), null);
});

test('the sidebar shows the Settings link only when the bridge says this agent is an administrator', async () => {
  const SB = require('../panel/sidebar');

  class El {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.listeners = {}; this.attributes = {}; this.hidden = false; this.className = ''; this.href = ''; this.style = { setProperty() {} }; this._text = ''; }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); this.children = []; }
    setAttribute(n, v) { this.attributes[n] = String(v); }
    addEventListener() {}
    appendChild(c) { this.children.push(c); return c; }
    replaceChildren(...n) { this.children = [...n]; }
    find(fn, out = []) { if (fn(this)) out.push(this); for (const c of this.children) c.find(fn, out); return out; }
  }
  const conversation = { id: 42, account_id: 1, labels: [], custom_attributes: {}, meta: { channel: 'Channel::Whatsapp', sender: { id: 7, name: 'Rahim', phone_number: '+8801712345678', custom_attributes: {} } } };

  async function linkFor(adminAnswer) {
    const request = async (operation) => {
      if (operation === 'conversationShow') return conversation;
      if (operation === 'accountLabels') return { payload: [] };
      if (operation === 'settingsAccess') {
        if (adminAnswer instanceof Error) throw adminAnswer;
        return adminAnswer;
      }
      return {};
    };
    const sidebar = SB.createSidebar({ document: { createElement: (t) => new El(t) }, request, getCallWidget: () => null });
    await sidebar.load({ accountId: 1, conversationId: 42 });
    await new Promise((resolve) => setImmediate(resolve));
    return sidebar.element.find((el) => String(el.className).split(' ').includes('ariful-sb-settings'))[0];
  }

  const admin = await linkFor({ admin: true });
  assert.equal(admin.hidden, false);
  assert.equal(admin.href, '/panel/settings?account_id=1');
  assert.equal(admin._text, 'Settings');

  const agent = await linkFor(Object.assign(new Error('http 404'), { status: 404 }));
  assert.equal(agent.hidden, true, 'an agent never sees the link');
  const other = await linkFor({});
  assert.equal(other.hidden, true);
});

test('chatwoot.getProfileAsAgent asks Chatwoot\'s /api/v1/profile with the agent\'s own session headers', async () => {
  const cw = require('../chatwoot');
  let seen = null;
  const answer = await cw.getProfileAsAgent(
    { accessToken: 'tok-1', client: 'c-1', uid: 'admin@example.test', expiry: '123', tokenType: 'Bearer' },
    async (url, options) => {
      seen = { url, headers: options.headers, method: options.method };
      return { status: 200, text: async () => JSON.stringify({ accounts: [{ id: 1, role: 'administrator' }] }) };
    }
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.body.accounts[0].role, 'administrator');
  assert.equal(seen.url, `${cw.BASE}/api/v1/profile`);
  assert.equal(seen.method, 'GET');
  assert.equal(seen.headers['access-token'], 'tok-1');
  assert.equal(seen.headers.uid, 'admin@example.test');
  assert.equal((await cw.getProfileAsAgent({ accessToken: 'x', client: 'y', uid: 'z' }, async () => { throw new Error('down'); })).status, 0);
});

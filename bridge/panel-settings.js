'use strict';

// The CRM's Meta settings page API, for Chatwoot ADMINISTRATORS only:
//
//   GET  /panel/api/settings/me?account_id=N     {"admin":true}, or 404 (used to show the Settings link)
//   GET  /panel/api/settings?account_id=N        the settings, where they come from, and the last 20 events
//   POST /panel/api/settings                     {account_id, dry_run?, test_mode?, test_event_code?}
//   POST /panel/api/settings/test-purchase       {account_id}  sends ONE test Purchase to Meta with the test code
//
// Who is an administrator is asked of Chatwoot, not guessed: the browser's own session headers are
// forwarded to Chatwoot's /api/v1/profile, and the role for THIS account must be "administrator".
// An agent (or a Manager, who is an agent in Chatwoot's own roles) gets 404, as if the page did not
// exist. No session at all gets 401. No token, secret or dataset id is ever returned.

const PREFIX = '/panel/api/settings';
const TEST_VALUE = 1500;
const TEST_MIN_INTERVAL_MS = 3000;

function handles(pathname) {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

function createSettingsRoutes({ chatwoot, store, capi, sendEvent, send, fail, log, now = () => Date.now(), deps }) {
  const { readSession, isSameOrigin, readJsonBody, toPositiveInt } = deps;
  const sendToMeta = sendEvent || capi.send;
  let testing = false;
  let lastTestAt = 0;

  // Returns { session } for an administrator, or answers the request and returns null.
  async function admin(req, res, accountIdValue) {
    if (!isSameOrigin(req.headers)) {
      fail(res, 403, 'cross_origin');
      return null;
    }
    const session = readSession(req.headers);
    if (!session) {
      fail(res, 401, 'no_session');
      return null;
    }
    if (toPositiveInt(accountIdValue) !== chatwoot.ACCOUNT_ID) {
      fail(res, 400, 'wrong_account');
      return null;
    }

    const answer = await chatwoot.getProfileAsAgent(session);
    if (answer.status === 401 || answer.status === 403) {
      fail(res, 401, 'session_rejected');
      return null;
    }
    if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') {
      fail(res, 502, 'chatwoot_unreachable');
      return null;
    }
    const accounts = Array.isArray(answer.body.accounts) ? answer.body.accounts : [];
    const mine = accounts.find((account) => account && toPositiveInt(account.id) === chatwoot.ACCOUNT_ID);
    if (!mine || mine.role !== 'administrator') {
      fail(res, 404, 'not_found');
      return null;
    }
    return { session };
  }

  function hasDataset() {
    return Boolean(capi.datasets.default) || Object.keys(capi.datasets.byInboxId || {}).length > 0;
  }

  function fullView() {
    return {
      settings: store.view(),
      meta: { tokenSet: capi.hasToken, datasetSet: hasDataset(), apiVersion: capi.API_VERSION, currency: capi.CURRENCY },
      events: store.recentEvents()
    };
  }

  // The dataset a test event goes to: the default one, else the first inbox-specific one.
  function testDataset() {
    if (capi.datasets.default) return capi.datasets.default;
    const first = Object.values(capi.datasets.byInboxId || {})[0];
    return first || '';
  }

  async function sendTestPurchase(who) {
    const code = store.current().testEventCode;
    if (!code) return { status: 400, body: { error: 'no_test_code' } };
    if (!capi.hasToken) return { status: 400, body: { error: 'no_token' } };
    const dataset = testDataset();
    if (!dataset) return { status: 400, body: { error: 'no_dataset' } };

    const time = now();
    lastTestAt = time;
    const event = capi.buildEvent({
      eventName: 'Purchase',
      eventId: `cw-test-${time}`,
      eventTime: Math.floor(time / 1000),
      userData: { external_id: [capi.sha256Hex('cw-test-event')] },
      custom: { value: TEST_VALUE, currency: capi.CURRENCY }
    });
    // always a TEST event: the test code is in the body whatever TEST_MODE says
    const body = { data: [event], test_event_code: code };

    let result;
    try {
      result = await sendToMeta(dataset, body);
    } catch (err) {
      result = { ok: false, status: 0, error: `send threw: ${err.message}` };
    }

    // what Meta said, with any secret masked out (none is expected)
    const shown = capi.maskSecrets(JSON.stringify(result.response === undefined ? null : result.response));
    let response = null;
    try {
      response = JSON.parse(shown);
    } catch {
      response = null;
    }
    const text = result.ok
      ? `test event accepted, HTTP ${result.status}`
      : `test event failed: ${result.error || `HTTP ${result.status}`}`;
    store.recordEvent({ event_name: 'Purchase', stage: 'test', mode: 'test', result: capi.maskSecrets(text) });
    log('info', { msg: 'settings: test purchase', by: who, ok: result.ok, status: result.status });

    return {
      status: 200,
      body: { ok: Boolean(result.ok), status: result.status, response, error: result.error ? capi.maskSecrets(result.error) : null, value: TEST_VALUE, currency: capi.CURRENCY, events: store.recentEvents() }
    };
  }

  async function handle(req, res, url) {
    const path = url.pathname;

    if (path === `${PREFIX}/me`) {
      if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
      const ok = await admin(req, res, url.searchParams.get('account_id'));
      if (ok) send(res, 200, { admin: true });
      return undefined;
    }

    if (path === `${PREFIX}/test-purchase`) {
      if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      const body = await readJsonBody(req);
      if (body.error) return fail(res, body.status, body.error);
      const ok = await admin(req, res, body.value.account_id);
      if (!ok) return undefined;
      if (testing || now() - lastTestAt < TEST_MIN_INTERVAL_MS) return fail(res, 429, 'too_fast');
      testing = true;
      try {
        const result = await sendTestPurchase(ok.session.uid);
        return send(res, result.status, result.body);
      } finally {
        testing = false;
      }
    }

    if (path !== PREFIX) return fail(res, 404, 'not_found');

    if (req.method === 'GET') {
      const ok = await admin(req, res, url.searchParams.get('account_id'));
      if (ok) send(res, 200, fullView());
      return undefined;
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.error) return fail(res, body.status, body.error);
      const ok = await admin(req, res, body.value.account_id);
      if (!ok) return undefined;
      const { account_id: _ignored, ...input } = body.value;
      const saved = store.update(input, ok.session.uid);
      if (!saved.ok) return fail(res, saved.errors.includes('write_failed') ? 500 : 400, saved.errors.includes('write_failed') ? 'write_failed' : 'bad_request', { fields: saved.errors });
      log('info', { msg: 'settings saved', by: ok.session.uid, dry_run: saved.settings.dryRun, test_mode: saved.settings.testMode, test_code_set: Boolean(saved.settings.testEventCode) });
      return send(res, 200, fullView());
    }

    return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }

  return { handles, handle };
}

module.exports = { PREFIX, TEST_VALUE, handles, createSettingsRoutes };

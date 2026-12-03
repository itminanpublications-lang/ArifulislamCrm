'use strict';

// The CRM's Meta settings page API, for Chatwoot ADMINISTRATORS only:
//
//   GET  /panel/api/settings/me?account_id=N     {"admin":true}, or 404 (used to show the Settings link)
//   GET  /panel/api/settings?account_id=N        the settings, where they come from, and the last 20 events
//   POST /panel/api/settings                     {account_id, dry_run?, test_mode?, test_event_code?}
//   POST /panel/api/settings/test-purchase       {account_id}  sends ONE test Purchase to Meta with the test code
//                                                (with Dry run ON nothing is sent: the answer says so)
//
// Who is an administrator is asked of Chatwoot, not guessed: the browser's own session headers are
// forwarded to Chatwoot's /api/v1/profile, and the role for THIS account must be "administrator".
// An agent (or a Manager, who is an agent in Chatwoot's own roles) gets 404, as if the page did not
// exist. No session at all gets 401. No token, secret or dataset id is ever returned.

const { createAdminGuard } = require('./panel-admin');
const { describeSettingsChange } = require('./audit');

const PREFIX = '/panel/api/settings';
const TEST_VALUE = 1500;
const TEST_MIN_INTERVAL_MS = 3000;

function handles(pathname) {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

function createSettingsRoutes({ chatwoot, store, capi, sendEvent, audit = null, send, fail, log, now = () => Date.now(), deps }) {
  const { readJsonBody } = deps;
  const sendToMeta = sendEvent || capi.send;
  let testing = false;
  let lastTestAt = 0;

  const admin = createAdminGuard({ chatwoot, fail, deps });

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

  // The useful parts of Meta's answer, already secret-masked: how many events it received, the trace id,
  // its messages, and the error text when it refused.
  function summarize(response) {
    const out = { eventsReceived: null, fbtraceId: null, messages: [], errorDetail: null };
    if (!response || typeof response !== 'object') return out;
    if (Number.isFinite(response.events_received)) out.eventsReceived = response.events_received;
    if (typeof response.fbtrace_id === 'string') out.fbtraceId = response.fbtrace_id;
    if (Array.isArray(response.messages)) out.messages = response.messages.filter((m) => typeof m === 'string').slice(0, 10);
    const error = response.error;
    if (error && typeof error === 'object') {
      const pick = (v) => (typeof v === 'string' || Number.isFinite(v) ? v : null);
      out.errorDetail = {
        message: pick(error.error_user_msg) || pick(error.message),
        type: pick(error.type),
        code: pick(error.code),
        subcode: pick(error.error_subcode),
        fbtraceId: pick(error.fbtrace_id)
      };
      if (!out.fbtraceId && out.errorDetail.fbtraceId) out.fbtraceId = String(out.errorDetail.fbtraceId);
    }
    return out;
  }

  async function sendTestPurchase(who) {
    const { dryRun, testEventCode: code } = store.current();

    // Dry run means NOTHING goes to Meta, the test button included. The page shows a banner for this.
    if (dryRun) {
      store.recordEvent({ event_name: 'Purchase', stage: 'test', mode: 'dry_run', result: 'dry run: test event not sent to Meta' });
      log('info', { msg: 'settings: test purchase skipped (dry run)', by: who });
      return {
        status: 200,
        body: { ok: false, sent: false, dryRun: true, usedTestCode: false, testCode: code || '', status: 0, response: null, error: null, ...summarize(null), value: TEST_VALUE, currency: capi.CURRENCY, events: store.recentEvents() }
      };
    }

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
    // always a TEST event: the test code is in the body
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
    const detail = summarize(response);
    const text = result.ok
      ? `test event accepted, HTTP ${result.status}${detail.eventsReceived === null ? '' : `, events_received ${detail.eventsReceived}`}`
      : `test event failed: ${(detail.errorDetail && detail.errorDetail.message) || result.error || `HTTP ${result.status}`}`;
    store.recordEvent({ event_name: 'Purchase', stage: 'test', mode: 'test', result: capi.maskSecrets(text) });
    log('info', { msg: 'settings: test purchase', by: who, ok: result.ok, status: result.status });

    return {
      status: 200,
      body: {
        ok: Boolean(result.ok),
        sent: true,
        dryRun: false,
        usedTestCode: true,
        testCode: code,
        status: result.status,
        response,
        error: result.error ? capi.maskSecrets(result.error) : null,
        ...detail,
        value: TEST_VALUE,
        currency: capi.CURRENCY,
        events: store.recentEvents()
      }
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
      const before = store.view();
      const saved = store.update(input, ok.session.uid);
      if (!saved.ok) return fail(res, saved.errors.includes('write_failed') ? 500 : 400, saved.errors.includes('write_failed') ? 'write_failed' : 'bad_request', { fields: saved.errors });
      if (audit) audit.record('settings_changed', ok.session.uid, describeSettingsChange(before, saved.settings));
      log('info', { msg: 'settings saved', by: ok.session.uid, dry_run: saved.settings.dryRun, test_mode: saved.settings.testMode, test_code_set: Boolean(saved.settings.testEventCode) });
      return send(res, 200, fullView());
    }

    return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
  }

  return { handles, handle };
}

module.exports = { PREFIX, TEST_VALUE, handles, createSettingsRoutes };

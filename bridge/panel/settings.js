// The CRM's Meta settings page (/panel/settings). Opened from the "Settings" link of the Lead Panel, only
// shown to Chatwoot administrators. The page holds no data itself: everything comes from the bridge's
// /panel/api/settings, which asks Chatwoot who the agent is and answers 404 to anyone who is not an
// administrator. In that case this page shows "Not found" and nothing else.
//
// Same rules as panel.js: data is shown with textContent only (no innerHTML, no inline style), requests use
// the agent's own session from the dashboard cookie on this same origin, and paths come from logic.js.
// No token or secret is ever shown or stored here: the bridge never sends one.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const $ = (id) => document.getElementById(id);

  const TEXT = {
    loading: 'Loading…',
    notFound: 'Not found.',
    noAccount: 'Open this page from the CRM: Lead Panel > Settings.',
    broken: 'The page did not load properly. Reload it.',
    saved: 'Settings saved. They work at once, no restart needed.',
    testing: 'Sending…',
    fromEnv: 'from the server setting',
    fromPage: 'set on this page',
    savedBy: (when, who) => `Last saved ${when}${who ? ` by ${who}` : ''}.`,
    neverSaved: 'Not saved on this page yet: the server settings are used.',
    metaInfo: (tokenSet, datasetSet, version) =>
      `Meta access token: ${tokenSet ? 'set' : 'NOT set'}. Dataset: ${datasetSet ? 'set' : 'NOT set'}. API version: ${version}. (The token is never shown.)`,
    testAccepted: (status) => `Meta accepted the test event (HTTP ${status}). Check Events Manager > Test events.`,
    testFailed: (why) => `Meta did not accept the test event: ${why}`,
    testDryRun: 'Dry run is ON: nothing was sent to Meta. Turn Dry run off, save, then send the test again.',
    usedCode: (code) => `Yes (${code})`,
    notUsedCode: 'No: nothing was sent',
    notSent: 'not sent',
    none: '(none)',
    noReceived: 'not reported',
    errorLine: (d) => [d.message, d.type ? `type ${d.type}` : '', d.code !== null && d.code !== undefined ? `code ${d.code}` : '', d.subcode ? `subcode ${d.subcode}` : ''].filter(Boolean).join(', '),
    testErrors: {
      no_test_code: 'Save a test event code first.',
      no_token: 'The Meta access token is not set on the server.',
      no_dataset: 'No Meta dataset is set on the server.',
      too_fast: 'Wait a few seconds and try again.'
    },
    modes: { sent: 'sent', dry_run: 'dry run', failed: 'failed', test: 'test' },
    errors: {
      session_expired: 'You are logged out. Open the CRM, log in, then reload this page.',
      forbidden: 'You are not allowed to do this.',
      not_found: 'Not found.',
      invalid: 'This value is not valid.',
      server: 'Server problem. Try again in a moment.',
      network: 'Network problem. Try again.',
      unknown: 'Something went wrong. Try again.'
    }
  };

  if (!L) {
    const notice = $('notice');
    if (notice) notice.textContent = TEXT.broken;
    return;
  }

  const els = {
    notice: $('notice'),
    main: $('main'),
    status: $('status'),
    dryRun: $('dry-run'),
    testMode: $('test-mode'),
    testCode: $('test-code'),
    save: $('save'),
    savedInfo: $('saved-info'),
    metaInfo: $('meta-info'),
    saveCode: $('save-code'),
    dryBanner: $('dry-banner'),
    testPurchase: $('test-purchase'),
    testResult: $('test-result'),
    testDetails: $('test-details'),
    resCode: $('res-code'),
    resReceived: $('res-received'),
    resTrace: $('res-trace'),
    resMessages: $('res-messages'),
    resError: $('res-error'),
    testResponse: $('test-response'),
    events: $('events'),
    eventsEmpty: $('events-empty'),
    back: $('back')
  };

  const state = { accountId: null, busy: false };

  function setStatus(kind, message) {
    els.status.className = kind ? `st-status ${kind}` : 'st-status';
    els.status.textContent = message || '';
  }

  function showNotFound() {
    els.main.hidden = true;
    els.notice.hidden = false;
    els.notice.textContent = TEXT.notFound;
    setStatus('', '');
  }

  function setBusy(value) {
    state.busy = value;
    for (const button of [els.save, els.saveCode, els.testPurchase]) button.disabled = value;
  }

  async function api(request) {
    const session = L.readSession(document.cookie);
    if (!session) {
      const error = new Error('http 401');
      error.status = 401;
      throw error;
    }
    let response;
    try {
      response = await fetch(request.path, {
        method: request.method,
        headers: L.authHeaders(session),
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch {
      const error = new Error('http 0');
      error.status = 0;
      throw error;
    }
    const body = L.parseResponseBody(await response.text());
    if (!response.ok) {
      const error = new Error(`http ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  }

  function errorText(error) {
    return TEXT.errors[L.describeHttpError(error && error.status)] || TEXT.errors.unknown;
  }

  // --- drawing ---

  function when(iso) {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? '' : L.formatDhakaTime(ms);
  }

  function cell(row, content, className) {
    const td = document.createElement('td');
    if (className) td.className = className;
    td.textContent = content;
    row.appendChild(td);
    return td;
  }

  function drawEvents(events) {
    els.events.replaceChildren();
    const list = Array.isArray(events) ? events : [];
    els.eventsEmpty.hidden = list.length > 0;
    for (const event of list) {
      const row = document.createElement('tr');
      cell(row, when(event.at));
      cell(row, event.event_name || '');
      cell(row, event.stage || '');
      const result = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = `st-mode ${TEXT.modes[event.mode] ? event.mode : 'failed'}`;
      badge.textContent = TEXT.modes[event.mode] || event.mode || '';
      result.appendChild(badge);
      result.appendChild(document.createTextNode(` ${event.result || ''}`));
      row.appendChild(result);
      els.events.appendChild(row);
    }
  }

  function draw(data) {
    const s = data.settings || {};
    els.dryRun.checked = Boolean(s.dryRun);
    els.testMode.checked = Boolean(s.testMode);
    els.testCode.value = s.testEventCode || '';
    els.dryBanner.hidden = !s.dryRun;
    els.savedInfo.textContent = s.updatedAt ? TEXT.savedBy(when(s.updatedAt), s.updatedBy) : TEXT.neverSaved;
    const meta = data.meta || {};
    els.metaInfo.textContent = TEXT.metaInfo(Boolean(meta.tokenSet), Boolean(meta.datasetSet), meta.apiVersion || '');
    drawEvents(data.events);
    els.notice.hidden = true;
    els.main.hidden = false;
  }

  // --- actions ---

  async function load() {
    try {
      draw(await api(L.buildRequest('settingsGet', { accountId: state.accountId })));
    } catch (error) {
      if (error && error.status === 404) showNotFound();
      else {
        els.notice.hidden = false;
        els.notice.textContent = errorText(error);
      }
    }
  }

  async function onSave() {
    if (state.busy) return;
    let request;
    try {
      request = L.buildRequest('settingsSave', {
        accountId: state.accountId,
        dryRun: els.dryRun.checked,
        testMode: els.testMode.checked,
        testEventCode: els.testCode.value
      });
    } catch {
      setStatus('error', TEXT.errors.invalid);
      return;
    }
    setBusy(true);
    setStatus('', '');
    try {
      draw(await api(request));
      setStatus('ok', TEXT.saved);
    } catch (error) {
      if (error && error.status === 404) showNotFound();
      else setStatus('error', errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function setDetail(node, text, tone) {
    node.textContent = text;
    node.className = tone || '';
  }

  // Shows what the bridge reports about the test: what happened, and Meta's own answer.
  function drawTestResult(answer) {
    const a = answer || {};
    const sent = a.sent !== false && !a.dryRun;
    let kind = 'error';
    let text;
    if (a.dryRun) {
      kind = 'error';
      text = TEXT.testDryRun;
    } else if (a.ok) {
      kind = 'ok';
      text = TEXT.testAccepted(a.status);
    } else {
      const detail = a.errorDetail && a.errorDetail.message;
      text = TEXT.testFailed(detail || a.error || `HTTP ${a.status || 0}`);
    }
    els.testResult.className = `st-result ${kind}`;
    els.testResult.textContent = text;

    els.testDetails.hidden = false;
    setDetail(els.resCode, a.usedTestCode ? TEXT.usedCode(a.testCode || '') : TEXT.notUsedCode, a.usedTestCode ? 'good' : 'bad');
    setDetail(els.resReceived, sent && a.eventsReceived !== null && a.eventsReceived !== undefined ? String(a.eventsReceived) : sent ? TEXT.noReceived : TEXT.notSent, sent && a.eventsReceived >= 1 ? 'good' : 'bad');
    setDetail(els.resTrace, a.fbtraceId || (sent ? TEXT.none : TEXT.notSent));
    const messages = Array.isArray(a.messages) ? a.messages : [];
    setDetail(els.resMessages, messages.length ? messages.join(' | ') : TEXT.none);
    const detail = a.errorDetail ? TEXT.errorLine(a.errorDetail) : a.error || '';
    setDetail(els.resError, detail || TEXT.none, detail ? 'bad' : '');

    if (a.response) {
      els.testResponse.textContent = JSON.stringify(a.response, null, 2);
      els.testResponse.hidden = false;
    } else {
      els.testResponse.hidden = true;
    }
    drawEvents(a.events);
  }

  async function onTestPurchase() {
    if (state.busy) return;
    setBusy(true);
    setStatus('', '');
    els.testResult.className = 'st-result';
    els.testResult.textContent = TEXT.testing;
    els.testResponse.hidden = true;
    els.testDetails.hidden = true;
    try {
      drawTestResult(await api(L.buildRequest('settingsTestPurchase', { accountId: state.accountId })));
    } catch (error) {
      if (error && error.status === 404) {
        showNotFound();
        return;
      }
      const code = error && error.body && error.body.error;
      els.testResult.className = 'st-result error';
      els.testResult.textContent = (code && TEXT.testErrors[code]) || errorText(error);
    } finally {
      setBusy(false);
    }
  }

  // --- start ---

  function start() {
    const params = new URLSearchParams(window.location.search);
    const id = Number(params.get('account_id'));
    state.accountId = Number.isSafeInteger(id) && id > 0 ? id : null;
    if (!state.accountId) {
      els.notice.textContent = TEXT.noAccount;
      return;
    }
    els.back.href = `/app/accounts/${state.accountId}/dashboard`;
    els.save.addEventListener('click', onSave);
    els.saveCode.addEventListener('click', onSave);
    els.testPurchase.addEventListener('click', onTestPurchase);
    els.notice.textContent = TEXT.loading;
    load();
  }

  start();
})();

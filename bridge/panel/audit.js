// The audit log page (/panel/audit), administrators only. It joins two lists: the bridge's rows
// (/panel/api/audit: Meta settings, logo, favicon, SLA targets) and Chatwoot's own rows
// (/api/v1/accounts/N/ariful/audit: levels, roles, stages, labels). Both answer 403/404 to anyone who is not an
// administrator, and then this page shows "Not found".
//
// Same rules as settings.js: text is shown with textContent only, requests use the agent's own session from the
// dashboard cookie on this same origin, paths come from logic.js, nothing is stored. CSV is built here from the
// rows on screen (audit-logic.js protects against spreadsheet formulas).

(function () {
  'use strict';

  const L = window.PanelLogic;
  const A = window.AuditLogic;
  const $ = (id) => document.getElementById(id);

  const TEXT = {
    notFound: 'Not found.',
    noAccount: 'Open this page from the CRM: Settings > Audit log.',
    broken: 'The page did not load properly. Reload it.',
    railsMissing: 'Levels, roles, stages and labels are not shown: this Chatwoot image is older than 4.20.2-ce.5.',
    railsFailed: 'Levels, roles, stages and labels could not be loaded just now.',
    both: 'Showing the bridge rows and the Chatwoot rows together.',
    network: 'Network problem. Try again.',
    csvName: () => `audit-log-${new Date().toISOString().slice(0, 10)}.csv`
  };

  if (!L || !A) {
    const notice = $('notice');
    if (notice) notice.textContent = TEXT.broken;
    return;
  }

  const els = {
    notice: $('notice'), main: $('main'), status: $('status'), user: $('f-user'), kind: $('f-kind'), from: $('f-from'),
    to: $('f-to'), apply: $('apply'), csv: $('csv'), rows: $('rows'), empty: $('empty'), count: $('count'),
    sourceNote: $('source-note'), back: $('back')
  };
  const state = { accountId: null, shown: [] };

  function setStatus(kind, message) {
    els.status.className = kind ? `st-status ${kind}` : 'st-status';
    els.status.textContent = message || '';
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
      response = await fetch(request.path, { method: request.method, headers: L.authHeaders(session), credentials: 'same-origin', cache: 'no-store' });
    } catch {
      const error = new Error('http 0');
      error.status = 0;
      throw error;
    }
    const body = L.parseResponseBody(await response.text());
    if (!response.ok) {
      const error = new Error(`http ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function cell(row, content) {
    const td = document.createElement('td');
    td.textContent = content;
    row.appendChild(td);
  }

  function draw(rows) {
    state.shown = rows;
    els.rows.replaceChildren();
    for (const event of rows) {
      const tr = document.createElement('tr');
      cell(tr, String(event.at || '').replace('T', ' ').replace(/\.\d+Z$|Z$/, ''));
      cell(tr, A.kindName(event.kind));
      cell(tr, event.actor || '');
      cell(tr, event.summary || '');
      els.rows.appendChild(tr);
    }
    els.empty.hidden = rows.length > 0;
    els.count.textContent = rows.length ? `(${rows.length})` : '';
  }

  function filters() {
    return { user: els.user.value, kind: els.kind.value, from: els.from.value, to: els.to.value };
  }

  async function load() {
    setStatus('', '');
    const f = filters();
    const query = { accountId: state.accountId, ...f, limit: A.MAX_LIMIT };
    let bridgeRows;
    try {
      bridgeRows = (await api(L.buildRequest('auditGet', query))).events || [];
    } catch (error) {
      if (error && (error.status === 404 || error.status === 403)) {
        els.main.hidden = true;
        els.notice.hidden = false;
        els.notice.textContent = TEXT.notFound;
        return;
      }
      els.notice.hidden = false;
      els.notice.textContent = TEXT.network;
      return;
    }
    let railsRows = [];
    let note = TEXT.both;
    try {
      railsRows = (await api(L.buildRequest('railsAuditGet', query))).events || [];
    } catch (error) {
      note = error && error.status === 404 ? TEXT.railsMissing : TEXT.railsFailed;
    }
    els.sourceNote.textContent = note;
    els.notice.hidden = true;
    els.main.hidden = false;
    // the server already filtered both lists; filter again on screen so both sources follow the same rules
    draw(A.filterRows(A.mergeRows(bridgeRows, railsRows.map((row) => ({ ...row, source: 'chatwoot' }))), { ...f, limit: A.MAX_LIMIT }));
  }

  function downloadCsv() {
    const blob = new Blob([A.toCsv(state.shown)], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = TEXT.csvName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function start() {
    const params = new URLSearchParams(window.location.search);
    const id = Number(params.get('account_id'));
    state.accountId = Number.isSafeInteger(id) && id > 0 ? id : null;
    if (!state.accountId) {
      els.notice.textContent = TEXT.noAccount;
      return;
    }
    els.back.href = `/app/accounts/${state.accountId}/dashboard`;
    for (const kind of A.KINDS) {
      const option = document.createElement('option');
      option.value = kind;
      option.textContent = A.kindName(kind);
      els.kind.appendChild(option);
    }
    els.apply.addEventListener('click', load);
    els.csv.addEventListener('click', downloadCsv);
    load();
  }

  start();
})();

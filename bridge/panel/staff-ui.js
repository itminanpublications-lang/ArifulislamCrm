// Small helpers shared by the pages /panel/orders, /panel/performance, /panel/duplicates and /panel/templates.
// Same rules as audit.js: text goes in with textContent only (never as HTML), requests carry the agent's own
// Chatwoot session from the dashboard cookie on this same origin, nothing is stored.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const $ = (id) => document.getElementById(id);

  function accountId() {
    const id = Number(new URLSearchParams(window.location.search).get('account_id'));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  // -> { status, body, text }; status 0 = network problem, 401 = not signed in.
  async function request(method, path, body) {
    const session = L && L.readSession(document.cookie);
    if (!session) return { status: 401, body: null, text: '' };
    let response;
    try {
      response = await fetch(path, {
        method,
        headers: L.authHeaders(session),
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch {
      return { status: 0, body: null, text: '' };
    }
    const text = await response.text();
    return { status: response.status, body: L.parseResponseBody(text), text };
  }

  async function download(path, fallbackName) {
    const answer = await request('GET', path);
    if (answer.status !== 200) return answer.status;
    const blob = new Blob([answer.text], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = fallbackName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return 200;
  }

  function setStatus(kind, message) {
    const status = $('status');
    if (!status) return;
    status.className = kind ? `st-status ${kind}` : 'st-status';
    status.textContent = message || '';
  }

  // The page's standard start: needs ?account_id=N, shows "Not found" for a 404/403 (not allowed), fills the back link.
  function start(onReady) {
    const notice = $('notice');
    if (!L) {
      if (notice) notice.textContent = 'The page did not load properly. Reload it.';
      return;
    }
    const id = accountId();
    if (!id) {
      notice.textContent = 'Open this page from the CRM (the link in the Lead Panel).';
      return;
    }
    const back = $('back');
    if (back) back.href = `/app/accounts/${id}/dashboard`;
    onReady(id);
  }

  function showNotFound() {
    const main = $('main');
    const notice = $('notice');
    if (main) main.hidden = true;
    notice.hidden = false;
    notice.textContent = 'Not found.';
  }

  function show() {
    $('notice').hidden = true;
    $('main').hidden = false;
  }

  function networkProblem() {
    const notice = $('notice');
    notice.hidden = false;
    notice.textContent = 'Network problem. Try again.';
  }

  function cell(row, content, className) {
    const td = document.createElement('td');
    if (content instanceof Node) td.appendChild(content);
    else td.textContent = content === undefined || content === null ? '' : String(content);
    if (className) td.className = className;
    row.appendChild(td);
    return td;
  }

  function fill(tbody, rows, columns) {
    tbody.replaceChildren();
    for (const item of rows) {
      const tr = document.createElement('tr');
      for (const column of columns) cell(tr, column(item));
      tbody.appendChild(tr);
    }
  }

  function link(text, href) {
    const a = document.createElement('a');
    a.href = href;
    a.textContent = text;
    a.className = 'st-link';
    return a;
  }

  function query(values) {
    const parts = [];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined && value !== null && String(value) !== '') parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value).slice(0, 100))}`);
    }
    return parts.join('&');
  }

  function money(value) {
    return `${Math.round(Number(value) || 0).toLocaleString('en-US')} BDT`;
  }

  window.StaffUi = { $, accountId, request, download, setStatus, start, showNotFound, show, networkProblem, cell, fill, link, query, money };
})();

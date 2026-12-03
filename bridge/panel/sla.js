// The "SLA breached" list page (/panel/sla). Open to every agent of the account. It reads the SLA targets from the
// bridge (/panel/api/sla), the open conversations from Chatwoot with the agent's own session (only what that agent
// may see), and works the list out in the browser (sla-logic.js). Nothing is stored or written.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const S = window.SlaLogic;
  const $ = (id) => document.getElementById(id);
  const MAX_PAGES = 10;

  const TEXT = {
    noAccount: 'Open this page from the CRM.',
    broken: 'The page did not load properly. Reload it.',
    session: 'You are logged out. Open the CRM, log in, then reload this page.',
    network: 'Network problem. Try again.',
    noTargets: 'No first-response target is set yet. An administrator sets it on Settings > SLA.',
    targets: (n) => `${n} inbox${n === 1 ? '' : 'es'} with a target.`
  };

  if (!L || !S) {
    const notice = $('notice');
    if (notice) notice.textContent = TEXT.broken;
    return;
  }

  const els = { notice: $('notice'), main: $('main'), status: $('status'), rows: $('rows'), empty: $('empty'), count: $('count'), note: $('targets-note'), refresh: $('refresh'), back: $('back') };
  const state = { accountId: null };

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

  function cell(row, content, link) {
    const td = document.createElement('td');
    if (link) {
      const a = document.createElement('a');
      a.href = link;
      a.textContent = content;
      td.appendChild(a);
    } else {
      td.textContent = content;
    }
    row.appendChild(td);
  }

  async function loadConversations() {
    const all = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await api(L.buildRequest('openConversations', { accountId: state.accountId, page }));
      const list = body && body.data && Array.isArray(body.data.payload) ? body.data.payload : [];
      all.push(...list);
      if (list.length < 25) break;
    }
    return all;
  }

  async function load() {
    els.status.textContent = '';
    try {
      const targets = (await api(L.buildRequest('slaGet', { accountId: state.accountId }))).targets || {};
      const inboxes = await api(L.buildRequest('inboxesList', { accountId: state.accountId })).catch(() => ({}));
      const names = {};
      for (const inbox of Array.isArray(inboxes.payload) ? inboxes.payload : []) names[inbox.id] = inbox.name;
      const list = S.breachedList(await loadConversations(), targets, Date.now());
      els.note.textContent = Object.keys(targets).length ? TEXT.targets(Object.keys(targets).length) : TEXT.noTargets;
      els.rows.replaceChildren();
      for (const item of list) {
        const tr = document.createElement('tr');
        cell(tr, `#${item.id}`, `/app/accounts/${state.accountId}/conversations/${item.id}`);
        cell(tr, item.name);
        cell(tr, item.agent);
        cell(tr, names[item.inboxId] || `Inbox ${item.inboxId}`);
        cell(tr, item.waiting);
        cell(tr, item.over);
        els.rows.appendChild(tr);
      }
      els.empty.hidden = list.length > 0;
      els.count.textContent = list.length ? `(${list.length})` : '';
      els.notice.hidden = true;
      els.main.hidden = false;
    } catch (error) {
      els.notice.hidden = false;
      els.notice.textContent = error && error.status === 401 ? TEXT.session : TEXT.network;
    }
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
    els.refresh.addEventListener('click', load);
    load();
  }

  start();
})();

// The "SLA: first-response target" part of the CRM Settings page (/panel/settings), and the link to the audit
// log. Administrators only: the bridge's /panel/api/settings/me answers 404 to everyone else, and then these
// parts stay hidden. Targets are saved through /panel/api/sla (the bridge asks Chatwoot who is asking).
//
// Same rules as settings.js: text with textContent only, the agent's own session on this same origin, request
// paths from logic.js.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const $ = (id) => document.getElementById(id);
  const card = $('sla-card');
  const auditCard = $('audit-card');
  if (!L || !card) return;

  const TEXT = {
    saved: (name) => `Saved for ${name}.`,
    removed: (name) => `Target removed for ${name}.`,
    invalid: 'Type a whole number of minutes from 1 to 10080, or leave it empty for no target.',
    network: 'Network problem. Try again.',
    forbidden: 'You are not allowed to do this.'
  };

  const els = { rows: $('sla-rows'), empty: $('sla-empty'), status: $('sla-status'), link: $('sla-link'), audit: $('audit-link') };
  const state = { accountId: null, busy: false };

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
      throw error;
    }
    return body;
  }

  function draw(inboxes, targets) {
    els.rows.replaceChildren();
    els.empty.hidden = inboxes.length > 0;
    for (const inbox of inboxes) {
      const tr = document.createElement('tr');
      const name = document.createElement('td');
      name.textContent = inbox.name || `Inbox ${inbox.id}`;
      tr.appendChild(name);

      const minutesCell = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '1';
      input.max = '10080';
      input.step = '1';
      input.className = 'st-input';
      input.setAttribute('aria-label', `First-response target in minutes for ${inbox.name || inbox.id}`);
      input.value = targets[String(inbox.id)] ? String(targets[String(inbox.id)]) : '';
      minutesCell.appendChild(input);
      tr.appendChild(minutesCell);

      const actionCell = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'st-btn';
      button.textContent = 'Save';
      button.addEventListener('click', () => save(inbox, input, button));
      actionCell.appendChild(button);
      tr.appendChild(actionCell);
      els.rows.appendChild(tr);
    }
  }

  async function save(inbox, input, button) {
    if (state.busy) return;
    const raw = input.value.trim();
    let minutes = null;
    if (raw !== '') {
      minutes = Number(raw);
      if (!/^\d{1,5}$/.test(raw) || minutes < 1 || minutes > 10080) {
        setStatus('error', TEXT.invalid);
        return;
      }
    }
    state.busy = true;
    button.disabled = true;
    try {
      await api(L.buildRequest('slaSave', { accountId: state.accountId, inboxId: inbox.id, minutes }));
      setStatus('ok', minutes === null ? TEXT.removed(inbox.name) : TEXT.saved(inbox.name));
    } catch (error) {
      setStatus('error', error && error.status === 404 ? TEXT.forbidden : TEXT.network);
    } finally {
      state.busy = false;
      button.disabled = false;
    }
  }

  async function load() {
    try {
      await api(L.buildRequest('settingsAccess', { accountId: state.accountId }));
    } catch {
      return; // not an administrator: the SLA and audit parts stay hidden
    }
    try {
      const targets = (await api(L.buildRequest('slaGet', { accountId: state.accountId }))).targets || {};
      const inboxes = await api(L.buildRequest('inboxesList', { accountId: state.accountId }));
      draw(Array.isArray(inboxes.payload) ? inboxes.payload : [], targets);
      card.hidden = false;
    } catch {
      card.hidden = true;
    }
    if (auditCard) auditCard.hidden = false;
  }

  function start() {
    const id = Number(new URLSearchParams(window.location.search).get('account_id'));
    state.accountId = Number.isSafeInteger(id) && id > 0 ? id : null;
    if (!state.accountId) return;
    els.link.href = `/panel/sla?account_id=${state.accountId}`;
    if (els.audit) els.audit.href = `/panel/audit?account_id=${state.accountId}`;
    load();
  }

  start();
})();

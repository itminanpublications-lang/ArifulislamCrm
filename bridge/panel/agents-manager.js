// Settings > Agents: a three-level "Level" dropdown (Administrator / Manager / Agent), without rebuilding
// Chatwoot. Loaded on EVERY dashboard page (see docs/dashboard-scripts-ui-tweaks.md), after logic.js.
//
//   * Chatwoot's own Agents page only knows two native roles. Next to its Role select (add form and edit
//     form) we put a select with three levels and hide the native one. Administrator -> native
//     administrator. Manager and Agent -> native agent (the native select is driven, so Chatwoot's own
//     save keeps working).
//   * "Manager" is saved by OUR endpoint, PATCH /api/v1/accounts/:id/ariful/levels (the Rails overlay,
//     lib/ariful_crm/levels_api.rb): no migration; the level lives in Account#internal_attributes.
//     Only an administrator may call it; everybody else gets 403 and sees Chatwoot's page unchanged.
//   * The role text in the people list shows Manager where the stored level says so.
//   * If the page does not look as expected (no role select, levels cannot be read) nothing is changed at
//     all, and Chatwoot's own page keeps working.
//
// Everything is built with createElement and textContent: nothing is ever put in as HTML, no inline style.
// Requests carry the signed-in person's own session (same as sidebar.js); nothing is stored anywhere.

(function (root) {
  'use strict';

  const L = root.PanelLogic || (typeof require === 'function' ? require('./logic') : null);

  const LEVELS = [
    { value: 'administrator', label: 'Administrator' },
    { value: 'manager', label: 'Manager' },
    { value: 'agent', label: 'Agent' }
  ];
  const LABELS = { administrator: 'Administrator', manager: 'Manager', agent: 'Agent' };

  const TEXT = {
    saved: (label) => `Level saved: ${label}`,
    errors: {
      forbidden: 'Only administrators can change levels.',
      self_change: 'You cannot lower your own level.',
      last_administrator: 'The account needs at least one administrator.',
      not_found: 'This person was not found. Open Edit and set the level again.',
      invalid_level: 'This level is not valid.',
      session_expired: 'You are logged out. Reload the page and log in.',
      network: 'Network problem. The level was not saved. Open Edit and set it again.',
      unknown: 'The level was not saved. Open Edit and set it again.'
    }
  };

  const CLASS = {
    hidden: 'ariful-native-hidden',
    wrap: 'ariful-level',
    select: 'ariful-level__select',
    toast: 'ariful-level-toast',
    toastError: 'ariful-level-toast--error'
  };

  const AGENTS_PATH = /^\/app\/accounts\/\d+\/settings\/agents(\/|$)/;
  const EMAIL = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g;
  const EMAIL_ONLY = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
  const POLL_MS = 1500;
  const CHECK_DELAY_MS = 150;
  const PUSH_DELAY_MS = 700;
  const PUSH_RETRY_MS = 1000;
  const PUSH_RETRIES = 6;
  const TOAST_MS = 6000;
  const RELOAD_AFTER_FAIL_MS = 30000;

  // --- pure helpers ---------------------------------------------------------------------------------

  function isAgentsPage(pathname) {
    return typeof pathname === 'string' && AGENTS_PATH.test(pathname);
  }

  function accountIdOf(pathname) {
    const match = typeof pathname === 'string' ? pathname.match(/^\/app\/accounts\/(\d+)\//) : null;
    return match ? Number(match[1]) : null;
  }

  // The value the NATIVE select must hold for a level.
  function nativeRoleFor(level) {
    return level === 'administrator' ? 'administrator' : 'agent';
  }

  // The level to show when the native role is all we know (the stored level is looked up first).
  function levelFor(nativeRole, stored) {
    if (nativeRole === 'administrator') return 'administrator';
    return stored === 'manager' ? 'manager' : 'agent';
  }

  function levelsByEmail(list) {
    const map = new Map();
    for (const row of Array.isArray(list) ? list : []) {
      if (row && typeof row.email === 'string' && LABELS[row.level]) map.set(row.email.trim().toLowerCase(), row.level);
    }
    return map;
  }

  // The extra request after Chatwoot's own save, or null when there is nothing to do.
  //   add form:  only Manager needs us (Administrator and Agent are plain native roles)
  //   edit form: whenever the person chose a different level than they had
  function planPush({ mode, initial, chosen }) {
    if (!LABELS[chosen]) return null;
    if (mode === 'add') return chosen === 'manager' ? { level: 'manager' } : null;
    return chosen !== initial ? { level: chosen } : null;
  }

  function errorMessage(error) {
    const e = error || {};
    const code = e.body && typeof e.body.error === 'string' ? e.body.error : '';
    if (TEXT.errors[code]) return TEXT.errors[code];
    if (e.status === 401) return TEXT.errors.session_expired;
    if (e.status === 403) return TEXT.errors.forbidden;
    if (e.status === 404) return TEXT.errors.not_found;
    if (e.status === 0) return TEXT.errors.network;
    return TEXT.errors.unknown;
  }

  function normText(node) {
    return String((node && node.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  function hasClass(el, name) {
    return !!(el && el.classList && el.classList.contains(name));
  }

  function tagOf(el) {
    return el && el.tagName ? String(el.tagName).toUpperCase() : '';
  }

  function walk(node, fn) {
    if (!node) return;
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i += 1) {
      fn(kids[i]);
      walk(kids[i], fn);
    }
  }

  function findAll(node, predicate) {
    const out = [];
    walk(node, (el) => { if (predicate(el)) out.push(el); });
    return out;
  }

  function optionValues(select) {
    return Array.prototype.filter.call(select.children || [], (o) => tagOf(o) === 'OPTION').map((o) => String(o.value));
  }

  // Chatwoot's Role select: it offers exactly administrator and agent.
  function isNativeRoleSelect(el) {
    if (tagOf(el) !== 'SELECT' || hasClass(el, CLASS.select)) return false;
    const values = optionValues(el);
    return values.includes('administrator') && values.includes('agent');
  }

  function emailInput(form) {
    return findAll(form, (el) => tagOf(el) === 'INPUT' && String(el.type).toLowerCase() === 'email')[0] || null;
  }

  function onlyEmailIn(el) {
    const found = normText(el).match(EMAIL) || [];
    return found.length === 1 ? found[0].toLowerCase() : null;
  }

  // The row of the person whose button was clicked: the nearest ancestor that holds exactly one email.
  function emailOfClick(target) {
    let button = target;
    let depth = 0;
    while (button && tagOf(button) !== 'BUTTON' && depth < 6) {
      button = button.parentNode;
      depth += 1;
    }
    if (!button || tagOf(button) !== 'BUTTON') return null;
    let el = button.parentNode;
    for (let i = 0; el && i < 8; i += 1) {
      const email = onlyEmailIn(el);
      if (email) return email;
      el = el.parentNode;
    }
    return null;
  }

  // --- the agents page enhancer ---------------------------------------------------------------------------

  // deps: { document, request(method, accountId, body?) -> Promise<body>, setTimeout?, now? }
  function createAgentsManager(deps) {
    const doc = deps.document;
    const request = deps.request;
    const later = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
    const now = deps.now || (() => Date.now());

    const state = {
      accountId: null,
      loaded: false,
      loading: false,
      blocked: false,
      failedAt: 0,
      levels: new Map(),
      rememberedEmail: null,
      forms: new WeakMap()
    };

    function view() {
      return doc.defaultView || null;
    }

    // --- messages ------------------------------------------------------------------------------------------

    function toast(message, isError) {
      const node = doc.createElement('div');
      node.className = isError ? `${CLASS.toast} ${CLASS.toastError}` : CLASS.toast;
      node.setAttribute('role', 'status');
      node.textContent = message;
      (doc.body || doc.documentElement).appendChild(node);
      later(() => { if (node.parentNode) node.parentNode.removeChild(node); }, TOAST_MS);
      return node;
    }

    // --- levels ------------------------------------------------------------------------------------------------

    async function loadLevels(accountId) {
      if (state.loading) return;
      state.loading = true;
      try {
        const body = await request('GET', accountId);
        state.levels = levelsByEmail(body && body.levels);
        state.loaded = true;
        state.blocked = false;
        state.failedAt = 0;
      } catch (error) {
        state.loaded = false;
        state.failedAt = now();
        // 401/403: not an administrator (or logged out). Never show the dropdown then.
        state.blocked = !!(error && (error.status === 401 || error.status === 403));
      } finally {
        state.loading = false;
      }
    }

    // --- the form select ---------------------------------------------------------------------------------------

    function fireChange(el) {
      const w = view();
      if (!w || typeof w.Event !== 'function') return;
      el.dispatchEvent(new w.Event('input', { bubbles: true }));
      el.dispatchEvent(new w.Event('change', { bubbles: true }));
    }

    function buildSelect(initial, native) {
      const wrap = doc.createElement('div');
      wrap.className = CLASS.wrap;
      const select = doc.createElement('select');
      select.className = CLASS.select;
      select.setAttribute('aria-label', 'Level');
      for (const level of LEVELS) {
        const option = doc.createElement('option');
        option.value = level.value;
        option.textContent = level.label;
        select.appendChild(option);
      }
      select.value = initial;
      select.addEventListener('change', () => {
        const wanted = nativeRoleFor(select.value);
        if (native.value !== wanted) {
          native.value = wanted;
          fireChange(native);
        }
      });
      wrap.appendChild(select);
      return { wrap, select };
    }

    function enhanceForm(form, native) {
      if (state.forms.has(form)) return;
      const email = emailInput(form);
      const mode = email ? 'add' : 'edit';
      let rowEmail = null;
      if (mode === 'edit') {
        rowEmail = state.rememberedEmail;
        // An edit form without a known person cannot be saved by email: leave Chatwoot's own select alone.
        if (!rowEmail) return;
      }
      const stored = mode === 'edit' ? state.levels.get(rowEmail) : null;
      const initial = mode === 'add' ? 'agent' : levelFor(native.value, stored);
      const built = buildSelect(initial, native);
      const parent = native.parentNode;
      if (!parent) return;
      parent.insertBefore(built.wrap, native.nextSibling || null);
      native.classList.add(CLASS.hidden);
      // the native select shows what the stored level implies
      const wanted = nativeRoleFor(initial);
      if (native.value !== wanted) {
        native.value = wanted;
        fireChange(native);
      }
      state.forms.set(form, { select: built.select, mode, initial, rowEmail });
    }

    function enhanceForms() {
      const natives = findAll(doc.body || doc.documentElement, isNativeRoleSelect);
      for (const native of natives) {
        let form = native.parentNode;
        while (form && tagOf(form) !== 'FORM') form = form.parentNode;
        if (form) enhanceForm(form, native);
      }
    }

    // --- people list: show Manager where the stored level says so -----------------------------------------------

    function relabelRows() {
      if (state.levels.size === 0) return;
      walk(doc.body || doc.documentElement, (el) => {
        if (tagOf(el) !== 'SPAN' || (el.children || []).length > 0) return;
        const text = normText(el);
        if (!EMAIL_ONLY.test(text)) return;
        const level = state.levels.get(text.toLowerCase());
        if (!level) return;
        const parent = el.parentNode;
        for (const sibling of (parent && parent.children) || []) {
          if (sibling === el || tagOf(sibling) !== 'SPAN' || (sibling.children || []).length > 0) continue;
          const role = normText(sibling).toLowerCase();
          if (role !== 'administrator' && role !== 'agent' && role !== 'manager') continue;
          if (role !== level) sibling.textContent = LABELS[level];
          break;
        }
      });
    }

    // --- saving -------------------------------------------------------------------------------------------------

    function push(email, level, attemptsLeft) {
      request('PATCH', state.accountId, { email, level }).then(async () => {
        toast(TEXT.saved(LABELS[level]), false);
        state.loaded = false;
        await loadLevels(state.accountId);
        relabelRows();
      }, (error) => {
        // The person may not exist yet right after "Add agent": try again a few times.
        if (error && error.status === 404 && attemptsLeft > 0) {
          later(() => push(email, level, attemptsLeft - 1), PUSH_RETRY_MS);
          return;
        }
        toast(errorMessage(error), true);
      });
    }

    function onSubmit(event) {
      const form = event && event.target;
      const info = form && state.forms.get(form);
      if (!info) return;
      const email = info.mode === 'add' ? String((emailInput(form) || {}).value || '').trim().toLowerCase() : info.rowEmail;
      const plan = planPush({ mode: info.mode, initial: info.initial, chosen: info.select.value });
      if (!plan || !email) return;
      later(() => push(email, plan.level, PUSH_RETRIES), PUSH_DELAY_MS);
    }

    function onClick(event) {
      const email = emailOfClick(event && event.target);
      if (email) state.rememberedEmail = email;
    }

    // --- one look at the page -----------------------------------------------------------------------------------

    function check(pathname) {
      if (!isAgentsPage(pathname)) return false;
      const accountId = accountIdOf(pathname);
      if (state.accountId !== accountId) {
        state.accountId = accountId;
        state.loaded = false;
        state.blocked = false;
        state.failedAt = 0;
        state.levels = new Map();
      }
      if (!state.loaded) {
        const retryOk = !state.failedAt || (!state.blocked && now() - state.failedAt > RELOAD_AFTER_FAIL_MS);
        if (!state.blocked && !state.loading && retryOk) {
          loadLevels(accountId).then(() => { if (state.loaded) { enhanceForms(); relabelRows(); } });
        }
        return false;
      }
      enhanceForms();
      relabelRows();
      return true;
    }

    return { state, check, onSubmit, onClick, loadLevels, toast };
  }

  // --- the browser side --------------------------------------------------------------------------------------------

  function createRequest(win) {
    return async function request(method, accountId, body) {
      const session = L.readSession(win.document.cookie);
      if (!session) {
        const error = new Error('http 401');
        error.status = 401;
        throw error;
      }
      let response;
      try {
        response = await win.fetch(`/api/v1/accounts/${accountId}/ariful/levels`, {
          method,
          headers: L.authHeaders(session),
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store'
        });
      } catch {
        const error = new Error('http 0');
        error.status = 0;
        throw error;
      }
      const parsed = L.parseResponseBody(await response.text());
      if (!response.ok) {
        const error = new Error(`http ${response.status}`);
        error.status = response.status;
        error.body = parsed;
        throw error;
      }
      return parsed;
    };
  }

  function boot(win, options) {
    const doc = win.document;
    if (!doc || !L || win.ArifulAgentsManager) return null;
    const opts = options || {};
    const manager = createAgentsManager({
      document: doc,
      request: opts.request || createRequest(win),
      setTimeout: (fn, ms) => win.setTimeout(fn, ms),
      now: opts.now
    });
    let scheduled = null;

    function check() {
      scheduled = null;
      manager.check(win.location && win.location.pathname);
    }

    function schedule() {
      if (scheduled !== null) return;
      scheduled = win.setTimeout(check, CHECK_DELAY_MS);
    }

    doc.addEventListener('submit', manager.onSubmit, true);
    doc.addEventListener('click', manager.onClick, true);
    let observer = null;
    if (typeof win.MutationObserver === 'function') {
      observer = new win.MutationObserver(schedule);
      observer.observe(doc.body || doc.documentElement, { childList: true, subtree: true });
    }
    const poll = win.setInterval(schedule, POLL_MS);

    win.ArifulAgentsManager = {
      manager,
      check,
      stop() {
        if (observer) observer.disconnect();
        win.clearInterval(poll);
        doc.removeEventListener('submit', manager.onSubmit, true);
        doc.removeEventListener('click', manager.onClick, true);
      }
    };
    schedule();
    return win.ArifulAgentsManager;
  }

  const api = {
    LEVELS, LABELS, TEXT, CLASS, TOAST_MS,
    isAgentsPage, accountIdOf, nativeRoleFor, levelFor, levelsByEmail, planPush, errorMessage,
    isNativeRoleSelect, emailOfClick, createAgentsManager, createRequest, boot
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ArifulAgentsManagerModule = api;

  if (typeof window !== 'undefined' && root === window && root.document && !(typeof module !== 'undefined' && module.exports)) boot(root);
})(typeof window !== 'undefined' ? window : globalThis);

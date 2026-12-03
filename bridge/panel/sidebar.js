// The Lead Panel inside Chatwoot's RIGHT sidebar (the Contact panel), without rebuilding Chatwoot.
// Loaded on EVERY dashboard page (see docs/dashboard-scripts-ui-tweaks.md), after logic.js.
//
//   * It watches the conversation page (MutationObserver). When a conversation is open and the
//     right contact sidebar is found, it puts our panel at the TOP of that sidebar.
//   * If the sidebar cannot be found, it does nothing at all. The "Lead Panel" tab (the
//     Dashboard App iframe, bridge/panel/index.html) stays as the fallback.
//   * All decisions (what to write, in which order, which warning) are in logic.js, the same
//     functions panel.js uses. This file draws the result and performs the requests with the
//     agent's own session cookie, same origin, exactly as panel.js does. Nothing is stored.
//
// Everything is built with createElement and textContent: nothing from Chatwoot or the bridge is
// ever put in as HTML, and there is no inline style.

(function (root) {
  'use strict';

  const L = root.PanelLogic || (typeof require === 'function' ? require('./logic') : null);
  const SLA = root.SlaLogic || (typeof require === 'function' ? require('./sla-logic') : null);

  const TEXT = {
    title: 'Lead Panel',
    refresh: 'Refresh',
    settings: 'Settings',
    loading: 'Loading…',
    loadFailed: 'Could not load this chat. Tap Refresh.',
    tabs: { profile: 'Profile', stage: 'Stage', order: 'Order', followup: 'Follow-up', journey: 'Journey' },
    journeyTitle: 'Customer journey',
    journeyEmpty: 'Nothing recorded for this customer yet.',
    journeyFailed: 'The journey could not be loaded. Tap Refresh.',
    linkOrders: 'Orders',
    linkTemplates: 'Send a WhatsApp template',

    profile: {
      name: 'Name',
      phone: 'Phone',
      whatsapp: 'WhatsApp',
      email: 'Email',
      address: 'Address',
      source: 'Lead source',
      adId: 'Ad ID',
      none: '—'
    },
    call: 'Call',
    message: 'WhatsApp Message',
    waCall: 'WhatsApp Call',
    askPermission: 'Ask call permission',
    callNeedsPermission: 'Ask permission first, then call.',
    callOtherChat: 'A call is running in another chat.',
    permissionSent: 'Permission request sent.',
    noPhone: 'No phone number.',

    stageTitle: 'Stage',
    stageNone: 'No stage yet.',
    amountTitle: 'Order amount (BDT)',
    amountHint: 'Add the amount to confirm the order.',
    amountSave: 'Save and confirm',
    amountCancel: 'Cancel',
    amountPlaceholder: 'e.g. 1500',
    amountInvalid: 'Type the amount as a number, e.g. 1500.',

    labelsTitle: 'Labels',
    labelsNone: 'No labels yet.',
    newLabel: '+ New label',
    newLabelName: 'Label name',
    newLabelColor: 'Color',
    newLabelSave: 'Create label',
    newLabelCancel: 'Cancel',
    labelEmpty: 'Type a label name (2 or more letters or numbers).',
    labelExists: 'This label already exists.',
    labelCreated: 'Label created. Tap it to add.',
    labelSaved: 'Labels updated.',

    orderTitle: 'Order value (BDT)',
    orderSave: 'Save',
    orderHint: 'Sent to Meta with the Purchase event.',
    orderSaved: 'Order value saved.',
    orderSame: 'This value is already saved.',
    orderInvalid: 'Type the value as a number, e.g. 1500.',
    noContact: 'No contact on this chat.',

    followTitle: 'Follow-up',
    date: 'Date',
    note: 'Note',
    notePlaceholder: 'What to do (optional)',
    today: 'Today',
    tomorrow: 'Tomorrow',
    in3days: '3 days',
    save: 'Save',
    clear: 'Clear',
    followSaved: 'Follow-up saved.',
    followSavedPast: 'Saved. That date is in the past, so the reminder comes at the next check.',
    followCleared: 'Follow-up cleared.',
    followErrors: {
      note_without_date: 'Pick a date for the note.',
      bad_date: 'The date is not valid.',
      note_too_long: 'The note is too long.'
    },

    stageSaved: (name) => `Stage saved: ${name}`,
    stageAndValueSaved: (name) => `Amount and stage saved: ${name}`,

    errors: {
      session_expired: 'You are logged out. Reload the page and log in.',
      forbidden: 'You are not allowed to do this.',
      not_found: 'Chat or contact not found.',
      invalid: 'Chatwoot did not accept this. Check it and try again.',
      server: 'Server problem. Try again in a moment.',
      network: 'Network problem. Try again.',
      unknown: 'Something went wrong. Try again.'
    }
  };

  // Where Chatwoot's right contact sidebar is. In Chatwoot v4.20.2 (read from its source,
  // app/javascript/dashboard/routes/dashboard/conversation/ContactPanel.vue) the Contact panel is
  // `<div class="w-full">` whose children are the "Contact" header, the contact card and
  // `<div class="px-2 pb-8 list-group">`. Only that panel has `.list-group`, so the panel's own
  // root is the PARENT of `.list-group`. The other entries are older/alternative names. If none
  // matches, nothing is injected (the iframe tab is the fallback).
  const SIDEBAR_SELECTORS = [
    { selector: '.list-group', parent: true },
    { selector: '.conversation-sidebar-wrap' },
    { selector: '.contact--panel' }
  ];
  const CHECK_DELAY_MS = 150;
  const POLL_MS = 1500;

  // --- finding the sidebar ------------------------------------------------------------------------

  function findSidebar(doc) {
    for (const candidate of SIDEBAR_SELECTORS) {
      let found = null;
      try {
        found = doc.querySelector(candidate.selector);
      } catch {
        found = null;
      }
      if (found && candidate.parent) found = found.parentNode || null;
      if (found) return found;
    }
    return null;
  }

  // --- the panel -------------------------------------------------------------------------------------

  // deps: { document, request(operation, args) -> Promise<body>, now?, getCallWidget?() }
  function createSidebar(deps) {
    const doc = deps.document;
    const request = deps.request;
    const getCallWidget = deps.getCallWidget || (() => null);

    const state = {
      ctx: null,
      profile: null,
      tab: 'profile',
      stage: '',
      orderValue: null,
      followUpDate: '',
      followUpNote: '',
      labels: [],
      accountLabels: null,
      labelColor: L.LABEL_COLORS[0],
      newLabelOpen: false,
      newLabelName: '',
      callPerm: null,
      sla: null,
      journey: null,
      pendingStage: null,
      busy: false,
      loadToken: 0
    };

    // --- small DOM helpers ---

    function el(tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function button(className, label, onClick) {
      const node = el('button', className, label);
      node.type = 'button';
      if (onClick) node.addEventListener('click', onClick);
      return node;
    }

    function input(type, className, placeholder) {
      const node = el('input', className);
      node.type = type;
      if (placeholder) node.setAttribute('placeholder', placeholder);
      return node;
    }

    function field(labelText, control) {
      const wrap = el('label', 'ariful-sb-field');
      wrap.appendChild(el('span', 'ariful-sb-field-label', labelText));
      wrap.appendChild(control);
      return wrap;
    }

    // --- skeleton (built once; the tab bodies are redrawn) ---

    const container = el('section', 'ariful-sb');
    container.setAttribute('aria-label', TEXT.title);

    const header = el('div', 'ariful-sb-head');
    header.appendChild(el('h3', 'ariful-sb-title', TEXT.title));
    const headRight = el('div', 'ariful-sb-head-right');
    // The Settings link is for Chatwoot administrators only: it stays hidden until the bridge says this
    // agent is one (GET /panel/api/settings/me answers 404 to everybody else).
    const settingsLink = el('a', 'ariful-sb-settings', TEXT.settings);
    settingsLink.hidden = true;
    settingsLink.target = '_blank';
    settingsLink.rel = 'noopener noreferrer';
    headRight.appendChild(settingsLink);
    const refreshButton = button('ariful-sb-refresh', TEXT.refresh, () => reload());
    headRight.appendChild(refreshButton);
    header.appendChild(headRight);
    container.appendChild(header);

    // The first-response SLA badge (our own simple SLA, sla-logic.js): hidden when the inbox has no target.
    const slaLine = el('p', 'ariful-sb-sla');
    slaLine.hidden = true;
    slaLine.setAttribute('role', 'status');
    container.appendChild(slaLine);

    const tabBar = el('div', 'ariful-sb-tabs');
    tabBar.setAttribute('role', 'tablist');
    const tabButtons = {};
    for (const key of ['profile', 'stage', 'order', 'followup', 'journey']) {
      const tab = button('ariful-sb-tab', TEXT.tabs[key], () => selectTab(key));
      tab.setAttribute('role', 'tab');
      tabButtons[key] = tab;
      tabBar.appendChild(tab);
    }
    container.appendChild(tabBar);

    const statusLine = el('p', 'ariful-sb-status');
    statusLine.setAttribute('role', 'status');
    const body = el('div', 'ariful-sb-body');
    container.appendChild(body);
    container.appendChild(statusLine);

    // --- SLA badge ---

    function updateSla() {
      const info = state.sla;
      if (!SLA || !info) {
        slaLine.hidden = true;
        return;
      }
      const result = SLA.evaluate(info.conversation, info.targets[String(info.conversation.inbox_id)], Number(deps.now ? deps.now() : Date.now()));
      slaLine.hidden = result.state === 'none';
      slaLine.className = `ariful-sb-sla ${result.state}`;
      slaLine.textContent = result.label;
    }

    async function loadSla(ctx, conversation) {
      try {
        const answer = await request('slaGet', { accountId: ctx.accountId });
        if (!stillCurrent(ctx)) return;
        const targets = answer && answer.targets && typeof answer.targets === 'object' ? answer.targets : {};
        state.sla = {
          conversation: { created_at: conversation.created_at, first_reply_created_at: conversation.first_reply_created_at, inbox_id: conversation.inbox_id },
          targets
        };
      } catch {
        if (stillCurrent(ctx)) state.sla = null;
      }
      updateSla();
    }

    // --- status and busy ---

    function setStatus(kind, message) {
      statusLine.className = kind ? `ariful-sb-status ${kind}` : 'ariful-sb-status';
      statusLine.textContent = message || '';
    }

    function setBusy(value) {
      state.busy = value;
      container.className = value ? 'ariful-sb ariful-sb-busy' : 'ariful-sb';
      refreshButton.disabled = value;
    }

    // Runs one action at a time, shows what went wrong in plain words, and always unlocks.
    async function run(task) {
      if (state.busy) return;
      setBusy(true);
      setStatus('', '');
      try {
        await task();
      } catch (error) {
        const code = L.describeHttpError(error && error.status);
        setStatus('error', TEXT.errors[code] || TEXT.errors.unknown);
      } finally {
        setBusy(false);
        draw();
      }
    }

    // Every action works on the chat that was open when the agent tapped, never on whatever is
    // open when the answer comes back.
    function stillCurrent(ctx) {
      return Boolean(state.ctx) && state.ctx.conversationId === ctx.conversationId;
    }

    // --- drawing ---

    function selectTab(key) {
      state.tab = key;
      state.pendingStage = null;
      draw();
    }

    function draw() {
      for (const key of Object.keys(tabButtons)) {
        const on = key === state.tab;
        tabButtons[key].className = on ? 'ariful-sb-tab on' : 'ariful-sb-tab';
        tabButtons[key].setAttribute('aria-selected', String(on));
      }
      body.replaceChildren();
      if (!state.ctx) {
        body.appendChild(el('p', 'ariful-sb-note', TEXT.loading));
        return;
      }
      if (state.tab === 'profile') drawProfile();
      else if (state.tab === 'stage') drawStage();
      else if (state.tab === 'order') drawOrder();
      else if (state.tab === 'journey') drawJourney();
      else drawFollowUp();
    }

    function infoRow(label, value, href) {
      const row = el('div', 'ariful-sb-info');
      row.appendChild(el('span', 'ariful-sb-info-label', label));
      if (value && href) {
        const link = el('a', 'ariful-sb-info-value', value);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        row.appendChild(link);
      } else {
        row.appendChild(el('span', value ? 'ariful-sb-info-value' : 'ariful-sb-info-value none', value || TEXT.profile.none));
      }
      return row;
    }

    function drawProfile() {
      const p = state.profile || L.profileInfo({});
      const links = L.phoneLinks(p.phone);
      const waLinks = L.phoneLinks(p.whatsapp);
      const card = el('div', 'ariful-sb-card');
      card.appendChild(infoRow(TEXT.profile.name, p.name));
      card.appendChild(infoRow(TEXT.profile.phone, p.phone, links.tel));
      card.appendChild(infoRow(TEXT.profile.whatsapp, p.whatsapp, waLinks.wa));
      card.appendChild(infoRow(TEXT.profile.email, p.email, p.email ? `mailto:${p.email}` : null));
      card.appendChild(infoRow(TEXT.profile.address, p.address));
      card.appendChild(infoRow(TEXT.profile.source, p.leadSource));
      card.appendChild(infoRow(TEXT.profile.adId, p.adId));
      body.appendChild(card);

      const actions = el('div', 'ariful-sb-actions');
      if (links.tel) {
        const call = el('a', 'ariful-sb-btn ariful-sb-call', TEXT.call);
        call.href = links.tel;
        actions.appendChild(call);
      }
      const chatLinks = L.phoneLinks(state.ctx.phone);
      if (chatLinks.wa) {
        const message = el('a', 'ariful-sb-btn ariful-sb-message', TEXT.message);
        message.href = chatLinks.wa;
        message.target = '_blank';
        message.rel = 'noopener noreferrer';
        actions.appendChild(message);
      }
      if (!links.tel) actions.appendChild(el('p', 'ariful-sb-note', TEXT.noPhone));
      body.appendChild(actions);

      drawWhatsAppCall();
    }

    // WhatsApp Call: only when calling is on (the always-on call widget exists) and the bridge
    // says so for this WhatsApp chat. The call runs in the widget's controller, as in the panel.
    function drawWhatsAppCall() {
      const widget = getCallWidget();
      const view = state.callPerm;
      if (!widget || !widget.controller || !view || !view.enabled) return;
      if (!L.supportsCallPermission(state.ctx.channel)) return;

      const box = el('div', 'ariful-sb-actions');
      const allowed = view.status === 'temporary' || view.status === 'permanent';
      const ctx = state.ctx;
      const call = widget.controller.getState();
      const busyElsewhere = widget.controller.isBusy() && call.conversationId !== ctx.conversationId;

      if (allowed) {
        const start = button('ariful-sb-btn ariful-sb-wacall', TEXT.waCall, () => {
          widget.controller.start({ accountId: ctx.accountId, conversationId: ctx.conversationId });
        });
        start.disabled = state.busy || widget.controller.isBusy();
        box.appendChild(start);
        if (busyElsewhere) box.appendChild(el('p', 'ariful-sb-note', TEXT.callOtherChat));
      } else {
        const ask = button('ariful-sb-btn ariful-sb-wacall', TEXT.askPermission, onAskPermission);
        ask.disabled = state.busy || !view.canRequest;
        box.appendChild(ask);
        box.appendChild(el('p', 'ariful-sb-note', TEXT.callNeedsPermission));
      }
      body.appendChild(box);
    }

    function onAskPermission() {
      const ctx = state.ctx;
      if (!ctx) return;
      run(async () => {
        await request('callPermissionRequest', { accountId: ctx.accountId, conversationId: ctx.conversationId });
        if (!stillCurrent(ctx)) return;
        setStatus('ok', TEXT.permissionSent);
        await loadCallPermission(ctx);
      });
    }

    // --- stage ---

    function drawStage() {
      const card = el('div', 'ariful-sb-card');
      card.appendChild(el('h4', 'ariful-sb-h', TEXT.stageTitle));
      const chips = el('div', 'ariful-sb-stages');
      for (const stage of L.STAGES) {
        const selected = state.stage === stage.key;
        const name = L.stageName(stage.key);
        const chip = button(selected ? 'ariful-sb-stage on' : 'ariful-sb-stage', selected ? `✓ ${name}` : name, () => onStageClick(stage.key));
        chip.style.setProperty('--c', stage.color);
        chip.setAttribute('aria-pressed', String(selected));
        chips.appendChild(chip);
      }
      card.appendChild(chips);
      if (!state.stage) card.appendChild(el('p', 'ariful-sb-note', TEXT.stageNone));

      if (state.pendingStage) {
        const box = el('div', 'ariful-sb-amount');
        box.appendChild(el('h4', 'ariful-sb-h', TEXT.amountTitle));
        box.appendChild(el('p', 'ariful-sb-note', TEXT.amountHint));
        const amount = input('text', 'ariful-sb-input ariful-sb-amount-input', TEXT.amountPlaceholder);
        amount.setAttribute('inputmode', 'decimal');
        box.appendChild(amount);
        const row = el('div', 'ariful-sb-row');
        row.appendChild(button('ariful-sb-btn primary ariful-sb-amount-save', TEXT.amountSave, () => onAmountConfirm(amount)));
        row.appendChild(button('ariful-sb-btn ariful-sb-amount-cancel', TEXT.amountCancel, () => { state.pendingStage = null; draw(); }));
        box.appendChild(row);
        card.appendChild(box);
      }
      body.appendChild(card);

      drawLabels();
    }

    // Tap a stage. Converted with no order value opens the small amount box first.
    function onStageClick(stageKey) {
      const ctx = state.ctx;
      if (!ctx) return;
      state.pendingStage = null;
      const plan = L.planStageChange({ stage: stageKey, currentStage: state.stage, typedText: '', storedValue: state.orderValue });
      if (plan.action === 'warn_no_value') {
        state.pendingStage = stageKey;
        setStatus('', '');
        draw();
      } else if (plan.action === 'save_stage') {
        run(async () => {
          await saveStage(ctx, stageKey);
          if (stillCurrent(ctx)) setStatus('ok', TEXT.stageSaved(L.stageName(stageKey)));
        });
      }
    }

    // The amount box: save the value FIRST, then the stage (the bridge reads the value from the
    // webhook the stage change causes; it then sends Purchase).
    function onAmountConfirm(amountInput) {
      const ctx = state.ctx;
      const stageKey = state.pendingStage;
      if (!ctx || !stageKey) return;
      const plan = L.planStageChange({ stage: stageKey, currentStage: state.stage, typedText: amountInput.value, storedValue: state.orderValue });
      if (plan.action === 'invalid_value' || plan.action === 'warn_no_value') {
        setStatus('error', TEXT.amountInvalid);
        return;
      }
      if (!ctx.contactId) {
        setStatus('error', TEXT.noContact);
        return;
      }
      state.pendingStage = null;
      run(async () => {
        if (plan.action === 'save_value_then_stage') await saveOrderValue(ctx, plan.value);
        await saveStage(ctx, stageKey);
        if (stillCurrent(ctx)) setStatus('ok', TEXT.stageAndValueSaved(L.stageName(stageKey)));
      });
    }

    async function saveStage(ctx, stageKey) {
      await request('setConversationAttributes', {
        accountId: ctx.accountId,
        conversationId: ctx.conversationId,
        attributes: { meta_lead_stage: stageKey }
      });
      if (stillCurrent(ctx)) state.stage = stageKey;
    }

    async function saveOrderValue(ctx, value) {
      await request('setContactAttributes', {
        accountId: ctx.accountId,
        contactId: ctx.contactId,
        attributes: { order_value_bdt: value }
      });
      if (stillCurrent(ctx)) state.orderValue = value;
    }

    // --- labels ---

    function drawLabels() {
      const card = el('div', 'ariful-sb-card');
      card.appendChild(el('h4', 'ariful-sb-h', TEXT.labelsTitle));
      const chips = L.labelChips(state.accountLabels, state.labels);
      const list = el('div', 'ariful-sb-chips');
      for (const chip of chips) {
        const node = button(chip.on ? 'ariful-sb-chip on' : 'ariful-sb-chip', chip.on ? `✓ ${chip.title}` : chip.title, () => onLabelClick(chip.title));
        node.style.setProperty('--c', chip.color);
        node.style.setProperty('--t', L.contrastText(chip.color));
        node.setAttribute('aria-pressed', String(chip.on));
        list.appendChild(node);
      }
      card.appendChild(list);
      if (chips.length === 0) card.appendChild(el('p', 'ariful-sb-note', TEXT.labelsNone));

      if (state.newLabelOpen) {
        const box = el('div', 'ariful-sb-newlabel');
        const name = input('text', 'ariful-sb-input ariful-sb-newlabel-name', TEXT.newLabelName);
        name.value = state.newLabelName;
        name.addEventListener('input', () => { state.newLabelName = name.value; });
        box.appendChild(field(TEXT.newLabelName, name));
        const colors = el('div', 'ariful-sb-colors');
        colors.setAttribute('aria-label', TEXT.newLabelColor);
        for (const color of L.LABEL_COLORS) {
          const swatch = button(color === state.labelColor ? 'ariful-sb-color on' : 'ariful-sb-color', '', () => { state.labelColor = color; draw(); });
          swatch.style.setProperty('--c', color);
          swatch.setAttribute('aria-label', color);
          swatch.setAttribute('aria-pressed', String(color === state.labelColor));
          colors.appendChild(swatch);
        }
        box.appendChild(colors);
        const row = el('div', 'ariful-sb-row');
        row.appendChild(button('ariful-sb-btn primary ariful-sb-newlabel-save', TEXT.newLabelSave, () => onCreateLabel(name)));
        row.appendChild(button('ariful-sb-btn ariful-sb-newlabel-cancel', TEXT.newLabelCancel, () => { state.newLabelOpen = false; draw(); }));
        box.appendChild(row);
        card.appendChild(box);
      } else {
        card.appendChild(button('ariful-sb-btn ariful-sb-newlabel-open', TEXT.newLabel, () => { state.newLabelOpen = true; draw(); }));
      }
      body.appendChild(card);
    }

    // Full-list replace, as panel.js does: read the list now, change one label, write it all back.
    function onLabelClick(title) {
      const ctx = state.ctx;
      if (!ctx) return;
      run(async () => {
        const fresh = await request('conversationLabels', { accountId: ctx.accountId, conversationId: ctx.conversationId });
        const current = fresh && Array.isArray(fresh.payload) ? fresh.payload : state.labels;
        const next = L.toggleLabel(current, title);
        const saved = await request('setConversationLabels', { accountId: ctx.accountId, conversationId: ctx.conversationId, labels: next });
        if (!stillCurrent(ctx)) return;
        state.labels = saved && Array.isArray(saved.payload) ? saved.payload : next;
        setStatus('ok', TEXT.labelSaved);
      });
    }

    function onCreateLabel(nameInput) {
      const ctx = state.ctx;
      if (!ctx) return;
      const plan = L.planNewLabel({ title: nameInput.value, color: state.labelColor, existing: state.accountLabels });
      if (!plan.ok) {
        setStatus('error', plan.reason === 'exists' ? TEXT.labelExists : TEXT.labelEmpty);
        return;
      }
      run(async () => {
        const created = await request('createLabel', { accountId: ctx.accountId, title: plan.title, color: plan.color });
        if (!stillCurrent(ctx)) return;
        const label = created && typeof created === 'object' && created.title ? created : { title: plan.title, color: plan.color };
        state.accountLabels = [...(Array.isArray(state.accountLabels) ? state.accountLabels : []), label];
        state.newLabelOpen = false;
        state.newLabelName = '';
        setStatus('ok', TEXT.labelCreated);
      });
    }

    // --- order value ---

    function drawOrder() {
      const card = el('div', 'ariful-sb-card');
      card.appendChild(el('h4', 'ariful-sb-h', TEXT.orderTitle));
      const value = input('text', 'ariful-sb-input ariful-sb-order-input', TEXT.amountPlaceholder);
      value.setAttribute('inputmode', 'decimal');
      value.value = state.orderValue === null ? '' : String(state.orderValue);
      value.disabled = !state.ctx.contactId;
      card.appendChild(value);
      const save = button('ariful-sb-btn primary ariful-sb-order-save', TEXT.orderSave, () => onOrderSave(value));
      save.disabled = !state.ctx.contactId;
      card.appendChild(save);
      card.appendChild(el('p', 'ariful-sb-note', state.ctx.contactId ? TEXT.orderHint : TEXT.noContact));
      body.appendChild(card);
    }

    // --- customer journey (GET /panel/api/timeline): ad, first message, stages, labels, calls, notes, order ---

    function drawJourney() {
      const ctx = state.ctx;
      const card = el('div', 'ariful-sb-card');
      card.appendChild(el('h4', 'ariful-sb-h', TEXT.journeyTitle));
      const current = state.journey && state.journey.conversationId === ctx.conversationId ? state.journey : null;
      if (!current) {
        card.appendChild(el('p', 'ariful-sb-note', TEXT.loading));
        request('timelineGet', { accountId: ctx.accountId, conversationId: ctx.conversationId }).then((answer) => {
          if (!stillCurrent(ctx)) return;
          state.journey = { conversationId: ctx.conversationId, events: Array.isArray(answer && answer.events) ? answer.events : [] };
          if (state.tab === 'journey') draw();
        }).catch(() => {
          if (!stillCurrent(ctx)) return;
          state.journey = { conversationId: ctx.conversationId, events: null };
          if (state.tab === 'journey') draw();
        });
      } else if (current.events === null) {
        card.appendChild(el('p', 'ariful-sb-note', TEXT.journeyFailed));
      } else if (current.events.length === 0) {
        card.appendChild(el('p', 'ariful-sb-note', TEXT.journeyEmpty));
      } else {
        const list = el('ol', 'ariful-sb-timeline');
        for (const event of current.events) {
          const item = el('li', `ariful-sb-event ${event.kind}`);
          item.appendChild(el('span', 'ariful-sb-event-time', String(event.at || '').replace('T', ' ').replace(/:dd(.d+)?Z$/, ' UTC')));
          item.appendChild(el('strong', 'ariful-sb-event-title', event.title || ''));
          if (event.detail) item.appendChild(el('span', 'ariful-sb-event-detail', event.detail));
          list.appendChild(item);
        }
        card.appendChild(list);
      }
      for (const [label, path] of [[TEXT.linkOrders, `/panel/orders?account_id=${ctx.accountId}`], [TEXT.linkTemplates, `/panel/templates?account_id=${ctx.accountId}&conversation_id=${ctx.conversationId}`]]) {
        const link = el('a', 'ariful-sb-link', label);
        link.href = path;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.appendChild(link);
      }
      body.appendChild(card);
    }

    function onOrderSave(valueInput) {
      const ctx = state.ctx;
      if (!ctx || !ctx.contactId) return;
      const parsed = L.parseOrderValue(valueInput.value);
      if (!parsed.ok) {
        setStatus('error', TEXT.orderInvalid);
        return;
      }
      if (parsed.value === state.orderValue) {
        setStatus('ok', TEXT.orderSame);
        return;
      }
      run(async () => {
        await saveOrderValue(ctx, parsed.value);
        if (stillCurrent(ctx)) setStatus('ok', TEXT.orderSaved);
      });
    }

    // --- follow-up ---

    function drawFollowUp() {
      const card = el('div', 'ariful-sb-card');
      card.appendChild(el('h4', 'ariful-sb-h', TEXT.followTitle));

      const date = input('date', 'ariful-sb-input ariful-sb-follow-date');
      date.value = state.followUpDate;
      const note = el('textarea', 'ariful-sb-input ariful-sb-follow-note');
      note.setAttribute('rows', '2');
      note.setAttribute('maxlength', String(L.FOLLOW_UP_NOTE_MAX));
      note.setAttribute('placeholder', TEXT.notePlaceholder);
      note.value = state.followUpNote;

      const quick = el('div', 'ariful-sb-quick');
      for (const kind of ['today', 'tomorrow', 'in3days']) {
        quick.appendChild(button(`ariful-sb-btn ariful-sb-quick-${kind}`, TEXT[kind], () => onQuick(kind, note)));
      }
      card.appendChild(quick);
      card.appendChild(field(TEXT.date, date));
      card.appendChild(field(TEXT.note, note));

      const row = el('div', 'ariful-sb-row');
      row.appendChild(button('ariful-sb-btn primary ariful-sb-follow-save', TEXT.save, () => onFollowSave(date.value, note.value)));
      row.appendChild(button('ariful-sb-btn ariful-sb-follow-clear', TEXT.clear, onFollowClear));
      card.appendChild(row);
      body.appendChild(card);
    }

    // Quick buttons: set the date (Dhaka calendar) and save at once with the note as it is now.
    function onQuick(kind, noteInput) {
      const date = L.quickFollowUpDate(kind, deps.now ? deps.now() : undefined);
      if (!date) return;
      onFollowSave(date, noteInput.value);
    }

    function onFollowSave(dateValue, noteValue) {
      const plan = L.planFollowUp({ date: dateValue, note: noteValue, today: L.todayInDhaka(deps.now ? deps.now() : undefined) });
      if (!plan.ok) {
        setStatus('error', TEXT.followErrors[plan.reason] || TEXT.errors.invalid);
        return;
      }
      applyFollowUp(plan, plan.warning === 'past_date' ? TEXT.followSavedPast : TEXT.followSaved);
    }

    function onFollowClear() {
      applyFollowUp(L.planFollowUp({ date: '', note: '' }), TEXT.followCleared);
    }

    function applyFollowUp(plan, doneMessage) {
      const ctx = state.ctx;
      if (!ctx) return;
      run(async () => {
        if (Object.keys(plan.set).length > 0) {
          await request('setConversationAttributes', { accountId: ctx.accountId, conversationId: ctx.conversationId, attributes: plan.set });
        }
        if (plan.remove.length > 0) {
          await request('removeConversationAttributes', { accountId: ctx.accountId, conversationId: ctx.conversationId, keys: plan.remove });
        }
        if (!stillCurrent(ctx)) return;
        state.followUpDate = plan.set.follow_up_date || '';
        state.followUpNote = plan.set.follow_up_note || '';
        setStatus('ok', doneMessage);
      });
    }

    // --- loading ---

    async function loadCallPermission(ctx) {
      state.callPerm = null;
      if (!L.supportsCallPermission(ctx.channel) || !getCallWidget()) return;
      try {
        const answer = await request('callPermissionStatus', { accountId: ctx.accountId, conversationId: ctx.conversationId });
        const view = L.describeCallPermission(answer);
        if (stillCurrent(ctx)) state.callPerm = view.enabled ? view : null;
      } catch {
        if (stillCurrent(ctx)) state.callPerm = null;
      }
    }

    // Loads one chat: its data, the account labels and (WhatsApp, calling on) the call permission.
    async function load({ accountId, conversationId }) {
      const token = state.loadToken + 1;
      state.loadToken = token;
      state.ctx = null;
      state.profile = null;
      state.pendingStage = null;
      state.newLabelOpen = false;
      state.newLabelName = '';
      state.accountLabels = null;
      state.callPerm = null;
      state.sla = null;
      state.journey = null;
      updateSla();
      settingsLink.hidden = true;
      setStatus('', '');
      draw();

      let conversation;
      try {
        conversation = await request('conversationShow', { accountId, conversationId });
      } catch {
        if (token === state.loadToken) {
          body.replaceChildren();
          body.appendChild(el('p', 'ariful-sb-note', TEXT.loadFailed));
        }
        return;
      }
      if (token !== state.loadToken) return;

      const ctx = L.normalizeContext({ conversation }, { fallbackAccountId: accountId });
      if (!ctx) {
        body.replaceChildren();
        body.appendChild(el('p', 'ariful-sb-note', TEXT.loadFailed));
        return;
      }
      state.ctx = ctx;
      state.profile = L.profileInfo(conversation);
      state.stage = ctx.stage;
      state.orderValue = ctx.orderValue;
      state.followUpDate = ctx.followUpDate;
      state.followUpNote = ctx.followUpNote;
      state.labels = ctx.labels;
      draw();

      const [all, admin] = await Promise.allSettled([
        request('accountLabels', { accountId }),
        request('settingsAccess', { accountId }),
        loadCallPermission(ctx),
        loadSla(ctx, conversation)
      ]);
      if (token !== state.loadToken) return;
      if (all.status === 'fulfilled' && all.value && Array.isArray(all.value.payload)) state.accountLabels = all.value.payload;
      if (admin.status === 'fulfilled' && admin.value && admin.value.admin === true) {
        settingsLink.href = `/panel/settings?account_id=${accountId}`;
        settingsLink.hidden = false;
      }
      draw();
    }

    function reload() {
      if (state.ctx) return load({ accountId: state.ctx.accountId, conversationId: state.ctx.conversationId });
      return Promise.resolve();
    }

    draw();

    return {
      element: container,
      load,
      reload,
      updateSla,
      state,
      currentConversationId: () => (state.ctx ? state.ctx.conversationId : null)
    };
  }

  // --- the browser side: request, watching the page ----------------------------------------------------

  // Performs a request built by logic.js. Relative path = this origin only. Same rules as panel.js.
  function createRequest(win) {
    return async function request(operation, args) {
      const built = L.buildRequest(operation, args);
      const session = L.readSession(win.document.cookie);
      if (!session) {
        const error = new Error('http 401');
        error.status = 401;
        throw error;
      }
      let response;
      try {
        response = await win.fetch(built.path, {
          method: built.method,
          headers: L.authHeaders(session),
          body: built.body === undefined ? undefined : JSON.stringify(built.body),
          credentials: 'same-origin',
          cache: 'no-store'
        });
      } catch {
        const error = new Error('http 0');
        error.status = 0;
        throw error;
      }
      const raw = await response.text();
      const parsed = L.parseResponseBody(raw);
      if (!response.ok) {
        const error = new Error(`http ${response.status}`);
        error.status = response.status;
        error.body = parsed;
        throw error;
      }
      return parsed;
    };
  }

  // Watches the page. Each look: is a chat open, is the sidebar there, is our panel in it?
  function boot(win, options) {
    const doc = win.document;
    if (!doc || !L || win.ArifulSidebar) return null;
    const opts = options || {};
    const sidebar = createSidebar({
      document: doc,
      request: opts.request || createRequest(win),
      now: opts.now,
      getCallWidget: () => win.ArifulCallWidget || null
    });
    let shownKey = '';
    let scheduled = null;

    function remove() {
      shownKey = '';
      const node = sidebar.element;
      if (node.parentNode) node.parentNode.removeChild(node);
    }

    function check() {
      scheduled = null;
      const pathname = win.location && win.location.pathname;
      const conversationId = L.conversationIdFromPath(pathname);
      const accountId = L.accountIdFromPath(pathname);
      if (!conversationId || !accountId) {
        remove();
        return;
      }
      const container = findSidebar(doc);
      if (!container) {
        remove();
        return;
      }
      const key = `${accountId}:${conversationId}`;
      const attached = sidebar.element.parentNode === container && container.firstChild === sidebar.element;
      if (!attached) {
        container.insertBefore(sidebar.element, container.firstChild || null);
      }
      if (shownKey !== key) {
        shownKey = key;
        sidebar.load({ accountId, conversationId });
      } else {
        sidebar.updateSla(); // the timer moves on with every look at the page
      }
    }

    function schedule() {
      if (scheduled !== null) return;
      scheduled = win.setTimeout(check, CHECK_DELAY_MS);
    }

    let observer = null;
    if (typeof win.MutationObserver === 'function') {
      observer = new win.MutationObserver(schedule);
      observer.observe(doc.body || doc.documentElement, { childList: true, subtree: true });
    }
    // a single-page app changes the address without any DOM change we could miss, so look now and then too
    const poll = win.setInterval(schedule, POLL_MS);

    win.ArifulSidebar = { sidebar, check, stop() { if (observer) observer.disconnect(); win.clearInterval(poll); remove(); } };
    schedule();
    return win.ArifulSidebar;
  }

  const api = { TEXT, SIDEBAR_SELECTORS, findSidebar, createSidebar, createRequest, boot };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ArifulSidebarModule = api;

  if (typeof window !== 'undefined' && root === window && root.document && !(typeof module !== 'undefined' && module.exports)) boot(root);
})(typeof window !== 'undefined' ? window : globalThis);

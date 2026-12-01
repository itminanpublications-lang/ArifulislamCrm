// Lead Panel: the part that touches the page. All decisions are in logic.js
// (pure, tested); this file draws the result and performs the requests.
//
// Rules this file keeps (the CSP and the same-origin session make them matter):
//   * data from Chatwoot is shown only with textContent / value; there is no
//     innerHTML, no inline style attribute and no third-party script;
//   * a message is used only if BOTH its origin and its source window are the
//     Chatwoot dashboard that embeds this page (logic.js isAllowedMessage);
//   * writes use the logged-in agent's own session headers, read from the
//     dashboard's cookie, on this same origin. Nothing is stored here.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const $ = (id) => document.getElementById(id);

  // --- texts (simple Bengali) ---------------------------------------------

  const TEXT = {
    waiting: 'কনভারসেশনের তথ্য আনা হচ্ছে…',
    noData: 'Chatwoot থেকে তথ্য আসেনি। ওপরের রিফ্রেশ বাটন চাপুন, অথবা ট্যাবটি বন্ধ করে আবার খুলুন।',
    standalone: 'এই পেজ সরাসরি খোলার জন্য নয়। Chatwoot-এ একটি কনভারসেশন খুলে "Lead Panel" ট্যাবে চাপুন।',
    broken: 'প্যানেল ঠিকমতো লোড হয়নি। পেজ রিলোড করুন।',

    stageNone: 'এখনো কোনো স্টেজ বসানো হয়নি।',
    metaNoEvent: 'এই স্টেজে Meta-তে কোনো ইভেন্ট যায় না।',
    metaUnsupported: 'এই ইনবক্স Facebook Messenger বা WhatsApp নয়, তাই Meta-তে কিছু যাবে না।',
    metaEvent: (event) => `Meta-তে যায়: ${event}। একই স্টেজের ইভেন্ট একবারই যায়।`,
    metaPurchase: 'Meta-তে যায়: Purchase (অর্ডার ভ্যালুসহ)। একই স্টেজের ইভেন্ট একবারই যায়।',

    confirmNoValue:
      'অর্ডার ভ্যালু দেওয়া নেই। এই অবস্থায় Converted করলে Meta-তে Purchase ইভেন্ট যাবে না; শুধু কনভারসেশনে একটি প্রাইভেট নোট পড়বে।',
    confirmFix: 'আগে ভ্যালু দিন',
    confirmGo: 'তবুও Converted করুন',

    orderHint: 'Converted করলে এই ভ্যালু Meta-র Purchase ইভেন্টের সাথে যায়।',
    orderInvalid: 'অর্ডার ভ্যালু ঠিক নয়। শুধু সংখ্যা লিখুন (যেমন 1500)।',
    orderSaved: 'অর্ডার ভ্যালু সেভ হয়েছে।',
    orderSame: 'এই ভ্যালু আগেই সেভ করা আছে।',
    orderRetry:
      'স্টেজ আগেই Converted ছিল, ভ্যালু ছিল না। Purchase পাঠাতে অন্য একটি স্টেজ দিয়ে আবার Converted চাপুন।',
    noContact: 'এই কনভারসেশনের কন্টাক্ট পাওয়া যায়নি, তাই ভ্যালু সেভ করা যাবে না।',

    stageSaved: (stage) => `স্টেজ সেভ হয়েছে: ${stage}`,
    stageAndValueSaved: (stage) => `অর্ডার ভ্যালু ও স্টেজ সেভ হয়েছে: ${stage}`,

    labelsHint: 'লেবেল আপনার নিজের কাজের জন্য। এগুলো Meta-তে কিছু পাঠায় না।',
    labelsNone: 'কোনো লেবেল নেই।',
    labelsListFailed: 'সব লেবেলের তালিকা আনা যায়নি; শুধু এই কনভারসেশনের লেবেল দেখাচ্ছে।',
    labelSaved: 'লেবেল আপডেট হয়েছে।',

    followHint: 'তারিখ এলে সিস্টেম কনভারসেশন খুলে একটি প্রাইভেট রিমাইন্ডার নোট দেবে।',
    followSaved: 'ফলো-আপ সেভ হয়েছে।',
    followSavedPast: 'ফলো-আপ সেভ হয়েছে। তারিখটি আজকের আগের, তাই পরের চেকেই রিমাইন্ডার আসবে।',
    followCleared: 'ফলো-আপ মুছে ফেলা হয়েছে।',
    followErrors: {
      note_without_date: 'নোট রাখতে হলে তারিখ দিতে হবে।',
      bad_date: 'তারিখ ঠিক নয়।',
      note_too_long: `নোট ${L ? L.FOLLOW_UP_NOTE_MAX : 500} অক্ষরের বেশি হতে পারবে না।`
    },

    callLink: 'ফোন কল করুন (ডায়ালারে খুলবে)',
    waLink: 'WhatsApp চ্যাট খুলুন',
    contactHint:
      'এগুলো CRM-এর ভেতরের WhatsApp কল নয়। লিংক আপনার ফোনের ডায়ালার বা WhatsApp অ্যাপে খুলবে।',
    noPhone: 'এই কন্টাক্টের ফোন নম্বর নেই।',
    waNoCountry: 'দেশের কোড (+880) ছাড়া নম্বর, তাই WhatsApp লিংক বানানো যায়নি।',

    errors: {
      session_expired: 'লগইনের মেয়াদ শেষ বা লগইন তথ্য নেই। Chatwoot পেজ রিলোড করে আবার লগইন করুন।',
      forbidden: 'এই কাজের অনুমতি আপনার নেই।',
      not_found: 'কনভারসেশন বা কন্টাক্ট পাওয়া যায়নি।',
      invalid: 'Chatwoot এই তথ্য নেয়নি। মানটি দেখে আবার চেষ্টা করুন।',
      server: 'সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
      network: 'নেটওয়ার্ক সমস্যা। আবার চেষ্টা করুন।',
      unknown: 'কিছু একটা ভুল হয়েছে। আবার চেষ্টা করুন।'
    }
  };

  if (!L) {
    const notice = $('notice');
    if (notice) {
      notice.hidden = false;
      notice.textContent = TEXT.broken;
    }
    return;
  }

  // --- state ----------------------------------------------------------------

  const els = {
    notice: $('notice'),
    main: $('main'),
    status: $('status'),
    refresh: $('refresh'),
    contactName: $('contact-name'),
    stages: $('stages'),
    stageHint: $('stage-hint'),
    confirm: $('confirm'),
    confirmText: $('confirm-text'),
    confirmFix: $('confirm-fix'),
    confirmGo: $('confirm-go'),
    order: $('order'),
    orderSave: $('order-save'),
    orderHint: $('order-hint'),
    labels: $('labels'),
    labelsHint: $('labels-hint'),
    followDate: $('follow-date'),
    followNote: $('follow-note'),
    followSave: $('follow-save'),
    followClear: $('follow-clear'),
    followHint: $('follow-hint'),
    contactLinks: $('contact-links'),
    contactHint: $('contact-hint')
  };

  const state = {
    ctx: null,
    stage: '',
    orderValue: null,
    followUpDate: '',
    followUpNote: '',
    labels: [],
    accountLabels: null,
    accountLabelsFailed: false,
    pendingStage: null,
    busy: false,
    // true while the agent has typed something that is not saved yet; a
    // context message from the dashboard must not overwrite it
    dirty: { order: false, followDate: false, followNote: false }
  };

  // --- small DOM helpers ------------------------------------------------------

  function setNotice(message) {
    els.notice.hidden = !message;
    els.notice.textContent = message || '';
  }

  function setStatus(kind, message) {
    els.status.className = kind ? `status ${kind}` : 'status';
    els.status.textContent = message || '';
  }

  function makeButton(className, label) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    return button;
  }

  // --- requests -----------------------------------------------------------------

  function httpError(status) {
    const error = new Error(`http ${status}`);
    error.status = status;
    return error;
  }

  // Performs a request built by logic.js. Relative path = this origin only.
  async function api(request) {
    const session = L.readSession(document.cookie);
    if (!session) throw httpError(401);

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
      throw httpError(0);
    }
    const raw = await response.text();
    if (!response.ok) throw httpError(response.status);
    return L.parseResponseBody(raw);
  }

  // Runs one action at a time, shows what went wrong in plain words, and
  // always unlocks the buttons again.
  async function run(task) {
    if (state.busy) return;
    state.busy = true;
    applyBusy();
    setStatus('', '');
    try {
      await task();
    } catch (error) {
      const code = L.describeHttpError(error && error.status);
      setStatus('error', TEXT.errors[code] || TEXT.errors.unknown);
    } finally {
      state.busy = false;
      applyBusy();
    }
  }

  // --- drawing ------------------------------------------------------------------

  function canWriteContact() {
    return Boolean(state.ctx && state.ctx.contactId);
  }

  function applyBusy() {
    for (const button of document.querySelectorAll('button')) button.disabled = state.busy;
    const noContact = !canWriteContact();
    els.order.disabled = state.busy || noContact;
    els.orderSave.disabled = state.busy || noContact;
    els.followDate.disabled = state.busy;
    els.followNote.disabled = state.busy;
    document.getElementById('app').classList.toggle('busy', state.busy);
  }

  function renderStages() {
    els.stages.replaceChildren();
    for (const stage of L.STAGES) {
      const selected = state.stage === stage.key;
      const button = makeButton(selected ? 'stage-btn on' : 'stage-btn', selected ? `✓ ${stage.key}` : stage.key);
      button.style.setProperty('--c', stage.color);
      button.setAttribute('aria-pressed', String(selected));
      button.addEventListener('click', () => onStageClick(stage.key));
      els.stages.appendChild(button);
    }
  }

  function renderStageHint() {
    const info = L.metaInfo(state.stage, state.ctx);
    let message = '';
    if (info.code === 'none') message = TEXT.stageNone;
    else if (info.code === 'no_event') message = TEXT.metaNoEvent;
    else if (info.code === 'unsupported_channel') message = TEXT.metaUnsupported;
    else message = info.event === 'Purchase' ? TEXT.metaPurchase : TEXT.metaEvent(info.event);
    els.stageHint.textContent = message;
  }

  function renderOrder() {
    if (!state.dirty.order) els.order.value = state.orderValue === null ? '' : String(state.orderValue);
    els.orderHint.textContent = canWriteContact() ? TEXT.orderHint : TEXT.noContact;
  }

  function renderLabels() {
    els.labels.replaceChildren();
    const chips = L.labelChips(state.accountLabels, state.labels);
    for (const chip of chips) {
      const button = makeButton(chip.on ? 'chip on' : 'chip', chip.on ? `✓ ${chip.title}` : chip.title);
      button.style.setProperty('--c', chip.color);
      button.style.setProperty('--t', L.contrastText(chip.color));
      button.setAttribute('aria-pressed', String(chip.on));
      button.addEventListener('click', () => onLabelClick(chip.title));
      els.labels.appendChild(button);
    }
    els.labelsHint.textContent = chips.length === 0
      ? TEXT.labelsNone
      : state.accountLabelsFailed ? `${TEXT.labelsHint} ${TEXT.labelsListFailed}` : TEXT.labelsHint;
    applyBusy();
  }

  function renderFollowUp() {
    if (!state.dirty.followDate) els.followDate.value = state.followUpDate;
    if (!state.dirty.followNote) els.followNote.value = state.followUpNote;
    els.followHint.textContent = TEXT.followHint;
  }

  function renderContact() {
    const ctx = state.ctx;
    els.contactName.textContent = ctx.contactName;
    els.contactLinks.replaceChildren();

    const links = L.phoneLinks(ctx.phone);
    if (!links.tel) {
      els.contactHint.textContent = TEXT.noPhone;
      return;
    }

    // Plain links that open the agent's own phone or WhatsApp. They are not
    // calling inside the CRM and are labelled that way.
    const call = document.createElement('a');
    call.className = 'link-btn';
    call.href = links.tel;
    call.textContent = TEXT.callLink;
    els.contactLinks.appendChild(call);

    if (links.wa) {
      const chat = document.createElement('a');
      chat.className = 'link-btn';
      chat.href = links.wa;
      chat.target = '_blank';
      chat.rel = 'noopener noreferrer';
      chat.textContent = TEXT.waLink;
      els.contactLinks.appendChild(chat);
    }
    els.contactHint.textContent = links.wa ? TEXT.contactHint : `${TEXT.contactHint} ${TEXT.waNoCountry}`;
  }

  function renderAll() {
    renderStages();
    renderStageHint();
    renderOrder();
    renderLabels();
    renderFollowUp();
    renderContact();
    applyBusy();
  }

  function showConfirm(stage) {
    state.pendingStage = stage;
    els.confirmText.textContent = TEXT.confirmNoValue;
    els.confirm.hidden = false;
  }

  function hideConfirm() {
    state.pendingStage = null;
    els.confirm.hidden = true;
  }

  // --- actions ------------------------------------------------------------------

  // Every action works on the conversation that was open when the agent
  // clicked (`ctx`), never on whatever is open when an answer comes back. If
  // the agent has moved on meanwhile, the write still goes to the right
  // conversation and the screen of the new one is left alone.
  function stillCurrent(ctx) {
    return Boolean(state.ctx) && state.ctx.conversationId === ctx.conversationId;
  }

  async function saveStage(ctx, stage) {
    await api(L.buildRequest('setConversationAttributes', {
      accountId: ctx.accountId,
      conversationId: ctx.conversationId,
      attributes: { meta_lead_stage: stage }
    }));
    if (!stillCurrent(ctx)) return;
    state.stage = stage;
    renderStages();
    renderStageHint();
  }

  async function saveOrderValue(ctx, value) {
    await api(L.buildRequest('setContactAttributes', {
      accountId: ctx.accountId,
      contactId: ctx.contactId,
      attributes: { order_value_bdt: value }
    }));
    if (!stillCurrent(ctx)) return;
    state.orderValue = value;
    state.dirty.order = false;
    renderOrder();
  }

  function onStageClick(stage) {
    const ctx = state.ctx;
    if (!ctx) return;
    hideConfirm();
    const plan = L.planStageChange({
      stage,
      currentStage: state.stage,
      typedText: els.order.value,
      storedValue: state.orderValue
    });

    if (plan.action === 'invalid_value') {
      setStatus('error', TEXT.orderInvalid);
      els.order.focus();
    } else if (plan.action === 'warn_no_value') {
      showConfirm(stage);
    } else if (plan.action === 'save_value_then_stage') {
      // The value first: the bridge reads it from the webhook the stage change causes.
      run(async () => {
        await saveOrderValue(ctx, plan.value);
        await saveStage(ctx, stage);
        if (stillCurrent(ctx)) setStatus('ok', TEXT.stageAndValueSaved(stage));
      });
    } else if (plan.action === 'save_stage') {
      run(async () => {
        await saveStage(ctx, stage);
        if (stillCurrent(ctx)) setStatus('ok', TEXT.stageSaved(stage));
      });
    }
  }

  function onConfirmGo() {
    const ctx = state.ctx;
    const stage = state.pendingStage;
    hideConfirm();
    if (!ctx || !stage) return;
    run(async () => {
      await saveStage(ctx, stage);
      if (stillCurrent(ctx)) setStatus('ok', TEXT.stageSaved(stage));
    });
  }

  function onConfirmFix() {
    hideConfirm();
    els.order.focus();
  }

  function onOrderSave() {
    const ctx = state.ctx;
    if (!ctx || !canWriteContact()) return;
    const parsed = L.parseOrderValue(els.order.value);
    if (!parsed.ok) {
      setStatus('error', TEXT.orderInvalid);
      return;
    }
    if (parsed.value === state.orderValue) {
      state.dirty.order = false;
      setStatus('ok', TEXT.orderSame);
      return;
    }
    const hadNoValue = state.orderValue === null;
    const wasConverted = state.stage === 'Converted';
    run(async () => {
      await saveOrderValue(ctx, parsed.value);
      if (stillCurrent(ctx)) {
        setStatus('ok', hadNoValue && wasConverted ? TEXT.orderRetry : TEXT.orderSaved);
      }
    });
  }

  function onLabelClick(title) {
    const ctx = state.ctx;
    if (!ctx) return;
    run(async () => {
      // Read the list as it is NOW, change one label, write the whole list back.
      // If the read fails nothing is written.
      const fresh = await api(L.buildRequest('conversationLabels', {
        accountId: ctx.accountId,
        conversationId: ctx.conversationId
      }));
      const current = fresh && Array.isArray(fresh.payload) ? fresh.payload : state.labels;
      const next = L.toggleLabel(current, title);
      const saved = await api(L.buildRequest('setConversationLabels', {
        accountId: ctx.accountId,
        conversationId: ctx.conversationId,
        labels: next
      }));
      if (!stillCurrent(ctx)) return;
      state.labels = saved && Array.isArray(saved.payload) ? saved.payload : next;
      renderLabels();
      setStatus('ok', TEXT.labelSaved);
    });
  }

  function applyFollowUp(plan, doneMessage) {
    const ctx = state.ctx;
    if (!ctx) return;
    run(async () => {
      if (Object.keys(plan.set).length > 0) {
        await api(L.buildRequest('setConversationAttributes', {
          accountId: ctx.accountId,
          conversationId: ctx.conversationId,
          attributes: plan.set
        }));
      }
      if (plan.remove.length > 0) {
        await api(L.buildRequest('removeConversationAttributes', {
          accountId: ctx.accountId,
          conversationId: ctx.conversationId,
          keys: plan.remove
        }));
      }
      if (!stillCurrent(ctx)) return;
      state.followUpDate = plan.set.follow_up_date || '';
      state.followUpNote = plan.set.follow_up_note || '';
      state.dirty.followDate = false;
      state.dirty.followNote = false;
      renderFollowUp();
      setStatus('ok', doneMessage);
    });
  }

  function onFollowSave() {
    const plan = L.planFollowUp({
      date: els.followDate.value,
      note: els.followNote.value,
      today: L.todayInDhaka()
    });
    if (!plan.ok) {
      setStatus('error', TEXT.followErrors[plan.reason] || TEXT.errors.invalid);
      return;
    }
    applyFollowUp(plan, plan.warning === 'past_date' ? TEXT.followSavedPast : TEXT.followSaved);
  }

  function onFollowClear() {
    els.followDate.value = '';
    els.followNote.value = '';
    applyFollowUp(L.planFollowUp({ date: '', note: '' }), TEXT.followCleared);
  }

  // --- labels list ----------------------------------------------------------------

  async function loadLabels() {
    const ctx = state.ctx;
    if (!ctx) return;

    const [all, mine] = await Promise.allSettled([
      api(L.buildRequest('accountLabels', { accountId: ctx.accountId })),
      api(L.buildRequest('conversationLabels', { accountId: ctx.accountId, conversationId: ctx.conversationId }))
    ]);
    // the agent may have moved to another conversation meanwhile
    if (!state.ctx || state.ctx.conversationId !== ctx.conversationId) return;

    if (all.status === 'fulfilled' && all.value && Array.isArray(all.value.payload)) {
      state.accountLabels = all.value.payload;
      state.accountLabelsFailed = false;
    } else {
      state.accountLabelsFailed = true;
    }
    if (mine.status === 'fulfilled' && mine.value && Array.isArray(mine.value.payload)) {
      state.labels = mine.value.payload.filter((label) => typeof label === 'string');
    }
    renderLabels();
  }

  // --- talking to the dashboard ------------------------------------------------------

  function requestContext() {
    // Same origin as the dashboard, so the target origin is exact, not '*'.
    window.parent.postMessage(L.HANDSHAKE_MESSAGE, window.location.origin);
  }

  function parentPath() {
    try {
      return window.parent.location.pathname;
    } catch {
      return '';
    }
  }

  function applyContext(ctx) {
    const sameConversation = Boolean(state.ctx) && state.ctx.conversationId === ctx.conversationId;
    const first = !state.ctx;

    state.ctx = ctx;
    state.stage = ctx.stage;
    state.orderValue = ctx.orderValue;
    state.followUpDate = ctx.followUpDate;
    state.followUpNote = ctx.followUpNote;
    state.labels = ctx.labels;
    document.documentElement.dataset.theme = ctx.theme;

    if (!sameConversation) {
      state.dirty = { order: false, followDate: false, followNote: false };
      hideConfirm();
    }

    setNotice('');
    els.main.hidden = false;
    renderAll();

    if (first || !sameConversation) loadLabels();
  }

  function onMessage(event) {
    if (!L.isAllowedMessage(event, { origin: window.location.origin, source: window.parent })) return;
    const parsed = L.parseContextMessage(event.data, { fallbackAccountId: L.accountIdFromPath(parentPath()) });
    if (parsed.ok) applyContext(parsed.context);
  }

  function onRefresh() {
    state.dirty = { order: false, followDate: false, followNote: false };
    hideConfirm();
    setStatus('', '');
    requestContext();
    loadLabels();
  }

  // --- start ----------------------------------------------------------------------------

  function start() {
    // Opened on its own (not inside the dashboard): there is nobody to ask.
    if (window.parent === window) {
      setNotice(TEXT.standalone);
      return;
    }

    els.order.addEventListener('input', () => { state.dirty.order = true; });
    els.followDate.addEventListener('input', () => { state.dirty.followDate = true; });
    els.followNote.addEventListener('input', () => { state.dirty.followNote = true; });
    els.order.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') onOrderSave();
    });
    els.orderSave.addEventListener('click', onOrderSave);
    els.followSave.addEventListener('click', onFollowSave);
    els.followClear.addEventListener('click', onFollowClear);
    els.confirmGo.addEventListener('click', onConfirmGo);
    els.confirmFix.addEventListener('click', onConfirmFix);
    els.refresh.addEventListener('click', onRefresh);

    window.addEventListener('message', onMessage);

    setNotice(TEXT.waiting);
    requestContext();

    // The dashboard answers when the frame has loaded and is visible; ask a few
    // more times in case this page was ready first.
    let tries = 0;
    const timer = setInterval(() => {
      if (state.ctx) {
        clearInterval(timer);
        return;
      }
      tries += 1;
      if (tries > 10) {
        clearInterval(timer);
        setNotice(TEXT.noData);
        return;
      }
      requestContext();
    }, 1500);
  }

  start();
})();

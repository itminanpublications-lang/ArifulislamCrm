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

    // WhatsApp call permission (Phase 1). This box only asks for permission and
    // shows the answer; it does not place a call, and says so.
    callNone: 'অনুমতি নেই',
    callTemporary: (when) => `সাময়িক অনুমতি আছে (মেয়াদ: ${when})`,
    callTemporaryNoDate: 'সাময়িক অনুমতি আছে',
    callPermanent: 'স্থায়ী অনুমতি আছে',
    callUnknown: 'অনুমতির অবস্থা জানা যায়নি',
    callLastRequested: (when) => `শেষ অনুরোধ: ${when}`,
    callConfirm:
      'ক্রেতার WhatsApp-এ এখনই একটি কল-অনুমতির অনুরোধ যাবে। একই ক্রেতাকে একদিনে একবারের বেশি পাঠানো যায় না। পাঠাবেন?',
    callConfirmTemplate:
      '২৪ ঘণ্টা পার হয়ে গেছে, তাই আগে থেকে অনুমোদিত template দিয়ে অনুরোধ যাবে। একই ক্রেতাকে একদিনে একবারের বেশি পাঠানো যায় না। পাঠাবেন?',
    callHint:
      'এখান থেকে এখনো WhatsApp কল করা যায় না। শুধু অনুমতি চাওয়া আর তার অবস্থা দেখা যায়। কল করতে নিচের সাধারণ ফোন কল ব্যবহার করুন।',
    softNeedsPermission: 'কল করতে আগে ক্রেতার কল-অনুমতি লাগবে।',
    softOtherConversation: 'অন্য একটি কনভারসেশনে কল চলছে।',
    softMicHint: 'কল করতে ব্রাউজার মাইক্রোফোনের অনুমতি চাইবে।',
    softMute: 'মিউট',
    softUnmute: 'মিউট বন্ধ করুন',
    softTitle: 'WhatsApp কল',
    callSent: 'কল-অনুমতির অনুরোধ পাঠানো হয়েছে। ক্রেতা উত্তর দিলে "রিফ্রেশ" চেপে অবস্থা দেখুন।',
    callMetaUnavailable: 'Meta থেকে অবস্থা আনা যায়নি; শুধু এই সিস্টেমের সীমা দেখে সিদ্ধান্ত হচ্ছে।',
    callBlocked: {
      permanent: 'স্থায়ী অনুমতি আছে, নতুন অনুরোধ লাগবে না।',
      limit: (when) => `এই ক্রেতাকে এখন আর অনুরোধ পাঠানো যায় না (Meta-র সীমা পূর্ণ)।${when ? ` আবার পাঠানো যাবে ${when}।` : ''}`,
      cooldown: (when) => `এই ক্রেতাকে সম্প্রতি অনুরোধ পাঠানো হয়েছে।${when ? ` আবার পাঠানো যাবে ${when}।` : ''}`,
      window_closed: '২৪ ঘণ্টা পার হয়ে গেছে এবং template সেট করা নেই, তাই অনুরোধ পাঠানো যাবে না।'
    },
    callErrors: {
      no_session: 'লগইনের মেয়াদ শেষ বা লগইন তথ্য নেই। Chatwoot পেজ রিলোড করে আবার লগইন করুন।',
      session_rejected: 'লগইনের মেয়াদ শেষ বা এই কনভারসেশন দেখার অনুমতি নেই। Chatwoot পেজ রিলোড করুন।',
      feature_disabled: 'এই সুবিধা এখন বন্ধ আছে।',
      conversation_not_found: 'কনভারসেশন পাওয়া যায়নি।',
      not_whatsapp: 'এটা WhatsApp কনভারসেশন নয়।',
      wrong_inbox: 'এই ইনবক্সের নম্বর দিয়ে কল-অনুরোধ সেট করা নেই।',
      no_phone: 'ক্রেতার ফোন নম্বর নেই বা ঠিক নয়।',
      limit: 'এই ক্রেতাকে এখন আর অনুরোধ পাঠানো যায় না (সীমা পূর্ণ)।',
      cooldown: 'এই ক্রেতাকে সম্প্রতি অনুরোধ পাঠানো হয়েছে। পরে আবার চেষ্টা করুন।',
      already_permanent: 'স্থায়ী অনুমতি আছে, অনুরোধ লাগবে না।',
      window_closed: '২৪ ঘণ্টা পার হয়ে গেছে এবং template সেট করা নেই।',
      rate_limited: 'আপনি অল্প সময়ে অনেক অনুরোধ পাঠিয়েছেন। একটু পরে চেষ্টা করুন।',
      in_progress: 'অনুরোধ ইতিমধ্যে যাচ্ছে। একটু অপেক্ষা করুন।',
      uncallable: 'এই নম্বরে কল-অনুরোধ পাঠানো যায় না (WhatsApp বা অ্যাপের ভার্সন সমর্থিত নয়)।',
      old_app: 'ক্রেতার WhatsApp অ্যাপ পুরোনো, অনুরোধ পৌঁছায়নি।',
      not_allowed_recipient: 'এই নম্বর অনুমোদিত তালিকায় নেই।',
      calling_not_enabled: 'এই নম্বরে Meta-তে calling চালু নেই।',
      messaging_limit: 'Meta-র messaging limit ২,০০০-এর কম, তাই calling চালু করা যায়নি।',
      not_available: 'এই নম্বরে এখন কল-অনুরোধ পাঠানো যাচ্ছে না।',
      quality: 'এই নম্বরে এখন কল-অনুরোধ পাঠানো যাচ্ছে না (Meta-র মান-সীমা)।',
      meta_auth: 'Meta-র access token ঠিক নেই। অ্যাডমিনকে জানান।',
      meta_error: 'Meta অনুরোধটি নেয়নি। একটু পরে আবার চেষ্টা করুন।',
      chatwoot_unreachable: 'Chatwoot-এর সাথে যোগাযোগ করা যায়নি। একটু পরে আবার চেষ্টা করুন।',
      chatwoot_mismatch: 'Chatwoot থেকে ভুল কনভারসেশনের তথ্য এসেছে। পেজ রিলোড করুন।',
      wrong_account: 'এই কনভারসেশন এই CRM অ্যাকাউন্টের নয়।',
      network: 'Meta-র সাথে যোগাযোগ করা যায়নি। একটু পরে আবার চেষ্টা করুন।',
      invalid_parameter: 'Meta এই নম্বর বা তথ্য নেয়নি।',
      internal_error: 'সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
      cross_origin: 'অনুরোধটি ঠিক নয়। পেজ রিলোড করে আবার চেষ্টা করুন।',
      bad_request: 'অনুরোধটি ঠিক নয়। পেজ রিলোড করে আবার চেষ্টা করুন।',
      bad_content_type: 'অনুরোধটি ঠিক নয়। পেজ রিলোড করে আবার চেষ্টা করুন।',
      too_large: 'অনুরোধটি ঠিক নয়। পেজ রিলোড করে আবার চেষ্টা করুন।'
    },

    callLink: 'সাধারণ ফোন কল (ডায়ালারে খুলবে)',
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
    contactHint: $('contact-hint'),
    waCall: $('wa-call'),
    waCallStatus: $('wa-call-status'),
    waCallRequest: $('wa-call-request'),
    waCallConfirm: $('wa-call-confirm'),
    waCallConfirmText: $('wa-call-confirm-text'),
    waCallConfirmGo: $('wa-call-confirm-go'),
    waCallConfirmCancel: $('wa-call-confirm-cancel'),
    waCallHint: $('wa-call-hint'),
    waSoft: $('wa-soft'),
    waSoftStatus: $('wa-soft-status'),
    waSoftTimer: $('wa-soft-timer'),
    waSoftError: $('wa-soft-error'),
    waSoftStart: $('wa-soft-start'),
    waSoftMute: $('wa-soft-mute'),
    waSoftHangup: $('wa-soft-hangup'),
    waSoftOk: $('wa-soft-ok'),
    waSoftHint: $('wa-soft-hint')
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
    // the bridge's answer about WhatsApp call permission, or null (feature off,
    // not a WhatsApp conversation, or the bridge did not answer: show nothing)
    callPerm: null,
    // WhatsApp call from the browser (softphone.js): { controller, shared, stop, unsub } once the bridge said
    // calls are on for this conversation, else null (the panel then looks as it did before)
    soft: null,
    softKey: '',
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
    const body = L.parseResponseBody(raw);
    if (!response.ok) {
      // The body is kept only so the bridge's own error CODE can be read; its
      // text is never shown.
      const error = httpError(response.status);
      error.body = body;
      throw error;
    }
    return body;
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
    els.waCallRequest.disabled = state.busy || !callRequestAllowed();
    document.getElementById('app').classList.toggle('busy', state.busy);
    renderSoftphone();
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

  // --- WhatsApp call permission (Phase 1) -------------------------------------

  function callRequestAllowed() {
    return Boolean(state.callPerm && state.callPerm.enabled && state.callPerm.canRequest);
  }

  function callErrorText(code) {
    return TEXT.callErrors[code] || TEXT.errors[code] || TEXT.errors.unknown;
  }

  function callStatusText(view) {
    let text = TEXT.callUnknown;
    if (view.status === 'no_permission') text = TEXT.callNone;
    else if (view.status === 'permanent') text = TEXT.callPermanent;
    else if (view.status === 'temporary') {
      text = view.expiresAt ? TEXT.callTemporary(L.formatDhakaTime(view.expiresAt)) : TEXT.callTemporaryNoDate;
    }
    if (view.lastRequestedAt) text += ` · ${TEXT.callLastRequested(L.formatDhakaTime(view.lastRequestedAt))}`;
    return text;
  }

  function callBlockedText(view) {
    const when = L.formatDhakaTime(view.retryAt);
    if (view.blocked === 'permanent') return TEXT.callBlocked.permanent;
    if (view.blocked === 'limit') return TEXT.callBlocked.limit(when);
    if (view.blocked === 'cooldown') return TEXT.callBlocked.cooldown(when);
    if (view.blocked === 'window_closed') return TEXT.callBlocked.window_closed;
    return '';
  }

  function renderCallPermission() {
    const view = state.callPerm;
    const show = Boolean(view && view.enabled && state.ctx && L.supportsCallPermission(state.ctx.channel));
    els.waCall.hidden = !show;
    if (!show) {
      els.waCallConfirm.hidden = true;
      return;
    }

    els.waCallStatus.className = `badge ${view.status}`;
    els.waCallStatus.textContent = callStatusText(view);
    els.waCallHint.textContent = [
      callBlockedText(view),
      view.metaUnavailable ? TEXT.callMetaUnavailable : '',
      state.soft ? '' : TEXT.callHint
    ].filter(Boolean).join(' ');
    els.waCallRequest.disabled = state.busy || !view.canRequest;
  }

  function renderAll() {
    renderStages();
    renderStageHint();
    renderOrder();
    renderLabels();
    renderFollowUp();
    renderContact();
    renderCallPermission();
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

  // --- WhatsApp call permission: asking the bridge ----------------------------------

  // Asks the bridge (same origin, same session headers) for the permission
  // state. Anything but a clear "enabled" answer leaves the box hidden, so with
  // the feature off, or an older bridge, the panel is exactly as before.
  async function loadCallPermission() {
    const ctx = state.ctx;
    if (!ctx || !L.supportsCallPermission(ctx.channel)) {
      state.callPerm = null;
      ensureSoft();
      renderCallPermission();
      return;
    }

    let view = null;
    try {
      const answer = await api(L.buildRequest('callPermissionStatus', {
        accountId: ctx.accountId,
        conversationId: ctx.conversationId
      }));
      view = L.describeCallPermission(answer);
    } catch {
      view = null;
    }
    if (!stillCurrent(ctx)) return;
    state.callPerm = view && view.enabled ? view : null;
    ensureSoft();
    renderCallPermission();
    applyBusy();
  }

  function onCallRequest() {
    if (!callRequestAllowed()) return;
    els.waCallConfirmText.textContent = state.callPerm.windowOpen ? TEXT.callConfirm : TEXT.callConfirmTemplate;
    els.waCallConfirm.hidden = false;
  }

  function onCallCancel() {
    els.waCallConfirm.hidden = true;
  }

  // The customer's number is never sent from here: the bridge reads it from
  // Chatwoot. This only names the conversation.
  function onCallSend() {
    const ctx = state.ctx;
    els.waCallConfirm.hidden = true;
    if (!ctx || !callRequestAllowed()) return;

    run(async () => {
      try {
        await api(L.buildRequest('callPermissionRequest', {
          accountId: ctx.accountId,
          conversationId: ctx.conversationId
        }));
      } catch (error) {
        if (stillCurrent(ctx)) {
          setStatus('error', callErrorText(L.describeCallError(error && error.status, error && error.body)));
          await loadCallPermission();
        }
        return;
      }
      if (!stillCurrent(ctx)) return;
      setStatus('ok', TEXT.callSent);
      await loadCallPermission();
    });
  }

  // --- WhatsApp call from the browser: the softphone (softphone.js does the audio) -----------

  function softCapable() {
    return Boolean(window.ArifulSoftphone && state.ctx && L.supportsCallPermission(state.ctx.channel));
  }

  function stopSoft() {
    const soft = state.soft;
    state.soft = null;
    state.softKey = '';
    if (!soft) return;
    try { if (soft.unsub) soft.unsub(); } catch { /* ignore */ }
    try { soft.stop(); } catch { /* ignore */ }
  }

  // Only when the bridge said calls are on for this conversation does the softphone start.
  function ensureSoft() {
    const ctx = state.ctx;
    const wanted = softCapable() && Boolean(state.callPerm && state.callPerm.enabled);
    if (!wanted) {
      stopSoft();
      renderSoftphone();
      return;
    }
    const key = `${ctx.accountId}:${ctx.conversationId}`;
    if (state.soft && state.softKey === key) {
      renderSoftphone();
      return;
    }
    stopSoft();
    try {
      const soft = window.ArifulSoftphone.connectPanel({
        accountId: ctx.accountId,
        conversationId: ctx.conversationId
      });
      soft.unsub = soft.controller.subscribe(() => renderSoftphone());
      state.soft = soft;
      state.softKey = key;
    } catch {
      state.soft = null;
    }
    renderSoftphone();
  }

  function softCanCall() {
    const view = state.callPerm;
    return Boolean(view && view.enabled && (view.status === 'temporary' || view.status === 'permanent'));
  }

  function renderSoftphone() {
    const soft = state.soft;
    const show = Boolean(soft && softCapable());
    els.waSoft.hidden = !show;
    if (!show) return;

    const ST = window.ArifulSoftphone.TEXT;
    const call = soft.controller.getState();
    const ctx = state.ctx;
    const here = !call.conversationId || (ctx && call.conversationId === ctx.conversationId);
    const busy = soft.controller.isBusy();
    const ended = call.phase === 'ended';
    const failed = call.phase === 'error';

    let status = ST.phase[call.phase] || '';
    if (ended) status = ST.ended[call.endedBy] || ST.phase.ended;
    els.waSoftStatus.className = `badge ${busy && call.phase === 'connected' ? 'permanent' : ''}`.trim();
    els.waSoftStatus.textContent = here ? status : TEXT.softOtherConversation;
    els.waSoftTimer.textContent = here && (call.phase === 'connected' || ended) && call.seconds > 0 ? L.formatTimer(call.seconds) : '';
    els.waSoftError.textContent = here && failed && call.error ? call.error.message : '';

    els.waSoftStart.hidden = busy || ended;
    els.waSoftStart.disabled = state.busy || !softCanCall();
    els.waSoftMute.hidden = !(busy && here && call.phase === 'connected');
    els.waSoftMute.textContent = call.muted ? TEXT.softUnmute : TEXT.softMute;
    els.waSoftHangup.hidden = !(busy && here && call.phase !== 'incoming');
    els.waSoftOk.hidden = !(ended || failed);
    els.waSoftMute.disabled = false;
    els.waSoftHangup.disabled = false;
    els.waSoftOk.disabled = false;

    let hint = '';
    if (!busy && !softCanCall()) hint = TEXT.softNeedsPermission;
    else if (!busy) hint = TEXT.softMicHint;
    els.waSoftHint.textContent = hint;
  }

  function onSoftStart() {
    const soft = state.soft;
    const ctx = state.ctx;
    if (!soft || !ctx || !softCanCall()) return;
    soft.controller.start({ accountId: ctx.accountId, conversationId: ctx.conversationId });
  }

  function onSoftMute() {
    if (state.soft) state.soft.controller.toggleMute();
  }

  function onSoftHangup() {
    if (state.soft) state.soft.controller.hangup();
  }

  function onSoftOk() {
    if (state.soft) state.soft.controller.reset();
  }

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
      state.callPerm = null;
      hideConfirm();
    }

    setNotice('');
    els.main.hidden = false;
    renderAll();

    if (first || !sameConversation) {
      loadLabels();
      loadCallPermission();
    }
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
    els.waCallConfirm.hidden = true;
    requestContext();
    loadLabels();
    loadCallPermission();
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
    els.waCallRequest.addEventListener('click', onCallRequest);
    els.waCallConfirmGo.addEventListener('click', onCallSend);
    els.waCallConfirmCancel.addEventListener('click', onCallCancel);
    els.waSoftStart.addEventListener('click', onSoftStart);
    els.waSoftMute.addEventListener('click', onSoftMute);
    els.waSoftHangup.addEventListener('click', onSoftHangup);
    els.waSoftOk.addEventListener('click', onSoftOk);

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

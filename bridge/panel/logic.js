// Pure logic for the Lead Panel. No DOM, no fetch, no timers, so it can be
// unit-tested in Node (bridge/test/panel-logic.test.js) and is loaded in the
// browser as a plain same-origin <script> that exposes window.PanelLogic.
//
// Everything that decides something lives here: who may send us data, what the
// data means, which request to make, what to warn about. panel.js only draws
// the result and performs the requests.

(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PanelLogic = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // --- constants ----------------------------------------------------------

  // Chatwoot's Dashboard App protocol (app/javascript/dashboard/components/
  // widgets/DashboardApp/Frame.vue): the frame asks with this string, and the
  // dashboard answers with JSON.stringify({ event: 'appContext', data }).
  const HANDSHAKE_MESSAGE = 'chatwoot-dashboard-app:fetch-info';
  const CONTEXT_EVENT = 'appContext';

  // Set by the dashboard at login with js-cookie: JSON of the devise-token-auth
  // response headers, URL-encoded.
  const SESSION_COOKIE = 'cw_d_session_info';

  // The bridge's WhatsApp call-permission API (bridge/panel-api.js).
  const CALL_PERMISSION_PATH = '/panel/api/whatsapp/call-permission';

  // The bridge's Meta settings API, for Chatwoot administrators (bridge/panel-settings.js).
  const SETTINGS_PATH = '/panel/api/settings';
  const SETTINGS_TEST_CODE = /^[A-Za-z0-9_-]{0,64}$/;

  // The bridge's logo / favicon upload API, for Chatwoot administrators (bridge/panel-brand.js).
  const BRAND_PATH = '/panel/api/brand';
  const AUDIT_PATH = '/panel/api/audit';
  const SLA_PATH = '/panel/api/sla';
  const BRAND_SLOTS = ['logo', 'logo_dark', 'favicon'];

  // The bridge's WhatsApp calling API (bridge/panel-calls.js).
  const CALLS_PATH = '/panel/api/whatsapp/calls';

  const ORDER_VALUE_MAX = 1000000000;
  const FOLLOW_UP_NOTE_MAX = 500;
  const DEFAULT_LABEL_COLOR = '#1f93ff'; // Chatwoot's own default label colour
  const UNKNOWN_LABEL_COLOR = '#6b7785';

  // The only attributes this panel may ever write. buildRequest refuses any
  // other key, so a bug or a hostile message cannot make it touch something else.
  const CONVERSATION_ATTRIBUTE_KEYS = Object.freeze(['meta_lead_stage', 'follow_up_date', 'follow_up_note']);
  const REMOVABLE_CONVERSATION_KEYS = Object.freeze(['follow_up_date', 'follow_up_note']);
  const CONTACT_ATTRIBUTE_KEYS = Object.freeze(['order_value_bdt']);

  // The stage values are the list values of the meta_lead_stage attribute
  // (setup/part_f_meta_lead_stage.rb). metaEvent mirrors bridge/stage.js.
  // Colours are dark enough for white text (contrast about 5:1 or better).
  const STAGES = Object.freeze([
    Object.freeze({ key: 'Intake', color: '#2457c5', metaEvent: 'LeadSubmitted' }),
    Object.freeze({ key: 'Qualified', color: '#0b7a6b', metaEvent: 'QualifiedLead' }),
    Object.freeze({ key: 'Not qualified', color: '#9a5b00', metaEvent: null }),
    Object.freeze({ key: 'Converted', color: '#1a7f43', metaEvent: 'Purchase' }),
    Object.freeze({ key: 'Lost', color: '#c0262d', metaEvent: null })
  ]);

  // --- small helpers ------------------------------------------------------

  function text(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  }

  function plainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  // A positive whole number, or null. Ids are put into URL paths, so anything
  // that is not plain digits (for example "1/../../x") is refused here.
  function toPositiveInt(value) {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
    if (typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value)) return Number(value);
    return null;
  }

  function stringList(value) {
    if (!Array.isArray(value)) return [];
    return value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim());
  }

  function findStage(value) {
    const wanted = text(value).toLowerCase();
    if (!wanted) return null;
    return STAGES.find((stage) => stage.key.toLowerCase() === wanted) || null;
  }

  // The number stored in order_value_bdt, or null. Same rule as the bridge:
  // a positive number, given as a number or a numeric string.
  function storedOrderValue(raw) {
    const value = typeof raw === 'number' ? raw : Number(text(raw));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  // --- who may talk to us -------------------------------------------------

  // The dashboard posts the context to us with targetOrigin '*', and any page
  // can post a message to any window. So BOTH the origin and the sending window
  // must be the ones we expect: the Chatwoot dashboard that embeds this page,
  // which is window.parent on our own origin.
  function isAllowedMessage(event, expected) {
    if (!event || !expected) return false;
    if (typeof expected.origin !== 'string' || expected.origin === '' || expected.origin === 'null') return false;
    if (!expected.source) return false;
    return event.origin === expected.origin && event.source === expected.source;
  }

  // The account id, when the context does not carry one: /app/accounts/N/...
  function accountIdFromPath(pathname) {
    const match = /^\/app\/accounts\/([1-9]\d{0,14})(?:\/|$)/.exec(String(pathname || ''));
    return match ? Number(match[1]) : null;
  }

  // --- what the data means ------------------------------------------------

  // Turns the dashboard's appContext data into the few things the panel uses.
  // Returns null when the ids needed to write anything are not there.
  function normalizeContext(raw, options) {
    const opts = options || {};
    if (!raw || typeof raw !== 'object') return null;
    const conversation = plainObject(raw.conversation);
    const sender = plainObject(plainObject(conversation.meta).sender);
    const storeContact = plainObject(raw.contact);

    const conversationId = toPositiveInt(conversation.id);
    const accountId = toPositiveInt(conversation.account_id) || toPositiveInt(opts.fallbackAccountId);
    if (!conversationId || !accountId) return null;

    const conversationAttrs = plainObject(conversation.custom_attributes);
    // The contact record in the dashboard store is the freshest copy; the
    // conversation's own sender is the fallback.
    const contactAttrs = { ...plainObject(sender.custom_attributes), ...plainObject(storeContact.custom_attributes) };
    const stage = findStage(conversationAttrs.meta_lead_stage);

    return {
      accountId,
      conversationId,
      contactId: toPositiveInt(sender.id) || toPositiveInt(storeContact.id) || null,
      contactName: text(storeContact.name) || text(sender.name),
      phone: text(storeContact.phone_number) || text(sender.phone_number),
      labels: stringList(conversation.labels),
      stage: stage ? stage.key : text(conversationAttrs.meta_lead_stage),
      followUpDate: text(conversationAttrs.follow_up_date).slice(0, 10),
      followUpNote: text(conversationAttrs.follow_up_note),
      orderValue: storedOrderValue(contactAttrs.order_value_bdt),
      // The dashboard keeps the channel type at conversation.meta.channel (that is
      // what Chatwoot's own sidebar reads); a top-level conversation.channel only
      // exists on some real-time updates. Either one is accepted.
      channel: text(conversation.channel) || text(plainObject(conversation.meta).channel),
      instagramDm: plainObject(conversation.additional_attributes).type === 'instagram_direct_message',
      agentName: text(plainObject(raw.currentAgent).name),
      theme: raw.theme === 'dark' ? 'dark' : 'light'
    };
  }

  function parseContextMessage(data, options) {
    if (typeof data !== 'string') return { ok: false, reason: 'not_a_string' };
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return { ok: false, reason: 'not_json' };
    }
    if (!message || typeof message !== 'object' || message.event !== CONTEXT_EVENT) {
      return { ok: false, reason: 'not_context' };
    }
    const context = normalizeContext(message.data, options);
    if (!context) return { ok: false, reason: 'incomplete' };
    return { ok: true, context };
  }

  // --- the agent's own session --------------------------------------------

  // document.cookie -> the devise-token-auth values the dashboard stored at
  // login. The agent's OWN token: nothing is stored in this panel or in the
  // bridge, and every request carries exactly the rights that agent has.
  function readSession(cookieHeader) {
    if (typeof cookieHeader !== 'string' || cookieHeader === '') return null;
    for (const part of cookieHeader.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      if (part.slice(0, index).trim() !== SESSION_COOKIE) continue;

      let parsed;
      try {
        parsed = JSON.parse(decodeURIComponent(part.slice(index + 1).trim()));
      } catch {
        return null;
      }
      if (!parsed || typeof parsed !== 'object') return null;

      const accessToken = text(parsed['access-token']);
      const client = text(parsed.client);
      const uid = text(parsed.uid);
      if (!accessToken || !client || !uid) return null;
      return { accessToken, client, uid, expiry: text(parsed.expiry), tokenType: text(parsed['token-type']) || 'Bearer' };
    }
    return null;
  }

  function authHeaders(session) {
    const headers = {
      'access-token': session.accessToken,
      client: session.client,
      uid: session.uid,
      'token-type': session.tokenType || 'Bearer',
      'content-type': 'application/json',
      accept: 'application/json'
    };
    if (session.expiry) headers.expiry = session.expiry;
    return headers;
  }

  // --- requests -----------------------------------------------------------

  function idOf(name, value) {
    const id = toPositiveInt(value);
    if (!id) throw new Error(`invalid ${name}`);
    return id;
  }

  function onlyKeys(attributes, allowed, what) {
    const keys = Object.keys(plainObject(attributes));
    if (keys.length === 0) throw new Error(`no ${what} to write`);
    for (const key of keys) {
      if (!allowed.includes(key)) throw new Error(`${what} ${key} is not allowed`);
    }
    return attributes;
  }

  // Describes a request; panel.js performs it. Paths are relative and start
  // with /api/, so a request can only ever go to this origin.
  //
  // Facts from the Chatwoot v4.20.2 source:
  //  - conversation custom_attributes REPLACES the whole hash unless merge is
  //    true, which would wipe the other attributes, so merge is always sent;
  //  - clearing follow_up_date uses destroy_custom_attributes, never an empty
  //    string: an empty date breaks the follow-up search (a ::date cast);
  //  - conversation labels POST REPLACES the whole list;
  //  - contact PATCH merges custom_attributes on the server.
  //
  // callPermissionStatus / callPermissionRequest go to the BRIDGE (also this
  // origin), not to Chatwoot: /panel/api/whatsapp/call-permission. The bridge
  // checks the same session headers against Chatwoot and takes the customer's
  // number from Chatwoot; the browser never sends a number.
  function callId(value) {
    if (typeof value !== 'string' || !/^wacid\.[A-Za-z0-9+/=_-]{4,200}$/.test(value)) throw new Error('invalid call id');
    return value;
  }

  function callSdp(value) {
    if (typeof value !== 'string' || value.length < 20 || value.length > 16384 || !value.startsWith('v=0')) throw new Error('invalid sdp');
    return value;
  }

  function buildRequest(operation, args) {
    const a = args || {};
    const accountId = idOf('account id', a.accountId);
    const account = `/api/v1/accounts/${accountId}`;

    switch (operation) {
      // --- WhatsApp calling (bridge/panel-calls.js). The browser names ids and SDPs only,
      // never a phone number. conversationId is optional for the account-wide ones.
      case 'callsConfig':
      case 'callsActive':
      case 'callsStream': {
        const name = operation === 'callsConfig' ? 'config' : operation === 'callsActive' ? 'active' : 'stream';
        const conversation = a.conversationId === undefined || a.conversationId === null ? '' : `&conversation_id=${idOf('conversation id', a.conversationId)}`;
        if (operation === 'callsActive' && !conversation) throw new Error('invalid conversation id');
        // with a conversation the stream is that conversation's, otherwise the whole account's
        const path = operation === 'callsStream' && conversation ? 'events' : name;
        return { method: 'GET', path: `${CALLS_PATH}/${path}?account_id=${accountId}${conversation}` };
      }

      case 'callsStart':
        return {
          method: 'POST',
          path: `${CALLS_PATH}/start`,
          body: { account_id: accountId, conversation_id: idOf('conversation id', a.conversationId), sdp_offer: callSdp(a.sdp) }
        };

      case 'callsPreAccept':
      case 'callsAccept':
        return {
          method: 'POST',
          path: `${CALLS_PATH}/${operation === 'callsAccept' ? 'accept' : 'pre_accept'}`,
          body: { account_id: accountId, conversation_id: idOf('conversation id', a.conversationId), call_id: callId(a.callId), sdp_answer: callSdp(a.sdp) }
        };

      case 'callsReject':
      case 'callsTerminate':
        return {
          method: 'POST',
          path: `${CALLS_PATH}/${operation === 'callsReject' ? 'reject' : 'terminate'}`,
          body: { account_id: accountId, conversation_id: idOf('conversation id', a.conversationId), call_id: callId(a.callId) }
        };

      // --- Meta settings (administrators only; the bridge asks Chatwoot who is asking).
      case 'settingsAccess':
        return { method: 'GET', path: `${SETTINGS_PATH}/me?account_id=${accountId}` };

      case 'settingsGet':
        return { method: 'GET', path: `${SETTINGS_PATH}?account_id=${accountId}` };

      case 'settingsSave': {
        const body = { account_id: accountId };
        if (typeof a.dryRun === 'boolean') body.dry_run = a.dryRun;
        if (typeof a.testMode === 'boolean') body.test_mode = a.testMode;
        if (a.testEventCode !== undefined) {
          const code = text(a.testEventCode);
          if (!SETTINGS_TEST_CODE.test(code)) throw new Error('invalid test event code');
          body.test_event_code = code;
        }
        if (Object.keys(body).length === 1) throw new Error('nothing to save');
        return { method: 'POST', path: SETTINGS_PATH, body };
      }

      case 'settingsTestPurchase':
        return { method: 'POST', path: `${SETTINGS_PATH}/test-purchase`, body: { account_id: accountId } };

      // --- Logo and favicon upload (administrators only).
      case 'brandGet':
        return { method: 'GET', path: `${BRAND_PATH}?account_id=${accountId}` };

      case 'brandLogo': {
        if (a.slot !== 'logo' && a.slot !== 'logo_dark') throw new Error('invalid logo slot');
        if (typeof a.data !== 'string' || !a.data) throw new Error('no file');
        return { method: 'POST', path: `${BRAND_PATH}/logo`, body: { account_id: accountId, slot: a.slot, data: a.data } };
      }

      case 'brandFavicon': {
        if (!a.sizes || typeof a.sizes !== 'object') throw new Error('no icon sizes');
        const body = { account_id: accountId, sizes: a.sizes };
        if (a.original) body.original = { kind: a.original.kind, data: a.original.data };
        return { method: 'POST', path: `${BRAND_PATH}/favicon`, body };
      }

      case 'brandReset':
        if (!BRAND_SLOTS.includes(a.slot)) throw new Error('invalid slot');
        return { method: 'POST', path: `${BRAND_PATH}/reset`, body: { account_id: accountId, slot: a.slot } };

      // --- Audit log (administrators only): the bridge's rows and Chatwoot's own rows (the page joins them).
      case 'auditGet':
      case 'railsAuditGet': {
        const params = [];
        for (const key of ['user', 'kind', 'from', 'to']) {
          const value = text(a[key]);
          if (value) params.push(`${key}=${encodeURIComponent(value.slice(0, 100))}`);
        }
        if (a.limit !== undefined) params.push(`limit=${idOf('limit', a.limit)}`);
        if (operation === 'auditGet') params.unshift(`account_id=${accountId}`);
        return { method: 'GET', path: `${operation === 'auditGet' ? AUDIT_PATH : `${account}/ariful/audit`}${params.length ? `?${params.join('&')}` : ''}` };
      }

      // --- SLA: targets in minutes per inbox (read by every agent, written by administrators), and the lists the
      // timers and the breached page are worked out from.
      // The customer journey timeline of one conversation (bridge/panel-orders.js).
      case 'timelineGet':
        return { method: 'GET', path: `/panel/api/timeline?account_id=${accountId}&conversation_id=${idOf('conversation id', a.conversationId)}` };

      case 'slaGet':
        return { method: 'GET', path: `${SLA_PATH}?account_id=${accountId}` };

      case 'slaSave': {
        const body = { account_id: accountId, inbox_id: idOf('inbox id', a.inboxId), minutes: null };
        if (a.minutes !== null && a.minutes !== undefined) {
          const minutes = Number(a.minutes);
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new Error('invalid minutes');
          body.minutes = minutes;
        }
        return { method: 'POST', path: SLA_PATH, body };
      }

      case 'inboxesList':
        return { method: 'GET', path: `${account}/inboxes` };

      case 'openConversations': {
        const page = a.page === undefined ? 1 : idOf('page', a.page);
        return { method: 'GET', path: `${account}/conversations?status=open&assignee_type=all&page=${page}` };
      }

      case 'conversationShow':
        return { method: 'GET', path: `${account}/conversations/${idOf('conversation id', a.conversationId)}` };

      case 'callPermissionStatus':
        return {
          method: 'GET',
          path: `${CALL_PERMISSION_PATH}?account_id=${accountId}&conversation_id=${idOf('conversation id', a.conversationId)}`
        };

      case 'callPermissionRequest':
        return {
          method: 'POST',
          path: CALL_PERMISSION_PATH,
          body: { account_id: accountId, conversation_id: idOf('conversation id', a.conversationId) }
        };

      // A new account label. The title is normalized the way Chatwoot wants it
      // (see normalizeLabelTitle); an unusable title throws instead of being sent.
      case 'createLabel': {
        const title = normalizeLabelTitle(a.title);
        if (!title) throw new Error('invalid label title');
        return {
          method: 'POST',
          path: `${account}/labels`,
          body: { title, description: '', color: safeColor(a.color, DEFAULT_LABEL_COLOR), show_on_sidebar: true }
        };
      }

      case 'accountLabels':
        return { method: 'GET', path: `${account}/labels` };

      case 'conversationLabels':
        return { method: 'GET', path: `${account}/conversations/${idOf('conversation id', a.conversationId)}/labels` };

      case 'setConversationLabels': {
        if (!Array.isArray(a.labels) || a.labels.some((label) => typeof label !== 'string')) {
          throw new Error('labels must be a list of strings');
        }
        return {
          method: 'POST',
          path: `${account}/conversations/${idOf('conversation id', a.conversationId)}/labels`,
          body: { labels: a.labels }
        };
      }

      case 'setConversationAttributes':
        return {
          method: 'POST',
          path: `${account}/conversations/${idOf('conversation id', a.conversationId)}/custom_attributes`,
          body: {
            custom_attributes: onlyKeys(a.attributes, CONVERSATION_ATTRIBUTE_KEYS, 'conversation attribute'),
            merge: true
          }
        };

      case 'removeConversationAttributes': {
        const keys = Array.isArray(a.keys) ? a.keys : [];
        if (keys.length === 0 || keys.some((key) => !REMOVABLE_CONVERSATION_KEYS.includes(key))) {
          throw new Error('these conversation attributes cannot be removed');
        }
        return {
          method: 'POST',
          path: `${account}/conversations/${idOf('conversation id', a.conversationId)}/destroy_custom_attributes`,
          body: { custom_attributes: keys }
        };
      }

      case 'setContactAttributes':
        return {
          method: 'PATCH',
          path: `${account}/contacts/${idOf('contact id', a.contactId)}`,
          body: { custom_attributes: onlyKeys(a.attributes, CONTACT_ATTRIBUTE_KEYS, 'contact attribute') }
        };

      default:
        throw new Error(`unknown operation ${operation}`);
    }
  }

  // Chatwoot answers 204 / an empty body for some writes.
  function parseResponseBody(raw) {
    const body = String(raw || '').trim();
    if (!body) return null;
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }

  // HTTP status -> a code the panel turns into a message. 0 = no response.
  function describeHttpError(status) {
    if (!status) return 'network';
    if (status === 401) return 'session_expired';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status === 400 || status === 422) return 'invalid';
    if (status >= 500) return 'server';
    return 'unknown';
  }

  // --- order value --------------------------------------------------------

  const BENGALI_DIGITS = '০১২৩৪৫৬৭৮৯';

  // What an agent typed -> a positive number of taka (up to 2 decimals).
  // Accepts Bengali digits, spaces, commas (also 1,50,000) and a leading ৳.
  function parseOrderValue(raw) {
    let value = String(raw === undefined || raw === null ? '' : raw);
    value = value.replace(/[০-৯]/g, (digit) => String(BENGALI_DIGITS.indexOf(digit)));
    value = value.replace(/[\s,৳]/g, '');

    if (value === '') return { ok: false, reason: 'empty' };
    if (!/^\d+(\.\d{1,2})?$/.test(value)) return { ok: false, reason: 'invalid' };

    const number = Number(value);
    if (!(number > 0)) return { ok: false, reason: 'not_positive' };
    if (number > ORDER_VALUE_MAX) return { ok: false, reason: 'too_big' };
    return { ok: true, value: number };
  }

  // --- stage --------------------------------------------------------------

  // What to do when a stage button is clicked. The order of the two saves
  // matters: the bridge reads order_value_bdt from the webhook that the STAGE
  // change triggers, so a new value must be saved BEFORE Converted is.
  //   none                  already that stage
  //   save_stage            just write the stage
  //   save_value_then_stage write the typed order value first, then the stage
  //   warn_no_value         Converted with no value: ask before saving
  //   invalid_value         the typed value is not a usable number
  function planStageChange({ stage, currentStage, typedText, storedValue }) {
    const target = findStage(stage);
    if (!target) return { action: 'invalid_stage' };

    const current = findStage(currentStage);
    if (current && current.key === target.key) return { action: 'none' };
    if (target.key !== 'Converted') return { action: 'save_stage' };

    const typed = parseOrderValue(typedText);
    if (typed.ok) {
      return storedValue === typed.value
        ? { action: 'save_stage' }
        : { action: 'save_value_then_stage', value: typed.value };
    }
    if (typed.reason === 'empty') {
      return storedOrderValue(storedValue) ? { action: 'save_stage' } : { action: 'warn_no_value' };
    }
    return { action: 'invalid_value' };
  }

  // Same rule as bridge/stage.js detectChannel: only a Facebook Page inbox
  // (not an Instagram DM that arrives through it) and a WhatsApp inbox send
  // events to Meta.
  function channelSupport(info) {
    const channel = text(info && info.channel);
    if (channel === 'Channel::FacebookPage') return info.instagramDm ? null : 'messenger';
    if (channel === 'Channel::Whatsapp') return 'whatsapp';
    return null;
  }

  // What choosing this stage means for Meta, as a code plus the event name.
  //   none                 no stage chosen
  //   no_event             the stage never sends anything (Not qualified, Lost)
  //   unsupported_channel  the stage has an event, but this inbox sends none
  //   event                the event will be sent
  function metaInfo(stageKey, info) {
    const stage = findStage(stageKey);
    if (!stage) return { code: 'none', event: null };
    if (!stage.metaEvent) return { code: 'no_event', event: null };
    if (!channelSupport(info)) return { code: 'unsupported_channel', event: stage.metaEvent };
    return { code: 'event', event: stage.metaEvent };
  }

  // --- follow-up ----------------------------------------------------------

  function isIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  // Today's date where the agents are (yyyy-mm-dd), the same rule the
  // follow-up job uses.
  function todayInDhaka(now) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(now || new Date());
  }

  // What to write for a follow-up date and note.
  //   set     attributes to write (merge)
  //   remove  attributes to delete
  // An empty date clears both; a note needs a date; an empty note clears just
  // the note. A date in the past is allowed but flagged: the reminder fires
  // at the next look.
  function planFollowUp({ date, note, today }) {
    const dateText = String(date === undefined || date === null ? '' : date).trim();
    const noteText = String(note === undefined || note === null ? '' : note).trim();

    if (dateText === '') {
      if (noteText !== '') return { ok: false, reason: 'note_without_date' };
      return { ok: true, set: {}, remove: ['follow_up_date', 'follow_up_note'], warning: null };
    }
    if (!isIsoDate(dateText)) return { ok: false, reason: 'bad_date' };
    if (noteText.length > FOLLOW_UP_NOTE_MAX) return { ok: false, reason: 'note_too_long' };

    const set = { follow_up_date: dateText };
    const remove = [];
    if (noteText) set.follow_up_note = noteText;
    else remove.push('follow_up_note');

    return { ok: true, set, remove, warning: today && dateText < today ? 'past_date' : null };
  }

  // --- labels -------------------------------------------------------------

  // Add the label if it is not on the conversation, remove it if it is. Titles
  // are compared without regard to case, as Chatwoot stores them lower-case.
  function toggleLabel(current, title) {
    const wanted = text(title).toLowerCase();
    const list = stringList(current);
    if (!wanted) return list;
    const has = list.some((label) => label.toLowerCase() === wanted);
    if (has) return list.filter((label) => label.toLowerCase() !== wanted);
    return [...list, text(title)];
  }

  function safeColor(value, fallback) {
    const color = text(value);
    return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : fallback;
  }

  // White or near-black text, whichever reads better on this background.
  function contrastText(hex) {
    const color = safeColor(hex, UNKNOWN_LABEL_COLOR);
    const r = parseInt(color.slice(1, 3), 16);
    const g = parseInt(color.slice(3, 5), 16);
    const b = parseInt(color.slice(5, 7), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.6 ? '#1b1b1b' : '#ffffff';
  }

  // The account's labels with their Chatwoot colours, marked on/off for this
  // conversation. A label on the conversation that is not in the account list
  // (for example just deleted) is still shown, so it can be switched off.
  function labelChips(accountLabels, currentTitles) {
    const current = stringList(currentTitles);
    const on = new Set(current.map((title) => title.toLowerCase()));
    const seen = new Set();
    const chips = [];

    for (const label of Array.isArray(accountLabels) ? accountLabels : []) {
      const item = plainObject(label);
      const title = text(item.title);
      const key = title.toLowerCase();
      if (!title || seen.has(key)) continue;
      seen.add(key);
      chips.push({ title, color: safeColor(item.color, DEFAULT_LABEL_COLOR), on: on.has(key) });
    }
    for (const title of current) {
      const key = title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({ title, color: UNKNOWN_LABEL_COLOR, on: true });
    }
    return chips;
  }

  // Chatwoot (app/models/label.rb, lib/regex_helper.rb) keeps label titles lower-case and allows only
  // letters and digits, "-" and "_", at least 2 characters, starting with a letter or digit, no
  // spaces. Spaces become "-"; anything else unusable is dropped. Too short or empty = refused (null).
  const LABEL_TITLE_MAX = 40;
  const LABEL_COLORS = Object.freeze(['#1f93ff', '#1a7f43', '#e5484d', '#f59e0b', '#9333ea', '#0891b2', '#db2777', '#4b5563']);

  function normalizeLabelTitle(raw) {
    const title = text(raw)
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}_-]/gu, '')
      .replace(/^[-_]+/, '')
      .slice(0, LABEL_TITLE_MAX)
      .replace(/[-_]+$/, '');
    return title.length >= 2 ? title : null;
  }

  // What to do for "+ New label": create, or say why not.
  //   empty | exists | invalid_color  nothing is sent
  //   create                           title (normalized) and colour to create
  function planNewLabel({ title, color, existing }) {
    const normalized = normalizeLabelTitle(title);
    if (!normalized) return { ok: false, reason: 'empty' };
    const taken = (Array.isArray(existing) ? existing : []).some((label) => text(plainObject(label).title).toLowerCase() === normalized);
    if (taken) return { ok: false, reason: 'exists', title: normalized };
    const chosen = safeColor(color, '');
    if (!chosen) return { ok: false, reason: 'invalid_color' };
    return { ok: true, title: normalized, color: chosen };
  }

  // --- simple names, quick dates, profile (right-sidebar panel) --------------------

  // Plain English names for the stages. The stored values (STAGES keys) never change.
  const STAGE_NAMES = Object.freeze({
    Intake: 'New Lead',
    Qualified: 'Interested',
    'Not qualified': 'Not Interested',
    Converted: 'Order Confirmed',
    Lost: 'Lost'
  });

  function stageName(key) {
    const stage = findStage(key);
    return stage ? STAGE_NAMES[stage.key] : text(key);
  }

  // /app/accounts/1/conversations/42 (also under /inbox/N/, /label/x/, /mentions/ ...) -> 42
  function conversationIdFromPath(pathname) {
    const match = /\/conversations\/([1-9]\d{0,14})(?:\/|$)/.exec(String(pathname || ''));
    return match ? Number(match[1]) : null;
  }

  // yyyy-mm-dd plus whole days (calendar arithmetic, no time zone involved).
  function addDaysIso(iso, days) {
    if (!isIsoDate(iso)) return null;
    const date = new Date(`${iso}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + Number(days));
    return date.toISOString().slice(0, 10);
  }

  const QUICK_FOLLOW_UPS = Object.freeze({ today: 0, tomorrow: 1, in3days: 3 });

  // The date for a quick button, counted from today in Dhaka. null for an unknown button.
  function quickFollowUpDate(kind, now) {
    if (!Object.prototype.hasOwnProperty.call(QUICK_FOLLOW_UPS, kind)) return null;
    return addDaysIso(todayInDhaka(now), QUICK_FOLLOW_UPS[kind]);
  }

  // What the Profile tab shows, from the conversation the dashboard API returns
  // (GET /conversations/:id). Empty string = not known.
  function profileInfo(rawConversation) {
    const conversation = plainObject(rawConversation);
    const meta = plainObject(conversation.meta);
    const sender = plainObject(meta.sender);
    const contactAttrs = plainObject(sender.custom_attributes);
    const extra = plainObject(sender.additional_attributes);
    const phone = text(sender.phone_number);
    const channel = text(conversation.channel) || text(meta.channel);
    const place = [text(extra.city), text(extra.country)].filter(Boolean).join(', ');
    return {
      name: text(sender.name),
      phone,
      whatsapp: channel === 'Channel::Whatsapp' ? phone : '',
      email: text(sender.email),
      address: text(contactAttrs.address) || place,
      leadSource: text(contactAttrs.lead_source),
      adId: text(plainObject(conversation.custom_attributes).fb_ad_id)
    };
  }

  // --- contact links ------------------------------------------------------

  // tel: needs only a dialable number. wa.me needs the country code, so a
  // number without one gets a tel: link and no WhatsApp link: no guessing.
  // These are plain links that open the agent's phone or WhatsApp. They are
  // NOT WhatsApp calling inside the CRM.
  function phoneLinks(phone) {
    let value = text(phone).replace(/[\s\-().]/g, '');
    if (!value) return { tel: null, wa: null };

    if (value.startsWith('00')) value = `+${value.slice(2)}`;

    if (value.startsWith('+')) {
      const digits = value.slice(1);
      if (!/^[1-9]\d{7,14}$/.test(digits)) return { tel: null, wa: null };
      return { tel: `tel:+${digits}`, wa: `https://wa.me/${digits}` };
    }
    if (/^\d{6,15}$/.test(value)) return { tel: `tel:${value}`, wa: null };
    return { tel: null, wa: null };
  }

  // --- WhatsApp call permission (Phase 1) ---------------------------------------

  // Only a WhatsApp inbox can ask for call permission.
  function supportsCallPermission(channel) {
    return text(channel) === 'Channel::Whatsapp';
  }

  function positiveNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  }

  // The bridge's GET answer -> what the box shows.
  //   enabled          false: the feature is off, show nothing
  //   status           no_permission | temporary | permanent | unknown
  //   canRequest       the button may be pressed
  //   blocked          why not: permanent | limit | cooldown | window_closed | null
  //   expiresAt, retryAt, lastRequestedAt   milliseconds, or null
  function describeCallPermission(payload) {
    const data = plainObject(payload);
    if (data.enabled !== true) return { enabled: false };

    const permission = plainObject(data.permission);
    // the 24 hour reply window: open = free-form allowed, template = a template is set
    const windowInfo = plainObject(data.replyWindow);
    return {
      enabled: true,
      status: ['no_permission', 'temporary', 'permanent'].includes(permission.status) ? permission.status : 'unknown',
      expiresAt: positiveNumber(permission.expiresAt),
      canRequest: data.canRequest === true,
      blocked: typeof data.blocked === 'string' ? data.blocked : null,
      retryAt: positiveNumber(data.retryAt),
      lastRequestedAt: positiveNumber(data.lastRequestedAt),
      windowOpen: windowInfo.open === true,
      templateConfigured: windowInfo.template === true,
      metaUnavailable: data.meta === 'unavailable'
    };
  }

  const CALL_ERROR_CODES = [
    'feature_disabled', 'cross_origin', 'no_session', 'session_rejected', 'conversation_not_found',
    'not_whatsapp', 'wrong_inbox', 'wrong_account', 'no_phone', 'limit', 'cooldown', 'already_permanent',
    'window_closed', 'rate_limited', 'in_progress', 'uncallable', 'old_app', 'not_allowed_recipient',
    'calling_not_enabled', 'messaging_limit', 'not_available', 'quality', 'meta_auth', 'meta_error',
    'chatwoot_unreachable', 'chatwoot_mismatch', 'bad_request', 'invalid_parameter', 'internal_error',
    'too_large', 'bad_content_type', 'network',
    // calling
    'calling_disabled', 'call_in_progress', 'customer_limit', 'meta_unavailable', 'call_not_found',
    'bad_state', 'bad_sdp', 'too_many_streams', 'no_call_permission', 'calling_limit'
  ];

  // --- calling: the event stream and the timer ------------------------------------------------

  // Server-Sent Events text -> frames. `buffer` is everything received so far; the result is
  // the complete frames [{ event, data }] (data parsed from JSON, frames that are not JSON are
  // skipped) and the unfinished rest to keep for the next chunk. Comments (": ping") and
  // "retry:" lines are ignored.
  function parseSse(buffer) {
    const text = String(buffer || '').replace(/\r\n/g, '\n');
    const parts = text.split('\n\n');
    const rest = parts.pop();
    const frames = [];
    for (const part of parts) {
      let event = 'message';
      const data = [];
      for (const line of part.split('\n')) {
        if (line === '' || line.charAt(0) === ':') continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length === 0) continue;
      try {
        frames.push({ event, data: JSON.parse(data.join('\n')) });
      } catch {
        // not JSON: not ours
      }
    }
    return { frames, rest };
  }

  // Seconds -> "m:ss", or "h:mm:ss" from one hour.
  function formatTimer(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const two = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
  }

  // A failed bridge call -> a code the panel turns into words. The bridge's own
  // code wins; otherwise the HTTP status decides (0 = no answer at all).
  function describeCallError(status, body) {
    const code = plainObject(body).error;
    if (typeof code === 'string' && CALL_ERROR_CODES.includes(code)) return code;
    return describeHttpError(status);
  }

  // A moment in Dhaka time, "yyyy-mm-dd HH:MM", from milliseconds.
  function formatDhakaTime(ms) {
    if (!positiveNumber(ms)) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(ms));
    const get = (type) => (parts.find((part) => part.type === type) || { value: '' }).value;
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  }

  return {
    CALL_PERMISSION_PATH,
    CALLS_PATH,
    SETTINGS_PATH,
    AUDIT_PATH,
    SLA_PATH,
    CALL_ERROR_CODES,
    parseSse,
    formatTimer,
    supportsCallPermission,
    describeCallPermission,
    describeCallError,
    formatDhakaTime,
    HANDSHAKE_MESSAGE,
    CONTEXT_EVENT,
    SESSION_COOKIE,
    STAGES,
    FOLLOW_UP_NOTE_MAX,
    isAllowedMessage,
    accountIdFromPath,
    normalizeContext,
    parseContextMessage,
    readSession,
    authHeaders,
    buildRequest,
    parseResponseBody,
    describeHttpError,
    parseOrderValue,
    planStageChange,
    channelSupport,
    metaInfo,
    isIsoDate,
    todayInDhaka,
    planFollowUp,
    toggleLabel,
    safeColor,
    contrastText,
    labelChips,
    LABEL_COLORS,
    normalizeLabelTitle,
    planNewLabel,
    STAGE_NAMES,
    stageName,
    conversationIdFromPath,
    addDaysIso,
    quickFollowUpDate,
    profileInfo,
    phoneLinks,
    findStage
  };
});

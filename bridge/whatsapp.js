'use strict';

// Meta WhatsApp Cloud API, Phase 1: ask a customer for permission to call them,
// and read whether they gave it. Nothing here places, answers or listens for a
// call; those are Phase 2.
//
// What this follows (Meta, WhatsApp Business Calling API, calling/
// user-call-permissions and calling/call-settings):
//   POST {PHONE_NUMBER_ID}/messages   interactive call_permission_request
//                                     (free-form, inside the 24 hour window)
//   POST {PHONE_NUMBER_ID}/messages   template, for outside that window; the
//                                     template carries a call_permission_request
//                                     component and one body variable
//   GET  {PHONE_NUMBER_ID}/call_permissions?user_wa_id=<number>
//
// The access token goes in an Authorization header, never in a URL or a log.
// Every function that talks to Meta takes `fetch` as a parameter so the tests
// never touch the network.

const GRAPH_HOST = 'https://graph.facebook.com';
const REQUEST_TIMEOUT_MS = 10000;

// Our own cap on the context text: Meta states no limit for the free-form body.
const MAX_TEXT_LENGTH = 1024;

const DEFAULT_TEXT = 'আপনার সাথে WhatsApp-এ কথা বলার জন্য কল করার অনুমতি দিন।';

// --- settings -----------------------------------------------------------------

// WHATSAPP_CALLS_ENABLED defaults to false. The feature is ON only when the flag
// is true AND the token and the phone number id are usable; otherwise the panel
// keeps its plain tel: / wa.me buttons and nothing here is ever called.
function configFromEnv(env = process.env) {
  const flag = /^true$/i.test(String(env.WHATSAPP_CALLS_ENABLED || 'false').trim());
  const token = String(env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const inboxText = String(env.WHATSAPP_INBOX_ID || '').trim();
  const version = String(env.META_API_VERSION || '').trim();

  const problems = [];
  if (flag && !token) problems.push('WHATSAPP_ACCESS_TOKEN');
  if (flag && !/^\d{5,25}$/.test(phoneNumberId)) problems.push('WHATSAPP_PHONE_NUMBER_ID');

  return {
    flag,
    enabled: flag && problems.length === 0,
    problems,
    token,
    phoneNumberId,
    inboxId: /^[1-9]\d{0,14}$/.test(inboxText) ? Number(inboxText) : null,
    text: clampText(env.WHATSAPP_CALL_PERMISSION_TEXT) || DEFAULT_TEXT,
    template: String(env.WHATSAPP_CALL_PERMISSION_TEMPLATE || '').trim(),
    templateLanguage: String(env.WHATSAPP_CALL_PERMISSION_TEMPLATE_LANG || '').trim() || 'en',
    apiVersion: /^v\d+\.\d+$/.test(version) ? version : 'v27.0'
  };
}

// What /healthz may show. Never the token.
function publicStatus(config) {
  return {
    flag: config.flag,
    enabled: config.enabled,
    missing: config.problems,
    inbox_restricted: config.inboxId !== null,
    template_configured: Boolean(config.template)
  };
}

function clampText(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
}

// A WhatsApp number as Meta wants it: digits only, with the country code.
// Chatwoot stores E.164 ("+8801..."). Anything that is not 8-15 digits starting
// 1-9 is refused rather than guessed at.
function toWaId(phone) {
  const digits = String(phone === undefined || phone === null ? '' : phone).replace(/[\s\-().+]/g, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

// --- request bodies -----------------------------------------------------------

// The documented free-form request. No header or footer: Meta does not allow them.
function buildPermissionRequest({ to, text }) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
      body: { text: clampText(text) || DEFAULT_TEXT }
    }
  };
}

// The documented template send. The template (made in WhatsApp Manager with a
// call_permission_request component) must have one text variable in its body.
function buildTemplateRequest({ to, template, language, text }) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: template,
      language: { code: language },
      components: [{ type: 'body', parameters: [{ type: 'text', text: clampText(text) || DEFAULT_TEXT }] }]
    }
  };
}

// --- reading the answer -------------------------------------------------------

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toUnixSeconds(value) {
  const number = typeof value === 'number' ? value : Number(String(value === undefined || value === null ? '' : value).trim());
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : null;
}

// GET call_permissions. The doc's table calls the expiry "expiration" but its
// JSON sample says "expiration_time", so both are read.
//   status    no_permission | temporary | permanent | unknown
//   canRequest  Meta's own answer for send_call_permission_request, or null
//   limits    [{ period, max, used, expiresAt }] for that action
function parsePermission(raw) {
  const body = plain(raw);
  const permission = plain(body.permission);
  const status = ['no_permission', 'temporary', 'permanent'].includes(permission.status) ? permission.status : 'unknown';

  const actions = Array.isArray(body.actions) ? body.actions : [];
  const find = (name) => actions.map(plain).find((action) => action.action_name === name) || null;
  const send = find('send_call_permission_request');
  const start = find('start_call');

  return {
    status,
    expiresAt: toUnixSeconds(permission.expiration_time !== undefined ? permission.expiration_time : permission.expiration),
    canRequest: send && typeof send.can_perform_action === 'boolean' ? send.can_perform_action : null,
    canCall: start && typeof start.can_perform_action === 'boolean' ? start.can_perform_action : null,
    limits: (Array.isArray(send && send.limits) ? send.limits : []).map(plain).map((limit) => ({
      period: typeof limit.time_period === 'string' ? limit.time_period : null,
      max: Number.isFinite(limit.max_allowed) ? limit.max_allowed : null,
      used: Number.isFinite(limit.current_usage) ? limit.current_usage : null,
      expiresAt: toUnixSeconds(limit.limit_expiration_time)
    }))
  };
}

// --- errors ---------------------------------------------------------------------

// Meta error code -> a short code the panel turns into words. The codes are from
// the Calling API troubleshooting page, except 131047 (a free-form message
// outside the 24 hour window), which is WhatsApp's general code for that case.
const META_ERRORS = {
  138009: 'limit',              // call permission request limit hit for this pair
  138017: 'already_permanent',  // a permanent permission exists, no request needed
  138001: 'uncallable',         // receiver cannot be called (not WhatsApp, old client, terms)
  131026: 'old_app',            // message undeliverable, e.g. an older WhatsApp version
  131030: 'not_allowed_recipient',
  138000: 'calling_not_enabled',
  138015: 'messaging_limit',    // messaging limit must be 2000 or more
  138013: 'not_available',
  138014: 'quality',
  613: 'rate_limited',
  131047: 'window_closed',
  100: 'invalid_parameter',
  190: 'auth'
};

// `result` is { status, body } of a failed Graph call. Returns { code, metaCode }.
function mapMetaError(result) {
  const error = plain(plain(result && result.body).error);
  const metaCode = Number.isFinite(error.code) ? error.code : null;
  if (metaCode !== null && META_ERRORS[metaCode]) return { code: META_ERRORS[metaCode], metaCode };
  if (result && (result.status === 401 || result.status === 403)) return { code: 'auth', metaCode };
  if (result && result.status === 429) return { code: 'rate_limited', metaCode };
  return { code: 'meta_error', metaCode };
}

// --- the client ------------------------------------------------------------------

function createClient({ token, phoneNumberId, apiVersion = 'v27.0', fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  async function graph(method, path, { query, body } = {}) {
    const url = new URL(`${GRAPH_HOST}/${apiVersion}/${path}`);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);

    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      return { ok: false, status: 0, code: 'network', metaCode: null };
    }

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const mapped = mapMetaError({ status: response.status, body: parsed });
      return { ok: false, status: response.status, ...mapped };
    }
    return { ok: true, status: response.status, body: parsed };
  }

  return {
    // Meta's current answer for this customer: do we have permission, may we ask.
    async getPermission(waId) {
      if (!toWaId(waId)) return { ok: false, status: 0, code: 'no_phone', metaCode: null };
      const result = await graph('GET', `${phoneNumberId}/call_permissions`, { query: { user_wa_id: waId } });
      return result.ok ? { ok: true, permission: parsePermission(result.body) } : result;
    },

    // Free-form request (inside the 24 hour window).
    async sendPermissionRequest({ to, text }) {
      if (!toWaId(to)) return { ok: false, status: 0, code: 'no_phone', metaCode: null };
      const result = await graph('POST', `${phoneNumberId}/messages`, { body: buildPermissionRequest({ to, text }) });
      return result.ok ? { ok: true, mode: 'free_form', messageId: messageIdOf(result.body) } : result;
    },

    // Template request (outside the 24 hour window).
    async sendTemplatePermissionRequest({ to, template, language, text }) {
      if (!toWaId(to)) return { ok: false, status: 0, code: 'no_phone', metaCode: null };
      const result = await graph('POST', `${phoneNumberId}/messages`, {
        body: buildTemplateRequest({ to, template, language, text })
      });
      return result.ok ? { ok: true, mode: 'template', messageId: messageIdOf(result.body) } : result;
    }
  };
}

function messageIdOf(body) {
  const first = Array.isArray(plain(body).messages) ? plain(body).messages[0] : null;
  return first && typeof first.id === 'string' ? first.id : null;
}

module.exports = {
  DEFAULT_TEXT,
  configFromEnv,
  publicStatus,
  toWaId,
  clampText,
  buildPermissionRequest,
  buildTemplateRequest,
  parsePermission,
  mapMetaError,
  META_ERRORS,
  createClient
};

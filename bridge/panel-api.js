'use strict';

// The API behind the Lead Panel's "WhatsApp call permission" box (Phase 1).
//
//   GET  /panel/api/whatsapp/call-permission?account_id=N&conversation_id=N
//   POST /panel/api/whatsapp/call-permission   {"account_id":N,"conversation_id":N}
//
// Caddy already sends /panel/* to this service, on the same origin as the CRM.
//
// Who is asking, and about whom, is decided like this:
//   * The browser sends the logged-in agent's OWN Chatwoot session headers
//     (access-token, client, uid). The bridge forwards them to Chatwoot and asks
//     for the conversation. Chatwoot answers 200 only if THAT agent may see it
//     (ConversationPolicy#show?). No admin token is used and nothing is stored.
//   * The customer's number, the channel, the inbox and the 24 hour window all
//     come from Chatwoot's answer. A number sent by the browser is never read.
//   * Custom headers plus a JSON body mean another website cannot make a
//     browser send this request (no CORS headers are ever sent), and a
//     same-origin check refuses a cross-site browser request anyway.
//   * Meta's own answer is asked first; the bridge's own limit (1 request per 24
//     hours, 2 per 7 days per customer, and a small per-agent limit) is the
//     second guard. A double click sends once.
//   * A private note is added to the conversation, because a message sent
//     straight to the Cloud API does not appear in Chatwoot.
//
// With WHATSAPP_CALLS_ENABLED false (the default) GET answers {"enabled":false}
// and POST is refused, and nothing here ever talks to Meta.

const { toWaId, publicStatus } = require('./whatsapp');
const { keyFor } = require('./call-requests');
const { createCallRoutes } = require('./panel-calls');
const { createSettingsRoutes } = require('./panel-settings');
const { createBrandRoutes } = require('./panel-brand');
const { createAuditRoutes } = require('./panel-audit');
const { createSlaRoutes } = require('./panel-sla');
const { createOrderRoutes } = require('./panel-orders');
const { createPeopleRoutes } = require('./panel-people');
const { createTemplateRoutes } = require('./panel-templates');

const PATH = '/panel/api/whatsapp/call-permission';
const PREFIX = '/panel/api/';
const MAX_BODY_BYTES = 4096;

// devise-token-auth values are visible ASCII; anything else is not forwarded.
const SESSION_VALUE = /^[\x21-\x7e]{1,512}$/;

const FAILURE_STATUS = {
  limit: 429,
  rate_limited: 429,
  already_permanent: 409,
  uncallable: 422,
  old_app: 422,
  not_allowed_recipient: 422,
  calling_not_enabled: 422,
  messaging_limit: 422,
  not_available: 422,
  quality: 422,
  window_closed: 422,
  invalid_parameter: 422,
  no_phone: 422,
  auth: 502,
  network: 502,
  meta_error: 502
};

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toPositiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value)) return Number(value);
  return null;
}

function pathOf(url) {
  return String(url || '').split('?')[0];
}

function handles(url) {
  const path = pathOf(url);
  return path === '/panel/api' || path.startsWith(PREFIX);
}

function readSession(headers) {
  const accessToken = headers['access-token'];
  const client = headers.client;
  const uid = headers.uid;
  for (const value of [accessToken, client, uid]) {
    if (typeof value !== 'string' || !SESSION_VALUE.test(value)) return null;
  }
  const expiry = typeof headers.expiry === 'string' && /^\d{1,12}$/.test(headers.expiry) ? headers.expiry : '';
  return { accessToken, client, uid, expiry, tokenType: 'Bearer' };
}

// A browser says where a request comes from. Anything cross-site is refused; a
// request with neither header (curl, the stack test) is allowed, because it can
// only carry the session headers if its sender already has them.
function isSameOrigin(headers) {
  const site = headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;

  const origin = headers.origin;
  if (origin !== undefined) {
    let host;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    const own = headers['x-forwarded-host'] || headers.host;
    return Boolean(own) && host === own;
  }
  return true;
}

function describeConversation(body) {
  const data = plain(body);
  const meta = plain(data.meta);
  return {
    id: toPositiveInt(data.id),
    inboxId: toPositiveInt(data.inbox_id),
    channel: typeof meta.channel === 'string' ? meta.channel : '',
    phone: plain(meta.sender).phone_number,
    canReply: data.can_reply === true
  };
}

// The latest time any of Meta's limits for sending a request lifts, in ms.
function latestLimitExpiry(limits) {
  const times = (Array.isArray(limits) ? limits : []).map((limit) => limit.expiresAt).filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) * 1000 : null;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      resolve({ status: 415, error: 'bad_content_type' });
      return;
    }

    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish({ status: 413, error: 'too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          finish({ status: 400, error: 'bad_request' });
          return;
        }
        finish({ value });
      } catch {
        finish({ status: 400, error: 'bad_request' });
      }
    });
    req.on('error', () => finish({ status: 400, error: 'bad_request' }));
  });
}

function createPanelApi({ config, client, chatwoot, requests, agentLimiter, log, now = () => Date.now(), calls = null, adminSettings = null, brand = null, audit = null, sla = null, ops = null }) {
  const logger = log || (() => {});

  function send(res, status, body, extraHeaders = {}) {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': payload.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders
    });
    res.end(payload);
  }

  const fail = (res, status, code, extra = {}) => send(res, status, { error: code, ...extra });

  // Phase 2: the calling routes under /panel/api/whatsapp/calls (null unless a call store is given).
  const callRoutes = calls
    ? createCallRoutes({
      config, client, chatwoot, calls, send, fail, log: logger, now,
      deps: { readSession, isSameOrigin, readJsonBody, describeConversation, toPositiveInt }
    })
    : null;

  // The Meta settings page API under /panel/api/settings, for Chatwoot administrators only (null unless given).
  const settingsRoutes = adminSettings
    ? createSettingsRoutes({
      chatwoot, store: adminSettings.store, capi: adminSettings.capi, sendEvent: adminSettings.sendEvent, audit, send, fail, log: logger, now,
      deps: { readSession, isSameOrigin, readJsonBody, toPositiveInt }
    })
    : null;

  // The logo and favicon upload API under /panel/api/brand, for Chatwoot administrators only (null unless given).
  const brandRoutes = brand
    ? createBrandRoutes({ chatwoot, brand, audit, send, fail, log: logger, deps: { readSession, isSameOrigin, readJsonBody, toPositiveInt } })
    : null;

  // The audit log page API (/panel/api/audit, administrators only) and the SLA targets (/panel/api/sla).
  const auditRoutes = audit
    ? createAuditRoutes({ chatwoot, audit, send, fail, deps: { readSession, isSameOrigin, readJsonBody, toPositiveInt } })
    : null;
  const slaRoutes = sla
    ? createSlaRoutes({ chatwoot, sla, audit, send, fail, log: logger, deps: { readSession, isSameOrigin, readJsonBody, toPositiveInt } })
    : null;

  // Orders, customer journey timeline, agent performance, duplicate contacts, WhatsApp templates (null unless `ops` is given).
  //   ops = { ledger, journey, templates: { config, client, limiter } }
  const opsDeps = { readSession, isSameOrigin, readJsonBody, toPositiveInt, describeConversation };
  const orderRoutes = ops
    ? createOrderRoutes({ chatwoot, ledger: ops.ledger, journey: ops.journey, send, fail, log: logger, deps: opsDeps, now })
    : null;
  const peopleRoutes = ops
    ? createPeopleRoutes({ chatwoot, ledger: ops.ledger, audit, send, fail, log: logger, deps: opsDeps, now })
    : null;
  const templateRoutes = ops && ops.templates
    ? createTemplateRoutes({ chatwoot, config: ops.templates.config, client: ops.templates.client, limiter: ops.templates.limiter, audit, send, fail, log: logger, deps: opsDeps })
    : null;

  // Decides whether a request may be sent now, from Meta's answer (if we have
  // one), our own log and the 24 hour window.
  function evaluate({ conv, key, permissionResult }) {
    const permission = permissionResult.ok ? permissionResult.permission : null;
    let blocked = null;
    let retryAt = null;

    if (permission && permission.status === 'permanent') {
      blocked = 'permanent';
    } else if (permission && permission.canRequest === false) {
      blocked = 'limit';
      retryAt = latestLimitExpiry(permission.limits);
    } else {
      const local = requests.check(key);
      if (!local.allowed) {
        blocked = 'cooldown';
        retryAt = local.retryAt;
      } else if (!conv.canReply && !config.template) {
        blocked = 'window_closed';
      }
    }
    return { permission, blocked, retryAt };
  }

  function blockedResponse(res, evaluation) {
    if (evaluation.blocked === 'permanent') return fail(res, 409, 'already_permanent');
    if (evaluation.blocked === 'window_closed') return fail(res, 409, 'window_closed');
    return fail(res, 429, evaluation.blocked, { retryAt: evaluation.retryAt });
  }

  function buildView({ conv, key, permissionResult, evaluation }) {
    const permission = evaluation.permission;
    return {
      enabled: true,
      permission: {
        status: permission ? permission.status : 'unknown',
        expiresAt: permission && permission.expiresAt ? permission.expiresAt * 1000 : null
      },
      canRequest: evaluation.blocked === null,
      blocked: evaluation.blocked,
      retryAt: evaluation.retryAt,
      replyWindow: { open: conv.canReply, template: Boolean(config.template) },
      lastRequestedAt: requests.last(key),
      meta: permissionResult.ok ? 'ok' : 'unavailable',
      metaError: permissionResult.ok ? null : permissionResult.code
    };
  }

  async function postPrivateNote(conversationId, agent, mode) {
    if (!chatwoot.hasBotToken) return false;
    const how = mode === 'template' ? 'template message' : 'free-form message';
    try {
      await chatwoot.postPrivateNote(
        conversationId,
        `WhatsApp call permission requested by ${agent} (${how}). Waiting for the customer's answer.`
      );
      return true;
    } catch (err) {
      logger('warn', { msg: 'call permission: could not post the private note', conversation_id: conversationId, error: err.message });
      return false;
    }
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://bridge');
    if (callRoutes && callRoutes.handles(url.pathname)) return callRoutes.handle(req, res, url);
    if (settingsRoutes && settingsRoutes.handles(url.pathname)) return settingsRoutes.handle(req, res, url);
    if (brandRoutes && brandRoutes.handles(url.pathname)) return brandRoutes.handle(req, res, url);
    if (auditRoutes && auditRoutes.handles(url.pathname)) return auditRoutes.handle(req, res, url);
    if (slaRoutes && slaRoutes.handles(url.pathname)) return slaRoutes.handle(req, res, url);
    if (orderRoutes && orderRoutes.handles(url.pathname)) return orderRoutes.handle(req, res, url);
    if (peopleRoutes && peopleRoutes.handles(url.pathname)) return peopleRoutes.handle(req, res, url);
    if (templateRoutes && templateRoutes.handles(url.pathname)) return templateRoutes.handle(req, res, url);
    if (url.pathname !== PATH) return fail(res, 404, 'not_found');

    if (req.method !== 'GET' && req.method !== 'POST') {
      return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
    }

    // Feature off: say so, touch nothing.
    if (!config.enabled) {
      return req.method === 'GET' ? send(res, 200, { enabled: false }) : fail(res, 403, 'feature_disabled');
    }

    if (!isSameOrigin(req.headers)) return fail(res, 403, 'cross_origin');

    const session = readSession(req.headers);
    if (!session) return fail(res, 401, 'no_session');

    let input;
    if (req.method === 'GET') {
      input = { account_id: url.searchParams.get('account_id'), conversation_id: url.searchParams.get('conversation_id') };
    } else {
      const body = await readJsonBody(req);
      if (body.error) return fail(res, body.status, body.error);
      input = body.value;
    }

    const conversationId = toPositiveInt(input.conversation_id);
    if (!conversationId) return fail(res, 400, 'bad_request');
    if (toPositiveInt(input.account_id) !== chatwoot.ACCOUNT_ID) return fail(res, 400, 'wrong_account');

    // Chatwoot decides whether this agent may see this conversation.
    const answer = await chatwoot.getConversationAsAgent(session, conversationId);
    if (answer.status === 401 || answer.status === 403) return fail(res, 401, 'session_rejected');
    if (answer.status === 404) return fail(res, 404, 'conversation_not_found');
    if (answer.status !== 200 || !answer.body) return fail(res, 502, 'chatwoot_unreachable');

    const conv = describeConversation(answer.body);
    if (conv.id !== conversationId) return fail(res, 502, 'chatwoot_mismatch');
    if (conv.channel !== 'Channel::Whatsapp') return fail(res, 400, 'not_whatsapp');
    if (config.inboxId !== null && conv.inboxId !== config.inboxId) return fail(res, 403, 'wrong_inbox');

    // The number comes from Chatwoot, only.
    const waId = toWaId(conv.phone);
    if (!waId) return fail(res, 422, 'no_phone');
    const key = keyFor(chatwoot.ACCOUNT_ID, waId);

    const permissionResult = await client.getPermission(waId);
    const evaluation = evaluate({ conv, key, permissionResult });

    if (req.method === 'GET') {
      return send(res, 200, buildView({ conv, key, permissionResult, evaluation }));
    }

    // --- POST: send the request ---
    if (!permissionResult.ok && permissionResult.code === 'auth') return fail(res, 502, 'meta_auth');
    if (evaluation.blocked) return blockedResponse(res, evaluation);

    const taken = agentLimiter.take(session.uid);
    if (!taken.allowed) return fail(res, 429, 'rate_limited', { retryAt: taken.retryAt });

    if (!requests.claim(key)) return fail(res, 409, 'in_progress');
    let sent;
    try {
      sent = conv.canReply
        ? await client.sendPermissionRequest({ to: waId, text: config.text })
        : await client.sendTemplatePermissionRequest({
          to: waId,
          template: config.template,
          language: config.templateLanguage,
          text: config.text
        });
      if (sent.ok) requests.record(key);
    } finally {
      requests.release(key);
    }

    if (!sent.ok) {
      const code = sent.code === 'auth' ? 'meta_auth' : sent.code;
      logger('warn', { msg: 'call permission: Meta refused', conversation_id: conversationId, code, meta_code: sent.metaCode });
      return fail(res, FAILURE_STATUS[sent.code] || 502, code, { metaCode: sent.metaCode });
    }

    const noted = await postPrivateNote(conversationId, session.uid, sent.mode);
    logger('info', {
      msg: 'call permission requested',
      conversation_id: conversationId,
      mode: sent.mode,
      message_id: sent.messageId,
      note_posted: noted
    });
    return send(res, 200, { ok: true, mode: sent.mode, sentAt: now(), noted });
  }

  async function handle(req, res) {
    try {
      await route(req, res);
    } catch (err) {
      logger('error', { msg: 'panel api crashed', error: err.message });
      if (!res.headersSent) fail(res, 500, 'internal_error');
    }
  }

  return {
    handles,
    handle,
    status: () => ({ ...publicStatus(config), requests: requests.status(), calls: callRoutes ? callRoutes.status() : null })
  };
}

module.exports = {
  PATH,
  handles,
  readSession,
  isSameOrigin,
  describeConversation,
  createPanelApi
};

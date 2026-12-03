'use strict';

// WhatsApp message templates and forms through Meta's WhatsApp Cloud API (the page /panel/templates).
//
//   GET  {WABA_ID}/message_templates      list templates and their approval status
//   POST {WABA_ID}/message_templates      create a template; Meta REVIEWS it (status PENDING -> APPROVED / REJECTED)
//   POST {PHONE_NUMBER_ID}/messages       send an APPROVED template (works outside the 24 hour window), or inside the
//                                         window an interactive message: quick-reply buttons or a WhatsApp Flow ("form")
//
// Settings (environment, same names the rest of the bridge uses):
//   WHATSAPP_BUSINESS_ACCOUNT_ID   the WABA id (also used for the Meta stage events)
//   WHATSAPP_ACCESS_TOKEN          a token that may manage templates (whatsapp_business_management) and send messages
//   WHATSAPP_PHONE_NUMBER_ID       the sending number
// They do NOT depend on WHATSAPP_CALLS_ENABLED. The token goes in an Authorization header only, never in a URL, a
// log or an answer. Every function takes `fetchImpl`, so the tests never touch the network.
//
// NOT verified against Meta: the field names follow Meta's public documentation, no call was made to Meta from here.

const { toWaId, clampText } = require('./whatsapp');

const GRAPH_HOST = 'https://graph.facebook.com';
const REQUEST_TIMEOUT_MS = 10000;
const CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];
const NAME = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const MAX_BODY = 1024;
const MAX_FOOTER = 60;
const MAX_BUTTON = 25;
const MAX_BUTTONS = 3;
const MAX_PARAMS = 10;
const MAX_PARAM_LENGTH = 300;
const FLOW_ID = /^\d{5,25}$/;

function configFromEnv(env = process.env) {
  const token = String(env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const wabaId = String(env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
  const phoneNumberId = String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const version = String(env.META_API_VERSION || '').trim();
  const missing = [];
  if (!token) missing.push('WHATSAPP_ACCESS_TOKEN');
  if (!/^\d{5,25}$/.test(wabaId)) missing.push('WHATSAPP_BUSINESS_ACCOUNT_ID');
  const canSend = /^\d{5,25}$/.test(phoneNumberId);
  return {
    enabled: missing.length === 0,
    missing,
    canSend: missing.length === 0 && canSend,
    token,
    wabaId,
    phoneNumberId,
    inboxId: /^[1-9]\d{0,14}$/.test(String(env.WHATSAPP_INBOX_ID || '').trim()) ? Number(String(env.WHATSAPP_INBOX_ID).trim()) : null,
    apiVersion: /^v\d+\.\d+$/.test(version) ? version : 'v27.0'
  };
}

// {{1}} {{2}} ... in order, no gaps, as Meta requires.
function variablesOf(text) {
  const found = [...String(text || '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  return found;
}

function validVariables(text) {
  const found = [...new Set(variablesOf(text))].sort((a, b) => a - b);
  return found.every((n, i) => n === i + 1) ? found.length : null;
}

// What a person typed on the page -> Meta's create body, or { error }.
function buildTemplate(input) {
  const data = input && typeof input === 'object' ? input : {};
  const name = String(data.name || '').trim();
  const language = String(data.language || '').trim();
  const category = String(data.category || '').trim().toUpperCase();
  const body = String(data.body || '').trim();
  const footer = String(data.footer || '').trim();
  if (!NAME.test(name)) return { error: 'bad_name' };
  if (!LANGUAGE.test(language)) return { error: 'bad_language' };
  if (!CATEGORIES.includes(category)) return { error: 'bad_category' };
  if (!body || body.length > MAX_BODY) return { error: 'bad_body' };
  if (footer.length > MAX_FOOTER) return { error: 'bad_footer' };
  const count = validVariables(body);
  if (count === null || count > MAX_PARAMS) return { error: 'bad_variables' };
  if (/^\{\{|\}\}$/.test(body)) return { error: 'bad_variables' };

  const examples = (Array.isArray(data.examples) ? data.examples : []).map((e) => String(e).trim().slice(0, MAX_PARAM_LENGTH));
  if (count > 0 && (examples.length < count || examples.slice(0, count).some((e) => !e))) return { error: 'examples_required' };

  const bodyComponent = { type: 'BODY', text: body };
  if (count > 0) bodyComponent.example = { body_text: [examples.slice(0, count)] };
  const components = [bodyComponent];
  if (footer) components.push({ type: 'FOOTER', text: footer });
  const buttons = (Array.isArray(data.buttons) ? data.buttons : []).map((b) => String(b).trim()).filter(Boolean);
  if (buttons.length > MAX_BUTTONS || buttons.some((b) => b.length > MAX_BUTTON)) return { error: 'bad_buttons' };
  if (buttons.length) components.push({ type: 'BUTTONS', buttons: buttons.map((text) => ({ type: 'QUICK_REPLY', text })) });
  return { request: { name, language, category, components } };
}

// Meta's list answer -> what the page shows.
function parseTemplates(body) {
  const list = body && Array.isArray(body.data) ? body.data : [];
  return list.filter((t) => t && typeof t === 'object').map((t) => {
    const components = Array.isArray(t.components) ? t.components : [];
    const bodyPart = components.find((c) => c && c.type === 'BODY') || {};
    const buttons = components.find((c) => c && c.type === 'BUTTONS');
    return {
      id: String(t.id || ''),
      name: String(t.name || ''),
      language: String(t.language || ''),
      category: String(t.category || ''),
      status: String(t.status || '').toUpperCase(),
      body: String(bodyPart.text || ''),
      variables: validVariables(bodyPart.text || '') || 0,
      buttons: buttons && Array.isArray(buttons.buttons) ? buttons.buttons.map((b) => String(b.text || '')) : [],
      hasMediaHeader: components.some((c) => c && c.type === 'HEADER' && c.format && c.format !== 'TEXT'),
      rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? String(t.rejected_reason) : ''
    };
  });
}

// The body of a template send. `params` fill {{1}}, {{2}} ... of the body.
function buildTemplateMessage({ to, name, language, params }) {
  const values = (Array.isArray(params) ? params : []).map((p) => String(p).replace(/\s+/g, ' ').trim().slice(0, MAX_PARAM_LENGTH));
  const message = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: { name, language: { code: language } }
  };
  if (values.length) message.template.components = [{ type: 'body', parameters: values.map((text) => ({ type: 'text', text })) }];
  return message;
}

// Quick-reply buttons (up to 3), inside the 24 hour window only.
function buildButtonsMessage({ to, text, buttons }) {
  const list = (Array.isArray(buttons) ? buttons : []).map((b) => String(b).trim()).filter(Boolean);
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: clampText(text) },
      action: { buttons: list.map((title, i) => ({ type: 'reply', reply: { id: `btn_${i + 1}`, title } })) }
    }
  };
}

// A WhatsApp Flow ("form") message, inside the 24 hour window only. The Flow itself is built and published in
// Meta's Flow builder; here only its id is used.
function buildFlowMessage({ to, text, flowId, cta }) {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: clampText(text) },
      action: { name: 'flow', parameters: { flow_message_version: '3', flow_id: flowId, flow_cta: String(cta).slice(0, 30), flow_action: 'navigate' } }
    }
  };
}

function checkButtons(buttons) {
  const list = (Array.isArray(buttons) ? buttons : []).map((b) => String(b).trim()).filter(Boolean);
  return list.length >= 1 && list.length <= MAX_BUTTONS && list.every((b) => b.length <= MAX_BUTTON) ? list : null;
}

function mapError(status, body) {
  const error = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
  const metaCode = Number.isFinite(error.code) ? error.code : null;
  if (metaCode === 190 || status === 401) return { code: 'auth', metaCode };
  if (metaCode === 131047) return { code: 'window_closed', metaCode };
  if (metaCode === 131030) return { code: 'not_allowed_recipient', metaCode };
  if (metaCode === 132001) return { code: 'template_missing', metaCode };
  if (metaCode === 132000 || metaCode === 132012) return { code: 'bad_parameters', metaCode };
  if (metaCode === 100 || status === 400) return { code: 'invalid_parameter', metaCode, message: typeof error.error_user_msg === 'string' ? error.error_user_msg.slice(0, 300) : (typeof error.message === 'string' ? error.message.slice(0, 200) : '') };
  if (status === 429 || metaCode === 4 || metaCode === 613) return { code: 'rate_limited', metaCode };
  return { code: 'meta_error', metaCode };
}

function createTemplateClient({ config, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  async function graph(method, path, { query, body } = {}) {
    const url = new URL(`${GRAPH_HOST}/${config.apiVersion}/${path}`);
    for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, value);
    const headers = { authorization: `Bearer ${config.token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(url.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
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
    if (!response.ok) return { ok: false, status: response.status, ...mapError(response.status, parsed) };
    return { ok: true, status: response.status, body: parsed };
  }

  return {
    // All templates (the first 100; Meta's own paging link is NOT followed because it can carry a token).
    async list() {
      const result = await graph('GET', `${config.wabaId}/message_templates`, {
        query: { fields: 'name,status,language,category,components,rejected_reason', limit: '100' }
      });
      return result.ok ? { ok: true, templates: parseTemplates(result.body) } : result;
    },
    async create(request) {
      const result = await graph('POST', `${config.wabaId}/message_templates`, { body: request });
      if (!result.ok) return result;
      const body = result.body || {};
      return { ok: true, id: String(body.id || ''), status: String(body.status || 'PENDING').toUpperCase() };
    },
    async send(message) {
      const result = await graph('POST', `${config.phoneNumberId}/messages`, { body: message });
      if (!result.ok) return result;
      const first = result.body && Array.isArray(result.body.messages) ? result.body.messages[0] : null;
      return { ok: true, messageId: first && typeof first.id === 'string' ? first.id : null };
    }
  };
}

module.exports = {
  CATEGORIES, MAX_BODY, MAX_PARAMS, FLOW_ID, configFromEnv, variablesOf, validVariables, buildTemplate, parseTemplates,
  buildTemplateMessage, buildButtonsMessage, buildFlowMessage, checkButtons, mapError, createTemplateClient, toWaId
};

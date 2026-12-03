'use strict';

// WhatsApp templates and forms (page /panel/templates, see templates.js for what Meta must approve).
//
//   GET  /panel/api/templates?account_id=N                                   any agent: the templates and their approval status
//   POST /panel/api/templates/create   {account_id, name, language, category, body, examples[], footer, buttons[]}
//                                      administrators and Managers: submit a new template to Meta for approval
//   POST /panel/api/templates/send     {account_id, conversation_id, name, language, params[]}
//                                      any agent who may open the conversation: send an APPROVED template (works
//                                      outside the 24 hour window)
//   POST /panel/api/templates/send-form {account_id, conversation_id, mode: "buttons"|"flow", text, buttons[] | flow_id, cta}
//                                      any agent who may open the conversation: a quick-reply or Flow ("form")
//                                      message; WhatsApp allows these only INSIDE the 24 hour window
//
// The customer's number is read from Chatwoot's answer for that conversation, never from the browser. The sender is
// the number of WHATSAPP_PHONE_NUMBER_ID. A private note in the conversation records what was sent, because a message
// sent straight to the Cloud API does not appear in Chatwoot.

const { createStaffGuard, createMemberGuard } = require('./panel-admin');
const T = require('./templates');
const { toWaId } = require('./whatsapp');

const LIST = '/panel/api/templates';
const CREATE = '/panel/api/templates/create';
const SEND = '/panel/api/templates/send';
const SEND_FORM = '/panel/api/templates/send-form';
const STATUS = { auth: 502, network: 502, meta_error: 502, rate_limited: 429, window_closed: 409, not_allowed_recipient: 422, template_missing: 404, bad_parameters: 422, invalid_parameter: 422 };

function handles(pathname) {
  return [LIST, CREATE, SEND, SEND_FORM].includes(pathname);
}

function createTemplateRoutes({ chatwoot, config, client, limiter, audit, send, fail, log, deps }) {
  const { readJsonBody, toPositiveInt, describeConversation } = deps;
  const member = createMemberGuard({ chatwoot, fail, deps });
  const staff = createStaffGuard({ chatwoot, fail, deps });

  const metaFail = (res, result) => fail(res, STATUS[result.code] || 502, result.code === 'auth' ? 'meta_auth' : result.code, { metaCode: result.metaCode, ...(result.message ? { message: result.message } : {}) });

  async function handleList(req, res, url) {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
    const who = await member(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    if (!config.enabled) return send(res, 200, { enabled: false, missing: config.missing, templates: [], staff: who.staff });
    const result = await client.list();
    if (!result.ok) return metaFail(res, result);
    return send(res, 200, { enabled: true, canSend: config.canSend, staff: who.staff, templates: result.templates });
  }

  async function handleCreate(req, res) {
    const body = await readJsonBody(req);
    if (body.error) return fail(res, body.status, body.error);
    const who = await staff(req, res, body.value.account_id);
    if (!who) return undefined;
    if (!config.enabled) return fail(res, 503, 'templates_not_configured', { missing: config.missing });
    const built = T.buildTemplate(body.value);
    if (built.error) return fail(res, 400, built.error);
    const result = await client.create(built.request);
    if (!result.ok) {
      log('warn', { msg: 'templates: Meta refused the new template', code: result.code, meta_code: result.metaCode });
      return metaFail(res, result);
    }
    audit.record('template_created', who.email, `WhatsApp template "${built.request.name}" (${built.request.language}, ${built.request.category}) submitted for approval`);
    log('info', { msg: 'templates: submitted', by: who.email, name: built.request.name, status: result.status });
    return send(res, 200, { ok: true, id: result.id, status: result.status });
  }

  // Shared by both send routes: who may write to this conversation, and to whom. Returns { who, conv, waId } or null (answered).
  async function openConversation(req, res, input) {
    const who = await member(req, res, input.account_id);
    if (!who) return null;
    if (!config.canSend) {
      fail(res, 503, 'templates_not_configured', { missing: config.missing.length ? config.missing : ['WHATSAPP_PHONE_NUMBER_ID'] });
      return null;
    }
    const conversationId = toPositiveInt(input.conversation_id);
    if (!conversationId) {
      fail(res, 400, 'bad_request');
      return null;
    }
    const answer = await chatwoot.getConversationAsAgent(who.session, conversationId);
    if (answer.status === 401 || answer.status === 403) return void fail(res, 401, 'session_rejected');
    if (answer.status === 404) return void fail(res, 404, 'conversation_not_found');
    if (answer.status !== 200 || !answer.body) return void fail(res, 502, 'chatwoot_unreachable');
    const conv = describeConversation(answer.body);
    if (conv.id !== conversationId) return void fail(res, 502, 'chatwoot_mismatch');
    if (conv.channel !== 'Channel::Whatsapp') return void fail(res, 400, 'not_whatsapp');
    if (config.inboxId !== null && conv.inboxId !== config.inboxId) return void fail(res, 403, 'wrong_inbox');
    const waId = toWaId(conv.phone);
    if (!waId) return void fail(res, 422, 'no_phone');
    const taken = limiter.take(who.session.uid);
    if (!taken.allowed) return void fail(res, 429, 'rate_limited', { retryAt: taken.retryAt });
    return { who, conv, waId };
  }

  async function note(conversationId, text) {
    if (!chatwoot.hasBotToken) return false;
    try {
      await chatwoot.postPrivateNote(conversationId, text);
      return true;
    } catch (err) {
      log('warn', { msg: 'templates: could not post the private note', conversation_id: conversationId, error: err.message });
      return false;
    }
  }

  async function handleSend(req, res) {
    const body = await readJsonBody(req);
    if (body.error) return fail(res, body.status, body.error);
    const input = body.value;
    const name = String(input.name || '');
    const language = String(input.language || '');
    if (!/^[a-z0-9_]{1,512}$/.test(name) || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) return fail(res, 400, 'bad_request');
    const params = Array.isArray(input.params) ? input.params : [];
    if (params.length > T.MAX_PARAMS || params.some((p) => typeof p !== 'string' && typeof p !== 'number')) return fail(res, 400, 'bad_request');

    const opened = await openConversation(req, res, input);
    if (!opened) return undefined;

    // Only an APPROVED template, asked of Meta now (never trust the browser's word about the status).
    const listed = await client.list();
    if (!listed.ok) return metaFail(res, listed);
    const template = listed.templates.find((t) => t.name === name && t.language === language);
    if (!template) return fail(res, 404, 'template_not_found');
    if (template.status !== 'APPROVED') return fail(res, 409, 'template_not_approved', { status: template.status });
    if (template.hasMediaHeader) return fail(res, 422, 'template_has_media_header');
    if (params.length !== template.variables) return fail(res, 422, 'wrong_parameter_count', { expected: template.variables });

    const sent = await client.send(T.buildTemplateMessage({ to: opened.waId, name, language, params }));
    if (!sent.ok) {
      log('warn', { msg: 'templates: send refused', conversation_id: opened.conv.id, code: sent.code, meta_code: sent.metaCode });
      return metaFail(res, sent);
    }
    const noted = await note(opened.conv.id, `WhatsApp template "${name}" (${language}) sent by ${opened.who.email}.`);
    audit.record('template_sent', opened.who.email, `WhatsApp template "${name}" sent in conversation ${opened.conv.id}`);
    log('info', { msg: 'templates: sent', conversation_id: opened.conv.id, name, message_id: sent.messageId, note_posted: noted });
    return send(res, 200, { ok: true, messageId: sent.messageId, noted });
  }

  async function handleSendForm(req, res) {
    const body = await readJsonBody(req);
    if (body.error) return fail(res, body.status, body.error);
    const input = body.value;
    const mode = input.mode === 'flow' ? 'flow' : input.mode === 'buttons' ? 'buttons' : null;
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!mode || !text || text.length > 1024) return fail(res, 400, 'bad_request');
    let message;
    let buttons = null;
    if (mode === 'buttons') {
      buttons = T.checkButtons(input.buttons);
      if (!buttons) return fail(res, 400, 'bad_buttons');
    } else if (!T.FLOW_ID.test(String(input.flow_id || '')) || typeof input.cta !== 'string' || !input.cta.trim()) {
      return fail(res, 400, 'bad_flow');
    }

    const opened = await openConversation(req, res, input);
    if (!opened) return undefined;
    // Quick replies and Flows are session messages: only inside the 24 hour window. For a closed window use a template.
    if (!opened.conv.canReply) return fail(res, 409, 'window_closed');

    message = mode === 'buttons'
      ? T.buildButtonsMessage({ to: opened.waId, text, buttons })
      : T.buildFlowMessage({ to: opened.waId, text, flowId: String(input.flow_id), cta: input.cta.trim() });
    const sent = await client.send(message);
    if (!sent.ok) {
      log('warn', { msg: 'templates: form send refused', conversation_id: opened.conv.id, code: sent.code, meta_code: sent.metaCode });
      return metaFail(res, sent);
    }
    const noted = await note(opened.conv.id, `WhatsApp ${mode === 'flow' ? 'form (Flow)' : 'quick-reply message'} sent by ${opened.who.email}.`);
    audit.record('template_sent', opened.who.email, `WhatsApp ${mode === 'flow' ? 'form (Flow)' : 'quick-reply message'} sent in conversation ${opened.conv.id}`);
    return send(res, 200, { ok: true, messageId: sent.messageId, noted });
  }

  async function handle(req, res, url) {
    if (url.pathname === LIST) return handleList(req, res, url);
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (url.pathname === CREATE) return handleCreate(req, res);
    if (url.pathname === SEND) return handleSend(req, res);
    return handleSendForm(req, res);
  }

  return { handles, handle };
}

module.exports = { LIST, CREATE, SEND, SEND_FORM, handles, createTemplateRoutes };

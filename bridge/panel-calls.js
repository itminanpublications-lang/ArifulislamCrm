'use strict';

// The Lead Panel's calling API (Phase 2), next to the call-permission API of Phase 1:
//
//   GET  /panel/api/whatsapp/calls/config?account_id=N&conversation_id=N   ICE servers, limits
//   GET  /panel/api/whatsapp/calls/active?account_id=N&conversation_id=N   the live call, if any
//   GET  /panel/api/whatsapp/calls/events?account_id=N&conversation_id=N   Server-Sent Events
//   POST /panel/api/whatsapp/calls/start      {account_id, conversation_id, sdp_offer}
//   POST /panel/api/whatsapp/calls/pre_accept {account_id, conversation_id, call_id, sdp_answer}
//   POST /panel/api/whatsapp/calls/accept     {account_id, conversation_id, call_id, sdp_answer}
//   POST /panel/api/whatsapp/calls/reject     {account_id, conversation_id, call_id}
//   POST /panel/api/whatsapp/calls/terminate  {account_id, conversation_id, call_id}
//
// Who may do what is decided exactly as in Phase 1 (panel-api.js):
//   * the agent's OWN Chatwoot session headers are forwarded to Chatwoot, which says
//     whether THAT agent may see the conversation; no admin token is used;
//   * the customer's number, the channel and the inbox come from Chatwoot's answer, never
//     from the browser; a call belongs to ONE conversation, and an agent who may see
//     conversation A cannot act on a call of conversation B;
//   * same-origin and JSON only, no CORS;
//   * starting a call needs Meta's permission status (the Phase 1 check) to say the customer
//     gave permission, and is limited per agent and per customer.
//
// SDPs are checked for shape and never logged (they contain IP addresses). The event
// stream is plain text/event-stream with no buffering headers, so it works through Caddy.

const { toWaId } = require('./whatsapp');
const { keyFor, HOUR_MS, DAY_MS } = require('./call-requests');

const BASE = '/panel/api/whatsapp/calls';
const STREAM_MAX_MS = 30 * 60 * 1000;
const HEARTBEAT_MS = 15000;
const MAX_STREAMS_PER_AGENT = 5;
const MAX_SDP_LENGTH = 16 * 1024;
// a browser's SDP is a few KB; the JSON body around it gets room for it, other routes keep 4 KB
const MAX_BODY_BYTES = 32 * 1024;

const LIMITS = {
  agentPerHour: 20,
  customerPerDay: 5
};

const FAILURE_STATUS = {
  no_call_permission: 409,
  calling_limit: 429,
  rate_limited: 429,
  limit: 429,
  not_allowed_recipient: 422,
  uncallable: 422,
  calling_not_enabled: 422,
  invalid_parameter: 422,
  bad_request: 422,
  auth: 502,
  network: 502,
  meta_error: 502
};

function validSdp(value) {
  return typeof value === 'string' && value.length >= 20 && value.length <= MAX_SDP_LENGTH && value.startsWith('v=0');
}

function handles(pathname) {
  return pathname === BASE || pathname.startsWith(`${BASE}/`);
}

function createCallRoutes({ config, client, chatwoot, calls, send, fail, log = () => {}, now = () => Date.now(), deps }) {
  const { readSession, isSameOrigin, readJsonBody, describeConversation, toPositiveInt } = deps;
  const inFlight = new Set();
  const streams = new Map(); // agent uid -> open streams

  // Checks everything that is the same for every call route. Returns null after sending the
  // refusal, or { session, conversationId, conv, waId, input }.
  //   conversation: true   a conversation is required (the default)
  //   conversation: 'optional'  checked when conversation_id is given, otherwise only the account
  //   conversation: false  no conversation: the agent's WhatsApp inboxes are read from Chatwoot
  //                        and returned as ctx.inboxIds (for the account-wide stream)
  async function gate(req, res, url, { allowOff = false, conversation = true } = {}) {
    if (!config.calling) {
      if (allowOff && req.method === 'GET') {
        send(res, 200, { enabled: false, calling: false });
        return null;
      }
      fail(res, 403, 'calling_disabled');
      return null;
    }
    if (!isSameOrigin(req.headers)) {
      fail(res, 403, 'cross_origin');
      return null;
    }
    const session = readSession(req.headers);
    if (!session) {
      fail(res, 401, 'no_session');
      return null;
    }

    let input;
    if (req.method === 'GET') {
      input = { account_id: url.searchParams.get('account_id'), conversation_id: url.searchParams.get('conversation_id') };
    } else {
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (body.error) {
        fail(res, body.status, body.error);
        return null;
      }
      input = body.value;
    }

    const given = input.conversation_id !== undefined && input.conversation_id !== null && input.conversation_id !== '';
    const wantsConversation = conversation === true || (conversation === 'optional' && given);

    if (!wantsConversation) {
      if (toPositiveInt(input.account_id) !== chatwoot.ACCOUNT_ID) {
        fail(res, 400, 'wrong_account');
        return null;
      }
      const inboxes = await chatwoot.getInboxesAsAgent(session);
      if (inboxes.status === 401 || inboxes.status === 403) {
        fail(res, 401, 'session_rejected');
        return null;
      }
      const list = inboxes.body && Array.isArray(inboxes.body.payload) ? inboxes.body.payload : null;
      if (inboxes.status !== 200 || !list) {
        fail(res, 502, 'chatwoot_unreachable');
        return null;
      }
      let ids = list
        .filter((inbox) => inbox && inbox.channel_type === 'Channel::Whatsapp')
        .map((inbox) => toPositiveInt(inbox.id))
        .filter(Boolean);
      if (config.inboxId !== null) ids = ids.filter((id) => id === config.inboxId);
      return { session, inboxIds: new Set(ids), input };
    }

    const conversationId = toPositiveInt(input.conversation_id);
    if (!conversationId) {
      fail(res, 400, 'bad_request');
      return null;
    }
    if (toPositiveInt(input.account_id) !== chatwoot.ACCOUNT_ID) {
      fail(res, 400, 'wrong_account');
      return null;
    }

    const answer = await chatwoot.getConversationAsAgent(session, conversationId);
    if (answer.status === 401 || answer.status === 403) {
      fail(res, 401, 'session_rejected');
      return null;
    }
    if (answer.status === 404) {
      fail(res, 404, 'conversation_not_found');
      return null;
    }
    if (answer.status !== 200 || !answer.body) {
      fail(res, 502, 'chatwoot_unreachable');
      return null;
    }

    const conv = describeConversation(answer.body);
    if (conv.id !== conversationId) {
      fail(res, 502, 'chatwoot_mismatch');
      return null;
    }
    if (conv.channel !== 'Channel::Whatsapp') {
      fail(res, 400, 'not_whatsapp');
      return null;
    }
    if (config.inboxId !== null && conv.inboxId !== config.inboxId) {
      fail(res, 403, 'wrong_inbox');
      return null;
    }
    return { session, conversationId, conv, waId: toWaId(conv.phone), input };
  }

  const failMeta = (res, result) => fail(res, FAILURE_STATUS[result.code] || 502, result.code === 'auth' ? 'meta_auth' : result.code, { metaCode: result.metaCode });

  // The call must exist and belong to THIS conversation.
  function ownCall(res, input, conversationId) {
    const call = typeof input.call_id === 'string' ? calls.get(input.call_id) : null;
    if (!call || call.conversation_id !== conversationId || call.account_id !== chatwoot.ACCOUNT_ID) {
      fail(res, 404, 'call_not_found');
      return null;
    }
    return call;
  }

  function snapshot(call) {
    if (!call) return { call: null };
    const live = calls.sdpOf(call.id);
    return { call: calls.view(call), offer: live.offer || null, answer: live.answer || null };
  }

  // --- GET -----------------------------------------------------------------------------------------

  async function getConfig(req, res, url) {
    // With a conversation_id the panel asks for ITS conversation; the always-on call widget
    // asks with the account only.
    const ctx = await gate(req, res, url, { allowOff: true, conversation: 'optional' });
    if (!ctx) return undefined;
    return send(res, 200, {
      enabled: true,
      calling: true,
      iceServers: config.iceServers,
      ringSeconds: config.ringSeconds,
      limits: LIMITS
    });
  }

  async function getActive(req, res, url) {
    const ctx = await gate(req, res, url);
    if (!ctx) return undefined;
    return send(res, 200, { enabled: true, ...snapshot(calls.activeForConversation(ctx.conversationId)) });
  }

  // One conversation's calls.
  async function getEvents(req, res, url) {
    const ctx = await gate(req, res, url);
    if (!ctx) return undefined;
    return openStream(req, res, ctx.session.uid, {
      hello: { enabled: true, ...snapshot(calls.activeForConversation(ctx.conversationId)) },
      accept: (call) => call.conversation_id === ctx.conversationId && call.account_id === chatwoot.ACCOUNT_ID
    });
  }

  // Every call of the agent's WhatsApp inboxes (what the always-on call widget listens to).
  // The inboxes are read from Chatwoot with the agent's own session when the stream opens; a
  // stream lasts 30 minutes, then the widget reconnects and they are read again.
  async function getStream(req, res, url) {
    const ctx = await gate(req, res, url, { conversation: false });
    if (!ctx) return undefined;
    const mine = (call) => call.account_id === chatwoot.ACCOUNT_ID && ctx.inboxIds.has(call.inbox_id);
    return openStream(req, res, ctx.session.uid, {
      hello: { enabled: true, calls: calls.active().filter(mine).map((row) => snapshot(row)) },
      accept: (call) => mine(call)
    });
  }

  function openStream(req, res, uid, { hello, accept }) {
    if ((streams.get(uid) || 0) >= MAX_STREAMS_PER_AGENT) return fail(res, 429, 'too_many_streams');
    streams.set(uid, (streams.get(uid) || 0) + 1);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      connection: 'keep-alive'
    });

    const write = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 3000\n\n');
    write('hello', hello);

    const onCall = (payload) => {
      if (!accept(payload.call)) return;
      write('call', payload);
    };
    calls.emitter.on('call', onCall);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    const limit = setTimeout(() => res.end(), STREAM_MAX_MS);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(limit);
      calls.emitter.off('call', onCall);
      const left = (streams.get(uid) || 1) - 1;
      if (left <= 0) streams.delete(uid);
      else streams.set(uid, left);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return undefined;
  }

  // --- POST -----------------------------------------------------------------------------------------

  async function start(req, res, url) {
    const ctx = await gate(req, res, url);
    if (!ctx) return undefined;
    if (!validSdp(ctx.input.sdp_offer)) return fail(res, 400, 'bad_sdp');
    if (!ctx.waId) return fail(res, 422, 'no_phone');

    const waKey = keyFor(chatwoot.ACCOUNT_ID, ctx.waId);
    const uid = ctx.session.uid;
    if (calls.activeForConversation(ctx.conversationId) || calls.activeForCustomer(waKey)) return fail(res, 409, 'call_in_progress');
    if (calls.startedSince({ agentUid: uid, since: now() - HOUR_MS }) >= LIMITS.agentPerHour) return fail(res, 429, 'rate_limited');
    if (calls.startedSince({ waKey, since: now() - DAY_MS }) >= LIMITS.customerPerDay) return fail(res, 429, 'customer_limit');

    if (inFlight.has(waKey)) return fail(res, 409, 'in_progress');
    inFlight.add(waKey);
    try {
      // Meta's own answer about permission (the Phase 1 check) comes first.
      const permission = await client.getPermission(ctx.waId);
      if (!permission.ok) return fail(res, 502, 'meta_unavailable', { metaCode: permission.metaCode });
      const granted = ['temporary', 'permanent'].includes(permission.permission.status);
      if (!granted || permission.permission.canCall === false) return fail(res, 409, 'no_call_permission');

      const result = await client.startCall({ to: ctx.waId, sdpOffer: ctx.input.sdp_offer, callbackData: `conv:${ctx.conversationId}` });
      if (!result.ok) {
        log('warn', { msg: 'call start refused by Meta', conversation_id: ctx.conversationId, code: result.code, meta_code: result.metaCode });
        return failMeta(res, result);
      }

      calls.startOutgoing({
        callId: result.callId,
        conversation: { accountId: chatwoot.ACCOUNT_ID, conversationId: ctx.conversationId, inboxId: ctx.conv.inboxId },
        waId: ctx.waId,
        agentUid: uid
      });
      log('info', { msg: 'call started', call_id: result.callId, conversation_id: ctx.conversationId });
      return send(res, 200, { ok: true, call_id: result.callId });
    } finally {
      inFlight.delete(waKey);
    }
  }

  async function act(action, req, res, url) {
    const ctx = await gate(req, res, url);
    if (!ctx) return undefined;
    const call = ownCall(res, ctx.input, ctx.conversationId);
    if (!call) return undefined;

    const incomingOpen = call.direction === 'USER_INITIATED' && ['ringing', 'pre_accepted'].includes(call.status);
    if (['pre_accept', 'accept', 'reject'].includes(action) && !incomingOpen) return fail(res, 409, 'bad_state');
    if (action === 'terminate' && ['ended', 'rejected', 'missed', 'failed'].includes(call.status)) return fail(res, 409, 'bad_state');
    if (action === 'pre_accept' && call.status !== 'ringing') return fail(res, 409, 'bad_state');

    let result;
    if (action === 'pre_accept' || action === 'accept') {
      if (!validSdp(ctx.input.sdp_answer)) return fail(res, 400, 'bad_sdp');
      const method = action === 'pre_accept' ? 'preAcceptCall' : 'acceptCall';
      result = await client[method]({ callId: call.id, sdpAnswer: ctx.input.sdp_answer });
    } else if (action === 'reject') {
      result = await client.rejectCall({ callId: call.id });
    } else {
      result = await client.terminateCall({ callId: call.id });
    }
    if (!result.ok) {
      log('warn', { msg: 'call action refused by Meta', call_id: call.id, action, code: result.code, meta_code: result.metaCode });
      return failMeta(res, result);
    }

    if (action === 'terminate') {
      calls.markEndRequested(call.id, ctx.session.uid);
      return send(res, 200, { ok: true, status: calls.get(call.id).status });
    }
    const updated = await calls.applyAction(call.id, action, ctx.session.uid);
    return send(res, 200, { ok: true, status: updated.status });
  }

  const POST_ROUTES = {
    start,
    pre_accept: (req, res, url) => act('pre_accept', req, res, url),
    accept: (req, res, url) => act('accept', req, res, url),
    reject: (req, res, url) => act('reject', req, res, url),
    terminate: (req, res, url) => act('terminate', req, res, url)
  };
  const GET_ROUTES = { config: getConfig, active: getActive, events: getEvents, stream: getStream };

  async function handle(req, res, url) {
    const name = url.pathname.slice(BASE.length + 1);
    const table = req.method === 'GET' ? GET_ROUTES : req.method === 'POST' ? POST_ROUTES : null;
    if (!table) return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
    const route = Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null;
    if (!route) return fail(res, 404, 'not_found');
    return route(req, res, url);
  }

  return {
    handles,
    handle,
    status: () => ({ ...calls.stats(), streams: [...streams.values()].reduce((a, b) => a + b, 0), limits: LIMITS })
  };
}

module.exports = { createCallRoutes, handles, validSdp, BASE, LIMITS };

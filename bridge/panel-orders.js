'use strict';

// The order list and the customer journey timeline of the CRM.
//
//   GET /panel/api/orders?account_id=N&from=&to=&agent=&status=&purchase=&format=csv
//        administrators and Managers see every order; an ordinary agent sees only their own.
//   GET /panel/api/timeline?account_id=N&conversation_id=N
//        any agent who may open that conversation in Chatwoot (Chatwoot itself decides, with the agent's session).
//
// There is no route that creates or edits an order: orders come from the lead stage (ledger.js).

const { createMemberGuard } = require('./panel-admin');
const orders = require('./orders');
const { buildTimeline } = require('./timeline');

const ORDERS = '/panel/api/orders';
const TIMELINE = '/panel/api/timeline';
const PAGE_SIZE = 20;
const MAX_PAGES = 10;

function handles(pathname) {
  return pathname === ORDERS || pathname === TIMELINE;
}

function sendCsv(res, text, name) {
  const payload = Buffer.from(`﻿${text}`);
  res.writeHead(200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-length': payload.length,
    'content-disposition': `attachment; filename="${name}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(payload);
}

function createOrderRoutes({ chatwoot, ledger, journey, send, fail, log, deps, now = () => Date.now() }) {
  const { toPositiveInt } = deps;
  const member = createMemberGuard({ chatwoot, fail, deps });

  async function handleOrders(req, res, url) {
    const who = await member(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    let rows;
    try {
      rows = ledger.listRows();
    } catch (err) {
      log('warn', { msg: 'orders: the sales ledger could not be read', error: err.message });
      return fail(res, 503, 'ledger_unavailable');
    }
    const q = url.searchParams;
    const filters = { from: q.get('from'), to: q.get('to'), agent: q.get('agent'), status: q.get('status'), purchase: q.get('purchase') };
    if (!who.staff) {
      if (!who.userId) return fail(res, 403, 'forbidden');
      filters.onlyAssigneeId = who.userId;
    }
    const result = orders.buildOrders(rows, (id) => journey.purchaseOf(id), filters);
    if (q.get('format') === 'csv') return sendCsv(res, orders.toCsv(result.orders), `orders-${new Date(now()).toISOString().slice(0, 10)}.csv`);
    return send(res, 200, { ...result, scope: who.staff ? 'all' : 'own' });
  }

  async function handleTimeline(req, res, url) {
    const who = await member(req, res, url.searchParams.get('account_id'));
    if (!who) return undefined;
    const conversationId = toPositiveInt(url.searchParams.get('conversation_id'));
    if (!conversationId) return fail(res, 400, 'bad_request');

    // Chatwoot decides whether THIS agent may see the conversation.
    const conversation = await chatwoot.getConversationAsAgent(who.session, conversationId);
    if (conversation.status === 401 || conversation.status === 403) return fail(res, 401, 'session_rejected');
    if (conversation.status === 404) return fail(res, 404, 'conversation_not_found');
    if (conversation.status !== 200 || !conversation.body) return fail(res, 502, 'chatwoot_unreachable');
    // Chatwoot sends the newest 20 messages; walk back (at most MAX_PAGES pages) to reach the first one.
    const list = [];
    let before = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer = await chatwoot.getMessagesAsAgent(who.session, conversationId, { before });
      if (answer.status !== 200) return fail(res, 502, 'chatwoot_unreachable');
      const batch = answer.body && Array.isArray(answer.body.payload) ? answer.body.payload : [];
      list.push(...batch);
      if (batch.length < PAGE_SIZE) break;
      const oldest = Math.min(...batch.map((m) => Number(m.id)).filter(Number.isFinite));
      if (!Number.isFinite(oldest) || oldest === before) break;
      before = oldest;
    }

    let order = null;
    try {
      order = ledger.getRow(conversationId);
    } catch {
      order = null;
    }
    const events = buildTimeline({ conversation: conversation.body, messages: list, journey: journey.get(conversationId), order });
    return send(res, 200, { conversationId, events });
  }

  async function handle(req, res, url) {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
    return url.pathname === ORDERS ? handleOrders(req, res, url) : handleTimeline(req, res, url);
  }

  return { handles, handle };
}

module.exports = { ORDERS, TIMELINE, handles, createOrderRoutes, sendCsv };

'use strict';

// The order list of /panel/orders: the sales ledger's rows (ledger.js, one row per confirmed sale) plus what the
// bridge saw of the Meta Purchase event (journey.js). Pure functions; the route is panel-orders.js.
// There is no "create order" anywhere: an order exists because the lead's stage became Converted with an order value.

const { csvCell } = require('./panel/audit-logic');

const STATUSES = ['confirmed', 'cancelled'];
const STATUS_NAMES = { confirmed: 'Order Confirmed', cancelled: 'Cancelled / Lost' };
const PURCHASE_NAMES = { sent: 'Sent to Meta', failed: 'Meta send failed', dry_run: 'Dry run (not sent)', skipped: 'Not sent', none: 'Not sent' };
const CSV_HEADERS = ['order date', 'conversation', 'contact', 'agent', 'status', 'order value (BDT)', 'lead source', 'purchase sent to Meta', 'last Meta result', 'last Meta result time'];
const MAX_ROWS = 5000;

function dateOf(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) ? text : null;
}

// rows: ledger rows; journeyOf(conversationId) -> { sent, outcome, at, detail }
// filters: from / to (yyyy-mm-dd, sale date), status (confirmed|cancelled), agent (id, or part of the name),
// purchase ("yes" | "no"), onlyAssigneeId (an ordinary agent sees only their own orders).
function buildOrders(rows, journeyOf, filters = {}) {
  const from = dateOf(filters.from);
  const to = dateOf(filters.to);
  const status = STATUSES.includes(filters.status) ? filters.status : '';
  const agent = String(filters.agent || '').trim().toLowerCase();
  const purchase = filters.purchase === 'yes' || filters.purchase === 'no' ? filters.purchase : '';
  const only = Number(filters.onlyAssigneeId) > 0 ? Number(filters.onlyAssigneeId) : null;

  const orders = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    if (from && String(row.sale_date) < from) continue;
    if (to && String(row.sale_date) > to) continue;
    if (status && row.status !== status) continue;
    if (only && Number(row.assignee_id) !== only) continue;
    if (agent) {
      const byId = /^\d+$/.test(agent) && Number(row.assignee_id) === Number(agent);
      if (!byId && !String(row.assignee_name || '').toLowerCase().includes(agent)) continue;
    }
    const meta = journeyOf ? journeyOf(row.conversation_id) : { sent: false, outcome: 'none', at: null, detail: '' };
    if (purchase === 'yes' && !meta.sent) continue;
    if (purchase === 'no' && meta.sent) continue;
    orders.push({
      conversationId: row.conversation_id,
      contactId: row.contact_id ?? null,
      agentId: row.assignee_id ?? null,
      agent: row.assignee_name || 'unassigned',
      inboxId: row.inbox_id ?? null,
      status: row.status,
      stage: STATUS_NAMES[row.status] || String(row.status),
      value: Number(row.value_bdt) || 0,
      leadSource: row.lead_source || '',
      date: row.sale_date,
      confirmedAt: row.confirmed_at,
      cancelledAt: row.cancelled_at || null,
      purchase: { sent: Boolean(meta.sent), outcome: meta.outcome, label: PURCHASE_NAMES[meta.outcome] || PURCHASE_NAMES.none, at: meta.at || null, detail: meta.detail || '' }
    });
  }
  orders.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.conversationId - a.conversationId);
  const shown = orders.slice(0, MAX_ROWS);
  return { orders: shown, totals: totalsOf(shown), truncated: orders.length > shown.length };
}

function totalsOf(orders) {
  const confirmed = orders.filter((order) => order.status === 'confirmed');
  return {
    count: orders.length,
    confirmed: confirmed.length,
    cancelled: orders.length - confirmed.length,
    confirmedValue: confirmed.reduce((sum, order) => sum + order.value, 0),
    purchaseSent: orders.filter((order) => order.purchase.sent).length
  };
}

function toCsv(orders) {
  const lines = [CSV_HEADERS.map(csvCell).join(',')];
  for (const order of Array.isArray(orders) ? orders : []) {
    lines.push([
      order.date, order.conversationId, order.contactId ?? '', order.agent, order.stage, order.value, order.leadSource,
      order.purchase.sent ? 'yes' : 'no', order.purchase.detail || order.purchase.label, order.purchase.at || ''
    ].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = { STATUSES, STATUS_NAMES, CSV_HEADERS, MAX_ROWS, dateOf, buildOrders, totalsOf, toCsv };

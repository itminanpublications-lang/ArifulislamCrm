'use strict';

// The agent performance page (/panel/performance), administrators and Managers only.
// Conversations handled, resolved and the average first response time come from Chatwoot's own per-agent summary
// report; confirmed orders and their value come from the sales ledger (ledger.js). Pure functions here, the route
// is panel-people.js.

const { csvCell } = require('./panel/audit-logic');
const { dateOf } = require('./orders');

const CSV_HEADERS = ['agent', 'email', 'conversations', 'resolved', 'avg first response', 'avg first response (seconds)', 'orders confirmed', 'order value (BDT)'];
const MAX_RANGE_DAYS = 366;
const OFFSET = /^[+-]\d{2}:\d{2}$/.test(String(process.env.REPORT_UTC_OFFSET || '')) ? process.env.REPORT_UTC_OFFSET : '+06:00'; // Dhaka

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function formatSeconds(value) {
  const seconds = Math.round(number(value));
  if (seconds <= 0) return '-';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${seconds}s`;
}

// from / to are yyyy-mm-dd (inclusive). Returns { from, to, since, until } in unix seconds, or { error }.
function parseRange(from, to, nowMs = Date.now()) {
  const today = new Date(nowMs + 6 * 3600 * 1000).toISOString().slice(0, 10);
  const end = dateOf(to) || today;
  const start = dateOf(from) || new Date(Date.parse(`${end}T00:00:00Z`) - 29 * 86400000).toISOString().slice(0, 10);
  if (start > end) return { error: 'bad_range' };
  if ((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000 > MAX_RANGE_DAYS) return { error: 'range_too_long' };
  const since = Math.floor(Date.parse(`${start}T00:00:00${OFFSET}`) / 1000);
  const until = Math.floor(Date.parse(`${end}T23:59:59${OFFSET}`) / 1000);
  return { from: start, to: end, since, until };
}

// agents: Chatwoot /agents list; report: summary report rows; ledgerRows: sales rows; range: from parseRange.
function buildPerformance({ agents, report, ledgerRows, range }) {
  const byId = new Map();
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent || !Number.isInteger(agent.id)) continue;
    byId.set(agent.id, {
      agentId: agent.id, name: agent.name || agent.available_name || `agent ${agent.id}`, email: agent.email || '', role: agent.role || '',
      conversations: 0, resolved: 0, firstResponseSeconds: 0, ordersConfirmed: 0, orderValue: 0
    });
  }
  for (const item of Array.isArray(report) ? report : []) {
    if (!item || !Number.isInteger(Number(item.id))) continue;
    const id = Number(item.id);
    const row = byId.get(id) || { agentId: id, name: `agent ${id}`, email: '', role: '', conversations: 0, resolved: 0, firstResponseSeconds: 0, ordersConfirmed: 0, orderValue: 0 };
    row.conversations = number(item.conversations_count);
    row.resolved = number(item.resolved_conversations_count);
    row.firstResponseSeconds = number(item.avg_first_response_time);
    byId.set(id, row);
  }
  let unassigned = { ordersConfirmed: 0, orderValue: 0 };
  for (const sale of Array.isArray(ledgerRows) ? ledgerRows : []) {
    if (!sale || sale.status !== 'confirmed') continue;
    if (range && (String(sale.sale_date) < range.from || String(sale.sale_date) > range.to)) continue;
    const row = byId.get(Number(sale.assignee_id));
    if (!row) {
      unassigned = { ordersConfirmed: unassigned.ordersConfirmed + 1, orderValue: unassigned.orderValue + number(sale.value_bdt) };
      continue;
    }
    row.ordersConfirmed += 1;
    row.orderValue += number(sale.value_bdt);
  }
  const rows = [...byId.values()]
    .map((row) => ({ ...row, firstResponse: formatSeconds(row.firstResponseSeconds) }))
    .sort((a, b) => b.orderValue - a.orderValue || b.conversations - a.conversations || a.name.localeCompare(b.name));
  const totals = rows.reduce((sum, row) => ({
    conversations: sum.conversations + row.conversations,
    resolved: sum.resolved + row.resolved,
    ordersConfirmed: sum.ordersConfirmed + row.ordersConfirmed,
    orderValue: sum.orderValue + row.orderValue
  }), { conversations: 0, resolved: 0, ordersConfirmed: 0, orderValue: 0 });
  return { rows, totals, unassignedOrders: unassigned };
}

function toCsv(rows) {
  const lines = [CSV_HEADERS.map(csvCell).join(',')];
  for (const row of Array.isArray(rows) ? rows : []) {
    lines.push([row.name, row.email, row.conversations, row.resolved, row.firstResponse, Math.round(row.firstResponseSeconds), row.ordersConfirmed, row.orderValue].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = { CSV_HEADERS, MAX_RANGE_DAYS, formatSeconds, parseRange, buildPerformance, toCsv };

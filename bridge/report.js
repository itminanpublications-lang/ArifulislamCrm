'use strict';

// The sales report: totals per agent and per lead source, by day / week /
// month, with CSV export.
//
// Served on its OWN port (REPORT_PORT, default 3100), never on the webhook
// port 3000, so the webhook surface is not exposed by it. Two ways to reach it:
//
//   * locally: docker-compose.bridge.yml publishes 127.0.0.1:3100 only;
//   * on the VPS: Caddy routes https://<domain>/report/ to bridge:3100 with
//     `handle_path` (the prefix is stripped). Every link and form on the page is
//     RELATIVE, so it works at "/" and under "/report/" alike. Set
//     REPORT_TRUST_PROXY=true there, so the login blocking counts the real client
//     (Caddy's X-Forwarded-For) and not the proxy.
//
// The page is always behind the login below (HTTP Basic, constant-time, failure
// blocking) and is sent with a Content-Security-Policy that allows no script.
//
// FAIL CLOSED: with no REPORT_PASSWORD, or one shorter than 12 characters, the
// listener refuses to start. The ledger keeps recording sales either way - the
// report is a view, not the record.

const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');

const ledger = require('./ledger');

const PORT = Number(process.env.REPORT_PORT || 3100);
const USER = process.env.REPORT_USER || '';
const PASSWORD = process.env.REPORT_PASSWORD || '';
const MIN_PASSWORD_LENGTH = 12;

const MAX_FAILURES = Number(process.env.REPORT_MAX_FAILURES || 5);
const BLOCK_MINUTES = Number(process.env.REPORT_BLOCK_MINUTES || 15);
const BLOCK_MS = BLOCK_MINUTES * 60 * 1000;

const stats = {
  listening: false,
  port: PORT,
  refused_reason: null,
  requests: 0,
  failed_logins: 0,
  blocked_ips: 0
};

// The page has one inline <style> and no script, so nothing but inline style is
// allowed; the form may only submit to itself; nobody may frame it.
const CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ');

const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
};

// --- login throttling -----------------------------------------------------
//
// In memory on purpose: a bridge restart clears it, which is acceptable for a
// loopback-only page and avoids another state file. Keyed by remote address.

const attempts = new Map();

function clientIp(req) {
  const peer = req.socket.remoteAddress || 'unknown';
  // Behind Caddy every request comes from the proxy's address, so one bad password
  // would block everybody. With REPORT_TRUST_PROXY=true the address Caddy puts in
  // X-Forwarded-For (the LAST entry: Caddy replaces what a client sends) is used.
  // Off by default: with nothing proxying this listener the header is attacker-
  // controlled and would let someone dodge the block.
  if (!trustProxy()) return peer;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((part) => part.trim()).filter(Boolean);
  const last = forwarded[forwarded.length - 1];
  return last && net.isIP(last) ? last : peer;
}

function trustProxy() {
  return /^true$/i.test(String(process.env.REPORT_TRUST_PROXY || 'false').trim());
}

function blockState(ip, now = Date.now()) {
  const entry = attempts.get(ip);
  if (!entry) return { blocked: false, failures: 0, retryAfterSeconds: 0 };
  if (entry.blockedUntil && entry.blockedUntil > now) {
    return {
      blocked: true,
      failures: entry.failures,
      retryAfterSeconds: Math.ceil((entry.blockedUntil - now) / 1000)
    };
  }
  if (entry.blockedUntil && entry.blockedUntil <= now) {
    attempts.delete(ip);
    return { blocked: false, failures: 0, retryAfterSeconds: 0 };
  }
  return { blocked: false, failures: entry.failures, retryAfterSeconds: 0 };
}

function recordFailure(ip, now = Date.now()) {
  const entry = attempts.get(ip) || { failures: 0, blockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= MAX_FAILURES) entry.blockedUntil = now + BLOCK_MS;
  attempts.set(ip, entry);
  stats.failed_logins += 1;
  stats.blocked_ips = [...attempts.values()].filter((e) => e.blockedUntil > now).length;
  return entry;
}

function recordSuccess(ip) {
  attempts.delete(ip);
  stats.blocked_ips = [...attempts.values()].filter((e) => e.blockedUntil > Date.now()).length;
}

// Length-independent comparison, so a wrong password cannot be measured.
function constantTimeEquals(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function checkBasicAuth(header) {
  if (!header || !/^Basic /i.test(header)) return false;
  let decoded;
  try {
    decoded = Buffer.from(header.replace(/^Basic /i, ''), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const user = decoded.slice(0, separator);
  const pass = decoded.slice(separator + 1);
  // Both compared, and with && rather than early return, so neither a wrong
  // user nor a wrong password is faster than the other.
  const userOk = constantTimeEquals(user, USER);
  const passOk = constantTimeEquals(pass, PASSWORD);
  return userOk && passOk;
}

// --- queries --------------------------------------------------------------

// sale_date is stored as yyyy-mm-dd text, so bucketing is pure string work.
const BUCKETS = {
  day: "sale_date",
  week: "strftime('%Y-W%W', sale_date)",
  month: "substr(sale_date, 1, 7)"
};

function periodExpression(period) {
  return BUCKETS[period] || BUCKETS.day;
}

function queryReport({ period = 'day', from = null, to = null } = {}) {
  const db = ledger.open();
  const bucket = periodExpression(period);

  const where = [];
  const params = [];
  if (from) { where.push('sale_date >= ?'); params.push(from); }
  if (to) { where.push('sale_date <= ?'); params.push(to); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const confirmedOnly = `CASE WHEN status = 'confirmed' THEN value_bdt ELSE 0 END`;

  const byAgent = db.prepare(`
    SELECT assignee_name AS label,
           COUNT(*) AS sales,
           COALESCE(SUM(status = 'confirmed'), 0) AS confirmed,
           COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
           COALESCE(SUM(${confirmedOnly}), 0) AS value_bdt
      FROM sales ${clause}
     GROUP BY assignee_name
     ORDER BY value_bdt DESC
  `).all(...params);

  const byLeadSource = db.prepare(`
    SELECT COALESCE(NULLIF(lead_source, ''), '(not set)') AS label,
           COUNT(*) AS sales,
           COALESCE(SUM(status = 'confirmed'), 0) AS confirmed,
           COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
           COALESCE(SUM(${confirmedOnly}), 0) AS value_bdt
      FROM sales ${clause}
     GROUP BY label
     ORDER BY value_bdt DESC
  `).all(...params);

  const byPeriod = db.prepare(`
    SELECT ${bucket} AS label,
           COUNT(*) AS sales,
           COALESCE(SUM(status = 'confirmed'), 0) AS confirmed,
           COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
           COALESCE(SUM(${confirmedOnly}), 0) AS value_bdt
      FROM sales ${clause}
     GROUP BY label
     ORDER BY label DESC
  `).all(...params);

  const totals = db.prepare(`
    SELECT COUNT(*) AS sales,
           COALESCE(SUM(status = 'confirmed'), 0) AS confirmed,
           COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
           COALESCE(SUM(${confirmedOnly}), 0) AS value_bdt
      FROM sales ${clause}
  `).get(...params);

  return { period, from, to, byAgent, byLeadSource, byPeriod, totals };
}

// --- rendering ------------------------------------------------------------

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(value) {
  return `৳ ${Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

function table(title, rows, firstColumn) {
  if (rows.length === 0) {
    return `<h2>${escapeHtml(title)}</h2><p class="empty">No sales in this range.</p>`;
  }
  const body = rows.map((r) => `
      <tr>
        <td>${escapeHtml(r.label)}</td>
        <td class="n">${r.confirmed}</td>
        <td class="n">${r.cancelled}</td>
        <td class="n strong">${money(r.value_bdt)}</td>
      </tr>`).join('');
  return `<h2>${escapeHtml(title)}</h2>
    <table>
      <thead><tr><th>${escapeHtml(firstColumn)}</th><th class="n">Confirmed</th><th class="n">Cancelled</th><th class="n">Value</th></tr></thead>
      <tbody>${body}</tbody>
    </table>`;
}

function renderHtml(data) {
  const link = (p, text) => {
    const query = new URLSearchParams({ period: p });
    if (data.from) query.set('from', data.from);
    if (data.to) query.set('to', data.to);
    const active = data.period === p ? ' class="active"' : '';
    // relative: "?..." keeps the current path, so it works at "/" and under "/report/"
    return `<a href="?${query.toString()}"${active}>${text}</a>`;
  };

  const csvQuery = new URLSearchParams({ period: data.period });
  if (data.from) csvQuery.set('from', data.from);
  if (data.to) csvQuery.set('to', data.to);

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sales per agent</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 2rem 1.5rem 4rem; max-width: 60rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
  h2 { font-size: 1.05rem; margin: 2rem 0 .5rem; }
  .sub { opacity: .65; margin: 0 0 1.5rem; font-size: .9rem; }
  nav { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-bottom: 1rem; }
  nav a { padding: .35rem .8rem; border: 1px solid currentColor; border-radius: .4rem; text-decoration: none; opacity: .7; }
  nav a.active { opacity: 1; font-weight: 600; }
  form { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-bottom: 1rem; font-size: .9rem; }
  input[type=date] { font: inherit; padding: .3rem; }
  button { font: inherit; padding: .35rem .8rem; cursor: pointer; border-radius: .4rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid rgba(128,128,128,.3); }
  th.n, td.n { text-align: right; font-variant-numeric: tabular-nums; }
  .strong { font-weight: 600; }
  .totals { margin: 1.5rem 0; padding: 1rem; border: 1px solid rgba(128,128,128,.35); border-radius: .5rem; display: flex; gap: 2rem; flex-wrap: wrap; }
  .totals div span { display: block; opacity: .65; font-size: .8rem; }
  .totals div b { font-size: 1.2rem; }
  .empty { opacity: .6; }
  footer { margin-top: 3rem; font-size: .8rem; opacity: .6; }
</style>
</head><body>
<h1>Sales per agent</h1>
<p class="sub">Confirmed sales from the bridge ledger. Dates are Asia/Dhaka. Value counts confirmed sales only; cancelled rows are kept and counted separately.</p>

<nav>${link('day', 'Day')} ${link('week', 'Week')} ${link('month', 'Month')}
  <a href="report.csv?${csvQuery.toString()}">Download CSV</a></nav>

<form method="get" action="./">
  <input type="hidden" name="period" value="${escapeHtml(data.period)}">
  <label>From <input type="date" name="from" value="${escapeHtml(data.from || '')}"></label>
  <label>To <input type="date" name="to" value="${escapeHtml(data.to || '')}"></label>
  <button type="submit">Apply</button>
  <a href="?period=${escapeHtml(data.period)}">Clear</a>
</form>

<div class="totals">
  <div><span>Confirmed</span><b>${data.totals.confirmed}</b></div>
  <div><span>Cancelled</span><b>${data.totals.cancelled}</b></div>
  <div><span>Total value</span><b>${money(data.totals.value_bdt)}</b></div>
</div>

${table('Per agent', data.byAgent, 'Agent')}
${table('Per lead source', data.byLeadSource, 'Lead source')}
${table(`Per ${data.period}`, data.byPeriod, data.period === 'day' ? 'Date' : data.period === 'week' ? 'Week' : 'Month')}

<footer>${ledger.stats.rows} row(s) in the ledger.</footer>
</body></html>`;
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Every row, not the aggregates, so the numbers can be checked in a
// spreadsheet rather than taken on trust.
function renderCsv() {
  const rows = ledger.listRows();
  const header = ['conversation_id', 'sale_date', 'status', 'assignee_id', 'assignee_name',
    'contact_id', 'inbox_id', 'value_bdt', 'lead_source', 'confirmed_at', 'cancelled_at'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(header.map((key) => csvCell(r[key])).join(','));
  }
  // CRLF and a BOM so Excel on Windows opens it correctly.
  return `﻿${lines.join('\r\n')}\r\n`;
}

// --- the listener ---------------------------------------------------------

function passwordProblem() {
  if (!USER) return 'REPORT_USER is not set';
  if (!PASSWORD) return 'REPORT_PASSWORD is empty';
  if (PASSWORD.length < MIN_PASSWORD_LENGTH) {
    return `REPORT_PASSWORD is shorter than ${MIN_PASSWORD_LENGTH} characters`;
  }
  return null;
}

function handler(log) {
  return (req, res) => {
    stats.requests += 1;
    const ip = clientIp(req);

    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-length': Buffer.byteLength(body), ...SECURITY_HEADERS, ...headers });
      res.end(body);
    };

    const block = blockState(ip);
    if (block.blocked) {
      log('warn', {
        msg: 'report: blocked',
        ip,
        failures: block.failures,
        retry_after_seconds: block.retryAfterSeconds
      });
      send(429, 'Too many failed logins. Try again later.\n', {
        'content-type': 'text/plain; charset=utf-8',
        'retry-after': String(block.retryAfterSeconds)
      });
      return;
    }

    if (!checkBasicAuth(req.headers.authorization)) {
      const entry = recordFailure(ip);
      log('warn', {
        msg: 'report: failed login',
        ip,
        failures: entry.failures,
        blocked: entry.blockedUntil > Date.now(),
        block_minutes: entry.blockedUntil > Date.now() ? BLOCK_MINUTES : null
      });
      send(401, 'Authentication required.\n', {
        'content-type': 'text/plain; charset=utf-8',
        'www-authenticate': 'Basic realm="Sales report", charset="UTF-8"'
      });
      return;
    }

    recordSuccess(ip);

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      send(400, 'Bad request\n', { 'content-type': 'text/plain; charset=utf-8' });
      return;
    }

    const period = url.searchParams.get('period') || 'day';
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const from = isoDate.test(url.searchParams.get('from') || '') ? url.searchParams.get('from') : null;
    const to = isoDate.test(url.searchParams.get('to') || '') ? url.searchParams.get('to') : null;

    try {
      if (url.pathname === '/report.csv') {
        const csv = renderCsv();
        send(200, csv, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="sales-${ledger.todayIn(ledger.TIMEZONE)}.csv"`
        });
        return;
      }

      if (url.pathname === '/') {
        const data = queryReport({ period, from, to });
        send(200, renderHtml(data), { 'content-type': 'text/html; charset=utf-8' });
        return;
      }

      send(404, 'Not found\n', { 'content-type': 'text/plain; charset=utf-8' });
    } catch (err) {
      log('error', { msg: 'report: request failed', path: url.pathname, error: err.message });
      send(500, 'Internal error\n', { 'content-type': 'text/plain; charset=utf-8' });
    }
  };
}

function start(log) {
  const problem = passwordProblem();
  if (problem) {
    stats.listening = false;
    stats.refused_reason = problem;
    log('error', {
      msg: 'sales report listener refused to start',
      reason: problem,
      fix: `set REPORT_USER and a REPORT_PASSWORD of at least ${MIN_PASSWORD_LENGTH} characters in bridge/.env, then recreate the bridge`,
      note: 'the ledger keeps recording sales; only the report page is unavailable'
    });
    return null;
  }

  const server = http.createServer(handler(log));
  // A port clash must not take the webhook receiver down with it.
  server.on('error', (err) => {
    stats.listening = false;
    stats.refused_reason = `listen failed: ${err.code || err.message}`;
    log('error', { msg: 'sales report listener failed', port: PORT, error: err.message });
  });
  server.listen(PORT, '0.0.0.0', () => {
    stats.listening = true;
    stats.refused_reason = null;
    log('info', {
      msg: 'sales report listening',
      port: PORT,
      user: USER,
      max_failures: MAX_FAILURES,
      block_minutes: BLOCK_MINUTES,
      note: 'the container does not publish this port; it is reachable inside the Docker network, and through Caddy at /report/ when that rule is set'
    });
  });
  return server;
}

module.exports = {
  start,
  stats,
  queryReport,
  renderHtml,
  renderCsv,
  checkBasicAuth,
  clientIp,
  CSP,
  passwordProblem,
  blockState,
  recordFailure,
  recordSuccess,
  attempts,
  MAX_FAILURES,
  BLOCK_MINUTES,
  MIN_PASSWORD_LENGTH
};

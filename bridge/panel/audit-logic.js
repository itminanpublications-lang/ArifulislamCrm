'use strict';

// Pure helpers of the audit log, shared by the bridge (audit.js) and the /panel/audit page (UMD, no DOM).
// Filtering, merging the bridge's rows with the Rails rows, and CSV with spreadsheet-formula protection.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AuditLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const KINDS = [
    'level_changed', 'role_changed', 'stage_changed', 'labels_changed', 'super_admin_login', 'account_login',
    'settings_changed', 'logo_changed', 'favicon_changed', 'brand_reset', 'sla_changed', 'contact_merged', 'template_created', 'template_sent'
  ];
  const KIND_NAMES = {
    level_changed: 'Level changed',
    role_changed: 'Role changed',
    stage_changed: 'Stage changed',
    labels_changed: 'Labels changed',
    super_admin_login: 'Super Admin sign-in',
    account_login: 'Super Admin login as',
    settings_changed: 'Settings changed',
    logo_changed: 'Logo uploaded',
    favicon_changed: 'Favicon uploaded',
    brand_reset: 'Logo/favicon reset',
    sla_changed: 'SLA target changed',
    contact_merged: 'Contacts merged',
    template_created: 'WhatsApp template submitted',
    template_sent: 'WhatsApp template sent'
  };
  const CSV_HEADERS = ['time (UTC)', 'kind', 'by', 'what', 'source'];
  const MAX_LIMIT = 2000;
  const DEFAULT_LIMIT = 500;

  function timeOf(value) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }

  // "2026-03-05" as a "from" date is the start of that day (UTC), as a "to" date it is the end of that day.
  function boundary(value, endOfDay) {
    const text = String(value === undefined || value === null ? '' : value).trim();
    if (!text) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      const start = Date.parse(`${text}T00:00:00Z`);
      if (Number.isNaN(start)) return null;
      return endOfDay ? start + 24 * 60 * 60 * 1000 - 1 : start;
    }
    return timeOf(text);
  }

  // rows: [{at, kind, actor, summary, source?}]; filters: {user, kind, from, to, limit}. Newest first.
  function filterRows(rows, filters) {
    const f = filters || {};
    const user = String(f.user || '').trim().toLowerCase();
    const kind = KINDS.includes(f.kind) ? f.kind : '';
    const from = boundary(f.from, false);
    const to = boundary(f.to, true);
    let limit = Number(f.limit);
    if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
    limit = Math.min(Math.floor(limit), MAX_LIMIT);
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue;
      const at = timeOf(row.at);
      if (at === null) continue;
      if (kind && row.kind !== kind) continue;
      if (from !== null && at < from) continue;
      if (to !== null && at > to) continue;
      if (user && !`${row.actor || ''} ${row.summary || ''}`.toLowerCase().includes(user)) continue;
      out.push({ ...row, atMs: at, seq: out.length });
    }
    // same moment: the one recorded later comes first
    out.sort((a, b) => b.atMs - a.atMs || b.seq - a.seq);
    return out.slice(0, limit).map(({ atMs, seq, ...row }) => row);
  }

  // Both sources together, newest first.
  function mergeRows(...lists) {
    const all = [];
    for (const list of lists) for (const row of Array.isArray(list) ? list : []) all.push(row);
    return filterRows(all, { limit: MAX_LIMIT });
  }

  // A cell starting with = + - @ or a tab/return gets a leading quote, so a spreadsheet never runs it.
  function csvCell(value) {
    let text = String(value === undefined || value === null ? '' : value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function toCsv(rows) {
    const lines = [CSV_HEADERS.map(csvCell).join(',')];
    for (const row of Array.isArray(rows) ? rows : []) {
      lines.push([row.at, row.kind, row.actor, row.summary, row.source].map(csvCell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  function kindName(kind) {
    return KIND_NAMES[kind] || String(kind || '');
  }

  return { KINDS, KIND_NAMES, CSV_HEADERS, MAX_LIMIT, DEFAULT_LIMIT, boundary, filterRows, mergeRows, csvCell, toCsv, kindName };
});

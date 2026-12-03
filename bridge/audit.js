'use strict';

// The bridge's part of the audit log: what only the bridge sees (Meta settings saved, logo / favicon uploaded
// or reset). The Rails side (levels, roles, stages, labels, Super Admin sign-ins) is in the Chatwoot image,
// see chatwoot-image/overlay/lib/ariful_crm/audit_log.rb; /panel/audit shows both together.
//
//   /state/audit.jsonl   one JSON object per line, append only: {at, kind, by, summary}
//
// The newest MAX_ROWS rows are kept (the file is rewritten without the oldest ones when it grows past
// MAX_ROWS + SLACK). No token, secret or Meta test code value is ever written: only that something changed.

const fs = require('node:fs');
const path = require('node:path');
const logic = require('./panel/audit-logic');

const MAX_ROWS = 5000;
const SLACK = 500;
const MAX_TEXT = 300;
const BRIDGE_KINDS = ['settings_changed', 'logo_changed', 'favicon_changed', 'brand_reset', 'sla_changed', 'contact_merged', 'template_created', 'template_sent'];

function clean(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TEXT);
}

function createAuditStore({ file, env = process.env, now = () => Date.now(), maxRows = MAX_ROWS, slack = SLACK } = {}) {
  const auditFile = file || env.AUDIT_FILE || '/state/audit.jsonl';
  let rows = [];
  let lines = 0;
  let lastWriteError = null;

  function load() {
    rows = [];
    let text = '';
    try {
      text = fs.readFileSync(auditFile, 'utf8');
    } catch {
      text = '';
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      lines += 1;
      try {
        const row = JSON.parse(line);
        if (row && typeof row === 'object' && BRIDGE_KINDS.includes(row.kind) && !Number.isNaN(Date.parse(row.at))) rows.push(row);
      } catch {
        // a damaged line is skipped, not fatal
      }
    }
    if (rows.length > maxRows) rows = rows.slice(rows.length - maxRows);
    lines = rows.length;
  }
  load();

  function compact() {
    const text = rows.map((row) => JSON.stringify(row)).join('\n');
    const tmp = `${auditFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text ? `${text}\n` : '', 'utf8');
    fs.renameSync(tmp, auditFile);
    lines = rows.length;
  }

  // Never throws: the action being recorded must not fail because the log could not be written.
  function record(kind, by, summary) {
    if (!BRIDGE_KINDS.includes(kind)) return false;
    const row = { at: new Date(now()).toISOString(), kind, by: clean(by) || 'unknown', summary: clean(summary) };
    rows.push(row);
    if (rows.length > maxRows) rows = rows.slice(rows.length - maxRows);
    try {
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      fs.appendFileSync(auditFile, `${JSON.stringify(row)}\n`, 'utf8');
      lines += 1;
      if (lines > maxRows + slack) compact();
      lastWriteError = null;
      return true;
    } catch (err) {
      lastWriteError = err.message;
      return false;
    }
  }

  // Rows in the shape of the Rails rows: {at, kind, actor, summary, source}.
  function query(filters) {
    const shaped = rows.map((row) => ({ at: row.at, kind: row.kind, actor: row.by, summary: row.summary, source: 'bridge' }));
    return logic.filterRows(shaped, filters);
  }

  return { record, query, size: () => rows.length, lastWriteError: () => lastWriteError, file: auditFile };
}

let shared = null;
function getShared() {
  if (!shared) shared = createAuditStore();
  return shared;
}
function setShared(store) {
  shared = store;
}

// Which fields of the Meta settings changed, as words; nothing about their values except true/false.
function describeSettingsChange(before, after) {
  const parts = [];
  const b = before || {};
  const a = after || {};
  if (Boolean(b.dryRun) !== Boolean(a.dryRun)) parts.push(`dry run ${a.dryRun ? 'on' : 'off'}`);
  if (Boolean(b.testMode) !== Boolean(a.testMode)) parts.push(`test mode ${a.testMode ? 'on' : 'off'}`);
  if (String(b.testEventCode || '') !== String(a.testEventCode || '')) parts.push(a.testEventCode ? 'test event code changed' : 'test event code cleared');
  return parts.length ? `Meta settings: ${parts.join(', ')}` : 'Meta settings saved (no change)';
}

module.exports = { MAX_ROWS, BRIDGE_KINDS, createAuditStore, getShared, setShared, describeSettingsChange };

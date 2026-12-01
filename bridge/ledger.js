'use strict';

// Sales ledger: one durable row per confirmed sale.
//
// Why a ledger at all, rather than deriving the report from Chatwoot on demand:
// Chatwoot does not record who added a label (taggings.tagger_id is nil), and
// it does not timestamp a label in a way that survives the label being removed
// and re-added. So "which agent sold this, and on what day" can only be
// captured at the moment of confirmation.
//
// Storage is SQLite through Node's built-in node:sqlite - no npm package, no
// database credentials, and the file sits on the same bridge_state volume as
// the other state files. "Never double count" is enforced by the schema:
// conversation_id is the PRIMARY KEY and the insert is ON CONFLICT DO NOTHING,
// so it is a storage guarantee rather than application logic.
//
// This module is deliberately independent of the CAPI code. It reads the whole
// `labels` array and does not consult CAPI_EVENT_LABELS or the duplicate store,
// so a sale is recorded even when the Meta send fails, when TEST_MODE is on,
// when DRY_RUN is on, when the contact has no phone or email to hash, and even
// if `confirmed` were later removed from the CAPI allowlist.

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const ENABLED = /^true$/i.test(process.env.LEDGER_ENABLED || 'true');
const DB_FILE = process.env.LEDGER_DB_FILE || '/state/sales.db';
const TIMEZONE = process.env.FOLLOWUP_TIMEZONE || 'Asia/Dhaka';

const CONFIRMED_LABEL = 'confirmed';
const CANCELLED_LABEL = 'cancelled';

let db = null;

const stats = {
  enabled: ENABLED,
  db_file: DB_FILE,
  rows: 0,
  confirmed: 0,
  cancelled: 0,
  total_bdt: 0,
  last_error: null
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sales (
  conversation_id INTEGER PRIMARY KEY,
  account_id      INTEGER NOT NULL,
  contact_id      INTEGER,
  assignee_id     INTEGER,
  assignee_name   TEXT    NOT NULL DEFAULT 'unassigned',
  inbox_id        INTEGER,
  value_bdt       REAL    NOT NULL,
  lead_source     TEXT,
  sale_date       TEXT    NOT NULL,
  confirmed_at    TEXT    NOT NULL,
  status          TEXT    NOT NULL,
  cancelled_at    TEXT,
  updated_at      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_sale_date   ON sales(sale_date);
CREATE INDEX IF NOT EXISTS idx_sales_assignee    ON sales(assignee_id);
CREATE INDEX IF NOT EXISTS idx_sales_lead_source ON sales(lead_source);
CREATE INDEX IF NOT EXISTS idx_sales_status      ON sales(status);
`;

function open() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = new DatabaseSync(DB_FILE);
  // WAL survives an abrupt container kill far better than the default journal.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec(SCHEMA);
  return db;
}

function refreshStats() {
  if (!db) return;
  const row = db.prepare(`
    SELECT COUNT(*) AS rows_total,
           COALESCE(SUM(status = 'confirmed'), 0) AS confirmed,
           COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
           COALESCE(SUM(CASE WHEN status = 'confirmed' THEN value_bdt ELSE 0 END), 0) AS total_bdt
    FROM sales
  `).get();
  stats.rows = Number(row.rows_total || 0);
  stats.confirmed = Number(row.confirmed || 0);
  stats.cancelled = Number(row.cancelled || 0);
  stats.total_bdt = Number(row.total_bdt || 0);
}

// Today where the agents are. Chatwoot stores no timezone of its own for this,
// so the bridge decides, the same way the reminder job does.
function todayIn(timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

// Same validation as the Purchase event, so the ledger and Meta agree on what
// counts as a usable amount.
function parseValue(raw) {
  const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

function getRow(conversationId) {
  return open().prepare('SELECT * FROM sales WHERE conversation_id = ?').get(conversationId) || null;
}

function listRows() {
  return open().prepare('SELECT * FROM sales ORDER BY sale_date DESC, conversation_id DESC').all();
}

// --- the rule -------------------------------------------------------------
//
// Evaluated from the label array on every conversation_updated rather than
// from "which label was just added". That makes it idempotent and
// self-healing: it survives replays and missed webhooks, and re-confirming
// after a cancellation flips the row back.
//
//   cancelled present -> cancelled
//   otherwise         -> confirmed
//
// When both labels are present, cancelled wins. Chatwoot does not record the
// order in which labels were added, so there is nothing to infer intent from.

function stageFromAttributes(payload) {
  const attrs = payload.custom_attributes || {};
  return attrs.meta_lead_stage ? String(attrs.meta_lead_stage).trim().toLowerCase() : null;
}

function handleConversationUpdated(payload, log) {
  if (!ENABLED) return 'disabled';

  const labels = Array.isArray(payload.labels) ? payload.labels : [];
  const hasConfirmed = labels.includes(CONFIRMED_LABEL);
  const hasCancelled = labels.includes(CANCELLED_LABEL);

  // Also recognise meta_lead_stage as a trigger:
  //   Converted -> confirmed, Lost -> cancelled
  const metaStage = stageFromAttributes(payload);
  const stageConfirmed = metaStage === 'converted';
  const stageCancelled = metaStage === 'lost';

  const effectiveConfirmed = hasConfirmed || stageConfirmed;
  const effectiveCancelled = hasCancelled || stageCancelled;

  if (!effectiveConfirmed && !effectiveCancelled) return 'no_sale_labels';

  const conversationId = payload.id;
  const accountId = payload.account?.id ?? payload.account_id ?? 0;
  const contact = payload.meta?.sender || {};
  const assignee = payload.meta?.assignee;
  const assigneeType = payload.meta?.assignee_type;

  open();
  const existing = getRow(conversationId);
  const desiredStatus = effectiveCancelled ? 'cancelled' : 'confirmed';
  const now = new Date().toISOString();

  if (!existing) {
    if (!effectiveConfirmed) {
      // Decision: a cancelled label on a conversation that was never
      // confirmed is ignored, but it is logged so it is not invisible.
      log('info', {
        msg: 'ledger: cancelled ignored',
        conversation_id: conversationId,
        reason: 'no ledger row for this conversation - it was never confirmed'
      });
      return 'cancelled_no_row';
    }

    const value = parseValue(contact.custom_attributes?.order_value_bdt);
    if (value === null) {
      // No row, so re-adding "confirmed" once the value is set records it.
      log('warn', {
        msg: 'ledger: not recorded',
        conversation_id: conversationId,
        reason: 'order_value_bdt is missing or not a positive number',
        order_value_bdt: contact.custom_attributes?.order_value_bdt ?? null
      });
      return 'not_recorded_invalid_value';
    }

    // Only a human assignee counts as the seller; an AgentBot assignee does not.
    const humanAssignee = assignee && assignee.id && assigneeType !== 'AgentBot' ? assignee : null;

    const info = db.prepare(`
      INSERT INTO sales (conversation_id, account_id, contact_id, assignee_id, assignee_name,
                         inbox_id, value_bdt, lead_source, sale_date, confirmed_at, status,
                         cancelled_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO NOTHING
    `).run(
      conversationId,
      accountId,
      contact.id ?? null,
      humanAssignee ? humanAssignee.id : null,
      humanAssignee ? (humanAssignee.name || humanAssignee.available_name || `agent ${humanAssignee.id}`) : 'unassigned',
      payload.inbox_id ?? null,
      value,
      contact.custom_attributes?.lead_source || null,
      todayIn(TIMEZONE),
      now,
      desiredStatus,
      desiredStatus === 'cancelled' ? now : null,
      now
    );

    refreshStats();

    if (Number(info.changes) === 0) {
      // Lost a race with another delivery of the same event. Not an error:
      // the row exists, which is the whole point of the primary key.
      log('info', {
        msg: 'ledger: already recorded',
        conversation_id: conversationId,
        reason: 'row inserted by a concurrent delivery'
      });
      return 'already_recorded';
    }

    log('info', {
      msg: 'ledger: sale recorded',
      conversation_id: conversationId,
      contact_id: contact.id ?? null,
      assignee_id: humanAssignee ? humanAssignee.id : null,
      assignee_name: humanAssignee ? humanAssignee.name : 'unassigned',
      inbox_id: payload.inbox_id ?? null,
      value_bdt: value,
      lead_source: contact.custom_attributes?.lead_source || null,
      sale_date: todayIn(TIMEZONE),
      status: desiredStatus,
      ledger_rows: stats.rows
    });
    return desiredStatus === 'cancelled' ? 'recorded_cancelled' : 'recorded';
  }

  // A row already exists: never a second insert, only a status correction.
  if (existing.status === desiredStatus) return 'unchanged';

  db.prepare(`
    UPDATE sales
       SET status = ?, cancelled_at = ?, updated_at = ?
     WHERE conversation_id = ?
  `).run(
    desiredStatus,
    desiredStatus === 'cancelled' ? now : null,
    now,
    conversationId
  );
  refreshStats();

  log('info', {
    msg: 'ledger: status changed',
    conversation_id: conversationId,
    from: existing.status,
    to: desiredStatus,
    value_bdt: existing.value_bdt,
    note: 'the row is kept; value_bdt is never altered'
  });

  return `status_${desiredStatus}`;
}

function start(log) {
  if (!ENABLED) {
    log('warn', { msg: 'sales ledger disabled', reason: 'LEDGER_ENABLED is not true' });
    return;
  }
  try {
    open();
    refreshStats();
    log('info', {
      msg: 'sales ledger ready',
      db_file: DB_FILE,
      timezone: TIMEZONE,
      rows: stats.rows,
      confirmed: stats.confirmed,
      cancelled: stats.cancelled
    });
  } catch (err) {
    stats.last_error = err.message;
    log('error', { msg: 'sales ledger could not open its database', db_file: DB_FILE, error: err.message });
  }
}

module.exports = {
  start,
  handleConversationUpdated,
  stats,
  refreshStats,
  open,
  getRow,
  listRows,
  todayIn,
  parseValue,
  DB_FILE,
  TIMEZONE
};

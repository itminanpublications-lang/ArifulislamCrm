'use strict';

// Records which (account, conversation, label) combinations have already been
// sent to Meta, so a label is never sent twice. Chatwoot resends the whole
// `labels` array on every conversation_updated event (status changes, assignee
// changes and so on), so without this every such event would re-send them all.
//
// The file lives on a named Docker volume, so it survives container restarts.

const fs = require('node:fs');
const path = require('node:path');

const FILE = process.env.STATE_FILE || '/state/sent.json';

let sent = {};

function key(accountId, conversationId, label) {
  return `${accountId}:${conversationId}:${label}`;
}

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    sent = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    sent = {};
  }
  return Object.keys(sent).length;
}

// Write to a temporary file and rename, so a crash mid-write cannot leave a
// truncated file behind.
function persist() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sent, null, 0), 'utf8');
  fs.renameSync(tmp, FILE);
}

function isSent(k) {
  return Object.prototype.hasOwnProperty.call(sent, k);
}

let lastPersistError = null;

// The key is remembered in memory first, so even if the disk write fails the
// same event is not sent twice by this process. A failed write is recorded for
// /healthz instead of being thrown: by the time this runs the event has
// already reached Meta, and an exception here would only hide that.
function markSent(k, info) {
  sent[k] = { at: new Date().toISOString(), ...(info || {}) };
  try {
    persist();
    lastPersistError = null;
    return true;
  } catch (err) {
    lastPersistError = err.message;
    return false;
  }
}

function status() {
  return { file: FILE, records: Object.keys(sent).length, last_write_error: lastPersistError };
}

function count() {
  return Object.keys(sent).length;
}

// Keys whose send is in flight right now. Kept in memory only, so a crash in
// the middle of a send leaves nothing behind that would block a retry.
const pending = new Set();

// Takes a key before sending. Returns false if it was already sent, or if
// another webhook is sending it right now. Synchronous, so two handlers in
// this process can never both get true.
function claim(k) {
  if (isSent(k) || pending.has(k)) return false;
  pending.add(k);
  return true;
}

// Gives the key back: after markSent on success, or so a failed send can be
// retried by the next webhook.
function release(k) {
  pending.delete(k);
}

module.exports = { key, load, isSent, markSent, count, claim, release, status, FILE };

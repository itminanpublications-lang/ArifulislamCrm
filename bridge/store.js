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

function markSent(k, info) {
  sent[k] = { at: new Date().toISOString(), ...(info || {}) };
  persist();
}

function count() {
  return Object.keys(sent).length;
}

module.exports = { key, load, isSent, markSent, count, FILE };

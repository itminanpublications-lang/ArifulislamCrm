'use strict';

// What the bridge saw happen to a lead, kept per conversation, for the order page ("Purchase sent to Meta?") and
// the customer journey timeline in the Lead Panel.
//
//   /state/journey.json   { "<conversation id>": { stages: [{at, stage, event, outcome}], purchase: {at, outcome, detail} } }
//
// Why a store of our own: Chatwoot keeps no history of a custom attribute (the lead stage), and the Meta send
// result lives only in the log. Only a few facts are kept per row (no phone, no token, no message text), the newest
// MAX_STAGES stage changes per conversation, the newest MAX_CONVERSATIONS conversations. Never throws: the stage
// handler must not fail because this file could not be written.

const fs = require('node:fs');
const path = require('node:path');

const MAX_STAGES = 30;
const MAX_CONVERSATIONS = 5000;
const OUTCOMES = new Set(['sent', 'failed', 'dry_run', 'skipped']);

function clean(value, max = 200) {
  return String(value === undefined || value === null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

// stage handler outcome (stage.js) -> sent / failed / dry_run / skipped
function outcomeOf(name) {
  if (name === 'sent') return 'sent';
  if (name === 'failed' || name === 'error') return 'failed';
  if (name === 'dry_run') return 'dry_run';
  return 'skipped';
}

function createJourneyStore({ file, env = process.env, now = () => Date.now() } = {}) {
  const dbFile = file || env.JOURNEY_FILE || '/state/journey.json';
  let data = {};
  let lastWriteError = null;

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      data = {};
    }
    for (const id of Object.keys(data)) {
      const row = data[id];
      if (!/^[1-9]\d{0,14}$/.test(id) || !row || typeof row !== 'object') delete data[id];
    }
  }
  load();

  function persist() {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const tmp = `${dbFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, dbFile);
  }

  function save() {
    const ids = Object.keys(data);
    if (ids.length > MAX_CONVERSATIONS) {
      const oldest = ids
        .map((id) => ({ id, at: Date.parse((data[id].stages || []).slice(-1)[0]?.at || (data[id].purchase || {}).at || 0) || 0 }))
        .sort((a, b) => a.at - b.at)
        .slice(0, ids.length - MAX_CONVERSATIONS);
      for (const { id } of oldest) delete data[id];
    }
    try {
      persist();
      lastWriteError = null;
      return true;
    } catch (err) {
      lastWriteError = err.message;
      return false;
    }
  }

  // One stage change seen by the stage handler. `outcome` is the handler's own word (sent, failed, dry_run, ...).
  function recordStage(conversationId, { stage, eventName, outcome, detail }) {
    const id = String(conversationId);
    if (!/^[1-9]\d{0,14}$/.test(id) || !clean(stage)) return false;
    const entry = data[id] || { stages: [] };
    const at = new Date(now()).toISOString();
    const kind = outcomeOf(outcome);
    entry.stages = (entry.stages || []).concat({ at, stage: clean(stage, 60), event: clean(eventName, 40), outcome: kind }).slice(-MAX_STAGES);
    if (eventName === 'Purchase') {
      entry.purchase = { at, outcome: kind, detail: clean(detail || outcome, 160) };
    }
    data[id] = entry;
    return save();
  }

  function get(conversationId) {
    const entry = data[String(conversationId)];
    return entry ? JSON.parse(JSON.stringify(entry)) : null;
  }

  // The Purchase answer for the order page: { sent: true|false, outcome, at, detail } (sent only when Meta accepted it).
  function purchaseOf(conversationId) {
    const entry = data[String(conversationId)];
    const purchase = entry && entry.purchase;
    if (!purchase || !OUTCOMES.has(purchase.outcome)) return { sent: false, outcome: 'none', at: null, detail: 'no Purchase event seen by the bridge' };
    return { sent: purchase.outcome === 'sent', outcome: purchase.outcome, at: purchase.at, detail: purchase.detail || '' };
  }

  return { recordStage, get, purchaseOf, lastWriteError: () => lastWriteError, size: () => Object.keys(data).length, file: dbFile };
}

let shared = null;
function getShared() {
  if (!shared) shared = createJourneyStore();
  return shared;
}
function setShared(store) {
  shared = store;
}

module.exports = { MAX_STAGES, createJourneyStore, getShared, setShared, outcomeOf };

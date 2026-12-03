'use strict';

// Per-inbox first-response targets (minutes) for our own simple SLA (sla-logic.js), set by administrators on
// /panel/settings. Kept in a small file; nothing else is stored (the timers are worked out in the browser
// from the conversation's own times).
//
//   /state/sla.json   { targets: { "<inbox id>": minutes }, updated_at, updated_by }

const fs = require('node:fs');
const path = require('node:path');
const logic = require('./panel/sla-logic');

function createSlaStore({ file, env = process.env, now = () => Date.now() } = {}) {
  const slaFile = file || env.SLA_FILE || '/state/sla.json';
  let data = { targets: {}, updated_at: null, updated_by: null };

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(slaFile, 'utf8'));
      const targets = {};
      if (parsed && typeof parsed.targets === 'object' && parsed.targets && !Array.isArray(parsed.targets)) {
        for (const [id, minutes] of Object.entries(parsed.targets)) {
          if (/^[1-9]\d{0,9}$/.test(id) && logic.parseMinutes(minutes) !== null) targets[id] = minutes;
        }
      }
      data = { targets, updated_at: parsed.updated_at || null, updated_by: parsed.updated_by || null };
    } catch {
      data = { targets: {}, updated_at: null, updated_by: null };
    }
  }
  load();

  function view() {
    return { targets: { ...data.targets }, updatedAt: data.updated_at, updatedBy: data.updated_by };
  }

  // minutes null removes the target of that inbox.
  function set(inboxId, minutes, who) {
    const id = String(inboxId);
    if (!/^[1-9]\d{0,9}$/.test(id)) return { ok: false, error: 'invalid_inbox' };
    const next = { ...data.targets };
    if (minutes === null) {
      delete next[id];
    } else {
      const parsed = logic.parseMinutes(minutes);
      if (parsed === null) return { ok: false, error: 'invalid_minutes' };
      if (!(id in next) && Object.keys(next).length >= logic.MAX_TARGETS) return { ok: false, error: 'too_many' };
      next[id] = parsed;
    }
    const merged = { targets: next, updated_at: new Date(now()).toISOString(), updated_by: String(who || '').slice(0, 200) || null };
    try {
      fs.mkdirSync(path.dirname(slaFile), { recursive: true });
      const tmp = `${slaFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
      fs.renameSync(tmp, slaFile);
    } catch {
      return { ok: false, error: 'write_failed' };
    }
    data = merged;
    return { ok: true, view: view() };
  }

  return { view, set, file: slaFile };
}

let shared = null;
function getShared() {
  if (!shared) shared = createSlaStore();
  return shared;
}
function setShared(store) {
  shared = store;
}

module.exports = { createSlaStore, getShared, setShared };

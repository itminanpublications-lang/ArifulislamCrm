'use strict';

// Runtime settings for the Meta events, changed from the CRM's Settings page without a restart,
// and the short log of the last events shown on that page.
//
//   /state/settings.json   { dry_run, test_mode, test_event_code, updated_at, updated_by }
//   /state/events.json     the last 20 events (sent, dry run, failed, test)
//
// Where a key is in settings.json it OVERRIDES the environment value (DRY_RUN, TEST_MODE,
// META_TEST_EVENT_CODE); where it is not, the environment value is used. The environment is read
// when the store is created, the file on every change. No token or secret is ever stored here.

const fs = require('node:fs');
const path = require('node:path');

const EVENTS_KEPT = 20;
const TEST_CODE_PATTERN = /^[A-Za-z0-9_-]{0,64}$/;

const isTrue = (value) => /^true$/i.test(String(value === undefined || value === null ? '' : value).trim());

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function createSettings({ file, eventsFile, env = process.env, now = () => Date.now() } = {}) {
  const settingsFile = file || env.SETTINGS_FILE || '/state/settings.json';
  const eventsPath = eventsFile || env.EVENTS_FILE || path.join(path.dirname(settingsFile), 'events.json');

  const fromEnv = {
    dryRun: isTrue(env.DRY_RUN || 'false'),
    testMode: isTrue(env.TEST_MODE || 'true'),
    testEventCode: String(env.META_TEST_EVENT_CODE || '').trim()
  };

  let stored = {};
  let events = [];
  let lastWriteError = null;

  function load() {
    const parsed = readJson(settingsFile);
    stored = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    const list = readJson(eventsPath);
    events = Array.isArray(list) ? list.slice(0, EVENTS_KEPT) : [];
  }
  load();

  // The effective values: the file wins where it has a key.
  function current() {
    return {
      dryRun: typeof stored.dry_run === 'boolean' ? stored.dry_run : fromEnv.dryRun,
      testMode: typeof stored.test_mode === 'boolean' ? stored.test_mode : fromEnv.testMode,
      testEventCode: typeof stored.test_event_code === 'string' ? stored.test_event_code : fromEnv.testEventCode
    };
  }

  // What the page shows: the effective values, plus where each comes from. No secret.
  function view() {
    return {
      ...current(),
      overridden: {
        dryRun: typeof stored.dry_run === 'boolean',
        testMode: typeof stored.test_mode === 'boolean',
        testEventCode: typeof stored.test_event_code === 'string'
      },
      envDefaults: { ...fromEnv },
      updatedAt: stored.updated_at || null,
      updatedBy: stored.updated_by || null,
      lastWriteError
    };
  }

  // input: { dry_run, test_mode, test_event_code } (all optional). Returns { ok, errors } and, when ok,
  // writes the file and applies it at once.
  function validate(input) {
    const data = input && typeof input === 'object' ? input : {};
    const next = {};
    const errors = [];

    for (const key of ['dry_run', 'test_mode']) {
      if (data[key] === undefined) continue;
      if (typeof data[key] !== 'boolean') errors.push(key);
      else next[key] = data[key];
    }
    if (data.test_event_code !== undefined) {
      const code = typeof data.test_event_code === 'string' ? data.test_event_code.trim() : null;
      if (code === null || !TEST_CODE_PATTERN.test(code)) errors.push('test_event_code');
      else next.test_event_code = code;
    }
    if (Object.keys(next).length === 0 && errors.length === 0) errors.push('nothing_to_save');
    return { next, errors };
  }

  function update(input, who) {
    const { next, errors } = validate(input);
    if (errors.length) return { ok: false, errors };

    const merged = {
      ...stored,
      ...next,
      updated_at: new Date(now()).toISOString(),
      updated_by: typeof who === 'string' ? who.slice(0, 200) : null
    };
    try {
      writeAtomic(settingsFile, JSON.stringify(merged, null, 2));
      lastWriteError = null;
    } catch (err) {
      lastWriteError = err.message;
      return { ok: false, errors: ['write_failed'] };
    }
    stored = merged;
    return { ok: true, settings: view() };
  }

  // --- the last events ---

  // entry: { event_name, stage, mode: sent|dry_run|failed|test, result, conversation_id?, status? }
  function recordEvent(entry) {
    const item = {
      at: new Date(now()).toISOString(),
      event_name: String(entry.event_name || '').slice(0, 80),
      stage: String(entry.stage || '').slice(0, 80),
      mode: ['sent', 'dry_run', 'failed', 'test'].includes(entry.mode) ? entry.mode : 'failed',
      result: String(entry.result || '').slice(0, 300),
      conversation_id: Number.isSafeInteger(entry.conversation_id) ? entry.conversation_id : null
    };
    events = [item, ...events].slice(0, EVENTS_KEPT);
    try {
      writeAtomic(eventsPath, JSON.stringify(events));
    } catch (err) {
      lastWriteError = err.message;
    }
    return item;
  }

  const recentEvents = () => events.map((event) => ({ ...event }));

  return { current, view, update, validate, recordEvent, recentEvents, reload: load, file: settingsFile, eventsFile: eventsPath };
}

// The process-wide store. Created on first use, from the environment of that moment.
let shared = null;
function getShared() {
  if (!shared) shared = createSettings();
  return shared;
}
function setShared(instance) {
  shared = instance;
  return shared;
}

module.exports = { createSettings, getShared, setShared, EVENTS_KEPT, TEST_CODE_PATTERN };

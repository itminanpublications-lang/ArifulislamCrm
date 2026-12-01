'use strict';

// Remembers which customers were sent a call-permission request, and when, so
// the bridge refuses to ask again before Meta would: 1 request per 24 hours and
// 2 per 7 days for the same customer (the production limits in Meta's call
// permissions page). Meta's own answer (GET call_permissions) is asked first;
// this is the second guard, and it still works when Meta cannot be reached.
//
// It also stops a double click from sending twice (claim / release), and keeps a
// small per-agent limit so one agent cannot spam customers.
//
// The customer's number is never written to disk: the key is a SHA-256 of
// "<account id>:<number>". The file lives next to the other state files.

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const crypto = require('node:crypto');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MAX_PER_DAY = 1;
const MAX_PER_WEEK = 2;

function keyFor(accountId, waId) {
  return crypto.createHash('sha256').update(`${accountId}:${waId}`).digest('hex');
}

function createRequestLog({ file, now = () => Date.now(), fsImpl = nodeFs } = {}) {
  let data = {}; // key -> [timestamps in ms, oldest first]
  const inFlight = new Set();
  let lastWriteError = null;

  function load() {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      data = {};
      if (parsed && typeof parsed === 'object') {
        for (const [key, times] of Object.entries(parsed)) {
          if (Array.isArray(times)) data[key] = times.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
        }
      }
    } catch {
      data = {};
    }
    return Object.keys(data).length;
  }

  // Temp file then rename, like store.js, so a crash cannot leave half a file.
  function persist() {
    try {
      fsImpl.mkdirSync(nodePath.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fsImpl.renameSync(tmp, file);
      lastWriteError = null;
      return true;
    } catch (err) {
      lastWriteError = err.message;
      return false;
    }
  }

  function recent(key, nowMs) {
    return (data[key] || []).filter((t) => t > nowMs - WEEK_MS);
  }

  // { allowed: true } or { allowed: false, reason: 'cooldown_day' | 'cooldown_week', retryAt }
  function check(key) {
    const nowMs = now();
    const times = recent(key, nowMs);
    const inDay = times.filter((t) => t > nowMs - DAY_MS);

    let retryAt = 0;
    let reason = null;
    if (inDay.length >= MAX_PER_DAY) {
      retryAt = inDay[inDay.length - MAX_PER_DAY] + DAY_MS;
      reason = 'cooldown_day';
    }
    if (times.length >= MAX_PER_WEEK) {
      const weekRetry = times[times.length - MAX_PER_WEEK] + WEEK_MS;
      if (weekRetry > retryAt) {
        retryAt = weekRetry;
        reason = 'cooldown_week';
      }
    }
    return reason ? { allowed: false, reason, retryAt } : { allowed: true };
  }

  function record(key) {
    const nowMs = now();
    data[key] = [...recent(key, nowMs), nowMs];
    for (const other of Object.keys(data)) {
      data[other] = recent(other, nowMs);
      if (data[other].length === 0) delete data[other];
    }
    persist();
  }

  function last(key) {
    const times = data[key] || [];
    return times.length ? times[times.length - 1] : null;
  }

  // Taken before sending, so two clicks at once send one request.
  function claim(key) {
    if (inFlight.has(key)) return false;
    inFlight.add(key);
    return true;
  }

  function release(key) {
    inFlight.delete(key);
  }

  load();

  return {
    check,
    record,
    last,
    claim,
    release,
    load,
    count: () => Object.keys(data).length,
    status: () => ({ file, customers: Object.keys(data).length, last_write_error: lastWriteError })
  };
}

// At most `max` takes per `windowMs` for one id (here: one agent). In memory.
function createWindowLimiter({ max, windowMs, now = () => Date.now() }) {
  const taken = new Map();

  return {
    take(id) {
      const nowMs = now();
      const times = (taken.get(id) || []).filter((t) => t > nowMs - windowMs);
      if (times.length >= max) {
        taken.set(id, times);
        return { allowed: false, retryAt: times[0] + windowMs };
      }
      times.push(nowMs);
      taken.set(id, times);
      return { allowed: true };
    }
  };
}

module.exports = {
  HOUR_MS,
  DAY_MS,
  WEEK_MS,
  MAX_PER_DAY,
  MAX_PER_WEEK,
  keyFor,
  createRequestLog,
  createWindowLimiter
};

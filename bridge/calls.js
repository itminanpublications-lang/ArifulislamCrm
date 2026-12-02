'use strict';

// WhatsApp calls (Phase 2): the state of every call, kept in SQLite.
//
// What lives where:
//   * the DATABASE keeps who/when/how long, never a phone number (the customer is a
//     SHA-256 key) and never an SDP (an SDP contains IP addresses);
//   * the SDP offer/answer is kept in MEMORY only, for as long as the call is live,
//     and goes to the agent's browser through the event stream.
//
// A call moves forward only. The pure function `transition` is the whole state
// machine; the rest of this file stores it and tells whoever is listening.
//
//   incoming (USER_INITIATED):  ringing -> pre_accepted -> connected -> ended
//                                  \-> rejected                     \-> failed
//                                  \-> missed (nobody picked up)
//   outgoing (BUSINESS_INITIATED): dialing -> ringing -> connected -> ended
//                                     \-> rejected / missed / failed
//
// Meta's webhooks can arrive twice or out of order. The caller (webhook-tee.js) drops
// exact repeats with `isNewEvent`; `transition` ignores anything that would move a
// finished call backwards.

const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { keyFor } = require('./call-requests');

const TERMINAL = new Set(['ended', 'rejected', 'missed', 'failed']);
const LIVE_MAX_MS = 4 * 60 * 60 * 1000; // a call cannot still be "connected" after this
const EVENT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SDP_BYTES = 64 * 1024;

const isTerminal = (status) => TERMINAL.has(status);

// --- the state machine (pure) ------------------------------------------------------------------

// current: the stored status (or null for an unknown call); direction: USER_INITIATED |
// BUSINESS_INITIATED; ev: one of
//   { type: 'webhook_connect' }
//   { type: 'status', status: 'RINGING' | 'ACCEPTED' | 'REJECTED' }
//   { type: 'action', action: 'pre_accept' | 'accept' | 'reject' }
//   { type: 'terminate', status: 'completed' | 'failed', answered: true | false }
function transition(current, direction, ev) {
  if (current === 'missed' && ev.type === 'status' && ev.status === 'REJECTED') return 'rejected';
  if (isTerminal(current)) return current;

  switch (ev.type) {
    case 'webhook_connect':
      if (current) return current; // the answer to a call we started: no change
      return direction === 'BUSINESS_INITIATED' ? 'dialing' : 'ringing';

    case 'status':
      if (ev.status === 'REJECTED') return 'rejected';
      if (ev.status === 'ACCEPTED') return 'connected';
      if (ev.status === 'RINGING') return current === 'connected' ? current : 'ringing';
      return current;

    case 'action':
      if (ev.action === 'pre_accept') return current === 'ringing' ? 'pre_accepted' : current;
      if (ev.action === 'accept') return current === 'ringing' || current === 'pre_accepted' ? 'connected' : current;
      if (ev.action === 'reject') return current === 'ringing' || current === 'pre_accepted' ? 'rejected' : current;
      return current;

    case 'terminate':
      if (ev.status === 'failed') return 'failed';
      return ev.answered ? 'ended' : 'missed';

    default:
      return current;
  }
}

// --- text for the note -----------------------------------------------------------------------------

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

const STATUS_WORDS = {
  ended: 'completed',
  missed: 'not answered',
  rejected: 'rejected',
  failed: 'failed'
};

// The private note added to the conversation when a call is over. No phone number.
function noteText(call) {
  const incoming = call.direction === 'USER_INITIATED';
  const lines = [
    `WhatsApp call (${incoming ? 'incoming' : 'outgoing'}): ${STATUS_WORDS[call.status] || call.status}`
  ];
  if (call.status === 'ended') lines.push(`Duration: ${formatDuration(call.duration)}`);
  lines.push(`Handled by: ${call.agent_uid || (incoming ? 'nobody' : 'unknown')}`);
  if (call.status === 'failed' && call.error_text) lines.push(`Reason: ${call.error_text}`);
  return lines.join('. ') + '.';
}

// --- the store --------------------------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  id              TEXT PRIMARY KEY,
  direction       TEXT NOT NULL,
  status          TEXT NOT NULL,
  account_id      INTEGER,
  conversation_id INTEGER,
  inbox_id        INTEGER,
  wa_key          TEXT,
  agent_uid       TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  started_at      INTEGER,
  ended_at        INTEGER,
  duration        INTEGER,
  error_code      INTEGER,
  error_text      TEXT,
  note_posted     INTEGER NOT NULL DEFAULT 0,
  end_requested   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_calls_conversation ON calls(conversation_id);
CREATE INDEX IF NOT EXISTS idx_calls_agent ON calls(agent_uid, created_at);
CREATE INDEX IF NOT EXISTS idx_calls_wa ON calls(wa_key, created_at);
CREATE TABLE IF NOT EXISTS call_events (
  dedup_key  TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
`;

function createCalls({
  file = ':memory:',
  now = () => Date.now(),
  accountId = 1,
  ringSeconds = 45,
  resolveConversation = async () => null,
  postNote = async () => {},
  log = () => {}
} = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // a database made before the account-wide event stream has no inbox_id yet
  if (!db.prepare('PRAGMA table_info(calls)').all().some((column) => column.name === 'inbox_id')) {
    db.exec('ALTER TABLE calls ADD COLUMN inbox_id INTEGER');
  }

  const emitter = new EventEmitter();
  emitter.setMaxListeners(200);
  const sdp = new Map(); // call id -> { offer, answer }, memory only
  const stats = { events: 0, duplicates: 0, calls: 0, notes: 0, errors: 0, last_error: null };

  const select = (sql) => db.prepare(sql);

  function get(id) {
    return select('SELECT * FROM calls WHERE id = ?').get(String(id)) || null;
  }

  function isNewEvent(key) {
    const result = select('INSERT OR IGNORE INTO call_events (dedup_key, created_at) VALUES (?, ?)').run(String(key), now());
    if (Number(result.changes) === 1) return true;
    stats.duplicates += 1;
    return false;
  }

  // seen / remember: the webhook handler marks an event only AFTER it was handled, so an
  // event whose handling crashed is handled again when Meta sends it again.
  function seen(key) {
    const row = select('SELECT 1 AS found FROM call_events WHERE dedup_key = ?').get(String(key));
    if (row) stats.duplicates += 1;
    return Boolean(row);
  }

  function remember(key) {
    select('INSERT OR IGNORE INTO call_events (dedup_key, created_at) VALUES (?, ?)').run(String(key), now());
  }

  function purgeOldEvents() {
    select('DELETE FROM call_events WHERE created_at < ?').run(now() - EVENT_KEEP_MS);
  }

  // What the panel may see. No number, no key.
  function view(call) {
    return {
      id: call.id,
      account_id: call.account_id,
      conversation_id: call.conversation_id,
      inbox_id: call.inbox_id ?? null,
      direction: call.direction === 'USER_INITIATED' ? 'incoming' : 'outgoing',
      status: call.status,
      agent: call.agent_uid || null,
      created_at: call.created_at,
      started_at: call.started_at,
      ended_at: call.ended_at,
      duration: call.duration
    };
  }

  function publish(call, kind) {
    const live = sdp.get(call.id) || {};
    emitter.emit('call', {
      kind,
      call: view(call),
      // the SDP travels only while it can still be used
      offer: !isTerminal(call.status) ? live.offer || null : null,
      answer: !isTerminal(call.status) ? live.answer || null : null
    });
    if (isTerminal(call.status)) sdp.delete(call.id);
  }

  function setSdp(id, field, value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SDP_BYTES) return;
    const entry = sdp.get(id) || {};
    entry[field] = value;
    sdp.set(id, entry);
    if (sdp.size > 500) sdp.delete(sdp.keys().next().value);
  }

  function update(id, fields) {
    const keys = Object.keys(fields);
    const set = keys.map((key) => `${key} = ?`).join(', ');
    select(`UPDATE calls SET ${set}, updated_at = ? WHERE id = ?`).run(...keys.map((key) => fields[key]), now(), id);
    return get(id);
  }

  function insert({ id, direction, status, conversation, waId, agentUid }) {
    const at = now();
    select(`INSERT OR IGNORE INTO calls (id, direction, status, account_id, conversation_id, inbox_id, wa_key, agent_uid, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, direction, status,
      conversation ? conversation.accountId : null,
      conversation ? conversation.conversationId : null,
      conversation ? conversation.inboxId ?? null : null,
      waId ? keyFor(conversation ? conversation.accountId : accountId, waId) : null,
      agentUid || null, at, at
    );
    stats.calls += 1;
    return get(id);
  }

  async function lookup(waId) {
    if (!waId) return null;
    try {
      return await resolveConversation(waId);
    } catch (err) {
      log('warn', { msg: 'calls: could not find the conversation', error: err.message });
      return null;
    }
  }

  async function finish(call) {
    if (!isTerminal(call.status) || call.note_posted || !call.conversation_id) return call;
    // Claim the note first, so two events cannot post it twice.
    const claimed = select('UPDATE calls SET note_posted = 1 WHERE id = ? AND note_posted = 0').run(call.id);
    if (Number(claimed.changes) !== 1) return call;
    try {
      await postNote(call.conversation_id, noteText(call));
      stats.notes += 1;
    } catch (err) {
      stats.errors += 1;
      stats.last_error = err.message;
      select('UPDATE calls SET note_posted = 0 WHERE id = ?').run(call.id);
      log('warn', { msg: 'calls: could not post the call note', call_id: call.id, error: err.message });
    }
    return get(call.id);
  }

  // One normalised webhook event (from whatsapp.extractCallEvents). Resolves to a short
  // outcome string for the log. Callers drop exact repeats with isNewEvent() first.
  async function handleWebhookEvent(ev) {
    stats.events += 1;
    let call = get(ev.id);

    if (ev.kind === 'status') {
      if (!call) return 'status_for_unknown_call';
      const next = transition(call.status, call.direction, { type: 'status', status: ev.status });
      if (next === call.status) return 'no_change';
      call = update(call.id, { status: next });
      publish(call, 'status');
      return finishAfter(call);
    }

    if (ev.event === 'connect') {
      if (!call) {
        const direction = ev.direction || 'USER_INITIATED';
        const conversation = await lookup(ev.waId);
        const status = transition(null, direction, { type: 'webhook_connect' });
        call = insert({ id: ev.id, direction, status, conversation, waId: ev.waId });
        if (ev.sdp) setSdp(ev.id, direction === 'BUSINESS_INITIATED' ? 'answer' : 'offer', ev.sdp);
        publish(call, 'connect');
        return conversation ? 'incoming_call' : 'incoming_call_no_conversation';
      }
      // the answer to a call we started
      if (ev.sdp) setSdp(call.id, 'answer', ev.sdp);
      publish(call, 'answer');
      return 'answer_received';
    }

    if (ev.event === 'terminate') {
      const answered = ev.duration !== null && ev.duration !== undefined ? true : Boolean(ev.startTime);
      if (!call) {
        const direction = ev.direction || 'USER_INITIATED';
        const conversation = await lookup(ev.waId);
        call = insert({ id: ev.id, direction, status: 'ringing', conversation, waId: ev.waId });
      }
      const next = transition(call.status, call.direction, { type: 'terminate', status: ev.status, answered });
      const error = ev.errors && ev.errors[0];
      call = update(call.id, {
        status: next,
        started_at: ev.startTime || call.started_at,
        ended_at: ev.endTime || now(),
        duration: ev.duration ?? null,
        error_code: error ? error.code ?? null : null,
        error_text: error ? error.message : null
      });
      publish(call, 'terminate');
      return finishAfter(call);
    }

    return 'ignored';
  }

  async function finishAfter(call) {
    await finish(call);
    return isTerminal(call.status) ? `ended_${call.status}` : `now_${call.status}`;
  }

  // --- what an agent does ---------------------------------------------------------------------------

  // A call we have just started with Meta (the id came back in Meta's answer).
  function startOutgoing({ callId, conversation, waId, agentUid }) {
    const call = insert({ id: callId, direction: 'BUSINESS_INITIATED', status: 'dialing', conversation, waId, agentUid });
    publish(call, 'start');
    return call;
  }

  // 'pre_accept' | 'accept' | 'reject' once Meta has said yes.
  async function applyAction(callId, action, agentUid) {
    const call = get(callId);
    if (!call) return null;
    const next = transition(call.status, call.direction, { type: 'action', action });
    const updated = update(call.id, { status: next, agent_uid: agentUid || call.agent_uid });
    publish(updated, 'action');
    if (isTerminal(updated.status)) {
      updated.ended_at = now();
      update(call.id, { ended_at: updated.ended_at });
      await finish(get(call.id));
    }
    return get(callId);
  }

  // The agent pressed "end". The final state comes with Meta's terminate webhook.
  function markEndRequested(callId, agentUid) {
    const call = get(callId);
    if (!call) return null;
    return update(call.id, { end_requested: 1, agent_uid: call.agent_uid || agentUid || null });
  }

  // --- reading and limits -----------------------------------------------------------------------------

  function active() {
    return select("SELECT * FROM calls WHERE status IN ('dialing','ringing','pre_accepted','connected') ORDER BY created_at").all();
  }

  function activeForConversation(conversationId) {
    return select("SELECT * FROM calls WHERE conversation_id = ? AND status IN ('dialing','ringing','pre_accepted','connected') ORDER BY created_at DESC LIMIT 1").get(conversationId) || null;
  }

  function activeForCustomer(waKey) {
    return select("SELECT * FROM calls WHERE wa_key = ? AND status IN ('dialing','ringing','pre_accepted','connected') LIMIT 1").get(waKey) || null;
  }

  // Calls this agent / this customer's key had STARTED (outgoing) since `since` (ms).
  function startedSince({ agentUid, waKey, since }) {
    if (agentUid) {
      return Number(select("SELECT COUNT(*) AS n FROM calls WHERE direction = 'BUSINESS_INITIATED' AND agent_uid = ? AND created_at >= ?").get(agentUid, since).n);
    }
    return Number(select("SELECT COUNT(*) AS n FROM calls WHERE direction = 'BUSINESS_INITIATED' AND wa_key = ? AND created_at >= ?").get(waKey, since).n);
  }

  // --- the ring timeout ---------------------------------------------------------------------------------

  // Calls to end because nobody answered within CALL_RING_SECONDS (or because they have been
  // "live" for far too long). Each is asked for once (end_requested).
  //   [{ id, action: 'reject' | 'terminate' | 'expire' }]
  function expired(at = now()) {
    const out = [];
    for (const call of active()) {
      const age = at - call.created_at;
      if (call.status === 'connected') {
        if (age > LIVE_MAX_MS) out.push({ id: call.id, action: 'expire' });
        continue;
      }
      if (age > ringSeconds * 1000 && !call.end_requested) {
        out.push({ id: call.id, action: call.direction === 'USER_INITIATED' ? 'reject' : 'terminate' });
      } else if (age > (ringSeconds + 120) * 1000) {
        out.push({ id: call.id, action: 'expire' });
      }
    }
    return out;
  }

  // Runs the timeout against Meta's API (best effort; a failure is logged and the call is
  // left for the terminate webhook, or for 'expire' two minutes later).
  async function sweep(client, at = now()) {
    const results = [];
    for (const item of expired(at)) {
      try {
        if (item.action === 'expire') {
          const call = get(item.id);
          const next = call.status === 'connected' ? 'ended' : 'missed';
          const updated = update(item.id, { status: next, ended_at: at });
          publish(updated, 'terminate');
          await finish(updated);
        } else if (client) {
          const result = item.action === 'reject' ? await client.rejectCall({ callId: item.id }) : await client.terminateCall({ callId: item.id });
          markEndRequested(item.id);
          if (!result.ok) log('warn', { msg: 'calls: ring timeout request refused', call_id: item.id, code: result.code });
        }
        results.push(item);
      } catch (err) {
        stats.errors += 1;
        stats.last_error = err.message;
        log('warn', { msg: 'calls: sweep failed for a call', call_id: item.id, error: err.message });
      }
    }
    if (results.length) log('info', { msg: 'calls: ring timeout', count: results.length });
    return results;
  }

  return {
    transition,
    handleWebhookEvent,
    isNewEvent,
    seen,
    remember,
    purgeOldEvents,
    startOutgoing,
    applyAction,
    markEndRequested,
    get,
    view,
    active,
    activeForConversation,
    activeForCustomer,
    startedSince,
    expired,
    sweep,
    emitter,
    sdpOf: (id) => sdp.get(id) || {},
    stats: () => ({ ...stats, active: active().length }),
    close: () => db.close()
  };
}

module.exports = { createCalls, transition, noteText, formatDuration, isTerminal, TERMINAL };

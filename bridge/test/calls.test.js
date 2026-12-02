'use strict';

// Tests for bridge/calls.js: the call state machine (pure), the SQLite store, duplicate and
// out-of-order webhooks, the note at the end of a call, the ring timeout and the limits'
// counters. A fake Meta: payloads are built by hand, nothing leaves this machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createCalls, transition, noteText, formatDuration } = require('../calls');

const ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const ID2 = 'wacid.HBgLMTIxODU1NTI4MjgVAgARGCAyODRQIAFRoA';
const NUMBER = '8801712345678';
const SDP_OFFER = 'v=0\r\no=- 1 1 IN IP4 203.0.113.9\r\ns=offer\r\n';
const SDP_ANSWER = 'v=0\r\no=- 2 2 IN IP4 203.0.113.9\r\ns=answer\r\n';

// --- the state machine ----------------------------------------------------------------------------------

test('an incoming call starts ringing, an outgoing one starts dialing', () => {
  assert.equal(transition(null, 'USER_INITIATED', { type: 'webhook_connect' }), 'ringing');
  assert.equal(transition(null, 'BUSINESS_INITIATED', { type: 'webhook_connect' }), 'dialing');
});

test('the answer to a call we started changes nothing', () => {
  assert.equal(transition('dialing', 'BUSINESS_INITIATED', { type: 'webhook_connect' }), 'dialing');
});

test('incoming: ringing -> pre_accepted -> connected -> ended', () => {
  let state = transition(null, 'USER_INITIATED', { type: 'webhook_connect' });
  state = transition(state, 'USER_INITIATED', { type: 'action', action: 'pre_accept' });
  assert.equal(state, 'pre_accepted');
  state = transition(state, 'USER_INITIATED', { type: 'action', action: 'accept' });
  assert.equal(state, 'connected');
  state = transition(state, 'USER_INITIATED', { type: 'terminate', status: 'completed', answered: true });
  assert.equal(state, 'ended');
});

test('incoming: accept without pre_accept works too, and reject ends it', () => {
  assert.equal(transition('ringing', 'USER_INITIATED', { type: 'action', action: 'accept' }), 'connected');
  assert.equal(transition('ringing', 'USER_INITIATED', { type: 'action', action: 'reject' }), 'rejected');
  assert.equal(transition('pre_accepted', 'USER_INITIATED', { type: 'action', action: 'reject' }), 'rejected');
});

test('actions that do not fit the state are ignored', () => {
  assert.equal(transition('connected', 'USER_INITIATED', { type: 'action', action: 'pre_accept' }), 'connected');
  assert.equal(transition('connected', 'USER_INITIATED', { type: 'action', action: 'reject' }), 'connected');
  assert.equal(transition('dialing', 'BUSINESS_INITIATED', { type: 'action', action: 'accept' }), 'dialing');
});

test('outgoing: dialing -> ringing -> connected -> ended', () => {
  let state = 'dialing';
  state = transition(state, 'BUSINESS_INITIATED', { type: 'status', status: 'RINGING' });
  assert.equal(state, 'ringing');
  state = transition(state, 'BUSINESS_INITIATED', { type: 'status', status: 'ACCEPTED' });
  assert.equal(state, 'connected');
  assert.equal(transition(state, 'BUSINESS_INITIATED', { type: 'terminate', status: 'completed', answered: true }), 'ended');
});

test('outgoing: the customer rejects', () => {
  assert.equal(transition('ringing', 'BUSINESS_INITIATED', { type: 'status', status: 'REJECTED' }), 'rejected');
  // the terminate webhook that follows does not turn it into "missed"
  assert.equal(transition('rejected', 'BUSINESS_INITIATED', { type: 'terminate', status: 'completed', answered: false }), 'rejected');
});

test('an unanswered call is "missed" and a failed one is "failed"', () => {
  assert.equal(transition('ringing', 'USER_INITIATED', { type: 'terminate', status: 'completed', answered: false }), 'missed');
  assert.equal(transition('dialing', 'BUSINESS_INITIATED', { type: 'terminate', status: 'completed', answered: false }), 'missed');
  assert.equal(transition('connected', 'USER_INITIATED', { type: 'terminate', status: 'failed', answered: true }), 'failed');
});

test('a finished call never moves again, except "missed" learning it was a rejection', () => {
  for (const done of ['ended', 'rejected', 'failed']) {
    for (const ev of [
      { type: 'status', status: 'RINGING' }, { type: 'status', status: 'ACCEPTED' }, { type: 'action', action: 'accept' },
      { type: 'webhook_connect' }, { type: 'terminate', status: 'failed', answered: false }
    ]) assert.equal(transition(done, 'USER_INITIATED', ev), done, `${done} + ${ev.type}`);
  }
  assert.equal(transition('missed', 'BUSINESS_INITIATED', { type: 'status', status: 'RINGING' }), 'missed');
  assert.equal(transition('missed', 'BUSINESS_INITIATED', { type: 'status', status: 'REJECTED' }), 'rejected');
});

test('a late RINGING never takes a connected call back', () => {
  assert.equal(transition('connected', 'BUSINESS_INITIATED', { type: 'status', status: 'RINGING' }), 'connected');
});

test('an unknown event type changes nothing', () => {
  assert.equal(transition('ringing', 'USER_INITIATED', { type: 'nonsense' }), 'ringing');
});

// --- the note -----------------------------------------------------------------------------------------

test('the note says direction, status, duration and who, and never a phone number', () => {
  const ended = noteText({ direction: 'USER_INITIATED', status: 'ended', duration: 125, agent_uid: 'agent@example.com' });
  assert.equal(ended, 'WhatsApp call (incoming): completed. Duration: 2m 5s. Handled by: agent@example.com.');
  assert.equal(noteText({ direction: 'BUSINESS_INITIATED', status: 'ended', duration: 42, agent_uid: 'a@x.test' }), 'WhatsApp call (outgoing): completed. Duration: 42s. Handled by: a@x.test.');
  assert.equal(noteText({ direction: 'USER_INITIATED', status: 'missed', agent_uid: null }), 'WhatsApp call (incoming): not answered. Handled by: nobody.');
  assert.equal(noteText({ direction: 'BUSINESS_INITIATED', status: 'rejected', agent_uid: 'a@x.test' }), 'WhatsApp call (outgoing): rejected. Handled by: a@x.test.');
  assert.match(noteText({ direction: 'USER_INITIATED', status: 'failed', error_text: 'Media failed', agent_uid: 'a@x.test' }), /Reason: Media failed/);
  assert.doesNotMatch(ended, /\d{9,}/);
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(59), '59s');
  assert.equal(formatDuration(3600), '60m 0s');
  assert.equal(formatDuration(-4), '0s');
});

// --- the store --------------------------------------------------------------------------------------------

function setup(options = {}) {
  const log = [];
  const notes = [];
  let clock = 1700000000000;
  const store = createCalls({
    file: ':memory:',
    now: () => clock,
    ringSeconds: 45,
    resolveConversation: options.resolveConversation || (async (waId) => (waId === NUMBER ? { accountId: 1, conversationId: 42 } : null)),
    postNote: options.postNote || (async (conversationId, text) => { notes.push({ conversationId, text }); }),
    log: (level, fields) => log.push({ level, ...fields })
  });
  return { store, notes, log, advance: (ms) => { clock += ms; }, clock: () => clock };
}

const incomingConnect = (extra = {}) => ({ kind: 'call', id: ID, event: 'connect', direction: 'USER_INITIATED', waId: NUMBER, sdp: SDP_OFFER, timestamp: '1', ...extra });
const terminate = (extra = {}) => ({ kind: 'call', id: ID, event: 'terminate', direction: 'USER_INITIATED', waId: NUMBER, status: 'completed', startTime: null, endTime: null, duration: null, errors: [], timestamp: '9', ...extra });

test('an incoming call is stored as ringing, linked to its conversation, and announced with the offer', async () => {
  const { store } = setup();
  const seen = [];
  store.emitter.on('call', (payload) => seen.push(payload));

  assert.equal(await store.handleWebhookEvent(incomingConnect()), 'incoming_call');
  const row = store.get(ID);
  assert.equal(row.status, 'ringing');
  assert.equal(row.direction, 'USER_INITIATED');
  assert.equal(row.conversation_id, 42);
  assert.equal(row.account_id, 1);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'connect');
  assert.equal(seen[0].offer, SDP_OFFER);
  assert.deepEqual(seen[0].call, { id: ID, account_id: 1, conversation_id: 42, inbox_id: null, direction: 'incoming', status: 'ringing', agent: null, created_at: row.created_at, started_at: null, ended_at: null, duration: null });
  assert.equal(store.activeForConversation(42).id, ID);
});

test('no phone number and no SDP is ever written to the database', async () => {
  const { store } = setup();
  await store.handleWebhookEvent(incomingConnect());
  const row = store.get(ID);
  const text = JSON.stringify(row);
  assert.equal(text.includes(NUMBER), false);
  assert.equal(text.includes('203.0.113.9'), false);
  assert.match(row.wa_key, /^[0-9a-f]{64}$/);
  assert.deepEqual(store.sdpOf(ID), { offer: SDP_OFFER }, 'the offer is kept in memory only');
});

test('an incoming call from a number with no conversation is still recorded, with no conversation', async () => {
  const { store } = setup();
  assert.equal(await store.handleWebhookEvent(incomingConnect({ waId: '8809999999999' })), 'incoming_call_no_conversation');
  assert.equal(store.get(ID).conversation_id, null);
  assert.equal(store.activeForConversation(42), null);
});

test('a conversation lookup that throws does not lose the call', async () => {
  const { store, log } = setup({ resolveConversation: async () => { throw new Error('chatwoot down'); } });
  assert.equal(await store.handleWebhookEvent(incomingConnect()), 'incoming_call_no_conversation');
  assert.equal(store.get(ID).status, 'ringing');
  assert.ok(log.some((line) => line.level === 'warn' && /could not find the conversation/.test(line.msg)));
});

test('the same connect twice is one call', async () => {
  const { store } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(incomingConnect());
  assert.equal(store.active().length, 1);
});

test('an agent accepts: pre_accept then accept', async () => {
  const { store } = setup();
  await store.handleWebhookEvent(incomingConnect());
  assert.equal((await store.applyAction(ID, 'pre_accept', 'agent@example.com')).status, 'pre_accepted');
  const accepted = await store.applyAction(ID, 'accept', 'agent@example.com');
  assert.equal(accepted.status, 'connected');
  assert.equal(accepted.agent_uid, 'agent@example.com');
  assert.equal(store.sdpOf(ID).offer, SDP_OFFER, 'still live');
});

test('an agent rejects: the call ends and the note is posted', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(incomingConnect());
  const rejected = await store.applyAction(ID, 'reject', 'agent@example.com');
  assert.equal(rejected.status, 'rejected');
  assert.ok(rejected.ended_at);
  assert.deepEqual(notes, [{ conversationId: 42, text: 'WhatsApp call (incoming): rejected. Handled by: agent@example.com.' }]);
  assert.deepEqual(store.sdpOf(ID), {}, 'the SDP is dropped when the call is over');
});

test('a finished call: terminate webhook stores duration and posts ONE note', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.applyAction(ID, 'accept', 'agent@example.com');

  const outcome = await store.handleWebhookEvent(terminate({ startTime: 1700000001000, endTime: 1700000126000, duration: 125 }));
  assert.equal(outcome, 'ended_ended');
  const row = store.get(ID);
  assert.equal(row.status, 'ended');
  assert.equal(row.duration, 125);
  assert.equal(row.started_at, 1700000001000);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'WhatsApp call (incoming): completed. Duration: 2m 5s. Handled by: agent@example.com.');

  await store.handleWebhookEvent(terminate({ startTime: 1700000001000, endTime: 1700000126000, duration: 125 }));
  assert.equal(notes.length, 1, 'a repeated terminate posts no second note');
  assert.equal(store.active().length, 0);
});

test('an unanswered incoming call becomes "missed" and says nobody handled it', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(terminate());
  assert.equal(store.get(ID).status, 'missed');
  assert.equal(notes[0].text, 'WhatsApp call (incoming): not answered. Handled by: nobody.');
});

test('a failed call keeps Meta\'s error', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(terminate({ status: 'failed', errors: [{ code: 131000, message: 'Media negotiation failed' }] }));
  const row = store.get(ID);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_code, 131000);
  assert.equal(row.error_text, 'Media negotiation failed');
  assert.match(notes[0].text, /failed\. Handled by: nobody\. Reason: Media negotiation failed\./);
});

test('a terminate for a call we never saw (a missed connect) is recorded and noted', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(terminate());
  assert.equal(store.get(ID).status, 'missed');
  assert.equal(notes.length, 1);
});

test('a call with no conversation gets no note, and does not fail', async () => {
  const { store, notes } = setup();
  await store.handleWebhookEvent(incomingConnect({ waId: '8809999999999' }));
  await store.handleWebhookEvent(terminate({ waId: '8809999999999' }));
  assert.equal(store.get(ID).status, 'missed');
  assert.equal(notes.length, 0);
});

test('a note that fails is retried by the next event, and never posted twice', async () => {
  let fail = true;
  const posted = [];
  const { store, log } = setup({ postNote: async (id, text) => { if (fail) throw new Error('chatwoot 500'); posted.push(text); } });
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(terminate());
  assert.equal(posted.length, 0);
  assert.equal(store.get(ID).note_posted, 0);
  assert.ok(log.some((line) => /could not post the call note/.test(line.msg)));

  fail = false;
  await store.handleWebhookEvent(terminate());
  await store.handleWebhookEvent(terminate());
  assert.equal(posted.length, 1);
});

test('outgoing call: started, answer SDP arrives, ringing, accepted, terminated', async () => {
  const { store, notes } = setup();
  const seen = [];
  store.emitter.on('call', (payload) => seen.push(payload));

  store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'agent@example.com' });
  assert.equal(store.get(ID2).status, 'dialing');
  assert.equal(store.get(ID2).direction, 'BUSINESS_INITIATED');

  assert.equal(await store.handleWebhookEvent({ kind: 'call', id: ID2, event: 'connect', direction: 'BUSINESS_INITIATED', waId: NUMBER, sdp: SDP_ANSWER, timestamp: '1' }), 'answer_received');
  assert.equal(seen[seen.length - 1].answer, SDP_ANSWER);
  assert.equal(store.get(ID2).status, 'dialing');

  await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'RINGING', timestamp: '2' });
  assert.equal(store.get(ID2).status, 'ringing');
  await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'ACCEPTED', timestamp: '3' });
  assert.equal(store.get(ID2).status, 'connected');
  await store.handleWebhookEvent({ kind: 'call', id: ID2, event: 'terminate', direction: 'BUSINESS_INITIATED', waId: NUMBER, status: 'completed', startTime: 1700000003000, endTime: 1700000063000, duration: 60, errors: [], timestamp: '4' });
  assert.equal(store.get(ID2).status, 'ended');
  assert.equal(notes[0].text, 'WhatsApp call (outgoing): completed. Duration: 1m 0s. Handled by: agent@example.com.');
});

test('outgoing call the customer rejects: REJECTED, then terminate', async () => {
  const { store, notes } = setup();
  store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' });
  await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'REJECTED', timestamp: '2' });
  assert.equal(store.get(ID2).status, 'rejected');
  assert.equal(notes.length, 1);
  await store.handleWebhookEvent({ kind: 'call', id: ID2, event: 'terminate', direction: 'BUSINESS_INITIATED', waId: NUMBER, status: 'completed', startTime: null, endTime: null, duration: null, errors: [], timestamp: '3' });
  assert.equal(store.get(ID2).status, 'rejected');
  assert.equal(notes.length, 1);
});

test('a status for a call we do not know is ignored', async () => {
  const { store } = setup();
  assert.equal(await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'RINGING', timestamp: '1' }), 'status_for_unknown_call');
  assert.equal(store.get(ID2), null);
});

test('an event that changes nothing says so', async () => {
  const { store } = setup();
  await store.handleWebhookEvent(incomingConnect());
  assert.equal(await store.handleWebhookEvent({ kind: 'status', id: ID, status: 'RINGING', timestamp: '2' }), 'no_change');
});

test('events out of order: a terminate first, then a late RINGING, leaves the call finished', async () => {
  const { store } = setup();
  store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' });
  await store.handleWebhookEvent({ kind: 'call', id: ID2, event: 'terminate', direction: 'BUSINESS_INITIATED', waId: NUMBER, status: 'completed', startTime: 1700000003000, endTime: 1700000063000, duration: 60, errors: [], timestamp: '4' });
  await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'RINGING', timestamp: '2' });
  assert.equal(store.get(ID2).status, 'ended');
});

// --- duplicates -------------------------------------------------------------------------------------------

test('seen/remember drop an exact repeat, and only after it was remembered', () => {
  const { store } = setup();
  assert.equal(store.seen('k1'), false);
  assert.equal(store.seen('k1'), false, 'not remembered yet: an event that crashed is handled again');
  store.remember('k1');
  assert.equal(store.seen('k1'), true);
  assert.equal(store.seen('k2'), false);
  store.remember('k1');
  assert.equal(store.seen('k1'), true, 'remembering twice is fine');
});

test('isNewEvent is true once per key', () => {
  const { store } = setup();
  assert.equal(store.isNewEvent('a'), true);
  assert.equal(store.isNewEvent('a'), false);
  assert.equal(store.isNewEvent('b'), true);
});

test('old dedup keys are purged after seven days', () => {
  const { store, advance } = setup();
  store.remember('old');
  advance(8 * 24 * 60 * 60 * 1000);
  store.remember('new');
  store.purgeOldEvents();
  assert.equal(store.seen('old'), false);
  assert.equal(store.seen('new'), true);
});

// --- the limits' counters and the ring timeout ---------------------------------------------------------------

test('startedSince counts outgoing calls per agent and per customer, not incoming ones', async () => {
  const { store, advance, clock } = setup();
  const waKey = (await (async () => { store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' }); return store.get(ID2).wa_key; })());
  await store.handleWebhookEvent(incomingConnect()); // incoming, must not count
  advance(1000);
  assert.equal(store.startedSince({ agentUid: 'a@x.test', since: clock() - 3600000 }), 1);
  assert.equal(store.startedSince({ agentUid: 'someone@else.test', since: clock() - 3600000 }), 0);
  assert.equal(store.startedSince({ waKey, since: clock() - 86400000 }), 1);
  assert.equal(store.startedSince({ agentUid: 'a@x.test', since: clock() + 1 }), 0, 'older than the window');
});

test('activeForCustomer finds a live call by the customer key, and none once it ended', async () => {
  const { store } = setup();
  store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' });
  const key = store.get(ID2).wa_key;
  assert.equal(store.activeForCustomer(key).id, ID2);
  await store.handleWebhookEvent({ kind: 'status', id: ID2, status: 'REJECTED', timestamp: '1' });
  assert.equal(store.activeForCustomer(key), null);
});

test('a ringing incoming call is rejected after CALL_RING_SECONDS, an outgoing one is terminated', async () => {
  const { store, advance } = setup();
  await store.handleWebhookEvent(incomingConnect());
  store.startOutgoing({ callId: ID2, conversation: { accountId: 1, conversationId: 42 }, waId: NUMBER, agentUid: 'a@x.test' });

  advance(44 * 1000);
  assert.deepEqual(store.expired(), []);
  advance(2 * 1000);
  assert.deepEqual(store.expired().sort((a, b) => a.id.localeCompare(b.id)), [{ id: ID, action: 'reject' }, { id: ID2, action: 'terminate' }].sort((a, b) => a.id.localeCompare(b.id)));
});

test('sweep asks Meta once, marks the request, and does not ask again', async () => {
  const { store, advance } = setup();
  await store.handleWebhookEvent(incomingConnect());
  advance(50 * 1000);
  const asked = [];
  const client = {
    rejectCall: async ({ callId }) => { asked.push(['reject', callId]); return { ok: true }; },
    terminateCall: async ({ callId }) => { asked.push(['terminate', callId]); return { ok: true }; }
  };
  assert.equal((await store.sweep(client)).length, 1);
  assert.deepEqual(asked, [['reject', ID]]);
  assert.equal((await store.sweep(client)).length, 0);
  assert.equal(asked.length, 1);
});

test('a call Meta never ended is closed locally two minutes later; a connected one after four hours', async () => {
  const { store, advance, notes } = setup();
  await store.handleWebhookEvent(incomingConnect());
  advance(50 * 1000);
  await store.sweep({ rejectCall: async () => ({ ok: false, code: 'meta_error' }), terminateCall: async () => ({ ok: false }) });
  assert.equal(store.get(ID).status, 'ringing', 'Meta refused, so it is still ringing');
  advance(121 * 1000);
  assert.deepEqual((await store.sweep(null)).map((r) => r.action), ['expire']);
  assert.equal(store.get(ID).status, 'missed');
  assert.equal(notes.length, 1);

  await store.handleWebhookEvent(incomingConnect({ id: ID2 }));
  await store.applyAction(ID2, 'accept', 'a@x.test');
  advance(5 * 60 * 60 * 1000);
  assert.deepEqual((await store.sweep(null)).map((r) => r.action), ['expire']);
  assert.equal(store.get(ID2).status, 'ended');
});

test('a sweep that throws for one call does not stop the others, and never throws itself', async () => {
  const { store, advance, log } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(incomingConnect({ id: ID2 }));
  advance(50 * 1000);
  const client = { rejectCall: async ({ callId }) => { if (callId === ID) throw new Error('network'); return { ok: true }; }, terminateCall: async () => ({ ok: true }) };
  const done = await store.sweep(client);
  assert.deepEqual(done.map((d) => d.id), [ID2]);
  assert.ok(log.some((line) => /sweep failed/.test(line.msg)));
});

test('the stats count calls, events and notes', async () => {
  const { store } = setup();
  await store.handleWebhookEvent(incomingConnect());
  await store.handleWebhookEvent(terminate());
  const stats = store.stats();
  assert.equal(stats.calls, 1);
  assert.equal(stats.events, 2);
  assert.equal(stats.notes, 1);
  assert.equal(stats.active, 0);
});

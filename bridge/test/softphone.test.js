'use strict';

// Tests for bridge/panel/softphone.js: the browser side of WhatsApp calling. The microphone,
// RTCPeerConnection, the clock and the bridge are all fakes, so no sound and no network is
// involved. (Written to be run with the other bridge tests: `node --test bridge/test`.)

const { test } = require('node:test');
const assert = require('node:assert/strict');

const L = require('../panel/logic');
const S = require('../panel/softphone');

const CALL_ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';
const OFFER_SDP = 'v=0\r\no=- 1 1 IN IP4 203.0.113.9\r\ns=customer-offer\r\n';
const LOCAL_SDP = 'v=0\r\no=- 2 2 IN IP4 203.0.113.9\r\ns=browser-sdp\r\n';

// --- fakes ---------------------------------------------------------------------------------

function fakeTrack() {
  return { enabled: true, stopped: false, stop() { this.stopped = true; } };
}

function fakeMedia({ fail } = {}) {
  const calls = [];
  const tracks = [fakeTrack()];
  return {
    calls,
    tracks,
    mediaDevices: {
      async getUserMedia(constraints) {
        calls.push(constraints);
        if (fail) throw Object.assign(new Error('x'), { name: fail });
        return { getTracks: () => tracks, getAudioTracks: () => tracks };
      }
    }
  };
}

function makePcClass(log, { connectionState = 'connected' } = {}) {
  return class FakePc {
    constructor(config) {
      this.config = config;
      this.iceGatheringState = 'complete';
      this.connectionState = connectionState;
      this.localDescription = null;
      this.transceivers = [{ prefs: null, setCodecPreferences(list) { this.prefs = list; } }];
      this.closed = false;
      log.push(['new', config]);
      FakePc.last = this;
    }

    addTrack(track) { log.push(['addTrack', Boolean(track)]); }
    getTransceivers() { return this.transceivers; }
    async createOffer() { log.push(['createOffer']); return { type: 'offer', sdp: LOCAL_SDP }; }
    async createAnswer() { log.push(['createAnswer']); return { type: 'answer', sdp: LOCAL_SDP }; }
    async setLocalDescription(description) { log.push(['setLocal', description.type]); this.localDescription = description; }
    async setRemoteDescription(description) { log.push(['setRemote', description.type, description.sdp]); }
    close() { this.closed = true; }
  };
}

// request(operation, args) recorder; `answers` maps an operation to a value or a function.
function fakeRequest(log, answers = {}) {
  return async (operation, args) => {
    log.push([operation, args]);
    const answer = answers[operation];
    if (typeof answer === 'function') return answer(args);
    if (answer && answer.throws) throw answer.throws;
    if (answer !== undefined) return answer;
    if (operation === 'callsConfig') return { enabled: true, iceServers: [{ urls: 'stun:stun.example.org:3478' }] };
    if (operation === 'callsStart') return { call_id: CALL_ID };
    return {};
  };
}

function build({ answers, mic = {}, pc = {} } = {}) {
  const log = [];
  const media = fakeMedia(mic);
  const Pc = makePcClass(log, pc);
  let clock = 1000000;
  const ticks = [];
  const controller = S.createController({
    request: fakeRequest(log, answers),
    RTCPeerConnection: Pc,
    mediaDevices: media.mediaDevices,
    getCapabilities: () => ({ codecs: [{ mimeType: 'audio/PCMU' }, { mimeType: 'audio/opus' }] }),
    createAudio: () => ({ srcObject: null, play() { return Promise.resolve(); } }),
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    setInterval: (fn) => { ticks.push(fn); return ticks.length; },
    clearInterval: () => {},
    now: () => clock
  });
  return { controller, log, media, Pc, ticks, advance: (ms) => { clock += ms; } };
}

const ops = (log) => log.map((entry) => entry[0]);

const callItem = (extra = {}, call = {}) => ({
  call: { id: CALL_ID, direction: 'outgoing', status: 'ringing', conversation_id: 42, account_id: 1, ...call },
  ...extra
});

// --- start ----------------------------------------------------------------------------------

test('start: microphone, Opus first, offer sent with the ICE servers from the bridge', async () => {
  const { controller, log, media, Pc } = build();
  const done = await controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(done, true);

  assert.equal(media.calls.length, 1);
  assert.equal(media.calls[0].video, false);
  assert.deepEqual(Pc.last.config.iceServers, [{ urls: 'stun:stun.example.org:3478' }]);
  assert.deepEqual(Pc.last.transceivers[0].prefs.map((c) => c.mimeType), ['audio/opus', 'audio/PCMU']);

  const order = ops(log);
  assert.ok(order.indexOf('callsConfig') < order.indexOf('createOffer'));
  assert.ok(order.indexOf('createOffer') < order.indexOf('callsStart'));
  const start = log.find((entry) => entry[0] === 'callsStart')[1];
  assert.equal(start.sdp, LOCAL_SDP);
  assert.equal(controller.getState().phase, 'dialing');
  assert.equal(controller.getState().callId, CALL_ID);
});

test('start: with no ICE servers from the bridge the public STUN is used', async () => {
  const { controller, Pc } = build({ answers: { callsConfig: { enabled: true } } });
  await controller.start({ accountId: 1, conversationId: 42 });
  assert.deepEqual(Pc.last.config.iceServers, [{ urls: 'stun:stun.l.google.com:19302' }]);
});

test('ringing, then connected with a timer, then the agent hangs up', async () => {
  const { controller, log, ticks, advance, Pc } = build();
  await controller.start({ accountId: 1, conversationId: 42 });

  controller.handleEvent({ event: 'call', data: callItem({}, { status: 'ringing' }) });
  assert.equal(controller.getState().phase, 'ringing');

  controller.handleEvent({ event: 'call', data: callItem({ answer: 'v=0\r\ns=meta-answer\r\n' }, { status: 'connected' }) });
  assert.equal(controller.getState().phase, 'connected');
  assert.ok(ticks.length >= 1);
  advance(65000);
  ticks[ticks.length - 1]();
  assert.equal(controller.getState().seconds, 65);
  assert.equal(L.formatTimer(controller.getState().seconds), '1:05');

  assert.equal(controller.toggleMute(), true);
  assert.equal(controller.getState().muted, true);
  assert.equal(controller.toggleMute(), false);

  assert.equal(await controller.hangup(), true);
  assert.ok(ops(log).includes('callsTerminate'));
  assert.equal(controller.getState().phase, 'ended');
  assert.equal(Pc.last.closed, true);
});

test('mute turns the microphone track off and on', async () => {
  const { controller, media } = build();
  await controller.start({ accountId: 1, conversationId: 42 });
  controller.toggleMute();
  assert.equal(media.tracks[0].enabled, false);
  controller.toggleMute();
  assert.equal(media.tracks[0].enabled, true);
});

test('the customer rejects or does not answer: the call ends with that reason', async () => {
  const one = build();
  await one.controller.start({ accountId: 1, conversationId: 42 });
  one.controller.handleEvent({ event: 'call', data: callItem({}, { status: 'rejected' }) });
  assert.equal(one.controller.getState().phase, 'ended');
  assert.equal(one.controller.getState().endedBy, 'rejected');

  const two = build();
  await two.controller.start({ accountId: 1, conversationId: 42 });
  two.controller.handleEvent({ event: 'call', data: callItem({}, { status: 'missed' }) });
  assert.equal(two.controller.getState().endedBy, 'missed');
});

test('events that arrive before the start request is answered are not lost', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { controller } = build({ answers: { callsStart: async () => { await gate; return { call_id: CALL_ID }; } } });
  const started = controller.start({ accountId: 1, conversationId: 42 });
  await new Promise((resolve) => setImmediate(resolve));
  controller.handleEvent({ event: 'call', data: callItem({}, { status: 'ringing' }) });
  release();
  await started;
  assert.equal(controller.getState().phase, 'ringing');
});

// --- errors, in Bengali ----------------------------------------------------------------------

test('no microphone permission: a clear message and no call is placed', async () => {
  const { controller, log } = build({ mic: { fail: 'NotAllowedError' } });
  assert.equal(await controller.start({ accountId: 1, conversationId: 42 }), false);
  const state = controller.getState();
  assert.equal(state.phase, 'error');
  assert.equal(state.error.code, 'mic_denied');
  assert.match(state.error.message, /মাইক্রোফোন/);
  assert.equal(ops(log).includes('callsStart'), false);
});

test('no microphone at all, and a microphone in use', async () => {
  const missing = build({ mic: { fail: 'NotFoundError' } });
  await missing.controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(missing.controller.getState().error.code, 'mic_missing');

  const busy = build({ mic: { fail: 'NotReadableError' } });
  await busy.controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(busy.controller.getState().error.code, 'mic_busy');
});

test('calling disabled by the bridge: the message says so and the microphone is never asked', async () => {
  const { controller, media } = build({ answers: { callsConfig: { enabled: false } } });
  await controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(controller.getState().error.code, 'calling_disabled');
  assert.match(controller.getState().error.message, /বন্ধ/);
  assert.equal(media.calls.length, 0);
});

test('the bridge refuses because the customer gave no call permission', async () => {
  const { controller } = build({ answers: { callsStart: { throws: { status: 403, body: { error: 'no_call_permission' } } } } });
  await controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(controller.getState().error.code, 'no_call_permission');
  assert.match(controller.getState().error.message, /অনুমতি/);
});

test('an insecure page or a browser without WebRTC gets its own message', async () => {
  const insecure = S.createController({
    request: fakeRequest([]), RTCPeerConnection: makePcClass([]), mediaDevices: fakeMedia().mediaDevices, secure: false
  });
  await insecure.start({ accountId: 1, conversationId: 42 });
  assert.equal(insecure.getState().error.code, 'mic_insecure');

  const old = S.createController({ request: fakeRequest([]), RTCPeerConnection: null, mediaDevices: null });
  await old.start({ accountId: 1, conversationId: 42 });
  assert.equal(old.getState().error.code, 'mic_unsupported');
});

test('every error text is Bengali and non-empty', () => {
  for (const [code, text] of Object.entries(S.TEXT.errors)) {
    assert.ok(text.length > 5, code);
    assert.match(text, /[ঀ-৿]/, `${code} has no Bengali`);
  }
});

test('a second start while a call is on does nothing', async () => {
  const { controller, log } = build();
  await controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(await controller.start({ accountId: 1, conversationId: 43 }), false);
  assert.equal(ops(log).filter((name) => name === 'callsStart').length, 1);
});

// --- incoming ---------------------------------------------------------------------------------

test('an incoming call: pre_accept first, then the WebRTC connection, then accept with the same answer', async () => {
  const { controller, log, Pc } = build();
  controller.handleEvent({
    event: 'hello',
    data: { enabled: true, calls: [callItem({ offer: OFFER_SDP }, { direction: 'incoming', status: 'ringing' })] }
  });
  assert.equal(controller.getState().phase, 'incoming');
  assert.equal(controller.getState().callId, CALL_ID);

  assert.equal(await controller.acceptIncoming(), true);
  const order = ops(log);
  assert.ok(order.indexOf('setRemote') < order.indexOf('createAnswer'));
  assert.ok(order.indexOf('createAnswer') < order.indexOf('callsPreAccept'));
  assert.ok(order.indexOf('callsPreAccept') < order.indexOf('callsAccept'));

  const pre = log.find((entry) => entry[0] === 'callsPreAccept')[1];
  const accept = log.find((entry) => entry[0] === 'callsAccept')[1];
  assert.equal(pre.sdp, LOCAL_SDP);
  assert.equal(accept.sdp, pre.sdp); // Meta needs the identical answer
  assert.equal(log.find((entry) => entry[0] === 'setRemote')[2], OFFER_SDP);
  assert.equal(controller.getState().phase, 'connected');
  assert.equal(Pc.last.closed, false);
});

test('reject sends reject and ends with "rejected"', async () => {
  const { controller, log } = build();
  controller.handleEvent({ event: 'call', data: callItem({ offer: OFFER_SDP }, { direction: 'incoming', status: 'ringing' }) });
  assert.equal(await controller.rejectIncoming(), true);
  assert.ok(ops(log).includes('callsReject'));
  assert.equal(controller.getState().endedBy, 'rejected');
});

test('if the microphone is refused while accepting, the customer is not left ringing', async () => {
  const { controller, log } = build({ mic: { fail: 'NotAllowedError' } });
  controller.handleEvent({ event: 'call', data: callItem({ offer: OFFER_SDP }, { direction: 'incoming', status: 'ringing' }) });
  assert.equal(await controller.acceptIncoming(), false);
  assert.equal(controller.getState().error.code, 'mic_denied');
  assert.ok(ops(log).includes('callsReject'));
  assert.equal(ops(log).includes('callsAccept'), false);
});

test('an incoming call is ignored while another call is on, and a call without an offer is ignored', async () => {
  const { controller } = build();
  await controller.start({ accountId: 1, conversationId: 42 });
  const other = 'wacid.OTHERCALLID123456';
  controller.handleEvent({ event: 'call', data: callItem({ offer: OFFER_SDP }, { id: other, direction: 'incoming', status: 'ringing' }) });
  assert.equal(controller.getState().callId, CALL_ID);

  const idle = build();
  idle.controller.handleEvent({ event: 'call', data: callItem({}, { direction: 'incoming', status: 'ringing' }) });
  assert.equal(idle.controller.getState().phase, 'idle');
});

test('the customer hangs up while it is still ringing here: the popup ends as missed', () => {
  const { controller } = build();
  controller.handleEvent({ event: 'call', data: callItem({ offer: OFFER_SDP }, { direction: 'incoming', status: 'ringing' }) });
  controller.handleEvent({ event: 'call', data: callItem({}, { direction: 'incoming', status: 'missed' }) });
  assert.equal(controller.getState().phase, 'ended');
  assert.equal(controller.getState().endedBy, 'missed');
});

test('reset returns to idle only when no call is on', async () => {
  const { controller } = build();
  await controller.start({ accountId: 1, conversationId: 42 });
  controller.reset();
  assert.equal(controller.getState().phase, 'dialing');
  await controller.hangup();
  controller.reset();
  assert.equal(controller.getState().phase, 'idle');
});

test('subscribers hear every change, and a broken one does not break the call', async () => {
  const { controller } = build();
  const seen = [];
  controller.subscribe(() => { throw new Error('bad screen'); });
  controller.subscribe((state) => seen.push(state.phase));
  await controller.start({ accountId: 1, conversationId: 42 });
  assert.equal(seen[0], 'starting');
  assert.equal(seen[seen.length - 1], 'dialing');
});

// --- the event stream ---------------------------------------------------------------------------

function streamResponse(chunks) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => (index < chunks.length ? { value: encoder.encode(chunks[index++]), done: false } : { value: undefined, done: true })
      })
    }
  };
}

test('the stream parses frames that are split across chunks and keeps going after one bad frame', async () => {
  const frames = [];
  let calls = 0;
  const stream = S.createEventStream({
    fetchImpl: async () => {
      calls += 1;
      if (calls > 1) return { ok: false, status: 403 };
      return streamResponse([
        'event: hello\ndata: {"enabled":true,"cal',
        'ls":[]}\n\n: ping\n\nevent: call\ndata: not-json\n\nevent: call\ndata: {"call":{"id":"x"}}\n\n'
      ]);
    },
    path: '/panel/api/whatsapp/calls/stream?account_id=1',
    headers: () => ({ uid: 'agent@example.com' }),
    onFrame: (frame) => frames.push(frame),
    setTimeout: (fn) => { fn(); return 1; }
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  stream.stop();
  assert.deepEqual(frames.map((frame) => frame.event), ['hello', 'call']);
  assert.deepEqual(frames[0].data, { enabled: true, calls: [] });
});

test('a 403 (calling off) or 404 (older bridge) ends the stream for good, with no retry', async () => {
  for (const status of [403, 404]) {
    let calls = 0;
    const statuses = [];
    S.createEventStream({
      fetchImpl: async () => { calls += 1; return { ok: false, status }; },
      path: '/x', headers: () => ({}), onFrame: () => {}, onStatus: (s) => statuses.push(s.status),
      setTimeout: (fn) => { fn(); return 1; }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, `status ${status}`);
    assert.deepEqual(statuses, [status]);
  }
});

test('the stream sends the agent session headers and nothing in the URL', async () => {
  let seen = null;
  const stream = S.createEventStream({
    fetchImpl: async (path, options) => { seen = { path, options }; return { ok: false, status: 404 }; },
    path: '/panel/api/whatsapp/calls/stream?account_id=1',
    headers: () => ({ 'access-token': 'tok', client: 'c', uid: 'u' }),
    onFrame: () => {}
  });
  await new Promise((resolve) => setImmediate(resolve));
  stream.stop();
  assert.equal(seen.options.headers['access-token'], 'tok');
  assert.equal(seen.options.credentials, 'same-origin');
  assert.doesNotMatch(seen.path, /tok|access/);
});

// --- connectPanel ---------------------------------------------------------------------------------

test('the panel shares the call widget\'s controller when the top page has one', () => {
  const shared = { id: 'shared-controller' };
  const root = { parent: { ArifulCallWidget: { controller: shared } } };
  root.parent.parent = root.parent;
  // connectPanel reads its own `root`; here it is the Node global, so give it a parent.
  global.parent = root.parent;
  try {
    const answer = S.connectPanel({ accountId: 1, conversationId: 42 });
    assert.equal(answer.controller, shared);
    assert.equal(answer.shared, true);
  } finally {
    delete global.parent;
  }
});

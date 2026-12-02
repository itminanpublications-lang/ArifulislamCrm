'use strict';

// Tests for bridge/panel/call-widget.js, the always-on incoming-call widget, with a fake page,
// a fake controller, fake Web Locks / BroadcastChannel and a fake AudioContext. Nothing is
// played and nothing leaves this machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const W = require('../panel/call-widget');

const CALL_ID = 'wacid.ABGGFjFVU2AfAgo6V-Hc5eCgK5Gh';

// --- a tiny fake page ---------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.hidden = false;
    this.className = '';
    this.type = '';
    this.parentNode = null;
    this._text = '';
  }

  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; }
  set innerHTML(_value) { throw new Error('innerHTML must never be used'); }
  async click() { for (const fn of this.listeners.click || []) await fn({}); }

  find(predicate, found = []) {
    if (predicate(this)) found.push(this);
    for (const child of this.children) child.find(predicate, found);
    return found;
  }
}

const fakeDocument = () => ({ createElement: (tag) => new FakeElement(tag), body: new FakeElement('body') });
const byClass = (root, name) => root.find((el) => el.className.split(/\s+/).includes(name))[0];

function fakeController(initial = {}) {
  let state = {
    phase: 'idle', direction: null, accountId: 1, conversationId: 42, callId: null, offer: null,
    muted: false, seconds: 0, endedBy: null, error: null, ...initial
  };
  const listeners = new Set();
  const log = [];
  return {
    log,
    getState: () => state,
    set(patch) { state = { ...state, ...patch }; for (const fn of listeners) fn(state); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    acceptIncoming: async () => { log.push('accept'); return true; },
    rejectIncoming: async () => { log.push('reject'); return true; },
    hangup: async () => { log.push('hangup'); return true; },
    toggleMute: () => { log.push('mute'); },
    reset() { log.push('reset'); state = { ...state, phase: 'idle' }; for (const fn of listeners) fn(state); }
  };
}

function fakeRingtone() {
  const log = [];
  return { log, start() { log.push('start'); }, stop() { log.push('stop'); }, isRinging: () => false };
}

function fakeCoordinator({ win = true } = {}) {
  const listeners = new Set();
  return {
    released: [],
    claim: async () => win,
    release(id) { this.released.push(id); },
    onClaimedElsewhere(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    fire(id) { for (const fn of listeners) fn(id); }
  };
}

function makeWidget({ controller = fakeController(), coordinator = fakeCoordinator(), ringtone = fakeRingtone(), name = 'রহিম' } = {}) {
  const doc = fakeDocument();
  const requests = [];
  const timers = [];
  const widget = W.createWidget({
    document: doc,
    controller,
    request: async (operation, args) => { requests.push([operation, args]); return { meta: { sender: { name } } }; },
    coordinator,
    ringtone,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {}
  });
  return { widget, controller, coordinator, ringtone, requests, timers, root: widget.element };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// --- the popup ---------------------------------------------------------------------------------------

test('nothing is shown until a call arrives', () => {
  const { root } = makeWidget();
  assert.equal(byClass(root, 'ariful-cw-incoming').hidden, true);
  assert.equal(byClass(root, 'ariful-cw-bar').hidden, true);
});

test('an incoming call shows the popup with the caller\'s name, and rings', async () => {
  const { root, controller, ringtone, requests } = makeWidget();
  controller.set({ phase: 'incoming', direction: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  await tick();

  assert.equal(byClass(root, 'ariful-cw-incoming').hidden, false);
  assert.equal(byClass(root, 'ariful-cw-bar').hidden, true);
  assert.equal(ringtone.log.at(-1), 'start');
  assert.deepEqual(requests[0], ['conversationShow', { accountId: 1, conversationId: 42 }]);
  assert.equal(byClass(root, 'ariful-cw-incoming').find((el) => el.className === 'ariful-cw-name')[0].textContent, 'রহিম');
  assert.match(byClass(root, 'ariful-cw-accept').textContent, /ধরুন/);
  assert.match(byClass(root, 'ariful-cw-reject').textContent, /রিজেক্ট/);
});

test('a caller name with markup is shown as text, never as HTML', async () => {
  const { root, controller } = makeWidget({ name: '<img src=x onerror=alert(1)>' });
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  await tick();
  const nameElement = byClass(root, 'ariful-cw-incoming').find((el) => el.className === 'ariful-cw-name')[0];
  assert.equal(nameElement.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(nameElement.children.length, 0);
});

test('while the name is unknown the popup says "unknown customer"', () => {
  const doc = fakeDocument();
  const controller = fakeController();
  const widget = W.createWidget({
    document: doc, controller, request: async () => { throw { status: 500 }; },
    coordinator: fakeCoordinator(), ringtone: fakeRingtone(), setTimeout: () => 1, clearTimeout: () => {}
  });
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  const nameElement = byClass(widget.element, 'ariful-cw-incoming').find((el) => el.className === 'ariful-cw-name')[0];
  assert.equal(nameElement.textContent, W.TEXT.unknownCaller);
});

test('Accept: this tab wins the claim, the ringtone stops, and the softphone answers', async () => {
  const { root, controller, ringtone } = makeWidget();
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  await byClass(root, 'ariful-cw-accept').click();
  assert.deepEqual(controller.log, ['accept']);
  assert.equal(ringtone.log.at(-1), 'stop');
});

test('Reject sends reject through the controller', async () => {
  const { root, controller } = makeWidget();
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  await byClass(root, 'ariful-cw-reject').click();
  assert.deepEqual(controller.log, ['reject']);
});

test('only one tab answers: a tab that loses the claim does not accept and says so', async () => {
  const { root, controller } = makeWidget({ coordinator: fakeCoordinator({ win: false }) });
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  await byClass(root, 'ariful-cw-accept').click();
  assert.deepEqual(controller.log, []);
  const note = byClass(root, 'ariful-cw-incoming').find((el) => el.className === 'ariful-cw-note')[0];
  assert.equal(note.textContent, W.TEXT.takenElsewhere);
});

test('when another tab took the call, this tab drops the popup and stops ringing', async () => {
  const { root, controller, coordinator, ringtone } = makeWidget();
  controller.set({ phase: 'incoming', callId: CALL_ID, offer: 'v=0...' });
  assert.equal(byClass(root, 'ariful-cw-incoming').hidden, false);
  coordinator.fire(CALL_ID);
  assert.equal(byClass(root, 'ariful-cw-incoming').hidden, true);
  assert.equal(ringtone.log.at(-1), 'stop');
});

// --- the bar ----------------------------------------------------------------------------------------------

test('a call in progress shows the status, a timer, mute and hang up', () => {
  const { root, controller } = makeWidget();
  controller.set({ phase: 'connected', callId: CALL_ID, seconds: 75 });
  const bar = byClass(root, 'ariful-cw-bar');
  assert.equal(bar.hidden, false);
  assert.equal(byClass(bar, 'ariful-cw-timer').textContent, '1:15');
  const buttons = bar.find((el) => el.tagName === 'BUTTON');
  const hidden = Object.fromEntries(buttons.map((b) => [b.textContent, b.hidden]));
  assert.equal(hidden['মিউট'], false);
  assert.equal(hidden['কল শেষ করুন'], false);
  assert.equal(hidden['ঠিক আছে'], true);
});

test('mute and hang up reach the controller; the mute label flips', async () => {
  const { root, controller } = makeWidget();
  controller.set({ phase: 'connected', callId: CALL_ID, seconds: 1 });
  const bar = byClass(root, 'ariful-cw-bar');
  const [mute, hangup] = bar.find((el) => el.tagName === 'BUTTON');
  await mute.click();
  await hangup.click();
  assert.deepEqual(controller.log, ['mute', 'hangup']);
  controller.set({ muted: true });
  assert.equal(mute.textContent, W.TEXT.unmute);
});

test('an error is shown in Bengali with an OK button, and the call id is released', () => {
  const { root, controller, coordinator } = makeWidget();
  controller.set({ phase: 'error', callId: CALL_ID, error: { code: 'mic_denied', message: 'মাইক্রোফোনের অনুমতি দেওয়া হয়নি।' } });
  const bar = byClass(root, 'ariful-cw-bar');
  assert.equal(bar.hidden, false);
  assert.match(byClass(bar, 'ariful-cw-error').textContent, /মাইক্রোফোন/);
  assert.deepEqual(coordinator.released, [CALL_ID]);
});

test('an ended call is shown for a few seconds, then the widget goes quiet again', () => {
  const { root, controller, timers } = makeWidget();
  controller.set({ phase: 'ended', callId: CALL_ID, endedBy: 'ended', seconds: 20 });
  assert.equal(byClass(root, 'ariful-cw-bar').hidden, false);
  assert.equal(timers.at(-1).ms, 6000);
  timers.at(-1).fn();
  assert.deepEqual(controller.log, ['reset']);
  assert.equal(byClass(root, 'ariful-cw-bar').hidden, true);
});

test('destroy removes the widget from the page', () => {
  const { widget, root } = makeWidget();
  const doc = fakeDocument();
  doc.body.appendChild(root);
  widget.destroy();
  assert.equal(doc.body.children.length, 0);
});

// --- one tab answers ------------------------------------------------------------------------------------------

test('Web Locks: the first tab gets the lock, the second does not, and release frees it', async () => {
  const held = new Set();
  const locks = {
    request(name, options, callback) {
      if (held.has(name) && options.ifAvailable) return Promise.resolve(callback(null));
      held.add(name);
      const result = callback({ name });
      return Promise.resolve(result).then(() => held.delete(name));
    }
  };
  const a = W.createTabCoordinator({ locks, tabId: 'a' });
  const b = W.createTabCoordinator({ locks, tabId: 'b' });
  assert.equal(await a.claim(CALL_ID), true);
  assert.equal(await b.claim(CALL_ID), false);
  a.release(CALL_ID);
  await tick();
  assert.equal(await b.claim(CALL_ID), true);
});

test('without Web Locks the tabs vote over a BroadcastChannel: the smallest tab id wins', async () => {
  const channels = [];
  class FakeChannel {
    constructor() { channels.push(this); this.onmessage = null; }
    postMessage(data) {
      for (const other of channels) if (other !== this && other.onmessage) other.onmessage({ data });
    }
  }
  const a = W.createTabCoordinator({ BroadcastChannelCtor: FakeChannel, tabId: 'a', setTimeout: (fn) => { fn(); return 1; } });
  const b = W.createTabCoordinator({ BroadcastChannelCtor: FakeChannel, tabId: 'b', setTimeout: (fn) => { fn(); return 1; } });
  const [first, second] = await Promise.all([a.claim(CALL_ID), b.claim(CALL_ID)]);
  assert.equal(first, true);
  assert.equal(second, false);
});

test('a tab hears when another tab claimed the call', async () => {
  const channels = [];
  class FakeChannel {
    constructor() { channels.push(this); this.onmessage = null; }
    postMessage(data) {
      for (const other of channels) if (other !== this && other.onmessage) other.onmessage({ data });
    }
  }
  const a = W.createTabCoordinator({ BroadcastChannelCtor: FakeChannel, tabId: 'a', setTimeout: (fn) => { fn(); return 1; } });
  const b = W.createTabCoordinator({ BroadcastChannelCtor: FakeChannel, tabId: 'b', setTimeout: (fn) => { fn(); return 1; } });
  const heard = [];
  b.onClaimedElsewhere((id) => heard.push(id));
  await a.claim(CALL_ID);
  assert.deepEqual(heard, [CALL_ID]);
});

// --- the ringtone ---------------------------------------------------------------------------------------------------

test('the ringtone is made with WebAudio (two tones), repeats, and stops cleanly', () => {
  const made = { oscillators: [], closed: false, ticks: [], cleared: [] };
  class FakeAudioContext {
    constructor() { this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createOscillator() {
      const node = { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} };
      made.oscillators.push(node);
      return node;
    }
    createGain() {
      return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} };
    }
    close() { made.closed = true; }
  }
  const ringtone = W.createRingtone({
    AudioContextCtor: FakeAudioContext,
    setInterval: (fn, ms) => { made.ticks.push(ms); return 7; },
    clearInterval: (id) => made.cleared.push(id)
  });
  assert.equal(ringtone.start(), true);
  assert.equal(ringtone.isRinging(), true);
  assert.deepEqual(made.oscillators.map((o) => o.frequency.value), [440, 480]);
  assert.deepEqual(made.ticks, [3000]);
  assert.equal(ringtone.start(), false); // already ringing
  ringtone.stop();
  assert.equal(ringtone.isRinging(), false);
  assert.equal(made.closed, true);
  assert.deepEqual(made.cleared, [7]);
});

test('a browser with no WebAudio just stays quiet', () => {
  const ringtone = W.createRingtone({ AudioContextCtor: null });
  assert.equal(ringtone.start(), false);
  ringtone.stop();
});

// --- boot: hidden entirely when calling is off ------------------------------------------------------------------------

function fakeWindow({ config, pathname = '/app/accounts/1/dashboard', cookie }) {
  const SESSION = { 'access-token': 'tok', client: 'c', expiry: '1', uid: 'u@example.com', 'token-type': 'Bearer' };
  const win = {
    document: {
      cookie: cookie === undefined ? `cw_d_session_info=${encodeURIComponent(JSON.stringify(SESSION))}` : cookie,
      body: new FakeElement('body'),
      createElement: (tag) => new FakeElement(tag)
    },
    location: { pathname },
    navigator: {},
    intervals: [],
    cleared: [],
    fetches: [],
    setInterval(fn, ms) { this.intervals.push({ fn, ms }); return this.intervals.length; },
    clearInterval(id) { this.cleared.push(id); },
    fetch: async (path) => {
      win.fetches.push(path);
      if (/\/calls\/config/.test(path)) {
        return { ok: config.status === 200, status: config.status, text: async () => JSON.stringify(config.body) };
      }
      return { ok: false, status: 404, text: async () => '' };
    }
  };
  return win;
}

test('calling off (enabled: false): no popup, no stream, no element, and it stops asking', async () => {
  const win = fakeWindow({ config: { status: 200, body: { enabled: false, calling: false } } });
  W.boot(win);
  await tick();
  await tick();
  assert.equal(win.document.body.children.length, 0);
  assert.equal(win.ArifulCallWidget, undefined);
  assert.equal(win.fetches.filter((p) => /\/calls\/stream/.test(p)).length, 0);
  assert.ok(win.cleared.length >= 1, 'the poll timer must be cleared');
});

test('403 (calling off) and 404 (older bridge) both leave the page untouched', async () => {
  for (const status of [403, 404]) {
    const win = fakeWindow({ config: { status, body: { error: 'calling_disabled' } } });
    W.boot(win);
    await tick();
    await tick();
    assert.equal(win.document.body.children.length, 0, `status ${status}`);
    assert.equal(win.ArifulCallWidget, undefined);
  }
});

test('not logged in yet, or not on an account page: nothing is requested', async () => {
  const noSession = fakeWindow({ config: { status: 200, body: { enabled: true } }, cookie: '' });
  W.boot(noSession);
  await tick();
  assert.equal(noSession.fetches.length, 0);

  const noAccount = fakeWindow({ config: { status: 200, body: { enabled: true } }, pathname: '/app/login' });
  W.boot(noAccount);
  await tick();
  assert.equal(noAccount.fetches.length, 0);
});

test('calling on: the widget is added, one account-wide stream is opened, and it is shared with the panel', async () => {
  const win = fakeWindow({ config: { status: 200, body: { enabled: true } } });
  win.fetch = async (path, options) => {
    win.fetches.push(path);
    if (/\/calls\/config/.test(path)) return { ok: true, status: 200, text: async () => JSON.stringify({ enabled: true }) };
    return { ok: false, status: 403, text: async () => '', options };
  };
  W.boot(win);
  await tick();
  await tick();
  assert.equal(win.document.body.children.length, 1);
  assert.ok(win.ArifulCallWidget && win.ArifulCallWidget.controller);
  const streams = win.fetches.filter((p) => /\/calls\/stream\?account_id=1$/.test(p));
  assert.equal(streams.length, 1);
});

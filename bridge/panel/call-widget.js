// The always-on WhatsApp call widget. Loaded on EVERY dashboard page (see
// docs/dashboard-scripts-ui-tweaks.md), after logic.js and softphone.js.
//
//   * It asks the bridge whether calling is on. If it is not (or the bridge is older),
//     it does nothing at all: no stream, no popup, not a single element on the page.
//   * If it is on, it listens to the bridge's event stream for the agent's WhatsApp inboxes.
//     An incoming call shows a popup (who is calling, Accept / Reject) and rings through
//     WebAudio (a generated tone, no file). Accept runs the softphone: pre_accept -> WebRTC ->
//     accept. A small bar shows the call, its timer, mute and hang up.
//   * Only ONE browser tab answers a call: a Web Lock (or, without Web Locks, a
//     BroadcastChannel vote) decides, and the other tabs drop the popup.
//   * The Lead Panel shares this widget's controller (window.ArifulCallWidget), so a call
//     started from the panel runs here, in the top page, where the microphone permission works.
//
// Everything is built with createElement and textContent: nothing from Chatwoot or the
// bridge is ever put in as HTML. No file, no external script, nothing stored.

(function (root) {
  'use strict';

  const L = root.PanelLogic || (typeof require === 'function' ? require('./logic') : null);
  const S = root.ArifulSoftphone || (typeof require === 'function' ? require('./softphone') : null);

  const TEXT = {
    incoming: 'ইনকামিং WhatsApp কল',
    outgoing: 'WhatsApp কল',
    unknownCaller: 'অজানা ক্রেতা',
    accept: 'ধরুন',
    reject: 'রিজেক্ট',
    hangup: 'কল শেষ করুন',
    mute: 'মিউট',
    unmute: 'আনমিউট',
    ok: 'ঠিক আছে',
    takenElsewhere: 'কলটি অন্য ট্যাবে ধরা হয়েছে।'
  };

  const RESULT_SHOWN_MS = 6000;

  // --- one tab answers ------------------------------------------------------------------------------

  // claim(callId) resolves true in exactly one tab. With Web Locks the lock is held until
  // release(callId). Without them the tabs vote over a BroadcastChannel: the smallest tab id wins.
  function createTabCoordinator({
    locks = null, BroadcastChannelCtor = null, tabId = Math.random().toString(36).slice(2),
    setTimeout: setTimer = root.setTimeout, voteMs = 150
  } = {}) {
    const releasers = new Map();
    const claimedHere = new Set();
    const listeners = new Set();
    const rivals = new Map(); // call id -> tab ids that also want it
    let channel = null;

    if (BroadcastChannelCtor) {
      try {
        channel = new BroadcastChannelCtor('ariful-calls');
        channel.onmessage = (event) => {
          const message = event && event.data;
          if (!message || typeof message.callId !== 'string' || message.tabId === tabId) return;
          if (message.type === 'claimed') {
            for (const listener of listeners) listener(message.callId);
          } else if (message.type === 'claim') {
            const set = rivals.get(message.callId) || new Set();
            set.add(message.tabId);
            rivals.set(message.callId, set);
          }
        };
      } catch {
        channel = null;
      }
    }

    const post = (message) => {
      try { if (channel) channel.postMessage({ ...message, tabId }); } catch { /* channel closed */ }
    };

    async function claim(callId) {
      if (claimedHere.has(callId)) return true;

      let won;
      if (locks && typeof locks.request === 'function') {
        won = await new Promise((resolve) => {
          locks.request(`ariful-call-${callId}`, { ifAvailable: true }, (lock) => {
            if (!lock) {
              resolve(false);
              return undefined;
            }
            resolve(true);
            return new Promise((release) => releasers.set(callId, release)); // held until release()
          }).catch(() => resolve(false));
        });
      } else {
        post({ type: 'claim', callId });
        await new Promise((resolve) => setTimer(resolve, voteMs));
        const others = rivals.get(callId) || new Set();
        won = ![...others].some((other) => other < tabId);
      }

      if (won) {
        claimedHere.add(callId);
        post({ type: 'claimed', callId });
      }
      return won;
    }

    function release(callId) {
      claimedHere.delete(callId);
      rivals.delete(callId);
      const release = releasers.get(callId);
      if (release) {
        releasers.delete(callId);
        release();
      }
    }

    return {
      tabId,
      claim,
      release,
      // another tab took this call
      onClaimedElsewhere(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
  }

  // --- the ringtone ------------------------------------------------------------------------------------

  // Two soft tones, a second on and two off, made with WebAudio. A browser may keep an audio
  // context silent until the page has had a click; the popup is visible either way.
  function createRingtone({ AudioContextCtor, setInterval: setTick = root.setInterval, clearInterval: clearTick = root.clearInterval } = {}) {
    let context = null;
    let timer = null;

    function burst() {
      if (!context) return;
      try {
        const start = context.currentTime;
        for (const frequency of [440, 480]) {
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          oscillator.type = 'sine';
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0, start);
          gain.gain.linearRampToValueAtTime(0.12, start + 0.05);
          gain.gain.setValueAtTime(0.12, start + 0.9);
          gain.gain.linearRampToValueAtTime(0, start + 1);
          oscillator.connect(gain);
          gain.connect(context.destination);
          oscillator.start(start);
          oscillator.stop(start + 1);
        }
      } catch {
        // no sound is better than a broken page
      }
    }

    return {
      start() {
        if (timer !== null || !AudioContextCtor) return false;
        try {
          context = new AudioContextCtor();
          if (typeof context.resume === 'function') context.resume().catch(() => {});
        } catch {
          context = null;
          return false;
        }
        burst();
        timer = setTick(burst, 3000);
        return true;
      },
      stop() {
        if (timer !== null) clearTick(timer);
        timer = null;
        if (context) {
          try { context.close(); } catch { /* already closed */ }
        }
        context = null;
      },
      isRinging: () => timer !== null
    };
  }

  // --- the widget ------------------------------------------------------------------------------------------

  function createWidget({
    document: doc, controller, request, coordinator, ringtone,
    setTimeout: setTimer = root.setTimeout, clearTimeout: clearTimer = root.clearTimeout
  }) {
    const make = (tag, className, text) => {
      const element = doc.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const button = (className, text, onClick) => {
      const element = make('button', className, text);
      element.type = 'button';
      element.addEventListener('click', onClick);
      return element;
    };

    const container = make('div', 'ariful-cw');
    container.setAttribute('role', 'region');
    container.setAttribute('aria-label', 'WhatsApp call');

    // incoming popup
    const incoming = make('div', 'ariful-cw-card ariful-cw-incoming');
    incoming.hidden = true;
    incoming.setAttribute('role', 'alertdialog');
    const incomingTitle = make('p', 'ariful-cw-title', TEXT.incoming);
    const incomingName = make('p', 'ariful-cw-name', '');
    const incomingNote = make('p', 'ariful-cw-note', '');
    const incomingButtons = make('div', 'ariful-cw-row');
    const acceptButton = button('ariful-cw-btn ariful-cw-accept', TEXT.accept, () => onAccept());
    const rejectButton = button('ariful-cw-btn ariful-cw-reject', TEXT.reject, () => onReject());
    incomingButtons.appendChild(acceptButton);
    incomingButtons.appendChild(rejectButton);
    incoming.appendChild(incomingTitle);
    incoming.appendChild(incomingName);
    incoming.appendChild(incomingNote);
    incoming.appendChild(incomingButtons);

    // the bar of a call in progress
    const bar = make('div', 'ariful-cw-card ariful-cw-bar');
    bar.hidden = true;
    const barStatus = make('p', 'ariful-cw-title', '');
    const barName = make('p', 'ariful-cw-name', '');
    const barTimer = make('p', 'ariful-cw-timer', '');
    const barError = make('p', 'ariful-cw-error', '');
    const barButtons = make('div', 'ariful-cw-row');
    const muteButton = button('ariful-cw-btn', TEXT.mute, () => controller.toggleMute());
    const hangupButton = button('ariful-cw-btn ariful-cw-reject', TEXT.hangup, () => controller.hangup());
    const okButton = button('ariful-cw-btn', TEXT.ok, () => dismiss());
    barButtons.appendChild(muteButton);
    barButtons.appendChild(hangupButton);
    barButtons.appendChild(okButton);
    bar.appendChild(barStatus);
    bar.appendChild(barName);
    bar.appendChild(barTimer);
    bar.appendChild(barError);
    bar.appendChild(barButtons);

    container.appendChild(incoming);
    container.appendChild(bar);

    const names = new Map(); // conversation id -> name
    let hideTimer = null;
    let claimedElsewhere = null; // call id another tab took
    let lastCallId = null;

    async function nameOf(state) {
      const key = `${state.accountId}:${state.conversationId}`;
      if (names.has(key)) return names.get(key);
      let name = '';
      try {
        const body = await request('conversationShow', { accountId: state.accountId, conversationId: state.conversationId });
        const sender = body && body.meta && body.meta.sender;
        name = sender && typeof sender.name === 'string' ? sender.name : '';
      } catch {
        name = '';
      }
      names.set(key, name);
      return name;
    }

    function showName(state, target) {
      const key = `${state.accountId}:${state.conversationId}`;
      target.textContent = names.get(key) || TEXT.unknownCaller;
      if (names.has(key)) return;
      nameOf(state).then((name) => {
        const now = controller.getState();
        if (name && now.conversationId === state.conversationId) target.textContent = name;
      });
    }

    function dismiss() {
      if (hideTimer !== null) clearTimer(hideTimer);
      hideTimer = null;
      controller.reset();
    }

    async function onAccept() {
      const state = controller.getState();
      if (state.phase !== 'incoming') return;
      const won = await coordinator.claim(state.callId);
      if (!won) {
        incomingNote.textContent = TEXT.takenElsewhere;
        return;
      }
      ringtone.stop();
      await controller.acceptIncoming();
    }

    async function onReject() {
      const state = controller.getState();
      if (state.phase !== 'incoming') return;
      const won = await coordinator.claim(state.callId);
      if (!won) {
        incomingNote.textContent = TEXT.takenElsewhere;
        return;
      }
      ringtone.stop();
      await controller.rejectIncoming();
    }

    coordinator.onClaimedElsewhere((callId) => {
      claimedElsewhere = callId;
      render(controller.getState());
    });

    function render(state) {
      const phase = state.phase;
      const takenByAnotherTab = phase === 'incoming' && claimedElsewhere === state.callId;

      if (phase === 'incoming' && !takenByAnotherTab) {
        if (lastCallId !== state.callId) {
          lastCallId = state.callId;
          incomingNote.textContent = '';
          showName(state, incomingName);
        }
        incoming.hidden = false;
        bar.hidden = true;
        ringtone.start();
        return;
      }

      ringtone.stop();
      incoming.hidden = true;

      if (phase === 'idle' || takenByAnotherTab) {
        bar.hidden = true;
        return;
      }

      bar.hidden = false;
      const terminal = phase === 'ended' || phase === 'error';
      barStatus.textContent = phase === 'ended'
        ? (S.TEXT.ended[state.endedBy] || S.TEXT.phase.ended)
        : phase === 'error' ? '' : S.TEXT.phase[phase] || '';
      barTimer.textContent = phase === 'connected' || phase === 'ended' ? L.formatTimer(state.seconds) : '';
      barError.textContent = state.error ? state.error.message : '';
      muteButton.hidden = phase !== 'connected';
      muteButton.textContent = state.muted ? TEXT.unmute : TEXT.mute;
      hangupButton.hidden = terminal;
      okButton.hidden = !terminal;
      if (!terminal && (state.conversationId !== null)) showName(state, barName);
      if (terminal) {
        if (state.callId) coordinator.release(state.callId);
        if (hideTimer !== null) clearTimer(hideTimer);
        if (phase === 'ended') hideTimer = setTimer(dismiss, RESULT_SHOWN_MS);
      }
    }

    const unsubscribe = controller.subscribe(render);
    render(controller.getState());

    return {
      element: container,
      render,
      destroy() {
        unsubscribe();
        ringtone.stop();
        if (hideTimer !== null) clearTimer(hideTimer);
        if (container.parentNode) container.parentNode.removeChild(container);
      }
    };
  }

  // --- start-up in a real dashboard page ----------------------------------------------------------------------

  function boot(win) {
    const doc = win.document;
    if (!doc || !L || !S || win.ArifulCallWidget) return;

    const request = S.browserRequest(win);
    let started = false;
    let dead = false;
    let timer = null;

    async function check() {
      if (started || dead) return;
      const accountId = L.accountIdFromPath(win.location && win.location.pathname);
      if (!accountId || !L.readSession(doc.cookie)) return; // not logged in yet (a single-page app: look again later)

      let config;
      try {
        config = await request('callsConfig', { accountId });
      } catch (err) {
        // 403 = calling is off, 404 = an older bridge: nothing to do, ever. Anything else: try again later.
        if (err && (err.status === 403 || err.status === 404)) stop();
        return;
      }
      if (!config || config.enabled !== true) {
        stop();
        return;
      }
      started = true;
      if (timer !== null) win.clearInterval(timer);
      timer = null;
      launch(accountId);
    }

    function stop() {
      dead = true;
      if (timer !== null) win.clearInterval(timer);
      timer = null;
    }

    function launch(accountId) {
      const controller = S.createBrowserController(win);
      const coordinator = createTabCoordinator({
        locks: win.navigator && win.navigator.locks,
        BroadcastChannelCtor: win.BroadcastChannel
      });
      const ringtone = createRingtone({ AudioContextCtor: win.AudioContext || win.webkitAudioContext });
      const widget = createWidget({ document: doc, controller, request, coordinator, ringtone });
      (doc.body || doc.documentElement).appendChild(widget.element);

      S.createEventStream({
        fetchImpl: win.fetch.bind(win),
        path: L.buildRequest('callsStream', { accountId }).path,
        headers: () => S.streamHeaders(win),
        onFrame: (frame) => controller.handleEvent(frame)
      });
      win.ArifulCallWidget = { controller, widget };
    }

    check();
    timer = win.setInterval(check, 3000);
  }

  const api = { TEXT, createTabCoordinator, createRingtone, createWidget, boot };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ArifulCallWidgetModule = api;

  if (typeof window !== 'undefined' && root === window && root.document && !(typeof module !== 'undefined' && module.exports)) boot(root);
})(typeof window !== 'undefined' ? window : globalThis);

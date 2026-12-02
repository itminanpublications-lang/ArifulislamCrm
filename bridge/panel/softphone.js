// The WhatsApp softphone: browser WebRTC for the bridge's calling API
// (bridge/panel-calls.js). It is used by the Lead Panel (a "WhatsApp Call" button) and by
// the always-on call widget (call-widget.js), which is loaded on every dashboard page.
//
//   * createController(deps) is the whole call logic. Everything the browser provides
//     (fetch, RTCPeerConnection, getUserMedia, timers) is passed in, so it can be tested
//     with fakes. States: idle, starting, dialing, ringing, incoming, accepting, connected,
//     ended, error.
//   * createEventStream(...) reads the bridge's Server-Sent Events with fetch (an
//     EventSource cannot send the login headers) and reconnects by itself.
//   * connectPanel(...) is what the panel calls: it shares the call widget's controller when
//     the widget is on the page (the microphone permission works best in the top page, not in
//     a dashboard-app frame), and otherwise runs its own.
//
// The browser only ever names ids and SDPs. The phone number never reaches this file: the
// bridge takes it from Chatwoot. SDPs are never logged or shown. Nothing is stored.

(function (root) {
  'use strict';

  const L = root.PanelLogic || (typeof require === 'function' ? require('./logic') : null);

  // --- texts (simple Bengali) ---------------------------------------------------------------

  const TEXT = {
    phase: {
      idle: '',
      starting: 'কল শুরু হচ্ছে…',
      dialing: 'ডায়াল হচ্ছে…',
      ringing: 'রিং হচ্ছে…',
      incoming: 'ইনকামিং কল',
      accepting: 'কল ধরা হচ্ছে…',
      connected: 'কল চলছে',
      ended: 'কল শেষ',
      error: ''
    },
    ended: {
      ended: 'কল শেষ হয়েছে',
      rejected: 'কল রিজেক্ট হয়েছে',
      missed: 'কেউ ধরেনি',
      failed: 'কল ব্যর্থ হয়েছে'
    },
    errors: {
      mic_denied: 'মাইক্রোফোনের অনুমতি দেওয়া হয়নি। ব্রাউজারের ঠিকানার পাশের তালা চিহ্নে চেপে মাইক্রোফোন "Allow" করুন, তারপর আবার চেষ্টা করুন।',
      mic_missing: 'কোনো মাইক্রোফোন পাওয়া যায়নি। হেডসেট বা মাইক্রোফোন লাগিয়ে আবার চেষ্টা করুন।',
      mic_busy: 'মাইক্রোফোনটি অন্য কোনো অ্যাপ ব্যবহার করছে। সেটি বন্ধ করে আবার চেষ্টা করুন।',
      mic_unsupported: 'এই ব্রাউজারে কল করা যায় না। Chrome বা Edge ব্যবহার করুন।',
      mic_insecure: 'নিরাপদ (https) পেজ ছাড়া মাইক্রোফোন চলে না।',
      media_failed: 'কলের অডিও সংযোগ হয়নি। ইন্টারনেট দেখে আবার চেষ্টা করুন।',
      calling_disabled: 'WhatsApp কলিং এখন বন্ধ আছে।',
      no_call_permission: 'ক্রেতা এখনো কল করার অনুমতি দেননি। আগে "কল-অনুমতি চান" চাপুন।',
      call_in_progress: 'এই ক্রেতার সাথে একটি কল আগে থেকেই চলছে।',
      customer_limit: 'এই ক্রেতাকে আজ আর কল করা যাবে না (দিনে ৫টা)।',
      rate_limited: 'আপনি অল্প সময়ে অনেক কল করেছেন। একটু পরে চেষ্টা করুন।',
      calling_limit: 'Meta-র কল সীমা পূর্ণ। একটু পরে চেষ্টা করুন।',
      meta_unavailable: 'Meta থেকে অনুমতির অবস্থা আনা যায়নি। একটু পরে চেষ্টা করুন।',
      meta_auth: 'Meta-র access token ঠিক নেই। অ্যাডমিনকে জানান।',
      meta_error: 'Meta কলটি নেয়নি। একটু পরে আবার চেষ্টা করুন।',
      uncallable: 'এই নম্বরে কল করা যায় না (WhatsApp বা অ্যাপের ভার্সন সমর্থিত নয়)।',
      not_allowed_recipient: 'এই নম্বর অনুমোদিত তালিকায় নেই।',
      calling_not_enabled: 'এই নম্বরে Meta-তে calling চালু নেই।',
      no_phone: 'ক্রেতার ফোন নম্বর নেই বা ঠিক নয়।',
      not_whatsapp: 'এটা WhatsApp কনভারসেশন নয়।',
      wrong_inbox: 'এই ইনবক্স দিয়ে কল সেট করা নেই।',
      conversation_not_found: 'কনভারসেশন পাওয়া যায়নি।',
      call_not_found: 'কলটি আর নেই।',
      bad_state: 'কলটি এখন এই কাজের অবস্থায় নেই (হয়তো শেষ হয়ে গেছে)।',
      bad_sdp: 'অডিও সংযোগের তথ্য ঠিক নয়। পেজ রিলোড করে আবার চেষ্টা করুন।',
      too_many_streams: 'অনেকগুলো ট্যাবে কল-নোটিফিকেশন খোলা আছে। কয়েকটা বন্ধ করুন।',
      no_session: 'লগইনের মেয়াদ শেষ বা লগইন তথ্য নেই। Chatwoot পেজ রিলোড করে আবার লগইন করুন।',
      session_expired: 'লগইনের মেয়াদ শেষ বা লগইন তথ্য নেই। Chatwoot পেজ রিলোড করে আবার লগইন করুন।',
      session_rejected: 'লগইনের মেয়াদ শেষ বা এই কনভারসেশন দেখার অনুমতি নেই। Chatwoot পেজ রিলোড করুন।',
      forbidden: 'এই কাজের অনুমতি আপনার নেই।',
      chatwoot_unreachable: 'Chatwoot-এর সাথে যোগাযোগ করা যায়নি। একটু পরে আবার চেষ্টা করুন।',
      network: 'নেটওয়ার্ক সমস্যা। আবার চেষ্টা করুন।',
      server: 'সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
      internal_error: 'সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
      unknown: 'কিছু একটা ভুল হয়েছে। আবার চেষ্টা করুন।'
    }
  };

  function errorText(code) {
    return Object.prototype.hasOwnProperty.call(TEXT.errors, code) ? TEXT.errors[code] : TEXT.errors.unknown;
  }

  // Anything thrown while calling -> one of the codes above.
  function codeOf(err) {
    if (err && typeof err.code === 'string' && Object.prototype.hasOwnProperty.call(TEXT.errors, err.code)) return err.code;
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'mic_denied';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'mic_missing';
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'mic_busy';
    if (err && err.status !== undefined && L) return L.describeCallError(err.status, err.body);
    return 'media_failed';
  }

  const TERMINAL = new Set(['ended', 'rejected', 'missed', 'failed']);
  const BUSY = new Set(['starting', 'dialing', 'ringing', 'incoming', 'accepting', 'connected']);
  const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }];

  // --- the controller ---------------------------------------------------------------------------

  function createController(deps) {
    const {
      request, // async (operation, args) => body; throws { status, body } on an HTTP error
      RTCPeerConnection: PeerConnection,
      mediaDevices,
      getCapabilities = null, // (kind) => { codecs: [...] }, to put Opus first
      createAudio = null, // () => element-like { srcObject, play() }
      setTimeout: setTimer = root.setTimeout,
      clearTimeout: clearTimer = root.clearTimeout,
      setInterval: setTick = root.setInterval,
      clearInterval: clearTick = root.clearInterval,
      now = () => Date.now(),
      secure = true,
      defaultIce = DEFAULT_ICE,
      iceTimeoutMs = 2500,
      connectTimeoutMs = 5000
    } = deps;

    const listeners = new Set();
    let state = freshState();
    let pc = null;
    let localStream = null;
    let audio = null;
    let ticker = null;
    let remoteSet = false;
    let cancelRequested = false;
    let pending = []; // events that arrived before our start request was answered
    let configCache = null;

    function freshState() {
      return {
        phase: 'idle', direction: null, accountId: null, conversationId: null, callId: null,
        offer: null, muted: false, seconds: 0, startedAt: null, endedBy: null, error: null
      };
    }

    function setState(patch) {
      state = { ...state, ...patch };
      for (const listener of listeners) {
        try {
          listener(state);
        } catch {
          // a broken screen must not break the call
        }
      }
    }

    const isBusy = () => BUSY.has(state.phase);

    // --- media ---------------------------------------------------------------------------------------

    function cleanupMedia() {
      if (ticker !== null) clearTick(ticker);
      ticker = null;
      if (localStream) {
        for (const track of localStream.getTracks()) {
          try { track.stop(); } catch { /* already stopped */ }
        }
      }
      localStream = null;
      if (pc) {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        try { pc.close(); } catch { /* already closed */ }
      }
      pc = null;
      if (audio) {
        try { audio.srcObject = null; } catch { /* no element */ }
      }
      remoteSet = false;
    }

    async function getMicrophone() {
      if (!secure) throw { code: 'mic_insecure' };
      if (!PeerConnection || !mediaDevices || typeof mediaDevices.getUserMedia !== 'function') throw { code: 'mic_unsupported' };
      localStream = await mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
      return localStream;
    }

    // Opus first (the codec the Calling API uses).
    function preferOpus(connection) {
      try {
        const caps = getCapabilities && getCapabilities('audio');
        if (!caps || !Array.isArray(caps.codecs)) return;
        const opus = caps.codecs.filter((codec) => /opus/i.test(codec.mimeType));
        if (opus.length === 0) return;
        const rest = caps.codecs.filter((codec) => !/opus/i.test(codec.mimeType));
        for (const transceiver of connection.getTransceivers ? connection.getTransceivers() : []) {
          if (typeof transceiver.setCodecPreferences === 'function') transceiver.setCodecPreferences([...opus, ...rest]);
        }
      } catch {
        // the browser's own order is fine
      }
    }

    function openConnection(config, stream) {
      const servers = config && Array.isArray(config.iceServers) && config.iceServers.length > 0 ? config.iceServers : defaultIce;
      pc = new PeerConnection({ iceServers: servers });
      for (const track of stream.getAudioTracks ? stream.getAudioTracks() : stream.getTracks()) pc.addTrack(track, stream);
      preferOpus(pc);

      if (createAudio && !audio) audio = createAudio();
      pc.ontrack = (event) => {
        const remote = (event.streams && event.streams[0]) || null;
        if (remote && audio) {
          audio.srcObject = remote;
          if (typeof audio.play === 'function') {
            try {
              const played = audio.play();
              if (played && typeof played.catch === 'function') played.catch(() => {});
            } catch { /* autoplay refused: the page has had a click, so this is rare */ }
          }
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc && pc.connectionState === 'failed' && state.phase === 'connected') {
          const { conversationId, accountId, callId } = state;
          request('callsTerminate', { accountId, conversationId, callId }).catch(() => {});
          fail('media_failed');
        }
      };
      return pc;
    }

    // Resolves when the browser has gathered its network addresses, or after a short wait: Meta
    // needs them inside the SDP (there is no trickle).
    function waitForIce(connection) {
      return new Promise((resolve) => {
        if (connection.iceGatheringState === 'complete') return resolve();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimer(timer);
          resolve();
        };
        const timer = setTimer(finish, iceTimeoutMs);
        connection.onicecandidate = (event) => { if (!event || !event.candidate) finish(); };
        connection.onicegatheringstatechange = () => { if (connection.iceGatheringState === 'complete') finish(); };
        return undefined;
      });
    }

    function waitForConnected(connection) {
      return new Promise((resolve, reject) => {
        if (connection.connectionState === 'connected') return resolve();
        const timer = setTimer(resolve, connectTimeoutMs); // go on anyway: Meta's accept makes the media flow
        const previous = connection.onconnectionstatechange;
        connection.onconnectionstatechange = (...args) => {
          if (typeof previous === 'function') previous(...args);
          if (connection.connectionState === 'connected') {
            clearTimer(timer);
            resolve();
          } else if (connection.connectionState === 'failed') {
            clearTimer(timer);
            reject({ code: 'media_failed' });
          }
        };
        return undefined;
      });
    }

    function startTimer() {
      if (ticker !== null) clearTick(ticker);
      const startedAt = now();
      setState({ startedAt, seconds: 0 });
      ticker = setTick(() => setState({ seconds: Math.floor((now() - startedAt) / 1000) }), 1000);
    }

    function fail(code) {
      cleanupMedia();
      setState({ phase: 'error', error: { code, message: errorText(code) } });
    }

    function finish(status, call) {
      const seconds = call && Number.isFinite(call.duration) ? call.duration : state.seconds;
      cleanupMedia();
      setState({ phase: 'ended', endedBy: status, seconds, error: null });
    }

    async function loadConfig(accountId, conversationId) {
      if (configCache) return configCache;
      const answer = await request('callsConfig', { accountId, conversationId });
      configCache = answer || { enabled: false };
      return configCache;
    }

    // --- what the agent does ---------------------------------------------------------------------------

    // Place a call to the customer of this conversation.
    async function start({ accountId, conversationId }) {
      if (isBusy()) return false;
      cleanupMedia();
      pending = [];
      cancelRequested = false;
      state = freshState();
      setState({ phase: 'starting', direction: 'outgoing', accountId, conversationId });

      try {
        const config = await loadConfig(accountId, conversationId);
        if (!config || config.enabled !== true) throw { code: 'calling_disabled' };
        const stream = await getMicrophone();
        if (cancelRequested) return cancelled();
        const connection = openConnection(config, stream);
        const offer = await connection.createOffer({ offerToReceiveAudio: true });
        await connection.setLocalDescription(offer);
        await waitForIce(connection);
        if (cancelRequested) return cancelled();

        const answer = await request('callsStart', {
          accountId, conversationId, sdp: connection.localDescription && connection.localDescription.sdp
        });
        if (cancelRequested) {
          request('callsTerminate', { accountId, conversationId, callId: answer.call_id }).catch(() => {});
          return cancelled();
        }
        setState({ phase: 'dialing', callId: answer.call_id });
        const early = pending;
        pending = [];
        for (const item of early) onCallItem(item);
        return true;
      } catch (err) {
        fail(codeOf(err));
        return false;
      }
    }

    function cancelled() {
      cleanupMedia();
      setState({ phase: 'ended', endedBy: 'ended', error: null });
      return false;
    }

    // Answer the incoming call that is ringing: pre_accept, then the WebRTC connection, then accept.
    async function acceptIncoming() {
      if (state.phase !== 'incoming') return false;
      const { callId, conversationId, accountId, offer } = state;
      setState({ phase: 'accepting', error: null });

      try {
        let config = null;
        try {
          config = await loadConfig(accountId, conversationId);
        } catch {
          config = null; // the default STUN is enough
        }
        const stream = await getMicrophone();
        const connection = openConnection(config, stream);
        await connection.setRemoteDescription({ type: 'offer', sdp: offer });
        const answer = await connection.createAnswer();
        await connection.setLocalDescription(answer);
        await waitForIce(connection);
        const sdp = connection.localDescription && connection.localDescription.sdp;

        await request('callsPreAccept', { accountId, conversationId, callId, sdp });
        await waitForConnected(connection);
        await request('callsAccept', { accountId, conversationId, callId, sdp });
        startTimer();
        setState({ phase: 'connected', offer: null });
        return true;
      } catch (err) {
        // we could not take it: tell Meta so the customer is not left ringing
        request('callsReject', { accountId, conversationId, callId }).catch(() => {});
        fail(codeOf(err));
        return false;
      }
    }

    async function rejectIncoming() {
      if (state.phase !== 'incoming') return false;
      const { callId, conversationId, accountId } = state;
      try {
        await request('callsReject', { accountId, conversationId, callId });
      } catch (err) {
        fail(codeOf(err));
        return false;
      }
      finish('rejected', null);
      return true;
    }

    // The hang-up button, whatever the state.
    async function hangup() {
      if (state.phase === 'incoming') return rejectIncoming();
      if (state.phase === 'starting' && !state.callId) {
        cancelRequested = true;
        return true;
      }
      if (!isBusy() || !state.callId) return false;
      const { callId, conversationId, accountId } = state;
      try {
        await request('callsTerminate', { accountId, conversationId, callId });
      } catch (err) {
        fail(codeOf(err));
        return false;
      }
      finish('ended', null);
      return true;
    }

    function toggleMute() {
      const muted = !state.muted;
      if (localStream) for (const track of localStream.getAudioTracks()) track.enabled = !muted;
      setState({ muted });
      return muted;
    }

    // Back to idle (the screen's "OK" after an ended call or an error).
    function reset() {
      if (isBusy()) return;
      cleanupMedia();
      state = freshState();
      setState({});
    }

    // --- what the bridge tells us ------------------------------------------------------------------------

    function onCallItem(item) {
      const call = item && item.call;
      if (!call || typeof call.id !== 'string') return;

      if (state.callId === call.id) {
        onMyCall(item);
        return;
      }
      if (state.phase === 'starting' && call.direction === 'outgoing') {
        if (pending.length < 20) pending.push(item);
        return;
      }
      // someone else's call: an incoming one that is ringing becomes ours to answer
      if (!isBusy() && call.direction === 'incoming' && call.status === 'ringing' && typeof item.offer === 'string') {
        cleanupMedia();
        state = freshState();
        setState({
          phase: 'incoming', direction: 'incoming', callId: call.id, offer: item.offer,
          conversationId: call.conversation_id, accountId: call.account_id
        });
      }
    }

    function onMyCall(item) {
      const { call, answer } = item;
      if (answer && pc && !remoteSet && state.direction === 'outgoing') {
        remoteSet = true;
        Promise.resolve(pc.setRemoteDescription({ type: 'answer', sdp: answer })).catch(() => fail('media_failed'));
      }
      if (TERMINAL.has(call.status)) {
        if (state.phase !== 'ended' && state.phase !== 'error') finish(state.phase === 'incoming' ? 'missed' : call.status, call);
        return;
      }
      if (call.status === 'connected' && state.phase !== 'connected' && state.direction === 'outgoing') {
        startTimer();
        setState({ phase: 'connected' });
      } else if (call.status === 'ringing' && state.phase === 'dialing') {
        setState({ phase: 'ringing' });
      }
    }

    // frame: { event: 'hello' | 'call', data }. A hello carries what is live now.
    function handleEvent(frame) {
      if (!frame || !frame.data || typeof frame.data !== 'object') return;
      if (frame.event === 'hello') {
        const list = Array.isArray(frame.data.calls) ? frame.data.calls : frame.data.call ? [frame.data] : [];
        for (const item of list) onCallItem(item);
      } else if (frame.event === 'call') {
        onCallItem(frame.data);
      }
    }

    return {
      getState: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      start,
      acceptIncoming,
      rejectIncoming,
      hangup,
      toggleMute,
      reset,
      handleEvent,
      canStart: () => !isBusy(),
      isBusy,
      loadConfig,
      dispose() {
        cleanupMedia();
        listeners.clear();
      }
    };
  }

  // --- the event stream -----------------------------------------------------------------------------------

  // Reads Server-Sent Events with fetch. Reconnects with a growing wait. A 403 (calling off) or
  // a 404 (an older bridge) stops it for good: there is nothing to listen to.
  function createEventStream({
    fetchImpl, path, headers, onFrame, onStatus = () => {},
    setTimeout: setTimer = root.setTimeout, TextDecoderImpl = root.TextDecoder, AbortControllerImpl = root.AbortController,
    backoff = [1000, 2000, 5000, 10000, 30000]
  }) {
    let stopped = false;
    let controller = null;
    let attempt = 0;

    const wait = (ms) => new Promise((resolve) => setTimer(resolve, ms));

    async function run() {
      while (!stopped) {
        try {
          controller = new AbortControllerImpl();
          const response = await fetchImpl(path, {
            method: 'GET', headers: headers(), credentials: 'same-origin', cache: 'no-store', signal: controller.signal
          });
          if (!response.ok) {
            onStatus({ ok: false, status: response.status });
            if (response.status === 403 || response.status === 404) return;
          } else {
            attempt = 0;
            onStatus({ ok: true });
            const reader = response.body.getReader();
            const decoder = new TextDecoderImpl();
            let buffer = '';
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const parsed = L.parseSse(buffer);
              buffer = parsed.rest;
              for (const frame of parsed.frames) {
                try {
                  onFrame(frame);
                } catch { /* one bad frame must not end the stream */ }
              }
            }
          }
        } catch {
          if (stopped) return;
          onStatus({ ok: false, status: 0 });
        }
        if (stopped) return;
        await wait(backoff[Math.min(attempt, backoff.length - 1)]);
        attempt += 1;
      }
    }

    run();
    return {
      stop() {
        stopped = true;
        try { if (controller) controller.abort(); } catch { /* already closed */ }
      }
    };
  }

  // --- the browser binding ----------------------------------------------------------------------------------

  function browserRequest(win = root) {
    return async function request(operation, args) {
      const req = L.buildRequest(operation, args);
      const session = L.readSession(win.document.cookie);
      if (!session) throw { status: 401, body: null };
      const response = await win.fetch(req.path, {
        method: req.method,
        headers: L.authHeaders(session),
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        credentials: 'same-origin',
        cache: 'no-store'
      });
      const body = L.parseResponseBody(await response.text());
      if (!response.ok) throw { status: response.status, body };
      return body;
    };
  }

  function streamHeaders(win = root) {
    const session = L.readSession(win.document.cookie);
    return session ? L.authHeaders(session) : {};
  }

  function createBrowserController(win = root) {
    return createController({
      request: browserRequest(win),
      RTCPeerConnection: win.RTCPeerConnection,
      mediaDevices: win.navigator && win.navigator.mediaDevices,
      getCapabilities: win.RTCRtpSender && win.RTCRtpSender.getCapabilities ? (kind) => win.RTCRtpSender.getCapabilities(kind) : null,
      createAudio: () => {
        const element = win.document.createElement('audio');
        element.autoplay = true;
        return element;
      },
      secure: win.isSecureContext !== false
    });
  }

  // What the Lead Panel calls. Returns { controller, shared, stop() }.
  function connectPanel({ accountId, conversationId }) {
    try {
      const parent = root.parent && root.parent !== root ? root.parent : null;
      if (parent && parent.ArifulCallWidget && parent.ArifulCallWidget.controller) {
        return { controller: parent.ArifulCallWidget.controller, shared: true, stop() {} };
      }
    } catch {
      // another origin: no widget to share
    }
    const controller = createBrowserController();
    const stream = createEventStream({
      fetchImpl: root.fetch.bind(root),
      path: L.buildRequest('callsStream', { accountId, conversationId }).path,
      headers: streamHeaders,
      onFrame: (frame) => controller.handleEvent(frame)
    });
    return {
      controller,
      shared: false,
      stop() {
        stream.stop();
        controller.dispose();
      }
    };
  }

  const api = {
    TEXT, errorText, codeOf, DEFAULT_ICE, createController, createEventStream,
    createBrowserController, connectPanel, browserRequest, streamHeaders
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ArifulSoftphone = api;
})(typeof window !== 'undefined' ? window : globalThis);

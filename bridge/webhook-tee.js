'use strict';

// POST /webhooks/whatsapp/*  -- Meta's WhatsApp webhooks, passed THROUGH to Chatwoot.
//
// Chatwoot receives WhatsApp messages on /webhooks/whatsapp/<phone>. Meta sends the
// `calls` events to that same address, and Chatwoot ignores them. Caddy sends the POSTs
// of that path here first; this module:
//
//   1. forwards the EXACT bytes, with the same headers (X-Hub-Signature-256 included),
//      to Chatwoot on the same path, and answers Meta with Chatwoot's own status, headers
//      and body. Nothing below can change that answer;
//   2. only AFTER the answer has been sent, and separately, verifies the signature with
//      WHATSAPP_APP_SECRET and hands `calls` events to the call state machine.
//
// A bug, a crash or a slow database in step 2 therefore never reaches Meta. If our own
// calling is off (WHATSAPP_CALLS_ENABLED false, or no WHATSAPP_APP_SECRET), step 2 does
// not run at all and this is a plain pass-through.
//
// GET (Meta's verification handshake) is not meant to come here: Caddy sends it straight
// to Chatwoot. If one does arrive, it is passed through the same way.

const http = require('node:http');
const https = require('node:https');

const wa = require('./whatsapp');

const PREFIX = '/webhooks/whatsapp/';
const MAX_BODY_BYTES = 3 * 1024 * 1024; // this route only; every other route keeps its own small limit
const FORWARD_TIMEOUT_MS = 20000;

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length'
]);

function rawPathOf(url) {
  return String(url || '').split('?')[0].split('#')[0];
}

// Case-sensitive on purpose: only this exact prefix.
function handles(url) {
  return rawPathOf(url).startsWith(PREFIX) && rawPathOf(url).length > PREFIX.length;
}

function dedupKey(ev) {
  return `${ev.kind}|${ev.id}|${ev.event || ev.status}|${ev.timestamp}`;
}

function createWebhookTee({ railsBase, config, calls = null, log: rawLog = () => {}, forward = null } = {}) {
  // A logging problem must never become a webhook problem.
  const log = (level, fields) => {
    try {
      rawLog(level, fields);
    } catch {
      // ignored on purpose
    }
  };
  const base = new URL(railsBase || 'http://rails:3000');
  const stats = {
    forwarded: 0,
    forward_failed: 0,
    too_large: 0,
    calls_payloads: 0,
    bad_signature: 0,
    events: 0,
    duplicates: 0,
    errors: 0,
    last_error: null
  };

  // The one way to talk to Chatwoot. Replaceable in tests.
  const send = forward || ((req, body) => new Promise((resolve, reject) => {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name)) headers[name] = value;
    }
    headers['content-length'] = String(body.length);

    const transport = base.protocol === 'https:' ? https : http;
    const upstream = transport.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
      timeout: FORWARD_TIMEOUT_MS
    }, (answer) => {
      const chunks = [];
      answer.on('data', (chunk) => chunks.push(chunk));
      answer.on('end', () => resolve({ status: answer.statusCode, headers: answer.headers, body: Buffer.concat(chunks) }));
      answer.on('error', reject);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', reject);
    upstream.end(body);
  }));

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (value) => {
        if (!done) {
          done = true;
          resolve(value);
        }
      };
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) finish({ tooLarge: true });
        else chunks.push(chunk);
      });
      req.on('end', () => finish({ body: Buffer.concat(chunks) }));
      req.on('error', () => finish({ failed: true }));
    });
  }

  // Our own handling, after Meta has been answered. Serialised, so two payloads that
  // arrive together cannot race each other.
  let queue = Promise.resolve();

  async function processCalls(raw, headers) {
    if (!config.calling || !calls) return;
    if (!wa.verifySignature(raw, headers['x-hub-signature-256'], config.appSecret)) {
      stats.bad_signature += 1;
      log('warn', { msg: 'whatsapp webhook: signature did not match, calls ignored' });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    const events = wa.extractCallEvents(payload);
    if (events.length === 0) return;
    stats.calls_payloads += 1;

    for (const ev of events) {
      // Another number of the same app is not ours.
      if (config.phoneNumberId && ev.phoneNumberId && ev.phoneNumberId !== config.phoneNumberId) continue;
      const key = dedupKey(ev);
      if (calls.seen(key)) {
        stats.duplicates += 1;
        continue;
      }
      stats.events += 1;
      const outcome = await calls.handleWebhookEvent(ev);
      calls.remember(key);
      log('info', { msg: 'whatsapp calls webhook handled', call_id: ev.id, kind: ev.kind, event: ev.event || ev.status, outcome });
    }
  }

  function afterAnswer(raw, headers) {
    queue = queue
      .then(() => processCalls(raw, headers))
      .catch((err) => {
        stats.errors += 1;
        stats.last_error = err.message;
        log('error', { msg: 'whatsapp calls webhook handling failed', error: err.message });
      });
  }

  async function handle(req, res) {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const read = hasBody ? await readBody(req) : { body: Buffer.alloc(0) };

    if (read.tooLarge) {
      stats.too_large += 1;
      res.writeHead(413, { 'content-type': 'text/plain' });
      res.end('payload too large\n');
      return;
    }
    if (read.failed) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request\n');
      return;
    }

    let answer;
    try {
      answer = await send(req, read.body);
    } catch (err) {
      // Chatwoot could not be reached: Meta gets an error, as it would from Chatwoot being down,
      // and retries. Never a 200 for something Chatwoot did not take.
      stats.forward_failed += 1;
      log('error', { msg: 'whatsapp webhook: could not reach Chatwoot', error: err.message });
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway\n');
      return;
    }

    stats.forwarded += 1;
    const headers = {};
    for (const [name, value] of Object.entries(answer.headers || {})) {
      if (!HOP_BY_HOP.has(name)) headers[name] = value;
    }
    headers['content-length'] = String(answer.body.length);
    res.writeHead(answer.status, headers);
    res.end(answer.body);

    // Only now, and only for POST: look at the calls.
    if (req.method === 'POST') afterAnswer(read.body, req.headers);
  }

  return {
    handles,
    handle,
    stats,
    // for tests: resolves when everything handed to afterAnswer has been processed
    idle: () => queue
  };
}

module.exports = { createWebhookTee, handles, dedupKey, PREFIX, MAX_BODY_BYTES };

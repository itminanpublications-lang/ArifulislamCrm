'use strict';

// Receives Chatwoot account webhooks and routes them:
//   conversation_updated -> ledger (labels) + stage (meta_lead_stage -> Meta CAPI)
//   message_created      -> referral capture (Click-to-WhatsApp ads)
//
// Labels no longer send Meta events. The meta_lead_stage conversation custom
// attribute drives Meta Conversions API for Business Messaging instead.
//
// GET/HEAD /panel/ serves the static CRM side panel (see panel.js). Caddy sends
// only /panel/* here; /webhook and /healthz are never routed from outside.
// /panel/api/* is the panel's own small JSON API (see panel-api.js).

// Must stay first: it clears unreplaced CHANGE_ME values and unusable numbers
// from process.env BEFORE the modules below read their settings.
const startup = require('./startup');
const envNotes = startup.normalizeEnv();

const http = require('node:http');
const crypto = require('node:crypto');

const capi = require('./capi');
const store = require('./store');
const followups = require('./followups');
const referral = require('./referral');
const ledger = require('./ledger');
const report = require('./report');
const stage = require('./stage');
const panel = require('./panel');
const cw = require('./chatwoot');
const whatsapp = require('./whatsapp');
const callRequests = require('./call-requests');
const panelApi = require('./panel-api');
const callsModule = require('./calls');
const { createWebhookTee } = require('./webhook-tee');

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.CHATWOOT_WEBHOOK_SECRET || '';
const MAX_AGE = Number(process.env.SIGNATURE_MAX_AGE_SECONDS || 300);
// DRY_RUN and TEST_MODE can be changed from the Settings page while running (settings.js).
const settingsStore = require('./settings');
// The logo and favicon uploaded on the Settings page (brand.js); served to everyone, uploaded by administrators.
const brandLib = require('./brand');
const brandStore = brandLib.getShared();
// Our own audit log (bridge part) and SLA targets, shown / set on /panel/audit, /panel/sla and /panel/settings.
const auditStore = require('./audit').getShared();
const slaStore = require('./sla').getShared();
const brandPublic = brandLib.createPublicHandler(brandStore);
const isDryRun = () => settingsStore.getShared().current().dryRun;
const MAX_BODY_BYTES = 1024 * 1024;

function log(level, fields) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...fields });
  process.stdout.write(`${capi.maskSecrets(line)}\n`);
}

// What /healthz reports about the start-up config check.
let configState = { status: 'starting', errors: 0, warnings: 0, features_with_problems: [] };

startup.installProcessGuards(log);

// WhatsApp call-permission box of the Lead Panel (Phase 1) and WhatsApp calling (Phase 2).
// With WHATSAPP_CALLS_ENABLED false (the default) the panel API answers {"enabled":false},
// the webhook route only passes Meta's webhooks through to Chatwoot, and nothing here ever
// talks to Meta.
const callsConfig = whatsapp.configFromEnv();
const callsClient = callsConfig.enabled
  ? whatsapp.createClient({
    token: callsConfig.token,
    phoneNumberId: callsConfig.phoneNumberId,
    apiVersion: callsConfig.apiVersion
  })
  : null;

// Calling needs the app secret as well (to verify Meta's `calls` webhooks). If the calls
// database cannot be opened (for example /state is not writable) calling stays off and the
// bridge keeps running: nothing about calls may stop the webhook receiver.
let callStore = null;
if (callsConfig.calling) {
  try {
    callStore = callsModule.createCalls({
      file: process.env.WHATSAPP_CALLS_DB_FILE || '/state/calls.db',
      accountId: cw.ACCOUNT_ID,
      ringSeconds: callsConfig.ringSeconds,
      resolveConversation: (waId) => cw.findWhatsappConversation(waId, callsConfig.inboxId),
      postNote: (conversationId, text) => cw.postPrivateNote(conversationId, text),
      log
    });
  } catch (err) {
    callsConfig.calling = false;
    log('error', {
      msg: 'calls database could not be opened, so WhatsApp calling stays off',
      error: err.message,
      fix: 'make the folder of WHATSAPP_CALLS_DB_FILE (default /state) writable, then recreate the bridge'
    });
  }
}

// WhatsApp templates and forms: need WHATSAPP_ACCESS_TOKEN and WHATSAPP_BUSINESS_ACCOUNT_ID (and the phone number id
// to send); independent of WHATSAPP_CALLS_ENABLED. Without them the page says what is missing and nothing talks to Meta.
const templatesLib = require('./templates');
const templatesConfig = templatesLib.configFromEnv();
const templatesClient = templatesConfig.enabled ? templatesLib.createTemplateClient({ config: templatesConfig }) : null;

const callsApi = panelApi.createPanelApi({
  config: callsConfig,
  client: callsClient,
  chatwoot: cw,
  requests: callRequests.createRequestLog({
    file: process.env.WHATSAPP_CALL_PERMISSION_STATE_FILE || '/state/call_permission_requests.json'
  }),
  // At most 20 requests an hour per agent, whatever the customers' own limits.
  agentLimiter: callRequests.createWindowLimiter({ max: 20, windowMs: callRequests.HOUR_MS }),
  calls: callStore,
  // the Meta settings page, for Chatwoot administrators (panel-settings.js)
  adminSettings: { store: settingsStore.getShared(), capi },
  brand: brandStore,
  audit: auditStore,
  sla: slaStore,
  // orders, journey timeline, performance, duplicate contacts, WhatsApp templates (docs/orders-journey-people.md)
  ops: {
    ledger,
    journey: require('./journey').getShared(),
    templates: {
      config: templatesConfig,
      client: templatesClient,
      limiter: callRequests.createWindowLimiter({ max: 60, windowMs: callRequests.HOUR_MS })
    }
  },
  log
});

const webhookTee = createWebhookTee({ railsBase: cw.BASE, config: callsConfig, calls: callStore, log });

if (callStore) {
  // The ring timeout, and a daily clean-up of the webhook dedup table.
  setInterval(() => callStore.sweep(callsClient).catch((err) => log('warn', { msg: 'call sweep failed', error: err.message })), 5000).unref();
  setInterval(() => callStore.purgeOldEvents(), 24 * 60 * 60 * 1000).unref();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Chatwoot signs every webhook:
//   X-Chatwoot-Signature = "sha256=" + HMAC-SHA256(secret, "{timestamp}.{rawBody}")
// A request without a valid signature, or with a stale timestamp, is rejected.
function verifySignature(rawBody, headers) {
  if (!SECRET) return { ok: false, reason: 'CHATWOOT_WEBHOOK_SECRET is not set on the bridge' };

  const signature = headers['x-chatwoot-signature'];
  const timestamp = headers['x-chatwoot-timestamp'];
  if (!signature || !timestamp) return { ok: false, reason: 'missing signature or timestamp header' };

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'timestamp is not a number' };

  const ageSeconds = Math.floor(Date.now() / 1000) - ts;
  if (Math.abs(ageSeconds) > MAX_AGE) {
    return { ok: false, reason: `timestamp outside the ${MAX_AGE}s window (age ${ageSeconds}s)` };
  }

  const expected = crypto
    .createHmac('sha256', SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');
  const given = String(signature).replace(/^sha256=/i, '');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  return { ok: true };
}

async function handleConversationUpdated(payload, deliveryId) {
  const conversationId = payload.id;
  const labels = Array.isArray(payload.labels) ? payload.labels : [];

  // The sales ledger runs first and on its own terms: it reads the whole label
  // array and the meta_lead_stage attribute, and is wrapped so that a ledger
  // failure can never stop the stage handler (or the reverse).
  try {
    ledger.handleConversationUpdated(payload, log);
  } catch (err) {
    ledger.stats.last_error = err.message;
    log('error', {
      msg: 'ledger failed',
      conversation_id: conversationId,
      error: err.message,
      note: 'the Meta path below is unaffected'
    });
  }

  log('info', {
    msg: 'conversation_updated',
    delivery_id: deliveryId || null,
    conversation_id: conversationId,
    inbox_id: payload.inbox_id,
    labels,
    dry_run: isDryRun()
  });

  // Labels no longer send Meta events. The meta_lead_stage conversation
  // attribute drives Meta Conversions API for Business Messaging instead.
  let stageOutcome;
  try {
    stageOutcome = await stage.handleStageChange(payload, deliveryId, log);
  } catch (err) {
    stage.stats.errors += 1;
    stage.stats.last_error = err.message;
    log('error', {
      msg: 'stage handler failed',
      conversation_id: conversationId,
      error: err.message,
      note: 'the ledger above is unaffected'
    });
    stageOutcome = 'error';
  }

  return { stage: stageOutcome };
}

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    const text = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  if (req.method === 'GET' && req.url === '/healthz') {
    send(200, {
      ok: true,
      dry_run: isDryRun(),
      test_mode: capi.TEST_MODE,
      token_present: capi.hasToken,
      secret_present: Boolean(SECRET),
      config: configState,
      sent_records: store.count(),
      state: store.status(),
      whatsapp_calls: callsApi.status(),
      whatsapp_webhook: webhookTee.stats,
      stage: stage.stats,
      followups: followups.stats,
      referrals: referral.stats,
      ledger: ledger.stats,
      report: report.stats
    });
    return;
  }

  // Meta's WhatsApp webhooks (POST /webhooks/whatsapp/*): passed through to Chatwoot first,
  // our own handling happens afterwards (see webhook-tee.js). Caddy sends only POSTs here.
  if (webhookTee.handles(req.url)) {
    webhookTee.handle(req, res);
    return;
  }

  // The logo and icons Chatwoot asks for (Caddy rewrites them to /panel/brand/public/..., docs/logo.md):
  // public, no login.
  if (brandPublic.handles(req.url)) {
    brandPublic.handle(req, res);
    return;
  }

  // The panel's API comes before its static files: both live under /panel/.
  // Everything under /panel/api/ is answered by panel-api.js (JSON), never by
  // the static handler, and can never reach the webhook route below.
  if (callsApi.handles(req.url)) {
    callsApi.handle(req, res);
    return;
  }

  // The panel is matched on the raw path and answered here, so a path that
  // starts with /panel/ can never reach the webhook route below.
  if (panel.handles(req.url)) {
    panel.handle(req, res);
    return;
  }

  if (req.method !== 'POST' || req.url !== '/webhook') {
    send(404, { error: 'not found' });
    return;
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    log('warn', { msg: 'rejected', reason: err.message });
    send(413, { error: 'body too large' });
    return;
  }

  const check = verifySignature(raw, req.headers);
  if (!check.ok) {
    log('warn', {
      msg: 'rejected',
      reason: check.reason,
      delivery_id: req.headers['x-chatwoot-delivery'] || null
    });
    send(401, { error: 'invalid signature' });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    log('warn', { msg: 'rejected', reason: 'body is not valid JSON' });
    send(400, { error: 'invalid json' });
    return;
  }

  // message_created is handled entirely by the referral capture and returns
  // here. It never reaches handleConversationUpdated below, so a message can
  // never trigger the CAPI label logic - labels are only ever read from a
  // conversation_updated event.
  if (payload.event === 'message_created') {
    try {
      const outcome = await referral.handleMessageCreated(payload, req.headers['x-chatwoot-delivery'], log);
      send(200, { event: 'message_created', outcome });
    } catch (err) {
      referral.stats.last_error = err.message;
      log('error', {
        msg: 'referral capture failed',
        conversation_id: payload.conversation ? payload.conversation.id : null,
        error: err.message,
        status: err.status || null,
        body: typeof err.body === 'string' ? err.body.slice(0, 300) : err.body
      });
      send(500, { error: 'referral capture failed' });
    }
    return;
  }

  if (payload.event !== 'conversation_updated') {
    log('info', { msg: 'ignored event', event: payload.event || null });
    send(200, { ignored: payload.event || null });
    return;
  }

  try {
    const outcomes = await handleConversationUpdated(payload, req.headers['x-chatwoot-delivery']);
    send(200, { handled: outcomes });
  } catch (err) {
    log('error', { msg: 'handler crashed', error: err.message, stack: err.stack });
    send(500, { error: 'internal error' });
  }
});

// One failing component must not stop the others, and must not stop the
// container: it is logged and the rest keeps running.
function safeStart(name, fn) {
  try {
    fn();
  } catch (err) {
    log('error', { msg: `${name} failed to start`, error: err.message, note: 'the other parts keep running' });
  }
}

// If the web port cannot be opened there is nothing useful to keep alive, so
// exit with a clear line and let Docker restart it.
server.on('error', (err) => {
  log('error', { msg: 'bridge http server error', code: err.code || null, error: err.message, port: PORT });
  process.exit(1);
});

const loaded = store.load();
server.listen(PORT, '0.0.0.0', () => {
  log('info', {
    msg: 'bridge listening',
    port: PORT,
    dry_run: isDryRun(),
    test_mode: capi.TEST_MODE,
    api_version: capi.API_VERSION,
    purchase_currency: capi.CURRENCY,
    token_present: capi.hasToken,
    test_event_code_present: capi.hasTestEventCode,
    secret_present: Boolean(SECRET),
    signature_max_age_seconds: MAX_AGE,
    default_dataset: capi.datasets.default || null,
    inbox_overrides: Object.keys(capi.datasets.byInboxId || {}).length,
    datasets_error: capi.datasetsError,
    state_file: store.FILE,
    sent_records_loaded: loaded,
    stage_enabled: stage.ENABLED,
    page_id_present: Boolean(stage.PAGE_ID),
    waba_id_present: Boolean(stage.WHATSAPP_BUSINESS_ACCOUNT_ID)
  });

  // Say clearly what is missing, before the parts below start (and possibly
  // log their own refusals).
  safeStart('config check', () => {
    configState = startup.logConfigCheck(log, {
      env: process.env,
      notes: envNotes,
      ctx: {
        datasetConfigured: Boolean(capi.datasets.default)
          || Object.keys(capi.datasets.byInboxId || {}).length > 0,
        datasetsError: capi.datasetsError
      }
    });
  });

  // Follow-up reminders run on their own timer, independently of the webhook
  // path above. Started after listen so /healthz answers straight away.
  safeStart('follow-up reminders', () => followups.start(log));

  // The ledger opens before the report, which reads from it. The report may
  // refuse to start (no password); the ledger records sales regardless.
  safeStart('sales ledger', () => ledger.start(log));
  safeStart('sales report', () => report.start(log));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('info', { msg: 'shutting down', signal });
    server.close(() => process.exit(0));
  });
}

'use strict';

// Receives Chatwoot account webhooks (conversation_updated only) and turns
// newly added conversation labels into Meta Conversions API events.
//
// Why it reads `labels` rather than `changed_attributes`: Chatwoot sends the
// conversation's full label array on every conversation_updated event, and the
// exact shape of a label change inside changed_attributes is not documented.
// Comparing the full array against the "already sent" store is both simpler
// and safe against the repeated events Chatwoot sends for status or assignee
// changes.

const http = require('node:http');
const crypto = require('node:crypto');

const capi = require('./capi');
const store = require('./store');
const followups = require('./followups');
const referral = require('./referral');
const ledger = require('./ledger');
const report = require('./report');

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.CHATWOOT_WEBHOOK_SECRET || '';
const MAX_AGE = Number(process.env.SIGNATURE_MAX_AGE_SECONDS || 300);
const DRY_RUN = /^true$/i.test(process.env.DRY_RUN || 'false');
const MAX_BODY_BYTES = 1024 * 1024;

function log(level, fields) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...fields });
  process.stdout.write(`${capi.maskSecrets(line)}\n`);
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
  const accountId = payload.account?.id ?? payload.account_id ?? 0;
  const conversationId = payload.id;
  const inboxId = payload.inbox_id;
  const labels = Array.isArray(payload.labels) ? payload.labels : [];
  const contact = payload.meta?.sender || {};
  const datasetId = capi.datasetFor(inboxId);

  // The sales ledger runs first and on its own terms: it reads the whole label
  // array, ignores CAPI_EVENT_LABELS and the duplicate store, and is wrapped so
  // that a ledger failure can never stop the Meta path (or the reverse). A sale
  // is recorded whatever Meta does with it.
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

  const unsent = labels.filter((label) => !store.isSent(store.key(accountId, conversationId, label)));

  // Only labels on the CAPI_EVENT_LABELS allowlist become Meta events. Anything
  // else - internal bookkeeping labels such as the reminder job's
  // "follow-up-due" - is ignored here and never reaches Meta.
  const pending = unsent.filter((label) => capi.isEventLabel(label));
  const ignored = unsent.filter((label) => !capi.isEventLabel(label));

  log('info', {
    msg: 'conversation_updated',
    delivery_id: deliveryId || null,
    account_id: accountId,
    conversation_id: conversationId,
    inbox_id: inboxId,
    labels,
    new_labels: pending,
    ignored_labels: ignored,
    dataset_id: datasetId,
    dry_run: DRY_RUN
  });

  const outcomes = [];

  // Not recorded as sent, so adding one of these to CAPI_EVENT_LABELS later
  // lets it fire rather than being silently treated as already handled.
  for (const label of ignored) {
    log('info', {
      msg: 'not sent',
      conversation_id: conversationId,
      label,
      reason: 'not in allowlist',
      allowlist: capi.EVENT_LABELS,
      marked_as_sent: false
    });
    outcomes.push({ label, action: 'not_sent', reason: 'not in allowlist' });
  }

  for (const label of pending) {
    const stateKey = store.key(accountId, conversationId, label);
    const mapped = capi.mapLabel(label, contact);

    // A Purchase with no usable order_value_bdt is not sent and not recorded,
    // so removing and re-adding "confirmed" retries it once the value is set.
    if (mapped.error) {
      log('warn', {
        msg: 'not sent',
        conversation_id: conversationId,
        label,
        reason: mapped.error,
        order_value_bdt: mapped.present,
        marked_as_sent: false
      });
      outcomes.push({ label, action: 'not_sent', reason: mapped.error });
      continue;
    }

    const { userData, warnings, hasIdentifier } = capi.buildUserData(contact);
    if (!hasIdentifier) {
      log('warn', {
        msg: 'not sent',
        conversation_id: conversationId,
        label,
        reason: 'contact has no usable phone or email to hash',
        warnings,
        marked_as_sent: false
      });
      outcomes.push({ label, action: 'not_sent', reason: 'no identifier' });
      continue;
    }

    const event = capi.buildEvent({
      eventName: mapped.eventName,
      eventId: capi.eventId(accountId, conversationId, label),
      // The moment this webhook arrived, which is within a second or two of
      // the label actually being added. Chatwoot's payload.timestamp is the
      // conversation's last-activity time and does not move when a label
      // changes, so using it would date the event from conversation creation.
      // capi.clampEventTime still guards Meta's 7-day limit.
      eventTime: Math.floor(Date.now() / 1000),
      userData,
      custom: mapped.custom
    });
    const body = capi.buildBody(event);

    if (DRY_RUN) {
      // Nothing is recorded as sent, so turning DRY_RUN off sends for real.
      log('info', {
        msg: 'DRY RUN - payload not sent',
        conversation_id: conversationId,
        label,
        event_name: event.event_name,
        dataset_id: datasetId,
        endpoint: `https://graph.facebook.com/${capi.API_VERSION}/${datasetId}/events`,
        warnings,
        marked_as_sent: false,
        payload: body
      });
      outcomes.push({ label, action: 'dry_run', event_name: event.event_name });
      continue;
    }

    const result = await capi.send(datasetId, body);
    if (result.ok) {
      store.markSent(stateKey, { event_name: event.event_name, event_id: event.event_id });
      log('info', {
        msg: 'sent',
        conversation_id: conversationId,
        label,
        event_name: event.event_name,
        event_id: event.event_id,
        dataset_id: datasetId,
        test_mode: capi.TEST_MODE,
        status: result.status,
        meta_response: result.response,
        warnings,
        marked_as_sent: true
      });
      outcomes.push({ label, action: 'sent', event_name: event.event_name });
    } else {
      log('error', {
        msg: 'send failed',
        conversation_id: conversationId,
        label,
        event_name: event.event_name,
        event_id: event.event_id,
        dataset_id: datasetId,
        status: result.status,
        error: result.error || null,
        meta_response: result.response || null,
        warnings,
        marked_as_sent: false
      });
      outcomes.push({ label, action: 'failed', event_name: event.event_name });
    }
  }

  return outcomes;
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
      dry_run: DRY_RUN,
      test_mode: capi.TEST_MODE,
      token_present: capi.hasToken,
      secret_present: Boolean(SECRET),
      sent_records: store.count(),
      event_labels: capi.EVENT_LABELS,
      followups: followups.stats,
      referrals: referral.stats,
      ledger: ledger.stats,
      report: report.stats
    });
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

const loaded = store.load();
server.listen(PORT, '0.0.0.0', () => {
  log('info', {
    msg: 'bridge listening',
    port: PORT,
    dry_run: DRY_RUN,
    test_mode: capi.TEST_MODE,
    api_version: capi.API_VERSION,
    lead_event_source: capi.LEAD_EVENT_SOURCE,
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
    event_labels: capi.EVENT_LABELS
  });

  // Fails closed on purpose: an empty allowlist sends nothing at all, so say
  // so rather than letting it look like a working configuration.
  if (capi.EVENT_LABELS.length === 0) {
    log('error', {
      msg: 'CAPI_EVENT_LABELS is empty - no label will send any Meta event',
      fix: 'set CAPI_EVENT_LABELS in bridge/.env to a comma-separated label list'
    });
  }

  // Follow-up reminders run on their own timer, independently of the webhook
  // path above. Started after listen so /healthz answers straight away.
  followups.start(log);

  // The ledger opens before the report, which reads from it. The report may
  // refuse to start (no password); the ledger records sales regardless.
  ledger.start(log);
  report.start(log);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('info', { msg: 'shutting down', signal });
    server.close(() => process.exit(0));
  });
}

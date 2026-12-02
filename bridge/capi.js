'use strict';

// Builds and sends Meta Conversions API events, following Meta's
// "Conversions API for CRM / Conversion Leads" payload specification:
//   action_source        = "system_generated"      (top level)
//   custom_data.event_source      = "crm"
//   custom_data.lead_event_source = name of this CRM
//
// The access token is sent as an Authorization: Bearer header rather than in
// the access_token query parameter, so it never ends up in a URL or a log.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const API_VERSION = process.env.META_API_VERSION || 'v27.0';
const TOKEN = process.env.META_ACCESS_TOKEN || '';
// TEST_MODE and the test event code can be changed from the Settings page while running (settings.js),
// so they are read on every use, never kept in a constant.
const settings = require('./settings');

const isTestMode = () => settings.getShared().current().testMode;
const testEventCode = () => settings.getShared().current().testEventCode;
const LEAD_EVENT_SOURCE = process.env.LEAD_EVENT_SOURCE || 'Ariful Islam CRM';
const CURRENCY = process.env.PURCHASE_CURRENCY || 'BDT';
const WEBHOOK_SECRET = process.env.CHATWOOT_WEBHOOK_SECRET || '';

const REQUEST_TIMEOUT_MS = 10000;
// Meta rejects the whole request if any event_time is more than 7 days old.
const MAX_EVENT_AGE_SECONDS = 7 * 24 * 60 * 60 - 60;

// --- which labels are conversions ----------------------------------------
//
// An ALLOWLIST, not a denylist. The bridge used to turn ANY label into a
// custom event, which meant internal bookkeeping labels such as
// "follow-up-due" (added by the reminder job) were reported to Meta as
// conversions. Only the labels named in CAPI_EVENT_LABELS now send anything.
//
// Deliberately fails closed: if the key is missing or empty, nothing is sent
// and the bridge says so loudly at startup. A typo silently sending every
// label again would be worse than sending nothing.
const EVENT_LABELS = (process.env.CAPI_EVENT_LABELS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

const eventLabelSet = new Set(EVENT_LABELS.map((entry) => entry.toLowerCase()));

function isEventLabel(label) {
  return eventLabelSet.has(String(label || '').trim().toLowerCase());
}

// --- dataset mapping ------------------------------------------------------
//
// The dataset ids come from the environment first, because a host that cannot
// mount files (Hostinger Docker Manager) has no datasets.json:
//   META_DATASET_ID        the default dataset
//   META_DATASET_BY_INBOX  JSON object { "<Chatwoot inbox id>": "<dataset id>" }
// bridge/datasets.json is still read when it exists (local development). Where
// both give a value, the environment wins. A missing file is not an error.

function readDatasetsFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'datasets.json'), 'utf8'));
    return {
      default: String((parsed && parsed.default) || '').trim(),
      byInboxId: parsed && typeof parsed.byInboxId === 'object' && parsed.byInboxId ? parsed.byInboxId : {},
      error: null
    };
  } catch (err) {
    return { default: '', byInboxId: {}, error: err.code === 'ENOENT' ? null : `datasets.json: ${err.message}` };
  }
}

function readDatasetsEnv(raw) {
  const text = String(raw || '').trim();
  if (!text) return { byInboxId: {}, error: null };
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { byInboxId: {}, error: 'META_DATASET_BY_INBOX is not a JSON object' };
    }
    const byInboxId = {};
    for (const [inbox, id] of Object.entries(parsed)) {
      const value = String(id || '').trim();
      if (value && !/^CHANGE_ME/i.test(value)) byInboxId[String(inbox).trim()] = value;
    }
    return { byInboxId, error: null };
  } catch (err) {
    return { byInboxId: {}, error: `META_DATASET_BY_INBOX is not valid JSON (${err.message})` };
  }
}

const datasetsFile = readDatasetsFile();
const datasetsEnv = readDatasetsEnv(process.env.META_DATASET_BY_INBOX);

const datasets = {
  default: String(process.env.META_DATASET_ID || '').trim() || datasetsFile.default,
  byInboxId: { ...datasetsFile.byInboxId, ...datasetsEnv.byInboxId }
};
const datasetsError = [datasetsFile.error, datasetsEnv.error].filter(Boolean).join('; ') || null;

function datasetFor(inboxId) {
  const byInbox = datasets.byInboxId || {};
  return byInbox[String(inboxId)] || datasets.default || '';
}

// --- hashing --------------------------------------------------------------

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

// Meta: trim leading/trailing spaces, lowercase, then SHA-256.
function normalizeEmail(email) {
  return String(email).trim().toLowerCase();
}

// Meta: remove symbols, letters and any leading zeros; always include the
// country code. A Chatwoot phone_number is normally stored E.164 ("+8801...").
function normalizePhone(raw) {
  const text = String(raw || '').trim();
  return {
    digits: text.replace(/\D/g, '').replace(/^0+/, ''),
    hadPlus: text.startsWith('+')
  };
}

function buildUserData(contact) {
  const userData = {};
  const warnings = [];

  const phoneRaw = contact.phone_number || '';
  if (phoneRaw) {
    const { digits, hadPlus } = normalizePhone(phoneRaw);
    if (digits.length >= 8) {
      userData.ph = [sha256Hex(digits)];
      if (!hadPlus) warnings.push('phone had no leading "+", country code may be missing');
    } else {
      warnings.push('phone too short after normalisation, not sent');
    }
  }

  const emailRaw = contact.email || '';
  if (emailRaw) userData.em = [sha256Hex(normalizeEmail(emailRaw))];

  // Stable pseudonymous id for this contact. Meta: hashing recommended.
  if (contact.id) userData.external_id = [sha256Hex(`cw-contact-${contact.id}`)];

  return { userData, warnings, hasIdentifier: Boolean(userData.ph || userData.em) };
}

// --- label mapping --------------------------------------------------------

// order     -> Lead
// confirmed -> Purchase, value from the contact's order_value_bdt, in BDT
// anything else -> a custom event named after the label
// Callers must check isEventLabel() first; this only decides which event an
// allowlisted label becomes.
function mapLabel(label, contact) {
  if (label === 'order') {
    return { eventName: 'Lead', custom: {} };
  }

  if (label === 'confirmed') {
    const raw = (contact.custom_attributes || {}).order_value_bdt;
    const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isFinite(value) || value <= 0) {
      return { error: 'order_value_bdt is missing or not a positive number', present: raw ?? null };
    }
    return { eventName: 'Purchase', custom: { value, currency: CURRENCY } };
  }

  return { eventName: label, custom: {} };
}

// --- payload --------------------------------------------------------------

function clampEventTime(seconds) {
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(seconds)) return now;
  const oldest = now - MAX_EVENT_AGE_SECONDS;
  if (seconds < oldest) return oldest;
  if (seconds > now) return now;
  return Math.floor(seconds);
}

function buildEvent({ eventName, eventId, eventTime, userData, custom }) {
  return {
    event_name: eventName,
    event_time: clampEventTime(eventTime),
    event_id: eventId,
    action_source: 'system_generated',
    user_data: userData,
    custom_data: {
      event_source: 'crm',
      lead_event_source: LEAD_EVENT_SOURCE,
      ...custom
    }
  };
}

// test_event_code is a top-level sibling of data, not part of each event.
function buildBody(event) {
  const body = { data: [event] };
  if (isTestMode() && testEventCode()) body.test_event_code = testEventCode();
  return body;
}

// Stable per (conversation, label), so a retry inside Meta's 48 hour window
// is deduplicated by event_id + event_name as well as by our own store.
function eventId(accountId, conversationId, label) {
  return `cw-${accountId}-${conversationId}-${label}`;
}

// --- sending --------------------------------------------------------------

async function send(datasetId, body) {
  if (!TOKEN) return { ok: false, status: 0, error: 'META_ACCESS_TOKEN is empty' };
  if (!datasetId) return { ok: false, status: 0, error: 'no dataset id for this inbox' };

  const url = `https://graph.facebook.com/${API_VERSION}/${datasetId}/events`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (err) {
    return { ok: false, status: 0, error: `request failed: ${err.message}` };
  }

  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 500) };
  }
  return { ok: res.ok, status: res.status, response: parsed };
}

// --- log masking ----------------------------------------------------------

// Every secret the bridge holds, so none of them can reach a log line even
// inside an error body echoed back by an API.
const MASKED_VALUES = [
  TOKEN,
  WEBHOOK_SECRET,
  process.env.CHATWOOT_BOT_TOKEN,
  process.env.CHATWOOT_ADMIN_TOKEN,
  process.env.WHATSAPP_ACCESS_TOKEN,
  process.env.WHATSAPP_APP_SECRET
].filter((value) => typeof value === 'string' && value.length >= 8);

function maskSecrets(line) {
  let out = String(line);
  for (const secret of MASKED_VALUES) out = out.split(secret).join('****');
  out = out.replace(/(access_token=)[^&"'\s]+/gi, '$1****');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/g, '$1****');
  out = out.replace(/("?api_access_token"?\s*[:=]\s*"?)[A-Za-z0-9._\-]+/gi, '$1****');
  return out;
}

module.exports = {
  API_VERSION,
  CURRENCY,
  LEAD_EVENT_SOURCE,
  isTestMode,
  testEventCode,
  get TEST_MODE() { return isTestMode(); },
  hasToken: Boolean(TOKEN),
  get hasTestEventCode() { return Boolean(testEventCode()); },
  EVENT_LABELS,
  isEventLabel,
  datasets,
  datasetsError,
  datasetFor,
  sha256Hex,
  normalizeEmail,
  normalizePhone,
  clampEventTime,
  buildUserData,
  mapLabel,
  buildEvent,
  buildBody,
  eventId,
  send,
  maskSecrets
};

'use strict';

// Sends Meta Conversions API for Business Messaging events when the
// conversation custom attribute `meta_lead_stage` changes.
//
// Stage mapping:
//   Intake        -> LeadSubmitted
//   Qualified     -> QualifiedLead
//   Converted     -> Purchase (requires the contact's order_value_bdt; posts a
//                    private note and sends nothing if it is missing)
//   Lost          -> no event
//   Not qualified -> no event
//
// Where the stage change is read from (Chatwoot v4.20.2):
//   app/listeners/base_listener.rb#extract_changed_attributes builds
//   changed_attributes as an ARRAY of one-key objects:
//     [{ "custom_attributes": { "previous_value": {...}, "current_value": {...} } },
//      { "updated_at": { ... } }]
//
// Channel, read from the webhook payload itself
// (app/presenters/conversations/event_data_presenter.rb):
//   channel "Channel::FacebookPage" -> Messenger, unless the conversation's
//       additional_attributes.type is "instagram_direct_message". Instagram DMs
//       that arrive through a Facebook Page inbox are created that way by
//       app/builders/messages/instagram/messenger/message_builder.rb.
//   channel "Channel::Whatsapp"     -> WhatsApp
//   anything else (website, Instagram, email, SMS, ...) -> nothing is sent.
//
// user_data per channel follows the samples in Meta's "Conversions API for
// Business Messaging" guide. The guide does not label any field as required
// or optional, so the fields in its samples are treated as the minimum, and
// nothing outside them is sent:
//   messenger                  page_id + page_scoped_user_id
//                                page_id: from the inbox (Chatwoot API), env
//                                PAGE_ID only as a fallback
//                                PSID: contact_inbox.source_id in the payload
//   whatsapp, ctwa_clid known  whatsapp_business_account_id + ctwa_clid
//   whatsapp, no ctwa_clid     whatsapp_business_account_id + hashed ph / em,
//                              plus page_id (env PAGE_ID) when set. The guide
//                              says to include page_id on this path whenever
//                              it is known.
// When a required identifier is missing, nothing is sent and a warning is
// logged.
//
// Multi-account: NOT supported yet. Chatwoot API calls (inbox lookup, private
// note) use CHATWOOT_ACCOUNT_ID from the env, PAGE_ID and
// WHATSAPP_BUSINESS_ACCOUNT_ID are single values, and datasets.json maps inbox
// ids only. A webhook from any other account is handled as if it came from
// that one account. Fix this before a second account goes live.

const capi = require('./capi');
const store = require('./store');
const cw = require('./chatwoot');
const settings = require('./settings');
const journey = require('./journey');

const ENABLED = /^true$/i.test(process.env.STAGE_CAPI_ENABLED || 'true');
// DRY_RUN can be changed from the Settings page while running (settings.js).
const isDryRun = () => settings.getShared().current().dryRun;

const PAGE_ID = (process.env.PAGE_ID || '').trim();
const WHATSAPP_BUSINESS_ACCOUNT_ID = (process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();

const STAGE_MAP = {
  intake: 'LeadSubmitted',
  qualified: 'QualifiedLead',
  converted: 'Purchase'
};

const CHANNEL_TYPE_FACEBOOK = 'Channel::FacebookPage';
const CHANNEL_TYPE_WHATSAPP = 'Channel::Whatsapp';
const INSTAGRAM_DM_TYPE = 'instagram_direct_message';

const stats = {
  enabled: ENABLED,
  sent: 0,
  dry_run_count: 0,
  skipped: 0,
  errors: 0,
  last_error: null
};

// --- reading the webhook --------------------------------------------------

// changed_attributes is an array of one-key objects. Returns the
// { previous_value, current_value } pair for `attribute`, or null.
function findChange(changedAttributes, attribute) {
  if (!Array.isArray(changedAttributes)) return null;
  for (const entry of changedAttributes) {
    if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, attribute)) {
      return entry[attribute] || null;
    }
  }
  return null;
}

function stageValue(attrs) {
  if (!attrs || typeof attrs !== 'object') return '';
  const raw = attrs.meta_lead_stage;
  return raw === undefined || raw === null ? '' : String(raw).trim();
}

// The new meta_lead_stage, or null when this webhook did not change it.
function extractStageChange(payload) {
  const change = findChange(payload.changed_attributes, 'custom_attributes');
  if (!change) return null;

  const newStage = stageValue(change.current_value);
  const oldStage = stageValue(change.previous_value);
  if (!newStage || newStage === oldStage) return null;
  return newStage;
}

function detectChannel(payload) {
  const inboxType = payload.channel || null;

  if (inboxType === CHANNEL_TYPE_FACEBOOK) {
    const conversationType = payload.additional_attributes && payload.additional_attributes.type;
    if (conversationType === INSTAGRAM_DM_TYPE) {
      return { channel: null, inboxType, reason: 'Instagram conversation in a Facebook Page inbox' };
    }
    return { channel: 'messenger', inboxType };
  }

  if (inboxType === CHANNEL_TYPE_WHATSAPP) return { channel: 'whatsapp', inboxType };

  return { channel: null, inboxType, reason: 'inbox is not Facebook Messenger or WhatsApp' };
}

// For a Facebook Page inbox, contact_inbox.source_id is the page-scoped user
// id (PSID). The payload carries the whole contact_inbox record.
function psidFromPayload(payload) {
  const contactInbox = payload.contact_inbox;
  if (!contactInbox || typeof contactInbox !== 'object') return null;
  if (contactInbox.inbox_id !== undefined && contactInbox.inbox_id !== null
      && String(contactInbox.inbox_id) !== String(payload.inbox_id)) {
    return null;
  }
  return contactInbox.source_id ? String(contactInbox.source_id).trim() || null : null;
}

// --- page_id --------------------------------------------------------------

// An inbox's page_id never changes, so a successful lookup is kept for the
// life of the process. Failures are not cached, so the next event retries.
const inboxPageIds = new Map();

async function resolvePageId(inboxId, warnings) {
  const cacheKey = String(inboxId);
  if (inboxPageIds.has(cacheKey)) return { pageId: inboxPageIds.get(cacheKey), source: 'inbox' };

  try {
    const inbox = await cw.getInbox(inboxId);
    const pageId = inbox && inbox.channel_type === CHANNEL_TYPE_FACEBOOK && inbox.page_id
      ? String(inbox.page_id).trim()
      : '';
    if (pageId) {
      inboxPageIds.set(cacheKey, pageId);
      return { pageId, source: 'inbox' };
    }
    warnings.push('inbox lookup returned no page_id');
  } catch (err) {
    warnings.push(`inbox lookup failed: ${err.message}`);
  }

  if (PAGE_ID) return { pageId: PAGE_ID, source: 'env' };
  return { pageId: null, source: null };
}

// --- user_data ------------------------------------------------------------

async function buildMessengerUserData(payload, warnings) {
  const psid = psidFromPayload(payload);
  if (!psid) {
    return { skip: 'no_psid', reason: 'contact_inbox.source_id (PSID) is missing from the payload' };
  }

  const { pageId, source } = await resolvePageId(payload.inbox_id, warnings);
  if (!pageId) {
    return { skip: 'no_page_id', reason: 'the inbox gave no page_id and PAGE_ID is not set' };
  }

  return {
    userData: { page_id: pageId, page_scoped_user_id: psid },
    matchPath: `messenger_psid (page_id from ${source})`
  };
}

// Meta: digits only, with the country code. Without a leading "+" the
// country code cannot be trusted, so such a phone is not sent at all.
function hashedPhone(contact, warnings) {
  const raw = String(contact.phone_number || '').trim();
  if (!raw) return null;

  const { digits, hadPlus } = capi.normalizePhone(raw);
  if (!hadPlus) {
    warnings.push('phone has no leading "+" (country code unknown), not sent');
    return null;
  }
  if (digits.length < 8) {
    warnings.push('phone too short after normalisation, not sent');
    return null;
  }
  return capi.sha256Hex(digits);
}

function buildWhatsappUserData(payload, contact, warnings) {
  if (!WHATSAPP_BUSINESS_ACCOUNT_ID) {
    return { skip: 'no_waba_id', reason: 'WHATSAPP_BUSINESS_ACCOUNT_ID is not set' };
  }

  const convAttrs = payload.custom_attributes || {};
  const ctwaClid = convAttrs.ctwa_clid ? String(convAttrs.ctwa_clid).trim() : '';
  if (ctwaClid) {
    return {
      userData: { whatsapp_business_account_id: WHATSAPP_BUSINESS_ACCOUNT_ID, ctwa_clid: ctwaClid },
      matchPath: 'ctwa_clid'
    };
  }

  // No click id: hashed customer information instead. Meta matches this only
  // to ad interactions from the past 7 days, and only in some countries.
  const userData = { whatsapp_business_account_id: WHATSAPP_BUSINESS_ACCOUNT_ID };
  const ph = hashedPhone(contact, warnings);
  if (ph) userData.ph = [ph];
  const email = String(contact.email || '').trim();
  if (email) userData.em = [capi.sha256Hex(capi.normalizeEmail(email))];

  if (!userData.ph && !userData.em) {
    return { skip: 'no_identifier', reason: 'no ctwa_clid, and no usable phone or email to hash' };
  }

  if (PAGE_ID) {
    userData.page_id = PAGE_ID;
  } else {
    warnings.push('PAGE_ID not set: Meta must derive the Page from the dataset, or rejects the event');
  }

  return { userData, matchPath: 'hashed_customer_info' };
}

// --- payload --------------------------------------------------------------

function buildBusinessMessagingEvent({ eventName, eventId, eventTime, messagingChannel, userData, customData }) {
  return {
    event_name: eventName,
    event_time: capi.clampEventTime(eventTime),
    event_id: eventId,
    action_source: 'business_messaging',
    messaging_channel: messagingChannel,
    user_data: userData,
    custom_data: Object.keys(customData).length > 0 ? customData : undefined
  };
}

function buildBody(event) {
  const body = { data: [event] };
  if (capi.isTestMode() && capi.testEventCode()) {
    body.test_event_code = capi.testEventCode();
  }
  return body;
}

// --- handler --------------------------------------------------------------

async function handleStageChangeInner(payload, deliveryId, log) {
  if (!ENABLED) return 'disabled';

  const newStage = extractStageChange(payload);
  if (!newStage) return 'no_stage_change';

  const stageKey = newStage.toLowerCase();
  const eventName = STAGE_MAP[stageKey];
  const accountId = payload.account?.id ?? payload.account_id ?? 0;
  const conversationId = payload.id;
  const inboxId = payload.inbox_id;
  const contact = payload.meta?.sender || {};

  if (!eventName) {
    log('info', {
      msg: 'stage: no event',
      conversation_id: conversationId,
      stage: newStage,
      reason: 'stage does not map to a Meta event'
    });
    stats.skipped += 1;
    return 'no_event_for_stage';
  }

  const { channel, inboxType, reason: channelReason } = detectChannel(payload);
  if (!channel) {
    log('info', {
      msg: 'stage: not sent, unsupported channel',
      conversation_id: conversationId,
      inbox_id: inboxId,
      inbox_type: inboxType,
      stage: newStage,
      event_name: eventName,
      reason: channelReason
    });
    stats.skipped += 1;
    return 'unsupported_channel';
  }

  // Dedup: one stage value sends one event per conversation.
  const storeKey = store.key(accountId, conversationId, `stage:${stageKey}`);
  if (store.isSent(storeKey)) {
    log('info', {
      msg: 'stage: already sent',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName
    });
    return 'already_sent';
  }

  // Purchase requires order_value_bdt
  let customData = {};
  if (eventName === 'Purchase') {
    const raw = (contact.custom_attributes || {}).order_value_bdt;
    const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isFinite(value) || value <= 0) {
      log('warn', {
        msg: 'stage: Purchase not sent',
        conversation_id: conversationId,
        reason: 'order_value_bdt is missing or not a positive number',
        order_value_bdt: raw ?? null
      });
      try {
        await cw.postPrivateNote(conversationId,
          '⚠️ Meta Lead Stage set to "Converted" but order_value_bdt is missing or invalid. ' +
          'The Purchase event was NOT sent to Meta. Set the order value on the contact and change the stage again to retry.'
        );
      } catch (err) {
        log('error', { msg: 'stage: failed to post note', conversation_id: conversationId, error: err.message });
      }
      stats.skipped += 1;
      return 'purchase_no_value';
    }
    customData = { value, currency: capi.CURRENCY };
  }

  const warnings = [];
  const built = channel === 'messenger'
    ? await buildMessengerUserData(payload, warnings)
    : buildWhatsappUserData(payload, contact, warnings);

  if (built.skip) {
    log('warn', {
      msg: 'stage: not sent, missing identifier',
      conversation_id: conversationId,
      inbox_id: inboxId,
      messaging_channel: channel,
      stage: newStage,
      event_name: eventName,
      outcome: built.skip,
      reason: built.reason,
      warnings
    });
    stats.skipped += 1;
    return built.skip;
  }

  const { userData, matchPath } = built;
  const datasetId = capi.datasetFor(inboxId);
  const eventId = `cw-${accountId}-${conversationId}-stage-${stageKey}`;
  const eventTime = Math.floor(Date.now() / 1000);

  const event = buildBusinessMessagingEvent({
    eventName,
    eventId,
    eventTime,
    messagingChannel: channel,
    userData,
    customData
  });
  const body = buildBody(event);

  if (isDryRun()) {
    settings.getShared().recordEvent({ event_name: eventName, stage: newStage, mode: 'dry_run', result: 'dry run: not sent to Meta', conversation_id: conversationId });
    log('info', {
      msg: 'stage: DRY RUN - not sent',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName,
      messaging_channel: channel,
      match_path: matchPath,
      dataset_id: datasetId,
      warnings,
      payload: body
    });
    stats.dry_run_count += 1;
    return 'dry_run';
  }

  // Claim the key before sending. Two webhooks for the same change can arrive
  // together, and both pass the isSent check above while the first is still
  // waiting on Meta. claim() is synchronous, so only one of them gets it.
  // Meta does not deduplicate Business Messaging events, so this matters.
  if (!store.claim(storeKey)) {
    const outcome = store.isSent(storeKey) ? 'already_sent' : 'in_progress';
    log('info', {
      msg: outcome === 'already_sent' ? 'stage: already sent' : 'stage: already being sent by another webhook',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName
    });
    return outcome;
  }

  let result;
  try {
    result = await capi.send(datasetId, body);
  } catch (err) {
    result = { ok: false, status: 0, error: `send threw: ${err.message}` };
  }

  // Always release the claim. After a failure that lets the next stage
  // change retry; after a success markSent has already recorded the key.
  try {
    if (result.ok) {
      store.markSent(storeKey, { event_name: eventName, event_id: eventId, stage: newStage });
    }
  } finally {
    store.release(storeKey);
  }

  settings.getShared().recordEvent({
    event_name: eventName,
    stage: newStage,
    mode: result.ok ? 'sent' : 'failed',
    result: capi.maskSecrets(result.ok ? `sent, HTTP ${result.status}${capi.isTestMode() && capi.testEventCode() ? ' (test event)' : ''}` : `failed: ${result.error || 'HTTP ' + result.status}`),
    conversation_id: conversationId
  });

  if (result.ok) {
    log('info', {
      msg: 'stage: sent',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName,
      event_id: eventId,
      messaging_channel: channel,
      match_path: matchPath,
      dataset_id: datasetId,
      test_mode: capi.TEST_MODE,
      status: result.status,
      meta_response: result.response,
      warnings
    });
    stats.sent += 1;
    return 'sent';
  }

  log('error', {
    msg: 'stage: send failed',
    conversation_id: conversationId,
    stage: newStage,
    event_name: eventName,
    event_id: eventId,
    dataset_id: datasetId,
    status: result.status,
    error: result.error || null,
    meta_response: result.response || null,
    warnings
  });
  stats.errors += 1;
  stats.last_error = result.error || `HTTP ${result.status}`;
  return 'failed';
}

// The handler above, plus a note of what happened in the journey store (order page, customer timeline). The note
// never changes the result and never throws.
async function handleStageChange(payload, deliveryId, log) {
  const outcome = await handleStageChangeInner(payload, deliveryId, log);
  try {
    const stageName = extractStageChange(payload);
    if (stageName && outcome !== 'disabled' && outcome !== 'no_stage_change' && outcome !== 'already_sent' && outcome !== 'in_progress') {
      journey.getShared().recordStage(payload.id, { stage: stageName, eventName: STAGE_MAP[stageName.toLowerCase()] || '', outcome });
    }
  } catch {
    // the journey note is optional
  }
  return outcome;
}

module.exports = {
  handleStageChange,
  extractStageChange,
  detectChannel,
  stats,
  ENABLED,
  STAGE_MAP,
  PAGE_ID,
  WHATSAPP_BUSINESS_ACCOUNT_ID
};

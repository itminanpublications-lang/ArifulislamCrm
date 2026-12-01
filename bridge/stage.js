'use strict';

// Sends Meta Conversions API for Business Messaging events when the
// conversation custom attribute `meta_lead_stage` changes.
//
// Stage mapping:
//   Intake        -> LeadSubmitted
//   Qualified     -> QualifiedLead
//   Converted     -> Purchase (requires order_value_bdt; posts a note if missing)
//   Lost          -> no event
//   Not qualified -> no event
//
// Channel detection: the inbox_id is looked up in MESSENGER_INBOX_IDS.
//   - Present  -> Messenger path  (page_id + page_scoped_user_id from contact_inbox)
//   - Absent   -> WhatsApp path   (ctwa_clid when available, else hashed phone)

const capi = require('./capi');
const store = require('./store');
const cw = require('./chatwoot');

const ENABLED = /^true$/i.test(process.env.STAGE_CAPI_ENABLED || 'true');
const DRY_RUN = /^true$/i.test(process.env.DRY_RUN || 'false');

const PAGE_ID = process.env.PAGE_ID || '';
const WHATSAPP_BUSINESS_ACCOUNT_ID = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '';

const MESSENGER_INBOX_IDS = new Set(
  (process.env.MESSENGER_INBOX_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const STAGE_MAP = {
  intake: 'LeadSubmitted',
  qualified: 'QualifiedLead',
  converted: 'Purchase'
};

const stats = {
  enabled: ENABLED,
  sent: 0,
  dry_run_count: 0,
  skipped: 0,
  errors: 0,
  last_error: null
};

function extractStageChange(payload) {
  const changed = payload.changed_attributes || {};
  if (!changed.custom_attributes) return null;

  const prev = changed.custom_attributes.previous_value || {};
  const curr = changed.custom_attributes.current_value || {};
  const newStage = curr.meta_lead_stage;
  const oldStage = prev.meta_lead_stage;

  if (!newStage || newStage === oldStage) return null;
  return String(newStage).trim();
}

function isMessengerInbox(inboxId) {
  return MESSENGER_INBOX_IDS.has(String(inboxId));
}

function buildMessengerUserData(pageId, pageScopedUserId) {
  const ud = {};
  if (pageId) ud.page_id = pageId;
  if (pageScopedUserId) ud.page_scoped_user_id = pageScopedUserId;
  return ud;
}

function buildWhatsappUserData(wabaId, ctwaClid, contact) {
  if (ctwaClid) {
    const ud = {};
    if (wabaId) ud.whatsapp_business_account_id = wabaId;
    ud.ctwa_clid = ctwaClid;
    return { userData: ud, matchPath: 'ctwa_clid' };
  }

  // Fallback: hashed phone + page_id
  const ud = {};
  if (wabaId) ud.whatsapp_business_account_id = wabaId;
  if (PAGE_ID) ud.page_id = PAGE_ID;

  const phoneRaw = contact.phone_number || '';
  if (phoneRaw) {
    const digits = String(phoneRaw).trim().replace(/\D/g, '').replace(/^0+/, '');
    if (digits.length >= 8) {
      ud.ph = [capi.sha256Hex(digits)];
    }
  }

  const emailRaw = contact.email || '';
  if (emailRaw) {
    ud.em = [capi.sha256Hex(capi.normalizeEmail(emailRaw))];
  }

  return { userData: ud, matchPath: 'hashed_phone' };
}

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
  if (capi.TEST_MODE && capi.hasTestEventCode) {
    body.test_event_code = process.env.META_TEST_EVENT_CODE || '';
  }
  return body;
}

async function handleStageChange(payload, deliveryId, log) {
  if (!ENABLED) return 'disabled';

  const newStage = extractStageChange(payload);
  if (!newStage) return 'no_stage_change';

  const stageKey = newStage.toLowerCase();
  const eventName = STAGE_MAP[stageKey];
  const accountId = payload.account?.id ?? payload.account_id ?? 0;
  const conversationId = payload.id;
  const inboxId = payload.inbox_id;
  const contact = payload.meta?.sender || {};
  const convAttrs = payload.custom_attributes || {};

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

  // Dedup: one stage value sends one event per conversation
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

  // Determine channel and build user_data
  const messenger = isMessengerInbox(inboxId);
  let messagingChannel;
  let userData;
  let matchPath;
  const warnings = [];

  if (messenger) {
    messagingChannel = 'messenger';
    const pageId = PAGE_ID;
    // page_scoped_user_id comes from the contact's source_id for this inbox.
    // The webhook payload does not include contact_inboxes, so we call the API.
    let psid = null;
    if (contact.id) {
      try {
        const inboxes = await cw.getContactInboxes(contact.id);
        const match = (inboxes || []).find((ci) => ci.inbox && ci.inbox.id === inboxId);
        if (match) psid = match.source_id || null;
      } catch (err) {
        warnings.push(`could not fetch contact_inboxes: ${err.message}`);
      }
    }
    if (!psid) warnings.push('no page_scoped_user_id found for this contact and inbox');
    userData = buildMessengerUserData(pageId, psid);
    matchPath = 'messenger_psid';

    if (!pageId) {
      log('warn', {
        msg: 'stage: no PAGE_ID configured',
        conversation_id: conversationId,
        fix: 'set PAGE_ID in bridge/.env'
      });
      stats.skipped += 1;
      return 'no_page_id';
    }
    if (!psid) {
      log('warn', {
        msg: 'stage: no PSID for Messenger contact',
        conversation_id: conversationId,
        contact_id: contact.id,
        warnings
      });
      stats.skipped += 1;
      return 'no_psid';
    }
  } else {
    messagingChannel = 'whatsapp';
    const ctwaClid = convAttrs.ctwa_clid || null;
    const result = buildWhatsappUserData(WHATSAPP_BUSINESS_ACCOUNT_ID, ctwaClid, contact);
    userData = result.userData;
    matchPath = result.matchPath;

    if (!WHATSAPP_BUSINESS_ACCOUNT_ID && !ctwaClid) {
      warnings.push('neither WHATSAPP_BUSINESS_ACCOUNT_ID nor ctwa_clid is available');
    }

    // The no-click-id path needs at least one customer info param
    if (!ctwaClid && !userData.ph && !userData.em) {
      log('warn', {
        msg: 'stage: no identifier for WhatsApp fallback path',
        conversation_id: conversationId,
        reason: 'no ctwa_clid and contact has no phone or email to hash',
        warnings
      });
      stats.skipped += 1;
      return 'no_identifier';
    }
  }

  const datasetId = capi.datasetFor(inboxId);
  const eventId = `cw-${accountId}-${conversationId}-stage-${stageKey}`;
  const eventTime = Math.floor(Date.now() / 1000);

  const event = buildBusinessMessagingEvent({
    eventName,
    eventId,
    eventTime,
    messagingChannel,
    userData,
    customData
  });
  const body = buildBody(event);

  if (DRY_RUN) {
    log('info', {
      msg: 'stage: DRY RUN - not sent',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName,
      messaging_channel: messagingChannel,
      match_path: matchPath,
      dataset_id: datasetId,
      warnings,
      payload: body
    });
    stats.dry_run_count += 1;
    return 'dry_run';
  }

  const result = await capi.send(datasetId, body);
  if (result.ok) {
    store.markSent(storeKey, { event_name: eventName, event_id: eventId, stage: newStage });
    log('info', {
      msg: 'stage: sent',
      conversation_id: conversationId,
      stage: newStage,
      event_name: eventName,
      event_id: eventId,
      messaging_channel: messagingChannel,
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

module.exports = {
  handleStageChange,
  extractStageChange,
  isMessengerInbox,
  stats,
  ENABLED,
  STAGE_MAP,
  PAGE_ID,
  WHATSAPP_BUSINESS_ACCOUNT_ID
};

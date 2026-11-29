'use strict';

// Lead source tracking for Click-to-WhatsApp ads.
//
// When someone taps a Click-to-WhatsApp ad, Meta attaches a `referral` object
// to the first inbound message. Chatwoot keeps it verbatim - see
// app/services/whatsapp/incoming_message_service_helpers.rb:93, which does
// `message[:referral].to_h.deep_stringify_keys` with no field filtering - and
// stores it at messages.content_attributes['referral']. Message#webhook_data
// includes content_attributes, so a `message_created` webhook delivers the
// whole thing without Chatwoot needing any change.
//
// What this does with it:
//   conversation.fb_ad_id          <- referral.source_id
//   conversation.ctwa_clid         <- referral.ctwa_clid   (raw, never hashed)
//   conversation.fb_ad_source_url  <- referral.source_url
//   contact.lead_source            <- derived, ONLY if the contact has none
//
// The ad fields go on the conversation on purpose: one contact can click
// several ads over time, and on the contact each new click would overwrite the
// last, so a later conversion would point at the wrong ad.
//
// ctwa_clid is never written to the log, only reported as present or absent.
// It identifies a person's ad click.
//
// This path never touches the CAPI label logic. server.js routes
// message_created here and returns; handleConversationUpdated is not called.

const cw = require('./chatwoot');

const ENABLED = /^true$/i.test(process.env.REFERRAL_ENABLED || 'true');

const stats = {
  enabled: ENABLED,
  captured: 0,
  lead_source_set: 0,
  lead_source_kept: 0,
  last_captured_at: null,
  last_error: null
};

// Meta's referral.source_type is "ad" or "post" in the samples, but the full
// set of values is not documented, so anything unrecognised becomes "Other"
// rather than being guessed at.
//
// The instagram.com check comes first: a Click-to-WhatsApp ad placed on
// Instagram still arrives as source_type "ad", and the source_url is the only
// thing that distinguishes it.
function mapLeadSource(referral) {
  const sourceUrl = String(referral.source_url || '').toLowerCase();
  if (sourceUrl.includes('instagram.com')) return 'Instagram';

  const sourceType = String(referral.source_type || '').trim().toLowerCase();
  if (sourceType === 'ad') return 'Facebook Ads';
  if (sourceType === 'post') return 'Facebook Organic';
  return 'Other';
}

function hasReferral(payload) {
  const referral = payload && payload.content_attributes && payload.content_attributes.referral;
  if (!referral || typeof referral !== 'object' || Array.isArray(referral)) return null;
  return Object.keys(referral).length > 0 ? referral : null;
}

async function handleMessageCreated(payload, deliveryId, log) {
  if (!ENABLED) return 'disabled';

  // Only an inbound customer message can carry an ad referral. An agent reply
  // or a private note never does.
  if (payload.message_type !== 'incoming') return 'not_incoming';

  const referral = hasReferral(payload);
  if (!referral) return 'no_referral';

  // conversation.id in a webhook payload is the display_id, which is what the
  // API addresses conversations by.
  const conversationId = payload.conversation && payload.conversation.id;
  // For an incoming message the sender IS the contact.
  const contactId = (payload.sender && payload.sender.id)
    || (payload.conversation && payload.conversation.meta
        && payload.conversation.meta.sender && payload.conversation.meta.sender.id);

  if (!conversationId || !contactId) {
    log('warn', {
      msg: 'referral not captured',
      reason: 'payload has no conversation id or contact id',
      delivery_id: deliveryId || null,
      conversation_id: conversationId || null,
      contact_id: contactId || null
    });
    return 'incomplete_payload';
  }

  const adId = referral.source_id ? String(referral.source_id) : null;
  const clickId = referral.ctwa_clid ? String(referral.ctwa_clid) : null;
  const sourceUrl = referral.source_url ? String(referral.source_url) : null;

  // 1. The ad fields, on the conversation. merge: true inside the client, so
  //    follow_up_date and follow_up_note are not disturbed.
  const conversationAttributes = {};
  if (adId) conversationAttributes.fb_ad_id = adId;
  if (clickId) conversationAttributes.ctwa_clid = clickId;
  if (sourceUrl) conversationAttributes.fb_ad_source_url = sourceUrl;

  if (Object.keys(conversationAttributes).length > 0) {
    await cw.setConversationCustomAttributes(conversationId, conversationAttributes);
  }

  // 2. lead_source, on the contact, and only when the contact has none. An
  //    agent's own choice is never overwritten.
  const leadSource = mapLeadSource(referral);
  const contact = await cw.getContact(contactId);
  const existing = contact && contact.custom_attributes
    ? contact.custom_attributes.lead_source
    : null;
  const alreadySet = existing !== undefined && existing !== null && String(existing).trim() !== '';

  if (alreadySet) {
    stats.lead_source_kept += 1;
  } else {
    await cw.updateContactCustomAttributes(contactId, { lead_source: leadSource });
    stats.lead_source_set += 1;
  }

  stats.captured += 1;
  stats.last_captured_at = new Date().toISOString();

  log('info', {
    msg: 'referral captured',
    delivery_id: deliveryId || null,
    conversation_id: conversationId,
    contact_id: contactId,
    source_type: referral.source_type || null,
    source_url: sourceUrl,
    fb_ad_id: adId,
    // Deliberately present/absent only: this identifies a person's ad click.
    ctwa_clid_present: Boolean(clickId),
    lead_source: leadSource,
    lead_source_action: alreadySet ? 'kept existing' : 'set',
    existing_lead_source: alreadySet ? String(existing) : null
  });

  return alreadySet ? 'captured_lead_source_kept' : 'captured_lead_source_set';
}

module.exports = { handleMessageCreated, mapLeadSource, stats, ENABLED };

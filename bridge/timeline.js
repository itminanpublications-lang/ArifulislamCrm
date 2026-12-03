'use strict';

// The customer journey timeline of the Lead Panel (GET /panel/api/timeline): one list in time order made of
//   * the ad the customer came from (conversation attributes written by referral.js),
//   * the first message the customer sent,
//   * every lead stage change the bridge saw (journey.js) with what happened to the Meta event,
//   * label and assignment changes (Chatwoot's own "activity" messages),
//   * calls (private notes about WhatsApp calls) and the other private notes,
//   * the order (the sales ledger row).
// Pure function; the route is panel-orders.js. Message text is cut short and never contains a phone number
// we did not already show the agent in the conversation.

const MAX_TEXT = 160;
const MAX_EVENTS = 300;

function clip(value, max = MAX_TEXT) {
  const text = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Chatwoot sends unix seconds; the bridge's own rows carry ISO text.
function toIso(value) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    const ms = n < 1e12 ? n * 1000 : n;
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function classifyActivity(text) {
  if (/label/i.test(text)) return 'label';
  if (/assign/i.test(text)) return 'assignment';
  if (/resolved|reopened|snoozed|status/i.test(text)) return 'status';
  return null;
}

// "ctwa_clid" is shown only as its start: enough to compare with Meta's reports, not enough to reuse.
function maskClickId(value) {
  const text = String(value || '');
  return text.length > 12 ? `${text.slice(0, 12)}…` : text;
}

function buildTimeline({ conversation, messages, journey, order }) {
  const events = [];
  const conv = conversation && typeof conversation === 'object' ? conversation : {};
  const attrs = conv.custom_attributes && typeof conv.custom_attributes === 'object' ? conv.custom_attributes : {};
  const sender = (conv.meta && conv.meta.sender) || {};
  const contactAttrs = sender.custom_attributes && typeof sender.custom_attributes === 'object' ? sender.custom_attributes : {};
  const createdAt = toIso(conv.created_at);

  if (attrs.fb_ad_id || attrs.ctwa_clid || attrs.fb_ad_source_url || contactAttrs.lead_source) {
    const parts = [];
    if (contactAttrs.lead_source) parts.push(`source: ${clip(contactAttrs.lead_source, 60)}`);
    if (attrs.fb_ad_id) parts.push(`ad id: ${clip(attrs.fb_ad_id, 60)}`);
    if (attrs.ctwa_clid) parts.push(`click id: ${maskClickId(attrs.ctwa_clid)}`);
    if (attrs.fb_ad_source_url) parts.push(`ad link: ${clip(attrs.fb_ad_source_url, 120)}`);
    events.push({ at: createdAt, kind: 'ad', title: 'Came from an ad', detail: parts.join(' · ') });
  }

  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m === 'object').slice().sort((a, b) => Number(a.created_at) - Number(b.created_at));
  const firstIncoming = list.find((m) => Number(m.message_type) === 0 && !m.private && clip(m.content));
  if (firstIncoming) events.push({ at: toIso(firstIncoming.created_at), kind: 'first_message', title: 'First message from the customer', detail: clip(firstIncoming.content) });

  for (const m of list) {
    const at = toIso(m.created_at);
    const content = clip(m.content);
    if (Number(m.message_type) === 2) {
      const kind = classifyActivity(content);
      if (kind) events.push({ at, kind, title: kind === 'label' ? 'Label' : kind === 'assignment' ? 'Assignment' : 'Status', detail: content });
    } else if (m.private && content) {
      const isCall = /\bcall/i.test(content);
      events.push({ at, kind: isCall ? 'call' : 'note', title: isCall ? 'Call' : 'Private note', detail: content });
    }
  }

  const stages = journey && Array.isArray(journey.stages) ? journey.stages : [];
  for (const stage of stages) {
    let detail = '';
    if (stage.event) detail = `Meta event ${stage.event}: ${stage.outcome === 'sent' ? 'sent' : stage.outcome === 'failed' ? 'FAILED' : stage.outcome === 'dry_run' ? 'dry run, not sent' : 'not sent'}`;
    events.push({ at: toIso(stage.at), kind: 'stage', title: `Stage: ${clip(stage.stage, 60)}`, detail });
  }

  if (order && typeof order === 'object') {
    events.push({
      at: toIso(order.confirmed_at), kind: 'order', title: 'Order confirmed',
      detail: `${Number(order.value_bdt) || 0} BDT · ${clip(order.assignee_name || 'unassigned', 60)}`
    });
    if (order.status === 'cancelled' && order.cancelled_at) events.push({ at: toIso(order.cancelled_at), kind: 'order', title: 'Order cancelled', detail: '' });
  }

  return events
    .filter((event) => event.at)
    .map((event, index) => ({ ...event, index }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.index - b.index)
    .slice(0, MAX_EVENTS)
    .map(({ index, ...event }) => event);
}

module.exports = { MAX_EVENTS, toIso, clip, classifyActivity, maskClickId, buildTimeline };

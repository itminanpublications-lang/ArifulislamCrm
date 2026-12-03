'use strict';

// Our own simple first-response SLA (not Chatwoot's paid SLA feature). Pure helpers, shared by the bridge and the
// pages (UMD, no DOM). A target is a number of minutes per inbox; the clock runs from the conversation's
// creation to the first reply of an agent (Chatwoot's own first_reply_created_at), around the clock (no
// business hours).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SlaLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN_MINUTES = 1;
  const MAX_MINUTES = 7 * 24 * 60;
  const MAX_TARGETS = 200;
  const MINUTE = 60 * 1000;

  // The number of minutes, or null when it is not a whole number from 1 to 10080.
  function parseMinutes(value) {
    if (typeof value === 'string' && !/^\s*\d{1,5}\s*$/.test(value)) return null;
    const n = typeof value === 'string' ? Number(value) : value;
    return Number.isInteger(n) && n >= MIN_MINUTES && n <= MAX_MINUTES ? n : null;
  }

  // Chatwoot sends times as unix seconds or as ISO text; 0 / null / '' mean "never".
  function toMs(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) return null;
      return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === 'string' && value.trim()) {
      if (/^\d+$/.test(value.trim())) return toMs(Number(value.trim()));
      const ms = Date.parse(value);
      return Number.isNaN(ms) ? null : ms;
    }
    return null;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / MINUTE));
    if (total < 60) return `${total}m`;
    const days = Math.floor(total / 1440);
    const hours = Math.floor((total % 1440) / 60);
    const minutes = total % 60;
    if (days > 0) return `${days}d ${hours}h`;
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }

  // conversation: {created_at, first_reply_created_at}; targetMinutes: number or null.
  // state: none (no target / no start time), running (time left), breached (open past the target),
  //        met (replied in time), missed (replied, but late).
  function evaluate(conversation, targetMinutes, nowMs) {
    const target = parseMinutes(targetMinutes);
    const created = toMs(conversation && conversation.created_at);
    if (target === null || created === null) return { state: 'none', label: '' };
    const limit = target * MINUTE;
    const replied = toMs(conversation.first_reply_created_at);
    if (replied !== null) {
      const took = Math.max(0, replied - created);
      return took <= limit
        ? { state: 'met', ms: took, label: `Replied in ${formatDuration(took)}` }
        : { state: 'missed', ms: took - limit, label: `Replied late (${formatDuration(took)})` };
    }
    const elapsed = Math.max(0, nowMs - created);
    if (elapsed <= limit) return { state: 'running', ms: limit - elapsed, label: `SLA ${formatDuration(limit - elapsed)} left` };
    return { state: 'breached', ms: elapsed - limit, label: `Breached ${formatDuration(elapsed - limit)}` };
  }

  // The open conversations with no first reply that are past their inbox's target, most overdue first.
  // targets: {"<inboxId>": minutes}
  function breachedList(conversations, targets, nowMs) {
    const out = [];
    const map = targets && typeof targets === 'object' ? targets : {};
    for (const c of Array.isArray(conversations) ? conversations : []) {
      if (!c || c.status !== 'open') continue;
      const result = evaluate(c, map[String(c.inbox_id)], nowMs);
      if (result.state !== 'breached') continue;
      out.push({
        id: c.id,
        inboxId: c.inbox_id,
        name: (c.meta && c.meta.sender && c.meta.sender.name) || '',
        agent: (c.meta && c.meta.assignee && c.meta.assignee.name) || '',
        overMs: result.ms,
        over: formatDuration(result.ms),
        waiting: formatDuration(nowMs - toMs(c.created_at))
      });
    }
    out.sort((a, b) => b.overMs - a.overMs);
    return out;
  }

  return { MIN_MINUTES, MAX_MINUTES, MAX_TARGETS, parseMinutes, toMs, formatDuration, evaluate, breachedList };
});

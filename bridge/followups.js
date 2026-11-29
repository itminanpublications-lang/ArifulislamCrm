'use strict';

// Follow-up reminders.
//
// Agents set two conversation custom attributes in Chatwoot:
//   follow_up_date (date) - when to be reminded
//   follow_up_note (text) - what to do then
//
// This job runs shortly after startup and then every FOLLOWUP_INTERVAL_MINUTES.
// For each conversation whose follow_up_date is today or earlier in Asia/Dhaka
// it reopens the conversation if it is resolved or snoozed, adds the
// "follow-up-due" label, and posts a PRIVATE note that @mentions the assigned
// agent (or says Unassigned) along with follow_up_note.
//
// Nothing is ever sent to the customer. The note is private, and Chatwoot drops
// private messages before any channel delivery
// (Base::SendOnChannelService#invalid_message?).
//
// Remembering what was already done: the state key is
// "{account}:{conversation}:{follow_up_date}". So a given date reminds exactly
// once, and moving the date to a later day produces a new key and therefore a
// new reminder. No npm packages: node:fs, node:path, global fetch and Intl only.

const fs = require('node:fs');
const path = require('node:path');

const cw = require('./chatwoot');

const ENABLED = /^true$/i.test(process.env.FOLLOWUP_ENABLED || 'true');
const INTERVAL_MIN = Number(process.env.FOLLOWUP_INTERVAL_MINUTES || 15);
const STARTUP_DELAY_S = Number(process.env.FOLLOWUP_STARTUP_DELAY_SECONDS || 10);
const TIMEZONE = process.env.FOLLOWUP_TIMEZONE || 'Asia/Dhaka';
const LABEL = process.env.FOLLOWUP_LABEL || 'follow-up-due';
const MAX_PER_RUN = Number(process.env.FOLLOWUP_MAX_PER_RUN || 50);
const STATE_FILE = process.env.FOLLOWUP_STATE_FILE || '/state/followups.json';
const MAX_PAGES = 40;

// --- state ----------------------------------------------------------------

let done = {};

function stateKey(accountId, conversationId, dueDate) {
  return `${accountId}:${conversationId}:${dueDate}`;
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    done = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    done = {};
  }
  return Object.keys(done).length;
}

// Temp file then rename, so a crash mid-write cannot leave a truncated file.
function persistState() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(done, null, 0), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

// --- dates ----------------------------------------------------------------

// Today where the agents are, as yyyy-mm-dd. en-CA formats in exactly that
// order. node:22-alpine ships full ICU, so Asia/Dhaka resolves properly.
function todayIn(timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isIsoDate(value) {
  const m = ISO_DATE.exec(String(value || ''));
  if (!m) return false;
  const d = new Date(`${m[0]}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === m[0];
}

// Pure date arithmetic on a UTC anchor: no local zone, no DST involvement.
function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso, toIso) {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

// A date attribute set through the UI is a plain yyyy-mm-dd, but a value written
// through the API could carry a time. Keep only the date part.
function normalizeDueDate(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const candidate = text.slice(0, 10);
  return isIsoDate(candidate) ? candidate : null;
}

// --- the note -------------------------------------------------------------

// Mentions are parsed out of the message body by Messages::MentionService,
// which scans for (mention://user/{id}/{name}) and requires message.private?.
// The name is URL-encoded so a ")" in a display name cannot break the pattern.
//
// Worth knowing: MentionService only notifies users who are account
// administrators or members of that inbox (valid_mentionable_user_ids). A
// mention of anyone else is dropped silently.
function buildNote(dueDate, today, note, assignee) {
  const who = assignee && assignee.id
    ? `[@${assignee.name}](mention://user/${assignee.id}/${encodeURIComponent(assignee.name)})`
    : 'Unassigned';

  const overdueDays = daysBetween(dueDate, today);
  const when = overdueDays <= 0
    ? `follow-up due today (${dueDate})`
    : `follow-up overdue since ${dueDate} (${overdueDays} day${overdueDays === 1 ? '' : 's'})`;

  const body = String(note || '').trim() || 'No follow-up note was set.';

  return `${who} — ${when}.\n\n${body}\n\n— automatic reminder`;
}

// --- one conversation -----------------------------------------------------

async function remind(conversation, today, log) {
  // The conversation partial renders `json.id conversation.display_id`, and the
  // API addresses conversations by display_id, so this is the right id to use.
  const displayId = conversation.id;
  const attrs = conversation.custom_attributes || {};
  const dueDate = normalizeDueDate(attrs.follow_up_date);

  if (!dueDate) {
    log('warn', {
      msg: 'follow-up skipped',
      conversation_id: displayId,
      reason: 'follow_up_date is not a yyyy-mm-dd date',
      value: String(attrs.follow_up_date || '').slice(0, 40)
    });
    return 'bad_date';
  }

  const key = stateKey(cw.ACCOUNT_ID, displayId, dueDate);
  if (Object.prototype.hasOwnProperty.call(done, key)) return 'already_reminded';

  const assigneeRaw = (conversation.meta || {}).assignee;
  const assigneeType = (conversation.meta || {}).assignee_type;
  // Only a human assignee is worth mentioning; an AgentBot assignee cannot be.
  const assignee = assigneeRaw && assigneeRaw.id && assigneeType !== 'AgentBot'
    ? { id: assigneeRaw.id, name: assigneeRaw.name || assigneeRaw.available_name || `agent ${assigneeRaw.id}` }
    : null;

  // 1. Reopen first, so the note lands on an open conversation. A private note
  //    does not reopen anything by itself: Message#reopen_conversation bails
  //    with `return unless incoming?`.
  const wasStatus = conversation.status;
  let reopened = false;
  if (wasStatus === 'resolved' || wasStatus === 'snoozed') {
    await cw.reopen(displayId);
    reopened = true;
  }

  // 2. Add the label, preserving the ones already there.
  const existing = await cw.getLabels(displayId);
  let labelAdded = false;
  if (!existing.includes(LABEL)) {
    await cw.setLabels(displayId, [...existing, LABEL]);
    labelAdded = true;
  }

  // 3. The private note.
  const content = buildNote(dueDate, today, attrs.follow_up_note, assignee);
  const message = await cw.postPrivateNote(displayId, content);

  // Only mark it done once all three steps have succeeded. A failure anywhere
  // above throws, leaves the key unset, and the next run retries.
  done[key] = {
    at: new Date().toISOString(),
    due_date: dueDate,
    message_id: message && message.id ? message.id : null
  };
  persistState();

  log('info', {
    msg: 'follow-up reminded',
    conversation_id: displayId,
    due_date: dueDate,
    days_overdue: Math.max(0, daysBetween(dueDate, today)),
    assignee_id: assignee ? assignee.id : null,
    mentioned: Boolean(assignee),
    status_before: wasStatus,
    reopened,
    label_added: labelAdded,
    private_note_id: message && message.id ? message.id : null
  });

  return 'reminded';
}

// --- diagnosing a poisoned filter query -----------------------------------

// The filter compiles to (custom_attributes ->> 'follow_up_date')::date. One
// conversation holding a non-date string there makes Postgres raise, and the
// whole query fails - so no reminders go out at all. conversations#index does
// not cast, so it can still be read to name the culprit.
async function diagnoseBadDates(log) {
  let found = 0;
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await cw.listConversations(page);
      const items = (body && body.data && body.data.payload) || [];
      if (items.length === 0) break;

      for (const conversation of items) {
        const raw = (conversation.custom_attributes || {}).follow_up_date;
        if (raw === undefined || raw === null || String(raw).trim() === '') continue;
        if (normalizeDueDate(raw)) continue;
        found += 1;
        log('error', {
          msg: 'follow-up filter blocked by a bad follow_up_date value',
          conversation_id: conversation.id,
          value: String(raw).slice(0, 60),
          fix: 'clear or correct Follow-up date on this conversation'
        });
      }
    }
  } catch (err) {
    log('error', {
      msg: 'could not diagnose the bad follow_up_date value',
      error: err.message,
      status: err.status || null
    });
    return found;
  }

  if (found === 0) {
    log('error', {
      msg: 'follow-up filter failed but every follow_up_date value looks valid',
      hint: 'the cause is not a bad date value; see the filter error above'
    });
  }
  return found;
}

// --- a run ----------------------------------------------------------------

const stats = {
  enabled: ENABLED,
  interval_minutes: INTERVAL_MIN,
  timezone: TIMEZONE,
  runs: 0,
  last_run_at: null,
  last_run_ok: null,
  last_error: null,
  last_reminded: 0,
  reminded_total: 0
};

let running = false;

async function runOnce(log) {
  if (running) {
    log('warn', { msg: 'follow-up run skipped', reason: 'previous run still in progress' });
    return;
  }
  running = true;

  const today = todayIn(TIMEZONE);
  const upperExclusive = addDays(today, 1);
  const started = Date.now();

  let scanned = 0;
  let reminded = 0;
  let skipped = 0;
  let failed = 0;

  try {
    let page = 1;
    let capped = false;

    for (; page <= MAX_PAGES; page += 1) {
      let body;
      try {
        body = await cw.filterByFollowUpDateBefore(upperExclusive, page);
      } catch (err) {
        log('error', {
          msg: 'follow-up filter query failed',
          page,
          error: err.message,
          status: err.status || null,
          body: typeof err.body === 'string' ? err.body.slice(0, 300) : err.body
        });
        await diagnoseBadDates(log);
        throw err;
      }

      const items = (body && body.payload) || [];
      if (items.length === 0) break;
      scanned += items.length;

      for (const conversation of items) {
        if (reminded >= MAX_PER_RUN) {
          capped = true;
          break;
        }
        try {
          const outcome = await remind(conversation, today, log);
          if (outcome === 'reminded') reminded += 1;
          else skipped += 1;
        } catch (err) {
          failed += 1;
          log('error', {
            msg: 'follow-up failed',
            conversation_id: conversation.id,
            error: err.message,
            status: err.status || null,
            body: typeof err.body === 'string' ? err.body.slice(0, 300) : err.body,
            note: 'not marked as reminded, so the next run retries it'
          });
        }
      }

      if (capped) {
        log('warn', {
          msg: 'follow-up run capped',
          max_per_run: MAX_PER_RUN,
          note: 'the rest are picked up on the next run'
        });
        break;
      }
    }

    stats.last_run_ok = true;
    stats.last_error = null;
  } catch (err) {
    stats.last_run_ok = false;
    stats.last_error = err.message;
  } finally {
    running = false;
    stats.runs += 1;
    stats.last_run_at = new Date().toISOString();
    stats.last_reminded = reminded;
    stats.reminded_total = Object.keys(done).length;

    log('info', {
      msg: 'follow-up run finished',
      today,
      due_on_or_before: today,
      scanned,
      reminded,
      skipped,
      failed,
      ok: stats.last_run_ok,
      ms: Date.now() - started
    });
  }
}

function start(log) {
  const loaded = loadState();
  stats.reminded_total = loaded;

  if (!ENABLED) {
    log('warn', { msg: 'follow-up reminders disabled', reason: 'FOLLOWUP_ENABLED is not true' });
    return;
  }
  if (!cw.hasAdminToken || !cw.hasBotToken) {
    log('error', {
      msg: 'follow-up reminders cannot start',
      admin_token_present: cw.hasAdminToken,
      bot_token_present: cw.hasBotToken,
      reason: 'both CHATWOOT_ADMIN_TOKEN and CHATWOOT_BOT_TOKEN are required'
    });
    return;
  }

  log('info', {
    msg: 'follow-up reminders scheduled',
    interval_minutes: INTERVAL_MIN,
    startup_delay_seconds: STARTUP_DELAY_S,
    timezone: TIMEZONE,
    today: todayIn(TIMEZONE),
    label: LABEL,
    max_per_run: MAX_PER_RUN,
    state_file: STATE_FILE,
    state_records: loaded
  });

  // Let Chatwoot finish booting before the first query.
  setTimeout(() => {
    runOnce(log).catch((err) => log('error', { msg: 'follow-up run crashed', error: err.message }));
  }, STARTUP_DELAY_S * 1000).unref();

  setInterval(() => {
    runOnce(log).catch((err) => log('error', { msg: 'follow-up run crashed', error: err.message }));
  }, INTERVAL_MIN * 60 * 1000);
}

module.exports = {
  start,
  runOnce,
  stats,
  loadState,
  todayIn,
  addDays,
  daysBetween,
  isIsoDate,
  normalizeDueDate,
  buildNote,
  STATE_FILE,
  LABEL,
  TIMEZONE
};

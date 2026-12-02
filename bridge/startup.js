'use strict';

// Start-up safety for the container.
//
// server.js requires this file FIRST, so normalizeEnv() runs before any other
// bridge module reads process.env.
//
// The goal: a missing or wrong setting must never crash-loop the container.
// The bridge starts, answers /healthz, says in the log exactly which variables
// are missing and what that switches off, and keeps running the parts that can
// still work. Only variable NAMES are ever logged, never their values.

const fs = require('node:fs');
const path = require('node:path');

// docs/bridge-service-snippet.yaml ships every secret as CHANGE_ME. A value
// that was never replaced is treated exactly like a value that was never set.
const PLACEHOLDER = /^\s*CHANGE_ME/i;

// Numbers the bridge feeds to setInterval / listen / limits. Number('abc') is
// NaN, and setInterval(fn, NaN) fires every millisecond, so a typo here would
// hammer Chatwoot. A bad value is dropped and the built-in default is used.
const NUMERIC_VARS = {
  PORT: { min: 1, max: 65535, integer: true },
  REPORT_PORT: { min: 1, max: 65535, integer: true },
  SIGNATURE_MAX_AGE_SECONDS: { min: 1 },
  CHATWOOT_ACCOUNT_ID: { min: 1, integer: true },
  CHATWOOT_TIMEOUT_MS: { min: 1 },
  FOLLOWUP_INTERVAL_MINUTES: { min: 1 },
  FOLLOWUP_STARTUP_DELAY_SECONDS: { min: 0 },
  FOLLOWUP_MAX_PER_RUN: { min: 1, integer: true },
  REPORT_MAX_FAILURES: { min: 1, integer: true },
  REPORT_BLOCK_MINUTES: { min: 1 }
};

function isGoodNumber(raw, rule) {
  const text = String(raw).trim();
  if (text === '') return true;
  const value = Number(text);
  if (!Number.isFinite(value)) return false;
  if (rule.integer && !Number.isInteger(value)) return false;
  if (rule.min !== undefined && value < rule.min) return false;
  if (rule.max !== undefined && value > rule.max) return false;
  return true;
}

// Blanks unreplaced CHANGE_ME values and removes unusable numbers.
// Returns the NAMES it touched, for the start-up log.
function normalizeEnv(env = process.env) {
  const placeholders = [];
  for (const name of Object.keys(env)) {
    const value = env[name];
    if (typeof value === 'string' && PLACEHOLDER.test(value)) {
      env[name] = '';
      placeholders.push(name);
    }
  }

  const invalid = [];
  for (const [name, rule] of Object.entries(NUMERIC_VARS)) {
    const value = env[name];
    if (typeof value === 'string' && !isGoodNumber(value, rule)) {
      delete env[name];
      invalid.push(name);
    }
  }

  return { placeholders: placeholders.sort(), invalid: invalid.sort() };
}

// --- checks ---------------------------------------------------------------

const isSet = (env, name) => String(env[name] || '').trim() !== '';
const missingOf = (env, names) => names.filter((name) => !isSet(env, name));
const isFalse = (env, name, fallback = 'true') =>
  !/^true$/i.test(String(env[name] === undefined || env[name] === '' ? fallback : env[name]));

// Returns null when `dir` can be written to, else a short reason.
function probeWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return null;
  } catch (err) {
    return err.code || err.message;
  }
}

// Pure apart from `probe`, so the tests can drive it. ctx:
//   datasetConfigured  true when capi.js found at least one dataset id
//   datasetsError      parse error text from capi.js, or null
function configCheck(env, ctx = {}, probe = probeWritable) {
  const problems = [];
  const add = (level, feature, missing, effect, fix) =>
    problems.push({ level, feature, missing, effect, fix });

  // 1. Webhook receiver
  const noSecret = missingOf(env, ['CHATWOOT_WEBHOOK_SECRET']);
  if (noSecret.length) {
    add('error', 'webhook', noSecret,
      'Every webhook from Chatwoot is rejected with 401, so no stage events, ledger rows or lead-source capture happen.',
      'Set CHATWOOT_WEBHOOK_SECRET to the SECRET value printed in the init container logs.');
  }

  // 2. Chatwoot API tokens
  const noTokens = missingOf(env, ['CHATWOOT_ADMIN_TOKEN', 'CHATWOOT_BOT_TOKEN']);
  if (noTokens.length) {
    add('error', 'chatwoot_api', noTokens,
      'Follow-up reminders cannot start, ad lead-source capture fails, and the private notes and Messenger page_id lookup are unavailable.',
      'Set CHATWOOT_ADMIN_TOKEN and CHATWOOT_BOT_TOKEN from the ADMINTOKEN and BOTTOKEN lines in the init container logs.');
  }

  // 3. Meta events
  if (!isFalse(env, 'STAGE_CAPI_ENABLED')) {
    const dryRun = /^true$/i.test(String(env.DRY_RUN || 'false'));
    const noMeta = missingOf(env, ['META_ACCESS_TOKEN']);
    if (noMeta.length) {
      add(dryRun ? 'warn' : 'error', 'meta_events', noMeta,
        dryRun
          ? 'DRY_RUN is true, so nothing is sent anyway.'
          : 'No event can be sent to Meta.',
        'Set META_ACCESS_TOKEN to a Meta system-user token.');
    }
    if (!ctx.datasetConfigured) {
      add(dryRun ? 'warn' : 'error', 'meta_dataset', ['META_DATASET_ID'],
        dryRun
          ? 'DRY_RUN is true, so nothing is sent anyway.'
          : 'No event can be sent: there is no Meta dataset id.',
        'Set META_DATASET_ID (and META_DATASET_BY_INBOX if Messenger and WhatsApp use different datasets).');
    }
    if (ctx.datasetsError) {
      add('error', 'meta_dataset', ['META_DATASET_BY_INBOX'],
        `The dataset configuration could not be read: ${ctx.datasetsError}`,
        'META_DATASET_BY_INBOX must be JSON like {"7":"123456789"}.');
    }
    const noWaba = missingOf(env, ['WHATSAPP_BUSINESS_ACCOUNT_ID']);
    if (noWaba.length) {
      add('warn', 'meta_whatsapp', noWaba,
        'WhatsApp events are skipped. Messenger events are not affected.',
        'Set WHATSAPP_BUSINESS_ACCOUNT_ID to your WhatsApp Business Account id.');
    }
    const noPage = missingOf(env, ['PAGE_ID']);
    if (noPage.length) {
      add('warn', 'meta_page', noPage,
        'Messenger events rely on the page_id read from the Chatwoot inbox, and WhatsApp events without a click id lose page_id.',
        'Set PAGE_ID to your Facebook Page id (used as a fallback).');
    }
    const testModeOn = !isFalse(env, 'TEST_MODE');
    if (!dryRun && !noMeta.length && testModeOn && !isSet(env, 'META_TEST_EVENT_CODE')) {
      add('warn', 'meta_test_mode', ['META_TEST_EVENT_CODE'],
        'TEST_MODE is true but there is no test event code, so events are sent to Meta as REAL events.',
        'Set META_TEST_EVENT_CODE from Events Manager > Test events, or keep DRY_RUN=true while testing.');
    }
  }

  // 3b. WhatsApp call permission (Lead Panel, Phase 1). Off unless the flag is true.
  if (/^true$/i.test(String(env.WHATSAPP_CALLS_ENABLED || 'false').trim())) {
    const noCalls = missingOf(env, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']);
    if (noCalls.length) {
      add('error', 'whatsapp_calls', noCalls,
        'WHATSAPP_CALLS_ENABLED is true but a setting is missing, so the call-permission box stays OFF.',
        'Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID, or set WHATSAPP_CALLS_ENABLED=false.');
    } else {
      const noInbox = missingOf(env, ['WHATSAPP_INBOX_ID']);
      if (noInbox.length) {
        add('warn', 'whatsapp_calls_inbox', noInbox,
          'Without it, a conversation in ANY WhatsApp inbox is accepted, and the request is sent from the one configured number.',
          'Set WHATSAPP_INBOX_ID to the Chatwoot inbox id of the WhatsApp number in WHATSAPP_PHONE_NUMBER_ID.');
      }
      if (!isSet(env, 'CHATWOOT_BOT_TOKEN')) {
        add('warn', 'whatsapp_calls_note', ['CHATWOOT_BOT_TOKEN'],
          'The request is sent, but no private note is added to the conversation.',
          'Set CHATWOOT_BOT_TOKEN (the BOTTOKEN line in the init container logs).');
      }
      if (!isSet(env, 'WHATSAPP_APP_SECRET')) {
        add('warn', 'whatsapp_calls_webhook', ['WHATSAPP_APP_SECRET'],
          'WhatsApp CALLING stays off (the call-permission box still works): the calls webhooks from Meta cannot be verified, so the webhook route only passes them through to Chatwoot.',
          'Set WHATSAPP_APP_SECRET (Meta app > Settings > Basic > App secret).');
      }
    }
  }

  // 4. State directories
  const stateFiles = [
    ['STATE_FILE', env.STATE_FILE || '/state/sent.json'],
    ['FOLLOWUP_STATE_FILE', env.FOLLOWUP_STATE_FILE || '/state/followups.json'],
    ['LEDGER_DB_FILE', env.LEDGER_DB_FILE || '/state/sales.db']
  ];
  const callsOn = /^true$/i.test(String(env.WHATSAPP_CALLS_ENABLED || 'false').trim());
  if (callsOn) {
    stateFiles.push([
      'WHATSAPP_CALL_PERMISSION_STATE_FILE',
      env.WHATSAPP_CALL_PERMISSION_STATE_FILE || '/state/call_permission_requests.json'
    ]);
    stateFiles.push(['WHATSAPP_CALLS_DB_FILE', env.WHATSAPP_CALLS_DB_FILE || '/state/calls.db']);
  }
  const seen = new Set();
  for (const [name, file] of stateFiles) {
    const dir = path.dirname(file);
    if (seen.has(dir)) continue;
    seen.add(dir);
    const reason = probe(dir);
    if (reason) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
      const effect = name === 'WHATSAPP_CALL_PERMISSION_STATE_FILE'
        ? `Cannot write to ${dir} (${reason}). The call-permission request log cannot be saved, so a customer could be asked again after a restart (Meta still enforces its own limit).`
        : `Cannot write to ${dir} (${reason}). The dedup record, reminder state and sales ledger cannot be saved, so events may be sent twice after a restart.`;
      add('error', 'state_dir', [name], effect,
        `Mount a volume at ${dir} that user id ${uid} can write to (the image prepares /state for the non-root user).`);
    }
  }

  return problems;
}

// Logs one summary line and one line per problem. Returns a small object for
// /healthz. `log` is server.js's JSON logger.
function logConfigCheck(log, { env = process.env, notes = {}, ctx = {}, probe } = {}) {
  const problems = configCheck(env, ctx, probe);
  const errors = problems.filter((p) => p.level === 'error').length;
  const warnings = problems.filter((p) => p.level === 'warn').length;
  const status = errors > 0 ? 'DEGRADED' : 'OK';

  log(errors > 0 ? 'warn' : 'info', {
    msg: 'startup config check',
    status,
    errors,
    warnings,
    node: process.version,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    placeholders_ignored: notes.placeholders || [],
    invalid_numbers_ignored: notes.invalid || [],
    note: errors > 0
      ? 'the bridge is running, but the problems listed below switch features off'
      : 'no blocking problems'
  });

  for (const problem of problems) {
    log(problem.level, {
      msg: 'config problem',
      feature: problem.feature,
      missing: problem.missing,
      effect: problem.effect,
      fix: problem.fix
    });
  }

  return {
    status,
    errors,
    warnings,
    features_with_problems: [...new Set(problems.map((p) => p.feature))]
  };
}

// --- process guards -------------------------------------------------------

// An exception that escapes a handler or timer would kill the process, and
// Docker would restart it into the same state. Log it and keep serving.
// A burst of them (a real bug, not a one-off) still exits, so Docker restarts
// the container instead of leaving it spinning.
function createGuard(log, { maxPerWindow = 20, windowMs = 60000, exit = process.exit } = {}) {
  const times = [];
  return (kind) => (err) => {
    const now = Date.now();
    times.push(now);
    while (times.length && now - times[0] > windowMs) times.shift();

    const stack = err && err.stack ? String(err.stack).split('\n').slice(0, 5).join(' | ') : null;
    log('error', {
      msg: 'unexpected error, bridge kept running',
      kind,
      error: err && err.message ? err.message : String(err),
      stack
    });

    if (times.length >= maxPerWindow) {
      log('error', {
        msg: 'too many unexpected errors, exiting so Docker restarts the container',
        count: times.length,
        window_seconds: windowMs / 1000
      });
      exit(1);
    }
  };
}

function installProcessGuards(log, options) {
  const guard = createGuard(log, options);
  process.on('uncaughtException', guard('uncaughtException'));
  process.on('unhandledRejection', guard('unhandledRejection'));
}

module.exports = {
  PLACEHOLDER,
  NUMERIC_VARS,
  normalizeEnv,
  probeWritable,
  configCheck,
  logConfigCheck,
  createGuard,
  installProcessGuards
};

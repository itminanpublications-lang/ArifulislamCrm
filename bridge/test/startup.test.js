'use strict';

// Tests for bridge/startup.js: unreplaced CHANGE_ME values, unusable numbers,
// the "what is missing" check, and the process guard. No network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const startup = require('../startup');

const noDisk = () => null; // probe stub: every directory is writable

const FULL_ENV = {
  CHATWOOT_WEBHOOK_SECRET: 'unit-test-secret-value-aaaaaaaa',
  CHATWOOT_ADMIN_TOKEN: 'unit-test-admin-token-bbbbbbbb',
  CHATWOOT_BOT_TOKEN: 'unit-test-bot-token-cccccccc',
  META_ACCESS_TOKEN: 'unit-test-meta-token-dddddddd',
  META_TEST_EVENT_CODE: 'TEST12345',
  WHATSAPP_BUSINESS_ACCOUNT_ID: '200000000000002',
  PAGE_ID: '100000000000001'
};

const featuresOf = (problems) => problems.map((p) => `${p.level}:${p.feature}`).sort();

// --- normalizeEnv -----------------------------------------------------------

test('normalizeEnv blanks CHANGE_ME values and reports their names only', () => {
  const env = { A: 'CHANGE_ME', B: '  change_me_token', C: 'real-value', D: 'CHANGE_ME_PAGE' };
  const notes = startup.normalizeEnv(env);

  assert.deepEqual(notes.placeholders, ['A', 'B', 'D']);
  assert.equal(env.A, '');
  assert.equal(env.B, '');
  assert.equal(env.D, '');
  assert.equal(env.C, 'real-value');
  assert.doesNotMatch(JSON.stringify(notes), /real-value|change_me_token/i);
});

test('normalizeEnv drops numbers that would break a timer or a port', () => {
  const env = {
    PORT: 'abc',
    REPORT_PORT: '70000',
    FOLLOWUP_INTERVAL_MINUTES: '0',
    CHATWOOT_ACCOUNT_ID: '1.5',
    FOLLOWUP_MAX_PER_RUN: '-3',
    CHATWOOT_TIMEOUT_MS: 'NaN'
  };
  const notes = startup.normalizeEnv(env);

  assert.deepEqual(notes.invalid, [
    'CHATWOOT_ACCOUNT_ID', 'CHATWOOT_TIMEOUT_MS', 'FOLLOWUP_INTERVAL_MINUTES',
    'FOLLOWUP_MAX_PER_RUN', 'PORT', 'REPORT_PORT'
  ]);
  for (const name of notes.invalid) assert.equal(name in env, false, `${name} should be removed`);
});

test('normalizeEnv keeps good numbers, zero where zero is allowed, and empty values', () => {
  const env = {
    PORT: '3000',
    FOLLOWUP_INTERVAL_MINUTES: '15',
    FOLLOWUP_STARTUP_DELAY_SECONDS: '0',
    CHATWOOT_ACCOUNT_ID: '2',
    REPORT_PORT: ''
  };
  const notes = startup.normalizeEnv(env);

  assert.deepEqual(notes.invalid, []);
  assert.equal(env.PORT, '3000');
  assert.equal(env.FOLLOWUP_STARTUP_DELAY_SECONDS, '0');
  assert.equal(env.REPORT_PORT, '');
});

test('a CHANGE_ME number is blanked, not reported as invalid', () => {
  const env = { PORT: 'CHANGE_ME' };
  const notes = startup.normalizeEnv(env);
  assert.deepEqual(notes.placeholders, ['PORT']);
  assert.deepEqual(notes.invalid, []);
});

// --- configCheck ------------------------------------------------------------

test('a complete configuration has no problems', () => {
  const problems = startup.configCheck(FULL_ENV, { datasetConfigured: true }, noDisk);
  assert.deepEqual(problems, []);
});

test('an empty configuration reports every feature that is switched off', () => {
  const problems = startup.configCheck({}, { datasetConfigured: false }, noDisk);

  assert.deepEqual(featuresOf(problems), [
    'error:chatwoot_api',
    'error:meta_dataset',
    'error:meta_events',
    'error:webhook',
    'warn:meta_page',
    'warn:meta_whatsapp'
  ]);

  const byFeature = Object.fromEntries(problems.map((p) => [p.feature, p]));
  assert.deepEqual(byFeature.webhook.missing, ['CHATWOOT_WEBHOOK_SECRET']);
  assert.deepEqual(byFeature.chatwoot_api.missing, ['CHATWOOT_ADMIN_TOKEN', 'CHATWOOT_BOT_TOKEN']);
  for (const problem of problems) {
    assert.ok(problem.effect && problem.fix, `${problem.feature} needs an effect and a fix`);
  }
});

test('DRY_RUN=true turns the Meta token and dataset errors into warnings', () => {
  const problems = startup.configCheck({ ...FULL_ENV, META_ACCESS_TOKEN: '', DRY_RUN: 'true' }, { datasetConfigured: false }, noDisk);
  assert.deepEqual(featuresOf(problems), ['warn:meta_dataset', 'warn:meta_events']);
});

test('STAGE_CAPI_ENABLED=false removes every Meta problem', () => {
  const problems = startup.configCheck({ STAGE_CAPI_ENABLED: 'false' }, { datasetConfigured: false }, noDisk);
  assert.deepEqual(featuresOf(problems), ['error:chatwoot_api', 'error:webhook']);
});

test('TEST_MODE with no test event code warns that events are REAL', () => {
  const env = { ...FULL_ENV, META_TEST_EVENT_CODE: '' };
  const problems = startup.configCheck(env, { datasetConfigured: true }, noDisk);
  assert.deepEqual(featuresOf(problems), ['warn:meta_test_mode']);
  assert.match(problems[0].effect, /REAL/);

  const quiet = startup.configCheck({ ...env, DRY_RUN: 'true' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(quiet, []);
});

test('a dataset configuration error is reported', () => {
  const problems = startup.configCheck(FULL_ENV, { datasetConfigured: true, datasetsError: 'META_DATASET_BY_INBOX is not valid JSON (x)' }, noDisk);
  assert.deepEqual(featuresOf(problems), ['error:meta_dataset']);
});

test('an unwritable state directory is an error naming the variable', () => {
  const probe = (dir) => (dir === '/state' ? 'EACCES' : null);
  const problems = startup.configCheck(FULL_ENV, { datasetConfigured: true }, probe);

  assert.deepEqual(featuresOf(problems), ['error:state_dir']);
  assert.deepEqual(problems[0].missing, ['STATE_FILE']);
  assert.match(problems[0].effect, /\/state/);
  assert.match(problems[0].effect, /EACCES/);
});

test('three state files in one directory are probed once; different directories separately', () => {
  const probed = [];
  const probe = (dir) => { probed.push(dir); return 'ENOENT'; };

  startup.configCheck(FULL_ENV, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state']);

  probed.length = 0;
  const problems = startup.configCheck(
    { ...FULL_ENV, STATE_FILE: '/a/sent.json', FOLLOWUP_STATE_FILE: '/b/f.json', LEDGER_DB_FILE: '/c/s.db' },
    { datasetConfigured: true },
    probe
  );
  assert.deepEqual(probed, ['/a', '/b', '/c']);
  assert.equal(problems.length, 3);
});

test('no problem text ever contains a secret value', () => {
  const env = { ...FULL_ENV, META_ACCESS_TOKEN: '', DRY_RUN: 'false' };
  const text = JSON.stringify(startup.configCheck(env, { datasetConfigured: false }, () => 'EACCES'));
  for (const value of Object.values(FULL_ENV)) {
    assert.equal(text.includes(value), false, `leaked ${value}`);
  }
});

// --- logConfigCheck ---------------------------------------------------------

test('logConfigCheck writes one summary line plus one line per problem', () => {
  const lines = [];
  const log = (level, fields) => lines.push({ level, ...fields });

  const state = startup.logConfigCheck(log, {
    env: {},
    notes: { placeholders: ['META_ACCESS_TOKEN'], invalid: ['PORT'] },
    ctx: { datasetConfigured: false },
    probe: noDisk
  });

  assert.equal(state.status, 'DEGRADED');
  assert.ok(state.errors >= 3);
  assert.deepEqual(state.features_with_problems.includes('webhook'), true);

  const summary = lines.find((line) => line.msg === 'startup config check');
  assert.equal(summary.status, 'DEGRADED');
  assert.deepEqual(summary.placeholders_ignored, ['META_ACCESS_TOKEN']);
  assert.deepEqual(summary.invalid_numbers_ignored, ['PORT']);
  assert.equal(lines.filter((line) => line.msg === 'config problem').length, state.errors + state.warnings);
});

test('logConfigCheck says OK when nothing blocks', () => {
  const lines = [];
  const state = startup.logConfigCheck((level, fields) => lines.push({ level, ...fields }), {
    env: FULL_ENV,
    ctx: { datasetConfigured: true },
    probe: noDisk
  });
  assert.equal(state.status, 'OK');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'info');
});

// --- probeWritable ----------------------------------------------------------

test('probeWritable: a normal directory is writable, a path under a file is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-probe-'));
  try {
    assert.equal(startup.probeWritable(path.join(dir, 'new', 'nested')), null);

    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    assert.ok(startup.probeWritable(path.join(blocker, 'sub')), 'expected an error code');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- process guard ----------------------------------------------------------

test('the guard logs an unexpected error and keeps running', () => {
  const lines = [];
  let exited = null;
  const guard = startup.createGuard((level, fields) => lines.push({ level, ...fields }), {
    maxPerWindow: 3,
    exit: (code) => { exited = code; }
  });

  guard('unhandledRejection')(new Error('boom'));
  assert.equal(exited, null);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].msg, 'unexpected error, bridge kept running');
  assert.equal(lines[0].error, 'boom');
});

test('a burst of unexpected errors exits so Docker restarts the container', () => {
  let exited = null;
  const guard = startup.createGuard(() => {}, { maxPerWindow: 3, exit: (code) => { exited = code; } });

  guard('uncaughtException')(new Error('1'));
  guard('uncaughtException')(new Error('2'));
  assert.equal(exited, null);
  guard('uncaughtException')(new Error('3'));
  assert.equal(exited, 1);
});

test('the guard copes with a thrown non-Error value', () => {
  const lines = [];
  const guard = startup.createGuard((level, fields) => lines.push(fields), { exit: () => {} });
  guard('unhandledRejection')('just a string');
  guard('unhandledRejection')(undefined);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].error, 'just a string');
});

// --- WhatsApp call permission (Phase 1) ------------------------------------------

const CALLS_ENV = {
  ...FULL_ENV,
  WHATSAPP_CALLS_ENABLED: 'true',
  WHATSAPP_ACCESS_TOKEN: 'unit-test-wa-token-eeeeeeee',
  WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
  WHATSAPP_INBOX_ID: '3',
  WHATSAPP_APP_SECRET: 'unit-test-app-secret-ffffffff'
};

test('with the call flag off or unset, nothing about calls is checked', () => {
  for (const flag of [undefined, '', 'false', 'FALSE', 'no', '0']) {
    const env = { ...FULL_ENV, WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '' };
    if (flag !== undefined) env.WHATSAPP_CALLS_ENABLED = flag;
    assert.deepEqual(startup.configCheck(env, { datasetConfigured: true }, noDisk), [], String(flag));
  }
});

test('the call flag on, with everything set, has no problems', () => {
  assert.deepEqual(startup.configCheck(CALLS_ENV, { datasetConfigured: true }, noDisk), []);
});

test('the call flag on with no token and no number id is an error naming both variables', () => {
  const env = { ...FULL_ENV, WHATSAPP_CALLS_ENABLED: 'true' };
  const problems = startup.configCheck(env, { datasetConfigured: true }, noDisk);

  assert.deepEqual(featuresOf(problems), ['error:whatsapp_calls']);
  assert.deepEqual(problems[0].missing, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']);
  assert.match(problems[0].effect, /OFF/);
});

test('only the variable that is missing is named', () => {
  const noNumber = startup.configCheck({ ...CALLS_ENV, WHATSAPP_PHONE_NUMBER_ID: '' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(noNumber[0].missing, ['WHATSAPP_PHONE_NUMBER_ID']);

  const noToken = startup.configCheck({ ...CALLS_ENV, WHATSAPP_ACCESS_TOKEN: '' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(noToken[0].missing, ['WHATSAPP_ACCESS_TOKEN']);
});

test('CHANGE_ME placeholders count as missing, and a CHANGE_ME flag counts as off', () => {
  const env = {
    ...FULL_ENV,
    WHATSAPP_CALLS_ENABLED: 'true',
    WHATSAPP_ACCESS_TOKEN: 'CHANGE_ME',
    WHATSAPP_PHONE_NUMBER_ID: 'CHANGE_ME'
  };
  startup.normalizeEnv(env);
  const problems = startup.configCheck(env, { datasetConfigured: true }, noDisk);
  assert.deepEqual(featuresOf(problems), ['error:whatsapp_calls']);

  const off = { ...FULL_ENV, WHATSAPP_CALLS_ENABLED: 'CHANGE_ME' };
  startup.normalizeEnv(off);
  assert.deepEqual(startup.configCheck(off, { datasetConfigured: true }, noDisk), []);
});

test('no inbox id is a warning that any WhatsApp inbox is accepted', () => {
  const problems = startup.configCheck({ ...CALLS_ENV, WHATSAPP_INBOX_ID: '' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(featuresOf(problems), ['warn:whatsapp_calls_inbox']);
  assert.deepEqual(problems[0].missing, ['WHATSAPP_INBOX_ID']);
  assert.match(problems[0].effect, /ANY WhatsApp inbox/);
});

test('no bot token is a warning that no private note will be added', () => {
  const problems = startup.configCheck({ ...CALLS_ENV, CHATWOOT_BOT_TOKEN: '' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(featuresOf(problems).filter((entry) => entry.includes('whatsapp_calls')), ['warn:whatsapp_calls_note']);
});

test('the call-permission log directory is probed only when the feature is on', () => {
  const where = { ...CALLS_ENV, WHATSAPP_CALL_PERMISSION_STATE_FILE: '/calls/requests.json' };
  const probed = [];
  const probe = (dir) => { probed.push(dir); return dir === '/calls' ? 'EACCES' : null; };

  const problems = startup.configCheck(where, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state', '/calls']);
  assert.deepEqual(featuresOf(problems), ['error:state_dir']);
  assert.deepEqual(problems[0].missing, ['WHATSAPP_CALL_PERMISSION_STATE_FILE']);
  assert.match(problems[0].effect, /request log/);

  probed.length = 0;
  startup.configCheck({ ...where, WHATSAPP_CALLS_ENABLED: 'false' }, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state']);

  probed.length = 0;
  startup.configCheck(CALLS_ENV, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state'], 'the default file lives in /state, which is probed once');
});

test('no call-related problem text contains the token', () => {
  const env = { ...CALLS_ENV, WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_INBOX_ID: '', CHATWOOT_BOT_TOKEN: '' };
  const text = JSON.stringify(startup.configCheck(env, { datasetConfigured: true }, () => 'EACCES'));
  assert.equal(text.includes(CALLS_ENV.WHATSAPP_ACCESS_TOKEN), false);
});

test('no app secret is a warning that calling stays off, and names only the variable', () => {
  const problems = startup.configCheck({ ...CALLS_ENV, WHATSAPP_APP_SECRET: '' }, { datasetConfigured: true }, noDisk);
  assert.deepEqual(featuresOf(problems), ['warn:whatsapp_calls_webhook']);
  assert.deepEqual(problems[0].missing, ['WHATSAPP_APP_SECRET']);
  assert.match(problems[0].effect, /CALLING stays off/);
  assert.equal(JSON.stringify(problems).includes(CALLS_ENV.WHATSAPP_ACCESS_TOKEN), false);
});

test('the calls database directory is probed too, only when the feature is on', () => {
  const probed = [];
  const probe = (dir) => { probed.push(dir); return null; };
  startup.configCheck({ ...CALLS_ENV, WHATSAPP_CALLS_DB_FILE: '/elsewhere/calls.db' }, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state', '/elsewhere']);
  probed.length = 0;
  startup.configCheck({ ...CALLS_ENV, WHATSAPP_CALLS_ENABLED: 'false', WHATSAPP_CALLS_DB_FILE: '/elsewhere/calls.db' }, { datasetConfigured: true }, probe);
  assert.deepEqual(probed, ['/state']);
});

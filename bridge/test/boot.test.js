'use strict';

// End-to-end start-up tests: the REAL server.js runs as a child process with
// almost no configuration, exactly like a container whose environment is
// missing. Nothing here reaches the network: Chatwoot and Meta are never
// called (the follow-up job is switched off or has no tokens), and the only
// requests are to the bridge itself on 127.0.0.1.
//
// What is proved: the process does not exit, it says what is missing (names
// only, never values), /healthz and /panel/ answer, and an unsigned webhook is
// refused instead of crashing it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BRIDGE_DIR = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Starts server.js with ONLY the variables given (plus the minimum Node needs).
async function boot(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-boot-'));
  const port = await freePort();
  const reportPort = await freePort();

  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    PORT: String(port),
    REPORT_PORT: String(reportPort),
    STATE_FILE: path.join(dir, 'sent.json'),
    FOLLOWUP_STATE_FILE: path.join(dir, 'followups.json'),
    LEDGER_DB_FILE: path.join(dir, 'sales.db'),
    WHATSAPP_CALL_PERMISSION_STATE_FILE: path.join(dir, 'call_permission_requests.json'),
    WHATSAPP_CALLS_DB_FILE: path.join(dir, 'calls.db'),
    ...extraEnv
  };

  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server.js'], {
    cwd: BRIDGE_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const lines = [];
  const raw = [];
  let pending = '';
  child.stdout.on('data', (chunk) => {
    pending += chunk.toString('utf8');
    const parts = pending.split('\n');
    pending = parts.pop();
    for (const part of parts) {
      if (!part.trim()) continue;
      raw.push(part);
      try {
        lines.push(JSON.parse(part));
      } catch {
        lines.push({ msg: 'non-json output', raw: part });
      }
    }
  });
  child.stderr.on('data', (chunk) => raw.push(`STDERR: ${chunk.toString('utf8')}`));

  const handle = {
    port,
    lines,
    raw,
    child,
    dir,
    async waitFor(predicate, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = lines.find(predicate);
        if (found) return found;
        if (child.exitCode !== null) {
          assert.fail(`the bridge exited with code ${child.exitCode}. Output:\n${raw.join('\n')}`);
        }
        await sleep(40);
      }
      assert.fail(`timed out waiting for a log line. Output so far:\n${raw.join('\n')}`);
    },
    request(method, urlPath, body, headers) {
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
      });
    },
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  return handle;
}

const isConfigCheck = (line) => line.msg === 'startup config check';
const problemsOf = (lines) => lines.filter((line) => line.msg === 'config problem');

function assertNoneLogged(handle, values) {
  const everything = handle.raw.join('\n');
  for (const value of values) {
    assert.equal(everything.includes(value), false, `a secret value appeared in the log: ${value.slice(0, 6)}...`);
  }
}

test('starts and stays up with NO configuration at all', async () => {
  const bridge = await boot();
  try {
    const summary = await bridge.waitFor(isConfigCheck);
    assert.equal(summary.status, 'DEGRADED');

    // still alive after the config check
    await sleep(300);
    assert.equal(bridge.child.exitCode, null, `exited. Output:\n${bridge.raw.join('\n')}`);

    const problems = problemsOf(bridge.lines);
    const webhook = problems.find((p) => p.feature === 'webhook');
    assert.deepEqual(webhook.missing, ['CHATWOOT_WEBHOOK_SECRET']);
    assert.ok(webhook.fix, 'the problem line must say how to fix it');
    const api = problems.find((p) => p.feature === 'chatwoot_api');
    assert.deepEqual(api.missing, ['CHATWOOT_ADMIN_TOKEN', 'CHATWOOT_BOT_TOKEN']);

    const health = await bridge.request('GET', '/healthz');
    assert.equal(health.status, 200);
    const body = JSON.parse(health.body);
    assert.equal(body.ok, true);
    assert.equal(body.secret_present, false);
    assert.equal(body.token_present, false);
    assert.equal(body.config.status, 'DEGRADED');
    assert.equal(body.state.last_write_error, null);

    const panel = await bridge.request('GET', '/panel/');
    assert.equal(panel.status, 200);
    assert.match(panel.headers['content-security-policy'], /default-src 'self'/);
    assert.match(panel.headers['content-security-policy'], /frame-ancestors 'self'/);

    const webhookCall = await bridge.request('POST', '/webhook', '{}');
    assert.equal(webhookCall.status, 401);

    // a /panel/ path cannot reach the webhook or health routes
    const trick = await bridge.request('GET', '/panel/../healthz');
    assert.equal(trick.status, 404);

    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('CHANGE_ME values count as not set, and are never logged as values', async () => {
  const bridge = await boot({
    CHATWOOT_WEBHOOK_SECRET: 'CHANGE_ME',
    CHATWOOT_ADMIN_TOKEN: 'CHANGE_ME_admin',
    CHATWOOT_BOT_TOKEN: 'CHANGE_ME',
    META_ACCESS_TOKEN: 'CHANGE_ME',
    REPORT_PASSWORD: 'CHANGE_ME'
  });
  try {
    const summary = await bridge.waitFor(isConfigCheck);
    assert.deepEqual(summary.placeholders_ignored, [
      'CHATWOOT_ADMIN_TOKEN', 'CHATWOOT_BOT_TOKEN', 'CHATWOOT_WEBHOOK_SECRET', 'META_ACCESS_TOKEN', 'REPORT_PASSWORD'
    ]);

    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.secret_present, false);
    assert.equal(health.token_present, false);

    const webhook = problemsOf(bridge.lines).find((p) => p.feature === 'webhook');
    assert.deepEqual(webhook.missing, ['CHATWOOT_WEBHOOK_SECRET']);
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('an unusable number is ignored, with no timer loop and no crash', async () => {
  const bridge = await boot({
    FOLLOWUP_INTERVAL_MINUTES: 'abc',
    FOLLOWUP_MAX_PER_RUN: '-1',
    CHATWOOT_ACCOUNT_ID: 'one'
  });
  try {
    const summary = await bridge.waitFor(isConfigCheck);
    assert.deepEqual(summary.invalid_numbers_ignored, [
      'CHATWOOT_ACCOUNT_ID', 'FOLLOWUP_INTERVAL_MINUTES', 'FOLLOWUP_MAX_PER_RUN'
    ]);
    await sleep(300);
    assert.equal(bridge.child.exitCode, null);
    assert.equal((await bridge.request('GET', '/healthz')).status, 200);
  } finally {
    await bridge.stop();
  }
});

test('an unwritable state directory is reported and is not fatal', async () => {
  const blockerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-blocker-'));
  const blocker = path.join(blockerDir, 'a-file-not-a-directory');
  fs.writeFileSync(blocker, 'x');
  const bridge = await boot({
    STATE_FILE: path.join(blocker, 'state', 'sent.json'),
    FOLLOWUP_STATE_FILE: path.join(blocker, 'state', 'followups.json'),
    LEDGER_DB_FILE: path.join(blocker, 'state', 'sales.db')
  });
  try {
    await bridge.waitFor(isConfigCheck);
    const problem = problemsOf(bridge.lines).find((p) => p.feature === 'state_dir');
    assert.ok(problem, `expected a state_dir problem. Output:\n${bridge.raw.join('\n')}`);
    assert.equal(problem.level, 'error');
    assert.deepEqual(problem.missing, ['STATE_FILE']);

    await sleep(300);
    assert.equal(bridge.child.exitCode, null, `exited. Output:\n${bridge.raw.join('\n')}`);
    assert.equal((await bridge.request('GET', '/healthz')).status, 200);
    assert.equal((await bridge.request('GET', '/panel/')).status, 200);
  } finally {
    await bridge.stop();
    fs.rmSync(blockerDir, { recursive: true, force: true });
  }
});

test('a fully configured start has no config errors and logs no secret', async () => {
  const secrets = {
    CHATWOOT_WEBHOOK_SECRET: 'boot-test-webhook-secret-1111',
    CHATWOOT_ADMIN_TOKEN: 'boot-test-admin-token-2222',
    CHATWOOT_BOT_TOKEN: 'boot-test-bot-token-3333',
    META_ACCESS_TOKEN: 'boot-test-meta-token-4444',
    REPORT_PASSWORD: 'boot-test-report-password-5555'
  };
  const bridge = await boot({
    ...secrets,
    META_DATASET_ID: '123456789',
    WHATSAPP_BUSINESS_ACCOUNT_ID: '200000000000002',
    PAGE_ID: '100000000000001',
    DRY_RUN: 'true',
    FOLLOWUP_ENABLED: 'false',
    REPORT_USER: 'admin'
  });
  try {
    const summary = await bridge.waitFor(isConfigCheck);
    assert.equal(summary.status, 'OK', `Output:\n${bridge.raw.join('\n')}`);
    assert.equal(summary.errors, 0);

    await bridge.waitFor((line) => line.msg === 'sales report listening');
    await bridge.waitFor((line) => line.msg === 'sales ledger ready');

    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.secret_present, true);
    assert.equal(health.token_present, true);
    assert.equal(health.config.status, 'OK');

    assertNoneLogged(bridge, Object.values(secrets));
  } finally {
    await bridge.stop();
  }
});

test('a signed webhook with no stage change is accepted and does nothing', async () => {
  const crypto = require('node:crypto');
  const secret = 'boot-test-webhook-secret-6666';
  const bridge = await boot({ CHATWOOT_WEBHOOK_SECRET: secret, FOLLOWUP_ENABLED: 'false' });
  try {
    await bridge.waitFor(isConfigCheck);

    const payload = JSON.stringify({
      event: 'conversation_updated',
      id: 1,
      inbox_id: 3,
      channel: 'Channel::Whatsapp',
      labels: [],
      custom_attributes: {},
      account: { id: 1 },
      meta: { sender: { id: 5, custom_attributes: {} } },
      changed_attributes: [{ updated_at: { previous_value: 'a', current_value: 'b' } }]
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')}`;

    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: bridge.port,
        method: 'POST',
        path: '/webhook',
        headers: { 'content-type': 'application/json', 'x-chatwoot-signature': signature, 'x-chatwoot-timestamp': timestamp }
      }, (response) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(payload);
    });

    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).handled.stage, 'no_stage_change');
    assert.equal(bridge.child.exitCode, null);
    assertNoneLogged(bridge, [secret]);
  } finally {
    await bridge.stop();
  }
});

// --- WhatsApp call permission (Phase 1) -------------------------------------------
// Nothing here reaches Chatwoot or Meta: no request carries a login session, so
// the route stops before it would call either.

const CALL_ROUTE = '/panel/api/whatsapp/call-permission';
const CALL_QUERY = `${CALL_ROUTE}?account_id=1&conversation_id=42`;
const JSON_HEADERS = { 'content-type': 'application/json' };
const callProblems = (lines) => problemsOf(lines).filter((p) => String(p.feature).startsWith('whatsapp_calls'));

test('with the call flag unset, the call route says "off", touches nothing, and /healthz shows it', async () => {
  const bridge = await boot();
  try {
    await bridge.waitFor(isConfigCheck);
    assert.deepEqual(callProblems(bridge.lines), [], 'no call problem when the feature is simply off');

    const off = await bridge.request('GET', CALL_QUERY);
    assert.equal(off.status, 200);
    assert.deepEqual(JSON.parse(off.body), { enabled: false });
    assert.match(off.headers['content-type'], /application\/json/);
    assert.equal(off.headers['cache-control'], 'no-store');

    const post = await bridge.request('POST', CALL_ROUTE, '{}', JSON_HEADERS);
    assert.equal(post.status, 403);
    assert.equal(JSON.parse(post.body).error, 'feature_disabled');

    const other = await bridge.request('GET', '/panel/api/anything');
    assert.equal(other.status, 404);
    assert.equal(JSON.parse(other.body).error, 'not_found');

    const wrongMethod = await bridge.request('DELETE', CALL_ROUTE);
    assert.equal(wrongMethod.status, 405);

    assert.equal((await bridge.request('GET', '/panel/')).status, 200, 'the static panel is still served');
    assert.equal((await bridge.request('POST', '/webhook', '{}')).status, 401, 'the webhook route is untouched');

    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.whatsapp_calls.flag, false);
    assert.equal(health.whatsapp_calls.enabled, false);
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('the call flag on with no token or number id: the bridge says what is missing and the route stays off', async () => {
  const bridge = await boot({ WHATSAPP_CALLS_ENABLED: 'true' });
  try {
    await bridge.waitFor(isConfigCheck);
    const problem = callProblems(bridge.lines).find((p) => p.feature === 'whatsapp_calls');
    assert.ok(problem, `expected a whatsapp_calls problem. Output:\n${bridge.raw.join('\n')}`);
    assert.equal(problem.level, 'error');
    assert.deepEqual(problem.missing, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']);

    const off = await bridge.request('GET', CALL_QUERY);
    assert.deepEqual(JSON.parse(off.body), { enabled: false });

    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.whatsapp_calls.flag, true);
    assert.equal(health.whatsapp_calls.enabled, false);
    assert.deepEqual(health.whatsapp_calls.missing, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']);
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('CHANGE_ME call settings count as not set', async () => {
  const bridge = await boot({
    WHATSAPP_CALLS_ENABLED: 'true',
    WHATSAPP_ACCESS_TOKEN: 'CHANGE_ME',
    WHATSAPP_PHONE_NUMBER_ID: 'CHANGE_ME',
    WHATSAPP_INBOX_ID: 'CHANGE_ME'
  });
  try {
    const summary = await bridge.waitFor(isConfigCheck);
    assert.deepEqual(summary.placeholders_ignored, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_INBOX_ID', 'WHATSAPP_PHONE_NUMBER_ID']);
    assert.deepEqual(JSON.parse((await bridge.request('GET', CALL_QUERY)).body), { enabled: false });
  } finally {
    await bridge.stop();
  }
});

test('the call flag on and configured: the route wants a same-site request and a login session, and logs no secret', async () => {
  const token = 'boot-test-whatsapp-token-8888';
  const bridge = await boot({
    WHATSAPP_CALLS_ENABLED: 'true',
    WHATSAPP_ACCESS_TOKEN: token,
    WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
    WHATSAPP_APP_SECRET: 'boot-test-app-secret-9999'
  });
  try {
    await bridge.waitFor(isConfigCheck);
    const features = callProblems(bridge.lines).map((p) => `${p.level}:${p.feature}`).sort();
    assert.deepEqual(features, ['warn:whatsapp_calls_inbox', 'warn:whatsapp_calls_note']);

    const crossSite = await bridge.request('GET', CALL_QUERY, undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
    assert.equal(JSON.parse(crossSite.body).error, 'cross_origin');

    const foreignOrigin = await bridge.request('POST', CALL_ROUTE, '{}', { ...JSON_HEADERS, origin: 'https://evil.example.test' });
    assert.equal(foreignOrigin.status, 403);

    const noSession = await bridge.request('GET', CALL_QUERY);
    assert.equal(noSession.status, 401);
    assert.equal(JSON.parse(noSession.body).error, 'no_session');

    const noSessionPost = await bridge.request('POST', CALL_ROUTE, '{"account_id":1,"conversation_id":42}', JSON_HEADERS);
    assert.equal(noSessionPost.status, 401);

    const healthRaw = (await bridge.request('GET', '/healthz')).body;
    const health = JSON.parse(healthRaw);
    assert.equal(health.whatsapp_calls.enabled, true);
    assert.equal(healthRaw.includes(token), false, '/healthz must not show the token');
    assert.equal(healthRaw.includes('123456789012345'), false, '/healthz must not show the number id');

    assertNoneLogged(bridge, [token, 'boot-test-app-secret-9999']);
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('the WhatsApp webhook route passes through, and answers 502 (never 200) when Chatwoot cannot be reached', async () => {
  const bridge = await boot({ CHATWOOT_BASE_URL: 'http://127.0.0.1:9' });
  try {
    await bridge.waitFor(isConfigCheck);
    const post = await bridge.request('POST', '/webhooks/whatsapp/8801700000000', '{"entry":[]}', { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) });
    assert.equal(post.status, 502);
    const get = await bridge.request('GET', '/webhooks/whatsapp/8801700000000?hub.challenge=1');
    assert.equal(get.status, 502);
    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.whatsapp_webhook.forward_failed, 2);
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge.stop();
  }
});

test('an unwritable calls database turns calling off and does not stop the bridge', async () => {
  const blockerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-calls-blocker-'));
  const blocker = path.join(blockerDir, 'a-file-not-a-directory');
  fs.writeFileSync(blocker, 'x');
  const bridge = await boot({
    WHATSAPP_CALLS_ENABLED: 'true',
    WHATSAPP_ACCESS_TOKEN: 'boot-test-whatsapp-token-8888',
    WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
    WHATSAPP_APP_SECRET: 'boot-test-app-secret-9999',
    WHATSAPP_CALLS_DB_FILE: path.join(blocker, 'state', 'calls.db')
  });
  try {
    await bridge.waitFor(isConfigCheck);
    const line = await bridge.waitFor((entry) => /calls database could not be opened/.test(entry.msg || ''));
    assert.equal(line.level, 'error');
    await sleep(300);
    assert.equal(bridge.child.exitCode, null, `exited. Output:\n${bridge.raw.join('\n')}`);
    const health = JSON.parse((await bridge.request('GET', '/healthz')).body);
    assert.equal(health.whatsapp_calls.calling, false);
    assert.equal((await bridge.request('GET', '/panel/api/whatsapp/calls/config?account_id=1&conversation_id=1')).status, 404);
    assertNoneLogged(bridge, ['boot-test-app-secret-9999', 'boot-test-whatsapp-token-8888']);
  } finally {
    await bridge.stop();
    fs.rmSync(blockerDir, { recursive: true, force: true });
  }
});

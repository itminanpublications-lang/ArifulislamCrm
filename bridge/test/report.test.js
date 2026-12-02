'use strict';

// Tests for bridge/report.js behind Caddy at /report/: every link relative, the
// login and its blocking, per-client blocking via X-Forwarded-For (opt-in),
// CSP and no-store on every answer. A real listener on a random port, a real
// (temporary) ledger database; nothing leaves this machine.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const USER = 'report-user';
const PASSWORD = 'a-long-test-password-123';

let dir;
let report;
let server;
let port;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port: p } = srv.address();
      srv.close(() => resolve(p));
    });
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-test-'));
  port = await freePort();
  process.env.REPORT_PORT = String(port);
  process.env.REPORT_USER = USER;
  process.env.REPORT_PASSWORD = PASSWORD;
  process.env.REPORT_MAX_FAILURES = '3';
  process.env.LEDGER_DB_FILE = path.join(dir, 'sales.db');
  process.env.REPORT_TRUST_PROXY = 'true';

  const ledger = require('../ledger');
  ledger.open();
  report = require('../report');
  server = report.start(() => {});
  await new Promise((resolve) => server.once('listening', resolve));
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // the open database file cannot be removed on Windows; the OS cleans the temp folder
  }
});

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

function get(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

const good = { authorization: basic(USER, PASSWORD) };

test('no login: 401 with a Basic challenge', async () => {
  const answer = await get('/', { 'x-forwarded-for': '10.0.0.1' });
  assert.equal(answer.status, 401);
  assert.match(answer.headers['www-authenticate'], /^Basic realm=/);
});

test('a wrong password is refused, a wrong user too', async () => {
  assert.equal((await get('/', { authorization: basic(USER, 'wrong-password-123'), 'x-forwarded-for': '10.0.0.2' })).status, 401);
  assert.equal((await get('/', { authorization: basic('someone', PASSWORD), 'x-forwarded-for': '10.0.0.2' })).status, 401);
});

test('the right login returns the page, with the title and no script', async () => {
  const answer = await get('/', { ...good, 'x-forwarded-for': '10.0.0.3' });
  assert.equal(answer.status, 200);
  assert.match(answer.headers['content-type'], /text\/html/);
  assert.match(answer.body, /<title>Sales per agent<\/title>/);
  assert.doesNotMatch(answer.body, /<script/i);
});

test('every link and form is relative, so the page works under /report/', async () => {
  const { body } = await get('/?period=week&from=2026-01-01&to=2026-02-01', { ...good, 'x-forwarded-for': '10.0.0.3' });
  const targets = [...body.matchAll(/(?:href|action|src)="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(targets.length >= 6, `found ${targets.length} targets`);
  for (const target of targets) {
    assert.doesNotMatch(target, /^\//, `absolute path: ${target}`);
    assert.doesNotMatch(target, /^[a-z][a-z0-9+.-]*:/i, `absolute URL: ${target}`);
  }
  assert.ok(targets.includes('./'), 'the form posts to itself');
  assert.ok(targets.some((t) => t.startsWith('report.csv?')), 'the CSV link is relative');
  assert.ok(targets.some((t) => t.startsWith('?period=month')), 'the period links keep the path');
});

test('the CSV works, and only at the stripped path', async () => {
  const csv = await get('/report.csv', { ...good, 'x-forwarded-for': '10.0.0.3' });
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /conversation_id/);
  assert.equal((await get('/report/report.csv', { ...good, 'x-forwarded-for': '10.0.0.3' })).status, 404);
});

test('every answer carries the CSP, no-store and the other security headers', async () => {
  for (const headers of [{}, { authorization: basic(USER, 'nope-nope-nope-1') }, good]) {
    const answer = await get('/', { ...headers, 'x-forwarded-for': '10.0.0.4' });
    assert.equal(answer.headers['content-security-policy'], report.CSP);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    assert.equal(answer.headers['x-frame-options'], 'DENY');
  }
  assert.match(report.CSP, /default-src 'none'/);
  assert.match(report.CSP, /form-action 'self'/);
  assert.match(report.CSP, /frame-ancestors 'none'/);
  assert.doesNotMatch(report.CSP, /script-src|unsafe-eval|\*/);
});

test('failed logins block that client only, after REPORT_MAX_FAILURES', async () => {
  const attacker = { 'x-forwarded-for': '203.0.113.9' };
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await get('/', { ...attacker, authorization: basic(USER, `wrong-${i}-password`) })).status, 401);
  }
  const blocked = await get('/', { ...attacker, ...good });
  assert.equal(blocked.status, 429, 'even the right password is refused while blocked');
  assert.ok(Number(blocked.headers['retry-after']) > 0);

  const other = await get('/', { ...good, 'x-forwarded-for': '203.0.113.10' });
  assert.equal(other.status, 200, 'another client is not blocked');
});

test('a successful login clears the failures of that client', async () => {
  const headers = { 'x-forwarded-for': '198.51.100.7' };
  await get('/', { ...headers, authorization: basic(USER, 'wrong-password-aaa') });
  await get('/', { ...headers, authorization: basic(USER, 'wrong-password-bbb') });
  assert.equal((await get('/', { ...headers, ...good })).status, 200);
  await get('/', { ...headers, authorization: basic(USER, 'wrong-password-ccc') });
  await get('/', { ...headers, authorization: basic(USER, 'wrong-password-ddd') });
  assert.equal((await get('/', { ...headers, ...good })).status, 200, 'two more failures are still under the limit');
});

test('an unknown path is 404 after the login', async () => {
  assert.equal((await get('/nothing', { ...good, 'x-forwarded-for': '10.0.0.5' })).status, 404);
});

test('clientIp: the last X-Forwarded-For entry when proxied, the socket address otherwise', () => {
  const req = (forwarded, remote = '172.18.0.5') => ({ headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }, socket: { remoteAddress: remote } });
  assert.equal(report.clientIp(req('203.0.113.5')), '203.0.113.5');
  assert.equal(report.clientIp(req('1.1.1.1, 203.0.113.5')), '203.0.113.5', 'a client-supplied first entry is ignored');
  assert.equal(report.clientIp(req('not-an-ip')), '172.18.0.5');
  assert.equal(report.clientIp(req(undefined)), '172.18.0.5');

  process.env.REPORT_TRUST_PROXY = 'false';
  try {
    assert.equal(report.clientIp(req('203.0.113.5')), '172.18.0.5', 'the header is ignored unless trusted');
  } finally {
    process.env.REPORT_TRUST_PROXY = 'true';
  }
  delete process.env.REPORT_TRUST_PROXY;
  assert.equal(report.clientIp(req('203.0.113.5')), '172.18.0.5', 'off by default');
  process.env.REPORT_TRUST_PROXY = 'true';
});

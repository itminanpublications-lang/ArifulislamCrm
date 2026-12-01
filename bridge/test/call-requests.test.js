'use strict';

// Tests for bridge/call-requests.js: the per-customer log that stops the bridge
// asking before Meta would (1 per 24 hours, 2 per 7 days), the double-click
// guard, and the per-agent limit. An in-memory file system stands in for the
// disk; one test uses a real temporary folder.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyFor, createRequestLog, createWindowLimiter, DAY_MS, WEEK_MS, HOUR_MS } = require('../call-requests');

const FILE = '/state/call_permission_requests.json';
const NUMBER = '8801712345678';

function memoryFs() {
  const files = new Map();
  return {
    files,
    readFileSync: (file) => {
      if (!files.has(file)) throw new Error('ENOENT');
      return files.get(file);
    },
    writeFileSync: (file, content) => files.set(file, content),
    renameSync: (from, to) => {
      files.set(to, files.get(from));
      files.delete(from);
    },
    mkdirSync: () => {}
  };
}

function setup() {
  let clock = 1700000000000;
  const fsImpl = memoryFs();
  const make = () => createRequestLog({ file: FILE, now: () => clock, fsImpl });
  return { fsImpl, make, log: make(), advance: (ms) => { clock += ms; }, clock: () => clock };
}

// --- the key ---------------------------------------------------------------------------

test('the key is a hash: the same customer gives the same key, another does not', () => {
  assert.equal(keyFor(1, NUMBER), keyFor(1, NUMBER));
  assert.notEqual(keyFor(1, NUMBER), keyFor(2, NUMBER));
  assert.notEqual(keyFor(1, NUMBER), keyFor(1, '8801799999999'));
  assert.match(keyFor(1, NUMBER), /^[0-9a-f]{16,}$/);
  assert.equal(keyFor(1, NUMBER).includes(NUMBER), false);
});

// --- the limits --------------------------------------------------------------------------

test('a customer never asked is allowed', () => {
  const { log } = setup();
  assert.deepEqual(log.check(keyFor(1, NUMBER)), { allowed: true });
  assert.equal(log.last(keyFor(1, NUMBER)), null);
});

test('after one request the customer waits 24 hours', () => {
  const t = setup();
  const key = keyFor(1, NUMBER);
  t.log.record(key);

  const blocked = t.log.check(key);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'cooldown_day');
  assert.equal(blocked.retryAt, t.clock() + DAY_MS);
  assert.equal(t.log.last(key), t.clock());

  t.advance(DAY_MS - 1000);
  assert.equal(t.log.check(key).allowed, false);
  t.advance(2000);
  assert.deepEqual(t.log.check(key), { allowed: true });
});

test('a second request is allowed a day later; the third needs the week to pass', () => {
  const t = setup();
  const key = keyFor(1, NUMBER);
  const first = t.clock();

  t.log.record(key);
  t.advance(DAY_MS + 1000);
  assert.equal(t.log.check(key).allowed, true);
  t.log.record(key);

  t.advance(DAY_MS + 1000);
  const blocked = t.log.check(key);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'cooldown_week');
  assert.equal(blocked.retryAt, first + WEEK_MS);

  t.advance(WEEK_MS - 2 * DAY_MS);
  assert.equal(t.log.check(key).allowed, true, 'the first request has aged out of the week');
});

test('customers are independent', () => {
  const t = setup();
  t.log.record(keyFor(1, NUMBER));
  assert.equal(t.log.check(keyFor(1, '8801799999999')).allowed, true);
  assert.equal(t.log.check(keyFor(1, NUMBER)).allowed, false);
});

// --- the file ------------------------------------------------------------------------------

test('what was recorded survives a restart, and the file holds no phone number', () => {
  const t = setup();
  const key = keyFor(1, NUMBER);
  t.log.record(key);

  const saved = t.fsImpl.files.get(FILE);
  assert.ok(saved, 'the file was written');
  assert.equal(saved.includes(NUMBER), false);
  assert.equal(saved.includes('+88'), false);

  const restarted = t.make();
  assert.equal(restarted.count(), 1);
  assert.equal(restarted.check(key).allowed, false);
  assert.equal(restarted.last(key), t.clock());
});

test('old entries are dropped when the file is next written', () => {
  const t = setup();
  const oldKey = keyFor(1, '8801700000001');
  t.log.record(oldKey);
  t.advance(WEEK_MS + HOUR_MS);

  t.log.record(keyFor(1, NUMBER));
  const saved = JSON.parse(t.fsImpl.files.get(FILE));
  assert.equal(oldKey in saved, false);
  assert.equal(Object.keys(saved).length, 1);
});

test('a missing, empty or damaged file starts empty', () => {
  for (const content of [undefined, '', 'not json', '[1,2,3]', '{"a":"b"}', '{"a":["x",null,"3"]}']) {
    const fsImpl = memoryFs();
    if (content !== undefined) fsImpl.files.set(FILE, content);
    const log = createRequestLog({ file: FILE, fsImpl });
    assert.equal(log.check(keyFor(1, NUMBER)).allowed, true, String(content));
  }
});

test('a disk that cannot be written is reported, not thrown, and memory still holds the limit', () => {
  const t = setup();
  t.fsImpl.writeFileSync = () => {
    throw new Error('EACCES: permission denied');
  };
  const key = keyFor(1, NUMBER);

  assert.doesNotThrow(() => t.log.record(key));
  assert.equal(t.log.check(key).allowed, false);
  assert.match(t.log.status().last_write_error, /EACCES/);
});

test('it works against a real temporary folder too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-requests-'));
  try {
    const file = path.join(dir, 'nested', 'requests.json');
    const log = createRequestLog({ file });
    const key = keyFor(1, NUMBER);
    log.record(key);

    assert.ok(fs.existsSync(file));
    assert.equal(createRequestLog({ file }).check(key).allowed, false);
    assert.equal(fs.readFileSync(file, 'utf8').includes(NUMBER), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the double click ------------------------------------------------------------------------

test('only one request can be in flight for a customer', () => {
  const { log } = setup();
  const key = keyFor(1, NUMBER);

  assert.equal(log.claim(key), true);
  assert.equal(log.claim(key), false);
  assert.equal(log.claim(keyFor(1, '8801799999999')), true, 'another customer is not blocked');

  log.release(key);
  assert.equal(log.claim(key), true);
});

// --- the per-agent limit -----------------------------------------------------------------------

test('an agent gets so many requests an hour, and each agent counts separately', () => {
  let clock = 1700000000000;
  const limiter = createWindowLimiter({ max: 2, windowMs: HOUR_MS, now: () => clock });

  assert.deepEqual(limiter.take('a@example.com'), { allowed: true });
  clock += 1000;
  assert.deepEqual(limiter.take('a@example.com'), { allowed: true });

  const denied = limiter.take('a@example.com');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAt, 1700000000000 + HOUR_MS);

  assert.deepEqual(limiter.take('b@example.com'), { allowed: true });

  clock += HOUR_MS;
  assert.deepEqual(limiter.take('a@example.com'), { allowed: true });
});

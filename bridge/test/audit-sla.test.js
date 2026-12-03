'use strict';

// Tests for our own audit log (bridge part + shared helpers) and the simple first-response SLA.
// Nothing leaves this machine; files are written to a temporary folder.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const A = require('../panel/audit-logic');
const S = require('../panel/sla-logic');
const L = require('../panel/logic');
const { createAuditStore, describeSettingsChange } = require('../audit');
const { createSlaStore } = require('../sla');
const { createAuditRoutes } = require('../panel-audit');
const { createSlaRoutes } = require('../panel-sla');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ariful-audit-'));

// --- audit-logic ----------------------------------------------------------------------------------

const ROWS = [
  { at: '2026-03-01T10:00:00Z', kind: 'stage_changed', actor: 'amina@example.com', summary: 'Conversation #4: stage Intake -> Qualified' },
  { at: '2026-03-02T09:00:00Z', kind: 'level_changed', actor: 'admin@example.com', summary: 'rahim@example.com: Agent -> Manager' },
  { at: '2026-03-03T23:59:59Z', kind: 'settings_changed', actor: 'admin@example.com', summary: 'Meta settings: dry run off' },
  { at: 'not a date', kind: 'stage_changed', actor: 'x', summary: 'broken row' }
];

test('filterRows: newest first, by user, kind and dates; a bad row is dropped', () => {
  const all = A.filterRows(ROWS, {});
  assert.deepEqual(all.map((r) => r.kind), ['settings_changed', 'level_changed', 'stage_changed']);
  assert.equal(A.filterRows(ROWS, { user: 'RAHIM' }).length, 1, 'user matches the summary too, ignoring case');
  assert.equal(A.filterRows(ROWS, { user: 'admin@' }).length, 2);
  assert.equal(A.filterRows(ROWS, { kind: 'stage_changed' }).length, 1);
  assert.equal(A.filterRows(ROWS, { kind: 'nonsense' }).length, 3, 'an unknown kind is ignored');
  assert.equal(A.filterRows(ROWS, { from: '2026-03-02' }).length, 2);
  assert.equal(A.filterRows(ROWS, { to: '2026-03-02' }).length, 2, 'a "to" date includes the whole day');
  assert.equal(A.filterRows(ROWS, { from: '2026-03-03', to: '2026-03-03' }).length, 1);
  assert.equal(A.filterRows(ROWS, { limit: 1 }).length, 1);
});

test('mergeRows joins the lists', () => {
  const merged = A.mergeRows([ROWS[0]], [ROWS[1], ROWS[2]]);
  assert.deepEqual(merged.map((r) => r.kind), ['settings_changed', 'level_changed', 'stage_changed']);
});

test('CSV: header, quoting and spreadsheet formula protection', () => {
  const csv = A.toCsv([
    { at: '2026-03-01T10:00:00Z', kind: 'stage_changed', actor: '=HYPERLINK("http://evil")', summary: 'a, "quoted" line', source: 'chatwoot' },
    { at: '2026-03-01T11:00:00Z', kind: 'level_changed', actor: '+cmd', summary: '-1+1', source: 'bridge' }
  ]);
  const lines = csv.split('\r\n');
  assert.equal(lines[0], 'time (UTC),kind,by,what,source');
  assert.match(lines[1], /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(lines[1], /"a, ""quoted"" line"/);
  assert.match(lines[2], /,'\+cmd,'-1\+1,bridge$/);
  assert.equal(A.csvCell('@x'), "'@x");
  assert.equal(A.csvCell('plain'), 'plain');
});

// --- the bridge store -------------------------------------------------------------------------------

test('audit store: records, survives a restart, ignores unknown kinds and damaged lines', () => {
  const file = path.join(tmp(), 'audit.jsonl');
  let clock = Date.parse('2026-03-05T08:00:00Z');
  const store = createAuditStore({ file, now: () => clock });
  assert.equal(store.record('settings_changed', 'admin@example.com', 'Meta settings: dry run off'), true);
  clock += 60000;
  assert.equal(store.record('logo_changed', 'admin@example.com', 'Logo uploaded'), true);
  assert.equal(store.record('level_changed', 'x', 'not a bridge kind'), false);
  fs.appendFileSync(file, 'this is not json\n');

  const again = createAuditStore({ file });
  assert.equal(again.size(), 2);
  const rows = again.query({});
  assert.deepEqual(rows.map((r) => r.kind), ['logo_changed', 'settings_changed']);
  assert.equal(rows[0].source, 'bridge');
  assert.equal(rows[0].actor, 'admin@example.com');
  assert.equal(again.query({ kind: 'settings_changed' }).length, 1);
});

test('audit store: keeps only the newest rows and compacts the file', () => {
  const file = path.join(tmp(), 'audit.jsonl');
  let clock = Date.parse('2026-03-05T08:00:00Z');
  const store = createAuditStore({ file, now: () => (clock += 1000), maxRows: 5, slack: 2 });
  for (let i = 0; i < 12; i += 1) store.record('settings_changed', 'a@example.com', `change ${i}`);
  assert.equal(store.size(), 5);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.ok(lines.length <= 7, `file was compacted (${lines.length} lines)`);
  assert.equal(JSON.parse(lines[lines.length - 1]).summary, 'change 11');
});

test('audit store: a write failure never throws', () => {
  const dir = tmp();
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const store = createAuditStore({ file: path.join(blocker, 'audit.jsonl') });
  assert.equal(store.record('settings_changed', 'a', 'b'), false);
  assert.ok(store.lastWriteError());
});

test('audit store strips control characters and keeps no secret value', () => {
  const store = createAuditStore({ file: path.join(tmp(), 'a.jsonl') });
  store.record('settings_changed', 'a@example.com\nsecond', 'x\u0000y');
  const [row] = store.query({});
  assert.equal(row.actor, 'a@example.com second');
  assert.equal(row.summary, 'x y');
  const text = describeSettingsChange({ dryRun: true, testMode: true, testEventCode: 'TEST111' }, { dryRun: false, testMode: true, testEventCode: 'TEST999' });
  assert.equal(text, 'Meta settings: dry run off, test event code changed');
  assert.doesNotMatch(text, /TEST999|TEST111/);
});

// --- the audit route --------------------------------------------------------------------------------

function fakeRes() {
  return { status: 0, body: null };
}
function makeApi({ role, store, uid = 'admin@example.com' }) {
  const chatwoot = {
    ACCOUNT_ID: 1,
    getProfileAsAgent: async () => ({ status: 200, body: { accounts: [{ id: 1, role }] } })
  };
  const send = (res, status, body) => { res.status = status; res.body = body; };
  const fail = (res, status, code, extra = {}) => send(res, status, { error: code, ...extra });
  const deps = {
    readSession: () => ({ uid }),
    isSameOrigin: () => true,
    readJsonBody: async (req) => ({ value: req.body }),
    toPositiveInt: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null)
  };
  return { chatwoot, send, fail, deps, store };
}

test('audit route: administrators only, with filters', async () => {
  const store = createAuditStore({ file: path.join(tmp(), 'a.jsonl') });
  store.record('settings_changed', 'admin@example.com', 'Meta settings: dry run off');
  store.record('logo_changed', 'other@example.com', 'Logo uploaded');

  const admin = makeApi({ role: 'administrator' });
  const routes = createAuditRoutes({ chatwoot: admin.chatwoot, audit: store, send: admin.send, fail: admin.fail, deps: admin.deps });
  let res = fakeRes();
  await routes.handle({ method: 'GET', headers: {} }, res, new URL('http://x/panel/api/audit?account_id=1&kind=logo_changed'));
  assert.equal(res.status, 200);
  assert.equal(res.body.events.length, 1);
  assert.equal(res.body.events[0].kind, 'logo_changed');

  const agent = makeApi({ role: 'agent' });
  const blocked = createAuditRoutes({ chatwoot: agent.chatwoot, audit: store, send: agent.send, fail: agent.fail, deps: agent.deps });
  res = fakeRes();
  await blocked.handle({ method: 'GET', headers: {} }, res, new URL('http://x/panel/api/audit?account_id=1'));
  assert.equal(res.status, 404, 'a non-administrator gets "not found"');
  assert.equal(res.body.events, undefined);

  res = fakeRes();
  await routes.handle({ method: 'POST', headers: {} }, res, new URL('http://x/panel/api/audit?account_id=1'));
  assert.equal(res.status, 405);
});

// --- SLA logic ---------------------------------------------------------------------------------------

const T0 = Date.parse('2026-03-05T08:00:00Z');
const sec = (ms) => Math.floor(ms / 1000);

test('parseMinutes accepts whole minutes from 1 to 10080 only', () => {
  assert.equal(S.parseMinutes(15), 15);
  assert.equal(S.parseMinutes('15'), 15);
  assert.equal(S.parseMinutes(10080), 10080);
  for (const bad of [0, -1, 10081, 1.5, 'abc', '', null, undefined, '1e3', NaN]) assert.equal(S.parseMinutes(bad), null, String(bad));
});

test('toMs reads unix seconds, milliseconds and ISO text; zero and empty are "never"', () => {
  assert.equal(S.toMs(sec(T0)), T0);
  assert.equal(S.toMs(T0), T0);
  assert.equal(S.toMs('2026-03-05T08:00:00Z'), T0);
  for (const none of [0, null, undefined, '', 'x', -5]) assert.equal(S.toMs(none), null);
});

test('formatDuration', () => {
  assert.equal(S.formatDuration(0), '0m');
  assert.equal(S.formatDuration(5 * 60000), '5m');
  assert.equal(S.formatDuration(65 * 60000), '1h 05m');
  assert.equal(S.formatDuration((26 * 60) * 60000), '1d 2h');
});

test('evaluate: none, running, breached, met, missed', () => {
  const created = sec(T0);
  assert.equal(S.evaluate({ created_at: created }, null, T0).state, 'none');
  assert.equal(S.evaluate({}, 15, T0).state, 'none');
  const running = S.evaluate({ created_at: created, first_reply_created_at: 0 }, 15, T0 + 3 * 60000);
  assert.equal(running.state, 'running');
  assert.equal(running.label, 'SLA 12m left');
  const breached = S.evaluate({ created_at: created }, 15, T0 + 20 * 60000);
  assert.equal(breached.state, 'breached');
  assert.equal(breached.label, 'Breached 5m');
  assert.equal(S.evaluate({ created_at: created }, 15, T0 + 15 * 60000).state, 'running', 'exactly on the target is still in time');
  const met = S.evaluate({ created_at: created, first_reply_created_at: sec(T0 + 3 * 60000) }, 15, T0 + 999 * 60000);
  assert.equal(met.state, 'met');
  assert.equal(met.label, 'Replied in 3m');
  const missed = S.evaluate({ created_at: created, first_reply_created_at: sec(T0 + 40 * 60000) }, 15, T0 + 999 * 60000);
  assert.equal(missed.state, 'missed');
});

test('breachedList: only open, unanswered conversations past their inbox target, most overdue first', () => {
  const mk = (id, minutesAgo, extra = {}) => ({ id, status: 'open', inbox_id: 7, created_at: sec(T0 - minutesAgo * 60000), first_reply_created_at: 0, meta: { sender: { name: `C${id}` }, assignee: { name: 'Agent A' } }, ...extra });
  const list = S.breachedList([
    mk(1, 20),
    mk(2, 90),
    mk(3, 5),
    mk(4, 500, { status: 'resolved' }),
    mk(5, 500, { first_reply_created_at: sec(T0 - 400 * 60000) }),
    mk(6, 500, { inbox_id: 8 })
  ], { 7: 15 }, T0);
  assert.deepEqual(list.map((c) => c.id), [2, 1]);
  assert.equal(list[0].over, '1h 15m');
  assert.equal(list[0].name, 'C2');
  assert.equal(list[0].agent, 'Agent A');
});

// --- SLA store and route ----------------------------------------------------------------------------

test('SLA store: set, remove, validate, survive a restart, ignore damaged entries', () => {
  const file = path.join(tmp(), 'sla.json');
  const store = createSlaStore({ file, now: () => T0 });
  assert.deepEqual(store.set(7, 15, 'admin@example.com').view.targets, { 7: 15 });
  assert.equal(store.set(8, 0, 'a').error, 'invalid_minutes');
  assert.equal(store.set('x', 5, 'a').error, 'invalid_inbox');
  assert.equal(store.set(8, 'abc', 'a').error, 'invalid_minutes');
  assert.deepEqual(createSlaStore({ file }).view().targets, { 7: 15 });
  assert.deepEqual(store.set(7, null, 'a').view.targets, {});

  fs.writeFileSync(file, JSON.stringify({ targets: { 3: 10, 4: 0, abc: 5, 5: 'x' } }));
  assert.deepEqual(createSlaStore({ file }).view().targets, { 3: 10 });
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(createSlaStore({ file }).view().targets, {});
});

test('SLA route: every agent may read, only administrators may write, writes are audited', async () => {
  const store = createSlaStore({ file: path.join(tmp(), 'sla.json') });
  const audit = createAuditStore({ file: path.join(tmp(), 'a.jsonl') });
  const log = () => {};

  const agent = makeApi({ role: 'agent' });
  const agentRoutes = createSlaRoutes({ chatwoot: agent.chatwoot, sla: store, audit, send: agent.send, fail: agent.fail, log, deps: agent.deps });
  let res = fakeRes();
  await agentRoutes.handle({ method: 'GET', headers: {} }, res, new URL('http://x/panel/api/sla?account_id=1'));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.targets, {});

  res = fakeRes();
  await agentRoutes.handle({ method: 'POST', headers: {}, body: { account_id: 1, inbox_id: 7, minutes: 15 } }, res, new URL('http://x/panel/api/sla'));
  assert.equal(res.status, 404, 'an agent cannot write');
  assert.deepEqual(store.view().targets, {});

  const admin = makeApi({ role: 'administrator' });
  const adminRoutes = createSlaRoutes({ chatwoot: admin.chatwoot, sla: store, audit, send: admin.send, fail: admin.fail, log, deps: admin.deps });
  res = fakeRes();
  await adminRoutes.handle({ method: 'POST', headers: {}, body: { account_id: 1, inbox_id: 7, minutes: 15 } }, res, new URL('http://x/panel/api/sla'));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.targets, { 7: 15 });
  res = fakeRes();
  await adminRoutes.handle({ method: 'POST', headers: {}, body: { account_id: 1, inbox_id: 7, minutes: 0 } }, res, new URL('http://x/panel/api/sla'));
  assert.equal(res.status, 400);
  res = fakeRes();
  await adminRoutes.handle({ method: 'POST', headers: {}, body: { account_id: 1, inbox_id: 7, minutes: null } }, res, new URL('http://x/panel/api/sla'));
  assert.deepEqual(res.body.targets, {});
  const rows = audit.query({ kind: 'sla_changed' });
  assert.equal(rows.length, 2);
  assert.match(rows[1].summary, /inbox 7 first-response target 15 min/);
  assert.equal(rows[1].actor, 'admin@example.com');
});

// --- request builders --------------------------------------------------------------------------------

test('logic.js builds the audit and SLA requests', () => {
  assert.deepEqual(L.buildRequest('auditGet', { accountId: 1, user: 'a@b.c', kind: 'stage_changed', from: '2026-03-01', limit: 50 }), {
    method: 'GET', path: '/panel/api/audit?account_id=1&user=a%40b.c&kind=stage_changed&from=2026-03-01&limit=50'
  });
  assert.equal(L.buildRequest('railsAuditGet', { accountId: 1, kind: 'level_changed' }).path, '/api/v1/accounts/1/ariful/audit?kind=level_changed');
  assert.equal(L.buildRequest('slaGet', { accountId: 1 }).path, '/panel/api/sla?account_id=1');
  assert.deepEqual(L.buildRequest('slaSave', { accountId: 1, inboxId: 7, minutes: 15 }).body, { account_id: 1, inbox_id: 7, minutes: 15 });
  assert.equal(L.buildRequest('slaSave', { accountId: 1, inboxId: 7, minutes: null }).body.minutes, null);
  assert.throws(() => L.buildRequest('slaSave', { accountId: 1, inboxId: 7, minutes: 0 }));
  assert.throws(() => L.buildRequest('slaSave', { accountId: 1, inboxId: 7, minutes: 99999 }));
  assert.equal(L.buildRequest('inboxesList', { accountId: 1 }).path, '/api/v1/accounts/1/inboxes');
  assert.equal(L.buildRequest('openConversations', { accountId: 1, page: 2 }).path, '/api/v1/accounts/1/conversations?status=open&assignee_type=all&page=2');
});

// --- pages -------------------------------------------------------------------------------------------

test('the pages exist, use no inline script or innerHTML, and the server serves them', () => {
  const dir = path.join(__dirname, '..', 'panel');
  for (const file of ['audit.html', 'audit.js', 'sla.html', 'sla.js', 'sla-ui.js', 'audit-logic.js', 'sla-logic.js']) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|document\.write|eval\(/, file);
    if (file.endsWith('.html')) assert.doesNotMatch(text.replace(/<script src="[^"]+"><\/script>/g, ''), /<script|onclick=|style=/, file);
  }
  const panel = require('../panel');
  assert.ok(panel.handles('/panel/audit'));
  assert.ok(panel.handles('/panel/sla'));
});

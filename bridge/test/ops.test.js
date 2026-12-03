'use strict';

// Tests for the order list, the customer journey timeline, agent performance, duplicate contacts and the WhatsApp
// templates / forms (orders.js, timeline.js, performance.js, duplicates.js, templates.js, journey.js, panel-orders.js,
// panel-people.js, panel-templates.js, panel-admin.js). Chatwoot and Meta are replaced by recording stand-ins;
// nothing is sent anywhere.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createJourneyStore, outcomeOf } = require('../journey');
const orders = require('../orders');
const { buildTimeline, maskClickId, toIso } = require('../timeline');
const performance = require('../performance');
const duplicates = require('../duplicates');
const T = require('../templates');
const { createStaffGuard, isStaff } = require('../panel-admin');
const { createOrderRoutes } = require('../panel-orders');
const { createPeopleRoutes } = require('../panel-people');
const { createTemplateRoutes } = require('../panel-templates');
const { createAuditStore } = require('../audit');
const L = require('../panel/logic');
const panel = require('../panel');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ops-'));

// --- stand-ins -------------------------------------------------------------------------------------------

const ADMIN = { id: 1, email: 'admin@example.test', name: 'Admin', accounts: [{ id: 1, role: 'administrator', permissions: ['administrator'] }] };
const MANAGER = { id: 2, email: 'manager@example.test', name: 'Manager', accounts: [{ id: 1, role: 'agent', permissions: ['agent', 'report_manage', 'contact_manage', 'knowledge_base_manage'] }] };
const AGENT = { id: 3, email: 'agent@example.test', name: 'Agent', accounts: [{ id: 1, role: 'agent', permissions: ['agent'] }] };

function fakeRes() {
  return {
    status: 0, body: null, headers: {}, raw: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(data) { this.raw = data ? data.toString() : ''; }
  };
}
function makeDeps(extra = {}) {
  return {
    readSession: () => ({ uid: 'x@example.test', accessToken: 'a', client: 'c' }),
    isSameOrigin: () => true,
    readJsonBody: async (req) => ({ value: req.body }),
    toPositiveInt: (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null),
    describeConversation: (b) => ({ id: b.id, inboxId: b.inbox_id, channel: b.meta.channel, phone: b.meta.sender.phone_number, canReply: b.can_reply === true }),
    ...extra
  };
}
function makeSend() {
  const send = (res, status, body) => { res.status = status; res.body = body; };
  const fail = (res, status, code, extra = {}) => send(res, status, { error: code, ...extra });
  return { send, fail };
}
const get = (path) => ({ method: 'GET', headers: {}, url: path });
const urlOf = (p) => new URL(`http://x${p}`);

// --- the guards ----------------------------------------------------------------------------------------

test('isStaff: administrators and Managers (manage permissions), not ordinary agents', () => {
  assert.equal(isStaff(ADMIN.accounts[0]), true);
  assert.equal(isStaff(MANAGER.accounts[0]), true);
  assert.equal(isStaff(AGENT.accounts[0]), false);
  assert.equal(isStaff(null), false);
  assert.equal(isStaff({ role: 'agent' }), false);
  assert.equal(isStaff({ role: 'agent', permissions: ['report_manage'] }), false, 'both manage permissions are needed');
});

test('staff guard: 404 for an agent, who is who comes from the profile answer', async () => {
  const { fail } = makeSend();
  for (const [profile, expected] of [[ADMIN, 'ok'], [MANAGER, 'ok'], [AGENT, 404]]) {
    const chatwoot = { ACCOUNT_ID: 1, getProfileAsAgent: async () => ({ status: 200, body: profile }) };
    const guard = createStaffGuard({ chatwoot, fail, deps: makeDeps() });
    const res = fakeRes();
    const who = await guard(get('/'), res, 1);
    if (expected === 'ok') {
      assert.equal(who.staff, true);
      assert.equal(who.userId, profile.id);
    } else {
      assert.equal(who, null);
      assert.equal(res.status, 404);
    }
  }
});

// --- journey store ---------------------------------------------------------------------------------------

test('journey store: stage notes and the Purchase result, restart-safe, bad ids ignored', () => {
  const file = path.join(tmp(), 'j.json');
  let now = Date.parse('2026-12-02T10:00:00Z');
  const store = createJourneyStore({ file, now: () => now });
  assert.equal(store.purchaseOf(42).outcome, 'none');
  assert.equal(store.recordStage(42, { stage: 'Interested', eventName: 'Lead', outcome: 'sent' }), true);
  now += 60000;
  store.recordStage(42, { stage: 'Converted', eventName: 'Purchase', outcome: 'failed' });
  assert.deepEqual(store.purchaseOf(42), { sent: false, outcome: 'failed', at: '2026-12-02T10:01:00.000Z', detail: 'failed' });
  now += 60000;
  store.recordStage(42, { stage: 'Converted', eventName: 'Purchase', outcome: 'sent' });
  assert.equal(store.purchaseOf(42).sent, true, 'the latest Purchase result wins');
  assert.equal(store.recordStage('x', { stage: 'A', outcome: 'sent' }), false);
  assert.equal(store.recordStage(5, { stage: '', outcome: 'sent' }), false);

  const again = createJourneyStore({ file });
  assert.equal(again.get(42).stages.length, 3);
  assert.equal(again.purchaseOf(42).sent, true);
  fs.writeFileSync(file, 'not json');
  assert.equal(createJourneyStore({ file }).size(), 0);
  assert.equal(outcomeOf('purchase_no_value'), 'skipped');
  assert.equal(outcomeOf('error'), 'failed');
});

test('journey store never throws when the file cannot be written', () => {
  const blocker = path.join(tmp(), 'blocker');
  fs.writeFileSync(blocker, 'a file where the folder should be');
  const store = createJourneyStore({ file: path.join(blocker, 'j.json') });
  assert.doesNotThrow(() => store.recordStage(1, { stage: 'X', outcome: 'sent' }));
});

// --- orders ----------------------------------------------------------------------------------------------

const SALES = [
  { conversation_id: 11, contact_id: 5, assignee_id: 2, assignee_name: 'Rina Manager', inbox_id: 7, value_bdt: 1500, lead_source: 'Meta Ad', sale_date: '2026-12-01', confirmed_at: '2026-12-01T05:00:00Z', status: 'confirmed', cancelled_at: null },
  { conversation_id: 12, contact_id: 6, assignee_id: 3, assignee_name: 'Karim Agent', inbox_id: 7, value_bdt: 800, lead_source: '', sale_date: '2026-12-02', confirmed_at: '2026-12-02T05:00:00Z', status: 'confirmed', cancelled_at: null },
  { conversation_id: 13, contact_id: 7, assignee_id: 3, assignee_name: '=cmd|x', inbox_id: 7, value_bdt: 300, lead_source: 'Organic', sale_date: '2026-11-20', confirmed_at: '2026-11-20T05:00:00Z', status: 'cancelled', cancelled_at: '2026-11-21T05:00:00Z' }
];
const purchaseOf = (id) => (id === 11 ? { sent: true, outcome: 'sent', at: '2026-12-01T05:00:02Z', detail: 'sent' } : id === 12 ? { sent: false, outcome: 'failed', at: '2026-12-02T05:00:02Z', detail: 'failed: HTTP 400' } : { sent: false, outcome: 'none', at: null, detail: '' });

test('orders: newest first, filters by date, agent, status and Purchase, totals', () => {
  const all = orders.buildOrders(SALES, purchaseOf);
  assert.deepEqual(all.orders.map((o) => o.conversationId), [12, 11, 13]);
  assert.deepEqual(all.totals, { count: 3, confirmed: 2, cancelled: 1, confirmedValue: 2300, purchaseSent: 1 });
  assert.equal(all.orders[0].purchase.label, 'Meta send failed');
  assert.equal(orders.buildOrders(SALES, purchaseOf, { from: '2026-12-01', to: '2026-12-01' }).orders.length, 1);
  assert.equal(orders.buildOrders(SALES, purchaseOf, { status: 'cancelled' }).orders[0].conversationId, 13);
  assert.equal(orders.buildOrders(SALES, purchaseOf, { agent: 'karim' }).orders.length, 1);
  assert.equal(orders.buildOrders(SALES, purchaseOf, { agent: '2' }).orders[0].conversationId, 11);
  assert.deepEqual(orders.buildOrders(SALES, purchaseOf, { purchase: 'yes' }).orders.map((o) => o.conversationId), [11]);
  assert.deepEqual(orders.buildOrders(SALES, purchaseOf, { purchase: 'no' }).orders.map((o) => o.conversationId), [12, 13]);
  assert.deepEqual(orders.buildOrders(SALES, purchaseOf, { onlyAssigneeId: 3 }).orders.map((o) => o.conversationId), [12, 13]);
  assert.equal(orders.buildOrders(SALES, purchaseOf, { from: 'garbage' }).orders.length, 3, 'a bad date is ignored, not guessed');
});

test('orders CSV: header, rows, and a formula in a cell is neutralised', () => {
  const csv = orders.toCsv(orders.buildOrders(SALES, purchaseOf).orders);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], orders.CSV_HEADERS.join(','));
  assert.equal(lines.length, 4);
  assert.match(lines[1], /^2026-12-02,12,6,Karim Agent,Order Confirmed,800,,no,failed: HTTP 400,/);
  assert.ok(lines[3].includes("'=cmd|x"), 'formula guard');
});

test('there is no way to create or edit an order: the route and the page only read', () => {
  const routes = fs.readFileSync(path.join(__dirname, '..', 'panel-orders.js'), 'utf8');
  assert.match(routes, /req\.method !== 'GET'/);
  const page = fs.readFileSync(path.join(__dirname, '..', 'panel', 'orders.html'), 'utf8');
  assert.doesNotMatch(page, /<form|type="submit"|Create order|New order/i);
});

function orderApi(profile, { ledger, journey } = {}) {
  const { send, fail } = makeSend();
  const chatwoot = {
    ACCOUNT_ID: 1,
    getProfileAsAgent: async () => ({ status: 200, body: profile }),
    getConversationAsAgent: async (s, id) => (id === 404 ? { status: 404, body: null } : { status: 200, body: { id, created_at: 1796205600, custom_attributes: { fb_ad_id: 'ad-1', ctwa_clid: 'ARAbcdefghijklmnopqrstuv' }, meta: { sender: { custom_attributes: { lead_source: 'Meta Ad' } } } } }),
    getMessagesAsAgent: async (s, id, { before }) => {
      const all = [];
      for (let i = 1; i <= 45; i += 1) all.push({ id: i, message_type: i === 1 ? 0 : 1, private: false, content: i === 1 ? 'Hello, price?' : `reply ${i}`, created_at: 1796205600 + i });
      const older = all.filter((m) => (before ? m.id < before : true));
      return { status: 200, body: { payload: older.slice(-20) } };
    }
  };
  const routes = createOrderRoutes({
    chatwoot, send, fail, log: () => {}, deps: makeDeps(), now: () => Date.parse('2026-12-03T00:00:00Z'),
    ledger: ledger || { listRows: () => SALES, getRow: (id) => SALES.find((s) => s.conversation_id === id) || null },
    journey: journey || { purchaseOf, get: () => ({ stages: [{ at: '2026-12-02T05:00:00.000Z', stage: 'Converted', event: 'Purchase', outcome: 'sent' }] }) }
  });
  return routes;
}

test('orders route: staff see every order, an agent only their own, CSV downloads', async () => {
  let res = fakeRes();
  await orderApi(MANAGER).handle(get(), res, urlOf('/panel/api/orders?account_id=1'));
  assert.equal(res.status, 200);
  assert.equal(res.body.orders.length, 3);
  assert.equal(res.body.scope, 'all');

  res = fakeRes();
  await orderApi(AGENT).handle(get(), res, urlOf('/panel/api/orders?account_id=1'));
  assert.deepEqual(res.body.orders.map((o) => o.conversationId), [12, 13]);
  assert.equal(res.body.scope, 'own');

  res = fakeRes();
  await orderApi(ADMIN).handle(get(), res, urlOf('/panel/api/orders?account_id=1&format=csv&status=confirmed'));
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  assert.match(res.headers['content-disposition'], /^attachment; filename="orders-2026-12-03\.csv"$/);
  assert.equal(res.raw.trim().split('\r\n').length, 3);

  res = fakeRes();
  await orderApi(ADMIN, { ledger: { listRows: () => { throw new Error('no db'); }, getRow: () => null } }).handle(get(), res, urlOf('/panel/api/orders?account_id=1'));
  assert.equal(res.status, 503);

  res = fakeRes();
  await orderApi(ADMIN).handle({ method: 'POST', headers: {} }, res, urlOf('/panel/api/orders?account_id=1'));
  assert.equal(res.status, 405);
});

// --- timeline --------------------------------------------------------------------------------------------

test('timeline: ad, first message, stages, labels, calls, notes and the order, in time order', () => {
  const events = buildTimeline({
    conversation: { created_at: 1000, custom_attributes: { fb_ad_id: 'ad-1', ctwa_clid: 'ARAbcdefghijklmnopqrstuv', fb_ad_source_url: 'https://fb.me/x' }, meta: { sender: { custom_attributes: { lead_source: 'Meta Ad' } } } },
    messages: [
      { id: 3, message_type: 2, content: 'Agent added label vip', created_at: 1030 },
      { id: 1, message_type: 0, content: 'Hello, price?', created_at: 1010 },
      { id: 2, message_type: 1, content: 'Hi!', created_at: 1020 },
      { id: 4, message_type: 1, private: true, content: 'WhatsApp call permission requested by a@b.c', created_at: 1040 },
      { id: 5, message_type: 1, private: true, content: 'Customer wants Friday delivery', created_at: 1050 },
      { id: 6, message_type: 2, content: 'Agent assigned to Rina', created_at: 1025 },
      { id: 7, message_type: 2, content: 'random activity', created_at: 1026 }
    ],
    journey: { stages: [{ at: '1970-01-01T00:17:45.000Z', stage: 'Converted', event: 'Purchase', outcome: 'failed' }] },
    order: { confirmed_at: '1970-01-01T00:18:00.000Z', value_bdt: 1500, assignee_name: 'Rina', status: 'confirmed' }
  });
  assert.deepEqual(events.map((e) => e.kind), ['ad', 'first_message', 'assignment', 'label', 'call', 'note', 'stage', 'order']);
  assert.equal(events[0].detail, 'source: Meta Ad · ad id: ad-1 · click id: ARAbcdefghij… · ad link: https://fb.me/x');
  assert.equal(events[6].detail, 'Meta event Purchase: FAILED');
  assert.equal(events[7].detail, '1500 BDT · Rina');
  for (let i = 1; i < events.length; i += 1) assert.ok(Date.parse(events[i].at) >= Date.parse(events[i - 1].at));
  assert.equal(maskClickId('short'), 'short');
  assert.equal(toIso(0), null);
  assert.deepEqual(buildTimeline({}), []);
});

test('timeline route: Chatwoot decides who may see it, older messages are walked back to the first one', async () => {
  let res = fakeRes();
  await orderApi(AGENT).handle(get(), res, urlOf('/panel/api/timeline?account_id=1&conversation_id=11'));
  assert.equal(res.status, 200);
  const kinds = res.body.events.map((e) => e.kind);
  assert.ok(kinds.includes('first_message'), 'the first message is reached through the older pages');
  assert.ok(kinds.includes('order') && kinds.includes('stage') && kinds.includes('ad'));

  res = fakeRes();
  await orderApi(AGENT).handle(get(), res, urlOf('/panel/api/timeline?account_id=1&conversation_id=404'));
  assert.equal(res.status, 404);
  res = fakeRes();
  await orderApi(AGENT).handle(get(), res, urlOf('/panel/api/timeline?account_id=1'));
  assert.equal(res.status, 400);
});

// --- performance -----------------------------------------------------------------------------------------

test('performance: range, merge of Chatwoot report and ledger, CSV', () => {
  assert.equal(performance.parseRange('2026-12-05', '2026-12-01').error, 'bad_range');
  assert.equal(performance.parseRange('2020-01-01', '2026-12-01').error, 'range_too_long');
  const r = performance.parseRange('2026-12-01', '2026-12-02');
  assert.equal(r.since, Date.parse('2026-12-01T00:00:00+06:00') / 1000);
  assert.equal(r.until, Date.parse('2026-12-02T23:59:59+06:00') / 1000);
  assert.equal(performance.parseRange('', '', Date.parse('2026-12-31T00:00:00Z')).from, '2026-12-02', 'default: the last 30 days');
  assert.equal(performance.formatSeconds(0), '-');
  assert.equal(performance.formatSeconds(75), '1m 15s');
  assert.equal(performance.formatSeconds(3900), '1h 05m');

  const result = performance.buildPerformance({
    agents: [{ id: 2, name: 'Rina', email: 'rina@example.test', role: 'agent' }, { id: 3, name: 'Karim', email: 'k@example.test', role: 'agent' }],
    report: [{ id: 2, conversations_count: 10, resolved_conversations_count: 6, avg_first_response_time: 90 }, { id: 3, conversations_count: 4, resolved_conversations_count: 1, avg_first_response_time: '0' }],
    ledgerRows: SALES.concat({ ...SALES[0], conversation_id: 99, assignee_id: 77, value_bdt: 50 }),
    range: { from: '2026-12-01', to: '2026-12-02' }
  });
  assert.equal(result.rows[0].name, 'Rina');
  assert.equal(result.rows[0].ordersConfirmed, 1);
  assert.equal(result.rows[0].orderValue, 1500);
  assert.equal(result.rows[0].firstResponse, '1m 30s');
  assert.equal(result.rows[1].orderValue, 800);
  assert.deepEqual(result.unassignedOrders, { ordersConfirmed: 1, orderValue: 50 });
  assert.equal(result.totals.conversations, 14);
  const csv = performance.toCsv(result.rows).trim().split('\r\n');
  assert.equal(csv[0], performance.CSV_HEADERS.join(','));
  assert.equal(csv[1], 'Rina,rina@example.test,10,6,1m 30s,90,1,1500');
});

function peopleApi(profile, extra = {}) {
  const { send, fail } = makeSend();
  const calls = { merged: [], reportArgs: null };
  const contacts = {
    1: { id: 1, name: 'Rahim', email: 'rahim@example.test', phone_number: '+8801712345678' },
    2: { id: 2, name: 'Rahim U', email: '', phone_number: '01712345678' },
    3: { id: 3, name: 'Other', email: 'other@example.test', phone_number: '+8801999999999' }
  };
  const chatwoot = {
    ACCOUNT_ID: 1,
    getProfileAsAgent: async () => ({ status: 200, body: profile }),
    listAgents: async () => [{ id: 2, name: 'Rina', email: 'r@example.test', role: 'agent' }],
    getAgentSummaryReport: async (since, until) => { calls.reportArgs = [since, until]; return [{ id: 2, conversations_count: 3, resolved_conversations_count: 2, avg_first_response_time: 60 }]; },
    listContactsPage: async (page) => ({ payload: page === 1 ? Object.values(contacts).concat(Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, name: `C${i}`, email: `c${i}@example.test`, phone_number: `+88017000000${String(i).padStart(2, '0')}` }))) : [] }),
    getContact: async (id) => contacts[id] || null,
    listContactConversations: async (id) => (id === 2 ? [{}, {}] : [{}]),
    mergeContacts: async (a, b) => { calls.merged.push([a, b]); return {}; },
    ...extra
  };
  const audit = createAuditStore({ file: path.join(tmp(), 'a.jsonl') });
  const routes = createPeopleRoutes({ chatwoot, ledger: { listRows: () => SALES }, audit, send, fail, log: () => {}, deps: makeDeps(), now: () => Date.parse('2026-12-03T00:00:00Z') });
  return { routes, calls, audit };
}

test('performance route: administrators and Managers only; CSV', async () => {
  const { routes, calls } = peopleApi(MANAGER);
  let res = fakeRes();
  await routes.handle(get(), res, urlOf('/panel/api/performance?account_id=1&from=2026-12-01&to=2026-12-02'));
  assert.equal(res.status, 200);
  assert.equal(res.body.rows[0].ordersConfirmed, 1);
  assert.equal(calls.reportArgs[0], Date.parse('2026-12-01T00:00:00+06:00') / 1000);
  res = fakeRes();
  await routes.handle(get(), res, urlOf('/panel/api/performance?account_id=1&from=2026-12-01&to=2026-12-02&format=csv'));
  assert.match(res.headers['content-disposition'], /agent-performance-2026-12-01_2026-12-02\.csv/);
  res = fakeRes();
  await routes.handle(get(), res, urlOf('/panel/api/performance?account_id=1&from=2026-12-09&to=2026-12-02'));
  assert.equal(res.status, 400);
  res = fakeRes();
  await peopleApi(AGENT).routes.handle(get(), res, urlOf('/panel/api/performance?account_id=1'));
  assert.equal(res.status, 404, 'an ordinary agent gets "not found"');
  assert.equal(res.body.rows, undefined);
});

// --- duplicates ------------------------------------------------------------------------------------------

test('duplicates: the same Bangladesh number in any spelling, same email, and through a third contact', () => {
  assert.equal(duplicates.normalizePhone('+880 1712-345678'), '8801712345678');
  assert.equal(duplicates.normalizePhone('01712345678'), '8801712345678');
  assert.equal(duplicates.normalizePhone('008801712345678'), '8801712345678');
  assert.equal(duplicates.normalizePhone('123'), '');
  assert.equal(duplicates.normalizeEmail(' A@B.co '), 'a@b.co');
  assert.equal(duplicates.normalizeEmail('nope'), '');

  const groups = duplicates.findDuplicates([
    { id: 5, name: 'A', phone_number: '+8801712345678', email: '' },
    { id: 9, name: 'B', phone_number: '01712345678', email: 'x@y.test' },
    { id: 12, name: 'C', phone_number: '', email: 'X@y.test' },
    { id: 20, name: 'D', phone_number: '+8801999999999', email: 'd@y.test' },
    { id: 21, name: 'E', phone_number: '', email: '' },
    { id: 22, name: 'F', phone_number: '', email: '' }
  ]);
  assert.equal(groups.length, 1, 'contacts without a phone or email are never grouped');
  assert.deepEqual(groups[0].contacts.map((c) => c.id), [5, 9, 12]);
  assert.equal(groups[0].suggestedBaseId, 5);
  assert.deepEqual(groups[0].reasons.sort(), ['email', 'phone']);
});

test('duplicates preview explains what a merge does and that it cannot be undone', () => {
  const p = duplicates.previewMerge({ base: { id: 1, name: 'A', email: '', phone_number: '+88017' }, mergee: { id: 2, name: 'B', email: 'b@x.test', phone_number: '' }, baseConversations: 1, mergeeConversations: 2 });
  assert.equal(p.keep.id, 1);
  assert.equal(p.remove.id, 2);
  assert.match(p.notes.join(' '), /Its 2 conversation\(s\) move to contact #1/);
  assert.match(p.notes.join(' '), /email b@x\.test/);
  assert.match(p.notes.join(' '), /cannot be undone/);
});

test('duplicates routes: list, preview, merge only for real duplicates, audited, staff only', async () => {
  const { routes, calls, audit } = peopleApi(ADMIN);
  let res = fakeRes();
  await routes.handle(get(), res, urlOf('/panel/api/duplicates?account_id=1'));
  assert.equal(res.status, 200);
  assert.equal(res.body.groups.length, 1);
  assert.equal(res.body.complete, true);

  res = fakeRes();
  await routes.handle(get(), res, urlOf('/panel/api/duplicates/preview?account_id=1&base=1&mergee=2'));
  assert.equal(res.body.sameIdentity, true);
  assert.equal(res.body.moveConversations, 2);

  res = fakeRes();
  await routes.handle({ method: 'POST', headers: {}, body: { account_id: 1, base_contact_id: 1, mergee_contact_id: 3 } }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 422);
  assert.equal(res.body.error, 'not_duplicates');
  assert.deepEqual(calls.merged, [], 'unrelated contacts are never merged');

  res = fakeRes();
  await routes.handle({ method: 'POST', headers: {}, body: { account_id: 1, base_contact_id: 1, mergee_contact_id: 1 } }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 400);

  res = fakeRes();
  await routes.handle({ method: 'POST', headers: {}, body: { account_id: 1, base_contact_id: 1, mergee_contact_id: 2 } }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 200);
  assert.deepEqual(calls.merged, [[1, 2]]);
  const [row] = audit.query({ kind: 'contact_merged' });
  assert.equal(row.actor, 'admin@example.test');
  assert.match(row.summary, /Merged contact #2 \(Rahim U\) into #1 \(Rahim\)/);

  res = fakeRes();
  await routes.handle({ method: 'GET', headers: {} }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 405);

  for (const path of ['/panel/api/duplicates?account_id=1', '/panel/api/duplicates/preview?account_id=1&base=1&mergee=2']) {
    res = fakeRes();
    await peopleApi(AGENT).routes.handle(get(), res, urlOf(path));
    assert.equal(res.status, 404, path);
  }
  const blocked = peopleApi(AGENT);
  res = fakeRes();
  await blocked.routes.handle({ method: 'POST', headers: {}, body: { account_id: 1, base_contact_id: 1, mergee_contact_id: 2 } }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 404);
  assert.deepEqual(blocked.calls.merged, []);
});

test('duplicates: a Manager may merge, Chatwoot refusing the merge is reported and nothing is audited', async () => {
  const api = peopleApi(MANAGER, { mergeContacts: async () => { const e = new Error('x'); e.status = 500; throw e; } });
  const res = fakeRes();
  await api.routes.handle({ method: 'POST', headers: {}, body: { account_id: 1, base_contact_id: 1, mergee_contact_id: 2 } }, res, urlOf('/panel/api/duplicates/merge'));
  assert.equal(res.status, 502);
  assert.equal(api.audit.query({ kind: 'contact_merged' }).length, 0);
});

// --- templates -------------------------------------------------------------------------------------------

test('buildTemplate: validates name, language, category, text, variables, examples, buttons', () => {
  const ok = T.buildTemplate({ name: 'order_update', language: 'en', category: 'utility', body: 'Hi {{1}}, order {{2}} is ready, thanks.', examples: ['Rahim', '1001'], footer: 'Thanks', buttons: ['Yes', 'No'] });
  assert.deepEqual(ok.request, {
    name: 'order_update', language: 'en', category: 'UTILITY',
    components: [
      { type: 'BODY', text: 'Hi {{1}}, order {{2}} is ready, thanks.', example: { body_text: [['Rahim', '1001']] } },
      { type: 'FOOTER', text: 'Thanks' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }, { type: 'QUICK_REPLY', text: 'No' }] }
    ]
  });
  const base = { name: 'a_b', language: 'en', category: 'MARKETING', body: 'Hello' };
  assert.equal(T.buildTemplate({ ...base }).request.components.length, 1);
  const bad = (patch, code) => assert.equal(T.buildTemplate({ ...base, ...patch }).error, code, code);
  bad({ name: 'Has Space' }, 'bad_name');
  bad({ language: 'english' }, 'bad_language');
  bad({ category: 'SPAM' }, 'bad_category');
  bad({ body: '' }, 'bad_body');
  bad({ body: 'x'.repeat(1025) }, 'bad_body');
  bad({ body: 'Hi {{2}}' }, 'bad_variables');
  bad({ body: '{{1}} first' }, 'bad_variables');
  bad({ body: 'Hi {{1}} there' }, 'examples_required');
  bad({ footer: 'f'.repeat(61) }, 'bad_footer');
  bad({ buttons: ['a', 'b', 'c', 'd'] }, 'bad_buttons');
  assert.equal(T.buildTemplate(null).error, 'bad_name');
});

test('template messages: body parameters, quick replies, flow', () => {
  assert.deepEqual(T.buildTemplateMessage({ to: '8801712345678', name: 'order_update', language: 'en', params: ['Rahim', 1001] }).template, {
    name: 'order_update', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Rahim' }, { type: 'text', text: '1001' }] }]
  });
  assert.equal(T.buildTemplateMessage({ to: '1', name: 'n', language: 'en', params: [] }).template.components, undefined);
  const buttons = T.buildButtonsMessage({ to: '8801712345678', text: 'Confirm?', buttons: ['Yes', 'No'] });
  assert.equal(buttons.interactive.type, 'button');
  assert.deepEqual(buttons.interactive.action.buttons.map((b) => b.reply.title), ['Yes', 'No']);
  const flow = T.buildFlowMessage({ to: '8801712345678', text: 'Fill the form', flowId: '123456', cta: 'Open form' });
  assert.equal(flow.interactive.type, 'flow');
  assert.equal(flow.interactive.action.parameters.flow_id, '123456');
  assert.equal(T.checkButtons(['a', 'b', 'c', 'd']), null);
  assert.equal(T.checkButtons([]), null);
  assert.equal(T.checkButtons(['x'.repeat(26)]), null);
});

test('templates config: needs the token and the WABA id; the phone number id is needed to send', () => {
  assert.deepEqual(T.configFromEnv({}).missing, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_BUSINESS_ACCOUNT_ID']);
  const c = T.configFromEnv({ WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789' });
  assert.equal(c.enabled, true);
  assert.equal(c.canSend, false);
  assert.equal(T.configFromEnv({ WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789', WHATSAPP_PHONE_NUMBER_ID: '555666777' }).canSend, true);
});

function metaFetch(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    const handler = handlers[key] || handlers[`${init.method} *`];
    const out = handler ? handler(init, u) : { status: 404, body: {} };
    return { ok: out.status >= 200 && out.status < 300, status: out.status, text: async () => JSON.stringify(out.body) };
  };
  return { impl, calls };
}
const LIST_BODY = {
  data: [
    { id: '1', name: 'order_update', language: 'en', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, order {{2}} is ready.' }] },
    { id: '2', name: 'promo', language: 'en', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Sale!' }] },
    { id: '3', name: 'bad', language: 'en', category: 'MARKETING', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT', components: [{ type: 'BODY', text: 'x' }] },
    { id: '4', name: 'pic', language: 'en', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }] }
  ]
};

test('template client: list, create and send go to Meta with the token in a header only', async () => {
  const config = T.configFromEnv({ WHATSAPP_ACCESS_TOKEN: 'SECRET-TOKEN', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789', WHATSAPP_PHONE_NUMBER_ID: '555666777', META_API_VERSION: 'v27.0' });
  const meta = metaFetch({
    'GET /v27.0/123456789/message_templates': () => ({ status: 200, body: LIST_BODY }),
    'POST /v27.0/123456789/message_templates': (init) => ({ status: 200, body: { id: '99', status: 'PENDING', echo: JSON.parse(init.body).name } }),
    'POST /v27.0/555666777/messages': () => ({ status: 200, body: { messages: [{ id: 'wamid.1' }] } })
  });
  const client = T.createTemplateClient({ config, fetchImpl: meta.impl });
  const listed = await client.list();
  assert.deepEqual(listed.templates.map((t) => [t.name, t.status, t.variables]), [['order_update', 'APPROVED', 2], ['promo', 'PENDING', 0], ['bad', 'REJECTED', 0], ['pic', 'APPROVED', 0]]);
  assert.equal(listed.templates[2].rejectedReason, 'INVALID_FORMAT');
  assert.equal(listed.templates[3].hasMediaHeader, true);
  assert.deepEqual(await client.create({ name: 'x' }), { ok: true, id: '99', status: 'PENDING' });
  assert.equal((await client.send({ to: '1' })).messageId, 'wamid.1');
  for (const call of meta.calls) {
    assert.equal(call.init.headers.authorization, 'Bearer SECRET-TOKEN');
    assert.doesNotMatch(call.url, /SECRET-TOKEN|access_token/);
  }
});

test('template client maps Meta errors and a network failure to short codes', async () => {
  const config = T.configFromEnv({ WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789' });
  const failing = (status, body) => T.createTemplateClient({ config, fetchImpl: metaFetch({ 'GET *': () => ({ status, body }) }).impl });
  assert.equal((await failing(401, { error: { code: 190 } }).list()).code, 'auth');
  assert.equal((await failing(400, { error: { code: 100, message: 'bad' } }).list()).code, 'invalid_parameter');
  assert.equal((await failing(400, { error: { code: 131047 } }).list()).code, 'window_closed');
  assert.equal((await failing(429, {}).list()).code, 'rate_limited');
  assert.equal((await failing(500, {}).list()).code, 'meta_error');
  const down = T.createTemplateClient({ config, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal((await down.list()).code, 'network');
});

function templateApi(profile, { configEnv, canReply = true, channel = 'Channel::Whatsapp', phone = '+8801712345678', inboxId = 7, limit = Infinity } = {}) {
  const { send, fail } = makeSend();
  const config = T.configFromEnv(configEnv || { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789', WHATSAPP_PHONE_NUMBER_ID: '555666777' });
  const sent = [];
  const created = [];
  const meta = metaFetch({
    'GET /v27.0/123456789/message_templates': () => ({ status: 200, body: LIST_BODY }),
    'POST /v27.0/123456789/message_templates': (init) => { created.push(JSON.parse(init.body)); return { status: 200, body: { id: '99', status: 'PENDING' } }; },
    'POST /v27.0/555666777/messages': (init) => { sent.push(JSON.parse(init.body)); return { status: 200, body: { messages: [{ id: 'wamid.1' }] } }; }
  });
  const notes = [];
  const chatwoot = {
    ACCOUNT_ID: 1,
    hasBotToken: true,
    getProfileAsAgent: async () => ({ status: 200, body: profile }),
    getConversationAsAgent: async (s, id) => (id === 404 ? { status: 404, body: null } : { status: 200, body: { id, inbox_id: inboxId, can_reply: canReply, meta: { channel, sender: { phone_number: phone } } } }),
    postPrivateNote: async (id, text) => { notes.push([id, text]); }
  };
  const audit = createAuditStore({ file: path.join(tmp(), 'a.jsonl') });
  let takes = 0;
  const limiter = { take: () => { takes += 1; return takes > limit ? { allowed: false, retryAt: 1 } : { allowed: true }; } };
  const routes = createTemplateRoutes({ chatwoot, config, client: config.enabled ? T.createTemplateClient({ config, fetchImpl: meta.impl }) : null, limiter, audit, send, fail, log: () => {}, deps: makeDeps() });
  return { routes, sent, created, notes, audit, meta };
}
const post = (path, body) => ({ method: 'POST', headers: {}, body, path });

test('templates list: any agent sees it; without the server settings it says what is missing and calls nothing', async () => {
  let res = fakeRes();
  const on = templateApi(AGENT);
  await on.routes.handle(get(), res, urlOf('/panel/api/templates?account_id=1'));
  assert.equal(res.body.enabled, true);
  assert.equal(res.body.staff, false);
  assert.equal(res.body.templates.length, 4);

  res = fakeRes();
  const off = templateApi(AGENT, { configEnv: {} });
  await off.routes.handle(get(), res, urlOf('/panel/api/templates?account_id=1'));
  assert.equal(res.body.enabled, false);
  assert.deepEqual(res.body.missing, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_BUSINESS_ACCOUNT_ID']);
  assert.equal(off.meta.calls.length, 0);
});

test('template create: administrators and Managers only; validated; audited', async () => {
  const body = { account_id: 1, name: 'order_update', language: 'en', category: 'UTILITY', body: 'Hi {{1}} there', examples: ['Rahim'] };
  let res = fakeRes();
  const agent = templateApi(AGENT);
  await agent.routes.handle(post('', body), res, urlOf('/panel/api/templates/create'));
  assert.equal(res.status, 404);
  assert.equal(agent.created.length, 0);

  res = fakeRes();
  const manager = templateApi(MANAGER);
  await manager.routes.handle(post('', body), res, urlOf('/panel/api/templates/create'));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'PENDING');
  assert.equal(manager.created[0].components[0].example.body_text[0][0], 'Rahim');
  assert.match(manager.audit.query({ kind: 'template_created' })[0].summary, /order_update/);

  res = fakeRes();
  await manager.routes.handle(post('', { ...body, name: 'Bad Name' }), res, urlOf('/panel/api/templates/create'));
  assert.equal(res.status, 400);
  assert.equal(manager.created.length, 1);

  res = fakeRes();
  await templateApi(MANAGER, { configEnv: {} }).routes.handle(post('', body), res, urlOf('/panel/api/templates/create'));
  assert.equal(res.status, 503);
});

test('template send: only an APPROVED template, the number comes from Chatwoot, a note and an audit row are written', async () => {
  const api = templateApi(AGENT);
  let res = fakeRes();
  await api.routes.handle(post('', { account_id: 1, conversation_id: 11, name: 'order_update', language: 'en', params: ['Rahim', '1001'], to: '8801000000000' }), res, urlOf('/panel/api/templates/send'));
  assert.equal(res.status, 200);
  assert.equal(api.sent.length, 1);
  assert.equal(api.sent[0].to, '8801712345678', 'a number sent by the browser is never read');
  assert.equal(api.sent[0].template.components[0].parameters[1].text, '1001');
  assert.match(api.notes[0][1], /order_update.*agent@example\.test/);
  assert.equal(api.audit.query({ kind: 'template_sent' }).length, 1);
  assert.doesNotMatch(JSON.stringify(api.audit.query({})), /8801712345678/, 'no phone number in the audit log');

  for (const [patch, status, code] of [
    [{ name: 'promo' }, 409, 'template_not_approved'],
    [{ name: 'bad' }, 409, 'template_not_approved'],
    [{ name: 'pic' }, 422, 'template_has_media_header'],
    [{ name: 'missing' }, 404, 'template_not_found'],
    [{ params: ['only one'] }, 422, 'wrong_parameter_count'],
    [{ name: 'Bad Name' }, 400, 'bad_request'],
    [{ conversation_id: 404 }, 404, 'conversation_not_found']
  ]) {
    res = fakeRes();
    await api.routes.handle(post('', { account_id: 1, conversation_id: 11, name: 'order_update', language: 'en', params: ['a', 'b'], ...patch }), res, urlOf('/panel/api/templates/send'));
    assert.equal(res.status, status, code);
    assert.equal(res.body.error, code);
  }
  assert.equal(api.sent.length, 1, 'nothing else was sent');
});

test('template send refuses a conversation that is not WhatsApp, the wrong inbox, a missing number, and too many sends', async () => {
  const body = { account_id: 1, conversation_id: 11, name: 'order_update', language: 'en', params: ['a', 'b'] };
  let res = fakeRes();
  await templateApi(AGENT, { channel: 'Channel::Email' }).routes.handle(post('', body), res, urlOf('/panel/api/templates/send'));
  assert.equal(res.body.error, 'not_whatsapp');
  res = fakeRes();
  await templateApi(AGENT, { phone: '' }).routes.handle(post('', body), res, urlOf('/panel/api/templates/send'));
  assert.equal(res.body.error, 'no_phone');
  res = fakeRes();
  await templateApi(AGENT, { configEnv: { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789', WHATSAPP_PHONE_NUMBER_ID: '555666777', WHATSAPP_INBOX_ID: '9' } }).routes.handle(post('', body), res, urlOf('/panel/api/templates/send'));
  assert.equal(res.body.error, 'wrong_inbox');
  res = fakeRes();
  await templateApi(AGENT, { configEnv: { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_BUSINESS_ACCOUNT_ID: '123456789' } }).routes.handle(post('', body), res, urlOf('/panel/api/templates/send'));
  assert.equal(res.body.error, 'templates_not_configured', 'no phone number id: cannot send');

  const limited = templateApi(AGENT, { limit: 5 });
  let last;
  for (let i = 0; i < 7; i += 1) {
    last = fakeRes();
    await limited.routes.handle(post('', body), last, urlOf('/panel/api/templates/send'));
  }
  assert.equal(last.status, 429);
});

test('quick replies and forms: only inside the 24 hour window, validated', async () => {
  const api = templateApi(AGENT);
  let res = fakeRes();
  await api.routes.handle(post('', { account_id: 1, conversation_id: 11, mode: 'buttons', text: 'Confirm?', buttons: ['Yes', 'No'] }), res, urlOf('/panel/api/templates/send-form'));
  assert.equal(res.status, 200);
  assert.equal(api.sent[0].interactive.type, 'button');

  res = fakeRes();
  await api.routes.handle(post('', { account_id: 1, conversation_id: 11, mode: 'flow', text: 'Order form', flow_id: '123456789', cta: 'Open' }), res, urlOf('/panel/api/templates/send-form'));
  assert.equal(res.status, 200);
  assert.equal(api.sent[1].interactive.action.parameters.flow_id, '123456789');

  for (const [body, code] of [
    [{ mode: 'buttons', text: 'x', buttons: [] }, 'bad_buttons'],
    [{ mode: 'flow', text: 'x', flow_id: 'abc', cta: 'Open' }, 'bad_flow'],
    [{ mode: 'flow', text: 'x', flow_id: '123456', cta: ' ' }, 'bad_flow'],
    [{ mode: 'other', text: 'x' }, 'bad_request'],
    [{ mode: 'buttons', text: '', buttons: ['a'] }, 'bad_request']
  ]) {
    res = fakeRes();
    await api.routes.handle(post('', { account_id: 1, conversation_id: 11, ...body }), res, urlOf('/panel/api/templates/send-form'));
    assert.equal(res.body.error, code);
  }

  const closed = templateApi(AGENT, { canReply: false });
  res = fakeRes();
  await closed.routes.handle(post('', { account_id: 1, conversation_id: 11, mode: 'buttons', text: 'Hi', buttons: ['a'] }), res, urlOf('/panel/api/templates/send-form'));
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'window_closed');
  assert.equal(closed.sent.length, 0);
});

// --- wiring, pages -------------------------------------------------------------------------------------

test('logic.js builds the timeline request; panel.js serves the four new pages', () => {
  assert.deepEqual(L.buildRequest('timelineGet', { accountId: 1, conversationId: 42 }), { method: 'GET', path: '/panel/api/timeline?account_id=1&conversation_id=42' });
  assert.throws(() => L.buildRequest('timelineGet', { accountId: 1 }));
  for (const page of ['orders', 'performance', 'duplicates', 'templates']) {
    const target = panel.resolveFile(`/panel/${page}`);
    assert.ok(target && target.full.endsWith(`${page}.html`), page);
    assert.ok(fs.existsSync(target.full), page);
  }
});

test('the new pages use no inline script, no inline style, no innerHTML, and load only files of this origin', () => {
  const dir = path.join(__dirname, '..', 'panel');
  for (const file of ['orders.html', 'orders.js', 'performance.html', 'performance.js', 'duplicates.html', 'duplicates.js', 'templates.html', 'templates.js', 'staff-ui.js']) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|document\.write|eval\(/, file);
    if (file.endsWith('.html')) {
      assert.doesNotMatch(text.replace(/<script src="[a-z-]+\.js"><\/script>/g, ''), /<script|onclick=|style=|https?:\/\//, file);
      for (const [, src] of text.matchAll(/<script src="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(dir, src)), `${file} loads ${src}`);
    }
  }
});

test('server.js hands the new routes their stores, and no route reads a phone number from the browser', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /ops: \{/);
  assert.match(server, /journey: require\('\.\/journey'\)\.getShared\(\)/);
  const templates = fs.readFileSync(path.join(__dirname, '..', 'panel-templates.js'), 'utf8');
  assert.doesNotMatch(templates, /input\.(to|phone|number)\b/);
  assert.match(templates, /toWaId\(conv\.phone\)/);
});

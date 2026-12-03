'use strict';

// Tests for bridge/panel/sidebar.js (the Lead Panel inside Chatwoot's right sidebar) and the new
// pure helpers in logic.js. A small fake page stands in for the dashboard; Chatwoot is replaced by
// a recording request function. Nothing is drawn in a browser and nothing leaves this machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const L = require('../panel/logic');
const SB = require('../panel/sidebar');

// --- a tiny fake page ------------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.vars = {};
    this.parentNode = null;
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.href = '';
    this.target = '';
    this.rel = '';
    this.type = '';
    this._text = '';
    this.style = { setProperty: (name, value) => { this.vars[name] = value; } };
  }

  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(_value) { throw new Error('innerHTML must never be used'); }
  get firstChild() { return this.children[0] || null; }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = ref ? this.children.indexOf(ref) : -1;
    child.parentNode = this;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; return child; }
  replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; for (const n of nodes) this.appendChild(n); this._text = ''; }
  async click() { for (const fn of this.listeners.click || []) await fn({}); }
  fire(type) { for (const fn of this.listeners[type] || []) fn({}); }

  tokens() { return String(this.className).split(/\s+/).filter(Boolean); }
  find(predicate, found = []) {
    if (predicate(this)) found.push(this);
    for (const child of this.children) child.find(predicate, found);
    return found;
  }
  text() { return [this._text, ...this.children.map((c) => c.text())].join(' '); }
}

const byClass = (root, name) => root.find((el) => el.tokens().includes(name));
const one = (root, name) => {
  const found = byClass(root, name);
  assert.ok(found.length >= 1, `no .${name}`);
  return found[0];
};
const buttonWithText = (root, text) => root.find((el) => el.tagName === 'BUTTON' && el._text === text)[0];
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeDocument() {
  const body = new FakeElement('body');
  return {
    body,
    createElement: (tag) => new FakeElement(tag),
    cookie: '',
    querySelector(selector) {
      if (!/^\.[\w-]+$/.test(selector)) throw new Error(`unsupported selector ${selector}`);
      return body.find((el) => el.tokens().includes(selector.slice(1)))[0] || null;
    }
  };
}

const CONVERSATION = {
  id: 42,
  account_id: 1,
  labels: ['order'],
  custom_attributes: { meta_lead_stage: 'Intake', fb_ad_id: 'ad-998877' },
  meta: {
    channel: 'Channel::Whatsapp',
    sender: {
      id: 7,
      name: 'Rahim Uddin',
      phone_number: '+8801712345678',
      email: 'rahim@example.test',
      additional_attributes: { city: 'Dhaka', country: 'Bangladesh' },
      custom_attributes: { lead_source: 'Meta Ad' }
    }
  }
};

// A recording stand-in for the request function: answers by operation, remembers every call.
function fakeRequest(overrides = {}) {
  const log = [];
  const answers = {
    conversationShow: () => JSON.parse(JSON.stringify(CONVERSATION)),
    accountLabels: () => ({ payload: [{ id: 1, title: 'order', color: '#1F93FF' }, { id: 2, title: 'vip', color: '#9333ea' }] }),
    conversationLabels: () => ({ payload: ['order'] }),
    setConversationLabels: (args) => ({ payload: args.labels }),
    callPermissionStatus: () => ({ enabled: false }),
    ...overrides
  };
  const request = async (operation, args) => {
    // every call must be one logic.js can build, exactly as panel.js would
    const built = L.buildRequest(operation, args);
    log.push({ operation, args, built });
    const answer = answers[operation];
    if (answer instanceof Error) throw answer;
    return answer ? answer(args, built) : {};
  };
  return { request, log, ops: (name) => log.filter((entry) => entry.operation === name) };
}

async function openSidebar({ requestOverrides, now } = {}) {
  const doc = fakeDocument();
  const rec = fakeRequest(requestOverrides);
  const sidebar = SB.createSidebar({ document: doc, request: rec.request, now: now || (() => new Date('2026-12-02T10:00:00Z')) });
  await sidebar.load({ accountId: 1, conversationId: 42 });
  await settle();
  return { sidebar, root: sidebar.element, rec, doc };
}

const openTab = async (root, label) => { await buttonWithText(root, label).click(); await settle(); };

// --- injection and fallback -------------------------------------------------------------------------------

function fakeWindow({ pathname, request, withSidebar = true }) {
  const doc = fakeDocument();
  const wrap = new FakeElement('div');
  // the real shape of Chatwoot v4.20.2's ContactPanel: div.w-full > header, contact card, div.list-group
  wrap.className = 'w-full';
  wrap.appendChild(Object.assign(new FakeElement('div'), { className: 'header' }));
  wrap.appendChild(Object.assign(new FakeElement('div'), { className: 'px-2 pb-8 list-group' }));
  if (withSidebar) doc.body.appendChild(wrap);

  const timers = [];
  const observers = [];
  class FakeObserver {
    constructor(fn) { this.fn = fn; this.disconnected = false; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  const win = {
    document: doc,
    location: { pathname },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: FakeObserver
  };
  return {
    win, doc, wrap, observers,
    runTimers: async () => { while (timers.length) timers.shift()(); await settle(); }
  };
}

test('injects the panel at the TOP of the right sidebar on a conversation page and loads that chat', async () => {
  const rec = fakeRequest();
  const page = fakeWindow({ pathname: '/app/accounts/1/conversations/42', request: rec.request });
  const handle = SB.boot(page.win, { request: rec.request, now: () => new Date('2026-12-02T10:00:00Z') });
  await page.runTimers();

  assert.ok(handle, 'booted');
  assert.equal(page.wrap.children[0], handle.sidebar.element, 'our panel is first');
  assert.equal(page.wrap.children.length, 3, 'Chatwoot\'s own content is still there');
  assert.equal(rec.ops('conversationShow').length, 1);
  assert.equal(rec.ops('conversationShow')[0].built.path, '/api/v1/accounts/1/conversations/42');
  assert.match(handle.sidebar.element.text(), /Rahim Uddin/);
});

test('fallback: no sidebar found means nothing is injected and nothing is requested', async () => {
  const rec = fakeRequest();
  const page = fakeWindow({ pathname: '/app/accounts/1/conversations/42', request: rec.request, withSidebar: false });
  const handle = SB.boot(page.win, { request: rec.request });
  await page.runTimers();

  assert.equal(page.doc.body.children.length, 0, 'the page is untouched');
  assert.equal(handle.sidebar.element.parentNode, null);
  assert.equal(rec.log.length, 0);
});

test('a page that is not a conversation gets nothing, and the panel leaves when you leave the chat', async () => {
  const rec = fakeRequest();
  const page = fakeWindow({ pathname: '/app/accounts/1/dashboard', request: rec.request });
  const handle = SB.boot(page.win, { request: rec.request });
  await page.runTimers();
  assert.equal(page.wrap.children.length, 2);
  assert.equal(rec.log.length, 0);

  page.win.location.pathname = '/app/accounts/1/conversations/42';
  await handle.check();
  await settle();
  assert.equal(page.wrap.children[0], handle.sidebar.element);

  page.win.location.pathname = '/app/accounts/1/contacts';
  handle.check();
  assert.equal(handle.sidebar.element.parentNode, null);
});

test('moving to another chat reloads once; a re-rendered sidebar gets the panel again without a second load', async () => {
  const rec = fakeRequest();
  const page = fakeWindow({ pathname: '/app/accounts/1/conversations/42', request: rec.request });
  const handle = SB.boot(page.win, { request: rec.request });
  await page.runTimers();
  handle.check();
  handle.check();
  await settle();
  assert.equal(rec.ops('conversationShow').length, 1, 'repeated looks do not reload');

  // Chatwoot throws the sidebar away and builds a new one
  page.doc.body.removeChild(page.wrap);
  const fresh = new FakeElement('div');
  fresh.className = 'w-full';
  fresh.appendChild(Object.assign(new FakeElement('div'), { className: 'list-group' }));
  page.doc.body.appendChild(fresh);
  handle.check();
  await settle();
  assert.equal(fresh.children[0], handle.sidebar.element);
  assert.equal(rec.ops('conversationShow').length, 1, 'same chat: no reload');

  page.win.location.pathname = '/app/accounts/1/inbox/3/conversations/43';
  handle.check();
  await settle();
  assert.equal(rec.ops('conversationShow').length, 2);
  assert.equal(rec.ops('conversationShow')[1].args.conversationId, 43);
});

// --- profile ------------------------------------------------------------------------------------------------

test('Profile tab shows name, phone, WhatsApp, email, address, lead source and ad id, with Call and Message links', async () => {
  const { root } = await openSidebar();
  const text = root.text();
  for (const expected of ['Rahim Uddin', '+8801712345678', 'rahim@example.test', 'Dhaka, Bangladesh', 'Meta Ad', 'ad-998877']) {
    assert.ok(text.includes(expected), `missing ${expected}`);
  }
  const call = one(root, 'ariful-sb-call');
  assert.equal(call.href, 'tel:+8801712345678');
  assert.equal(call._text, 'Call');
  const message = one(root, 'ariful-sb-message');
  assert.equal(message.href, 'https://wa.me/8801712345678');
  assert.equal(message.rel, 'noopener noreferrer');
});

test('the mini menu has Profile, Stage, Order, Follow-up and Journey', async () => {
  const { root } = await openSidebar();
  assert.deepEqual(byClass(root, 'ariful-sb-tab').map((tab) => tab._text), ['Profile', 'Stage', 'Order', 'Follow-up', 'Journey']);
});

test('WhatsApp Call button appears only when the call widget exists and permission is granted', async () => {
  const doc = fakeDocument();
  const rec = fakeRequest({ callPermissionStatus: () => ({ enabled: true, permission: { status: 'temporary' }, canRequest: false }) });
  const started = [];
  const controller = {
    getState: () => ({ conversationId: null }),
    isBusy: () => false,
    start: (args) => started.push(args)
  };
  const sidebar = SB.createSidebar({ document: doc, request: rec.request, getCallWidget: () => ({ controller }) });
  await sidebar.load({ accountId: 1, conversationId: 42 });
  await settle();
  await one(sidebar.element, 'ariful-sb-wacall').click();
  assert.deepEqual(started, [{ accountId: 1, conversationId: 42 }]);

  // calling off (no widget): no call permission is even asked
  const off = await openSidebar();
  assert.equal(byClass(off.root, 'ariful-sb-wacall').length, 0);
  assert.equal(off.rec.ops('callPermissionStatus').length, 0);
});

// --- stage -----------------------------------------------------------------------------------------------------

test('Stage tab: big chips with the simple names, internal values unchanged', async () => {
  const { root } = await openSidebar();
  await openTab(root, 'Stage');
  assert.deepEqual(
    byClass(root, 'ariful-sb-stage').map((chip) => chip._text.replace('✓ ', '')),
    ['New Lead', 'Interested', 'Not Interested', 'Order Confirmed', 'Lost']
  );
  assert.deepEqual(L.STAGES.map((s) => s.key), ['Intake', 'Qualified', 'Not qualified', 'Converted', 'Lost']);
  // the current stage is marked
  assert.equal(buttonWithText(root, '✓ New Lead').attributes['aria-pressed'], 'true');
});

test('one tap on a stage chip saves the internal value with merge', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  await buttonWithText(root, 'Interested').click();
  await settle();

  const writes = rec.ops('setConversationAttributes');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].built, {
    method: 'POST',
    path: '/api/v1/accounts/1/conversations/42/custom_attributes',
    body: { custom_attributes: { meta_lead_stage: 'Qualified' }, merge: true }
  });
  assert.match(root.text(), /Stage saved: Interested/);
  assert.ok(buttonWithText(root, '✓ Interested'), 'the chip is now selected');
});

test('Order Confirmed with no order value opens the amount box first and writes nothing yet', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  await buttonWithText(root, 'Order Confirmed').click();
  await settle();

  assert.equal(rec.ops('setConversationAttributes').length, 0);
  assert.equal(rec.ops('setContactAttributes').length, 0);
  one(root, 'ariful-sb-amount-input');
  one(root, 'ariful-sb-amount-save');

  // a bad amount is refused in plain words, still nothing written
  one(root, 'ariful-sb-amount-input').value = 'abc';
  await one(root, 'ariful-sb-amount-save').click();
  await settle();
  assert.match(root.text(), /Type the amount as a number/);
  assert.equal(rec.ops('setConversationAttributes').length, 0);
});

test('amount box: the value is saved FIRST, then the stage (Converted)', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  await buttonWithText(root, 'Order Confirmed').click();
  await settle();
  one(root, 'ariful-sb-amount-input').value = '2,500';
  await one(root, 'ariful-sb-amount-save').click();
  await settle();

  const order = rec.log.filter((e) => e.operation === 'setContactAttributes' || e.operation === 'setConversationAttributes');
  assert.deepEqual(order.map((e) => e.operation), ['setContactAttributes', 'setConversationAttributes']);
  assert.deepEqual(order[0].built, { method: 'PATCH', path: '/api/v1/accounts/1/contacts/7', body: { custom_attributes: { order_value_bdt: 2500 } } });
  assert.deepEqual(order[1].built.body, { custom_attributes: { meta_lead_stage: 'Converted' }, merge: true });
  assert.match(root.text(), /Amount and stage saved: Order Confirmed/);
  assert.equal(byClass(root, 'ariful-sb-amount-input').length, 0, 'the box is closed');
});

test('amount box can be cancelled, and with a saved value Order Confirmed saves at once', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  await buttonWithText(root, 'Order Confirmed').click();
  await settle();
  await one(root, 'ariful-sb-amount-cancel').click();
  assert.equal(byClass(root, 'ariful-sb-amount-input').length, 0);
  assert.equal(rec.log.filter((e) => /^set(Conversation|Contact)/.test(e.operation)).length, 0);

  const withValue = JSON.parse(JSON.stringify(CONVERSATION));
  withValue.meta.sender.custom_attributes.order_value_bdt = 1800;
  const second = await openSidebar({ requestOverrides: { conversationShow: () => withValue } });
  await openTab(second.root, 'Stage');
  await buttonWithText(second.root, 'Order Confirmed').click();
  await settle();
  assert.equal(second.rec.ops('setContactAttributes').length, 0);
  assert.equal(second.rec.ops('setConversationAttributes')[0].built.body.custom_attributes.meta_lead_stage, 'Converted');
});

test('a failed save shows a plain message and unlocks the buttons', async () => {
  const failing = Object.assign(new Error('http 401'), { status: 401 });
  const { root } = await openSidebar({ requestOverrides: { setConversationAttributes: failing } });
  await openTab(root, 'Stage');
  await buttonWithText(root, 'Lost').click();
  await settle();
  assert.match(root.text(), /logged out/);
  assert.equal(buttonWithText(root, 'Lost').disabled, false);
});

// --- labels ----------------------------------------------------------------------------------------------------

test('label chips use Chatwoot colours; tapping one writes the whole list back', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  const vip = buttonWithText(root, 'vip');
  assert.equal(vip.vars['--c'], '#9333ea');
  await vip.click();
  await settle();
  const saved = rec.ops('setConversationLabels');
  assert.deepEqual(saved[0].built.body, { labels: ['order', 'vip'] });
  assert.ok(buttonWithText(root, '✓ vip'));
});

test('+ New label: name + colour create the label in Chatwoot, then it shows as a chip', async () => {
  const { root, rec } = await openSidebar({
    requestOverrides: { createLabel: (args, built) => ({ id: 9, title: built.body.title, color: built.body.color }) }
  });
  await openTab(root, 'Stage');
  await buttonWithText(root, '+ New label').click();
  one(root, 'ariful-sb-newlabel-name').value = 'Hot Lead';
  one(root, 'ariful-sb-newlabel-name').fire('input');
  // pick the third colour
  byClass(root, 'ariful-sb-color')[2].click();
  await settle();
  assert.equal(one(root, 'ariful-sb-newlabel-name').value, 'Hot Lead', 'the typed name survives a colour tap');
  await one(root, 'ariful-sb-newlabel-save').click();
  await settle();

  const created = rec.ops('createLabel');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].built, {
    method: 'POST',
    path: '/api/v1/accounts/1/labels',
    body: { title: 'hot-lead', description: '', color: L.LABEL_COLORS[2], show_on_sidebar: true }
  });
  assert.ok(buttonWithText(root, 'hot-lead'), 'the new label is a chip');
  assert.match(root.text(), /Label created/);
  assert.equal(byClass(root, 'ariful-sb-newlabel-name').length, 0, 'the box is closed');
});

test('+ New label refuses an empty or existing name without sending anything', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Stage');
  await buttonWithText(root, '+ New label').click();
  await one(root, 'ariful-sb-newlabel-save').click();
  assert.match(root.text(), /Type a label name/);

  one(root, 'ariful-sb-newlabel-name').value = 'VIP';
  await one(root, 'ariful-sb-newlabel-save').click();
  assert.match(root.text(), /already exists/);
  assert.equal(rec.ops('createLabel').length, 0);
});

// --- order value -----------------------------------------------------------------------------------------------

test('Order tab saves the order value on the contact and refuses a bad number', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Order');
  one(root, 'ariful-sb-order-input').value = 'x';
  await one(root, 'ariful-sb-order-save').click();
  assert.match(root.text(), /Type the value as a number/);
  assert.equal(rec.ops('setContactAttributes').length, 0);

  one(root, 'ariful-sb-order-input').value = '1500';
  await one(root, 'ariful-sb-order-save').click();
  await settle();
  assert.deepEqual(rec.ops('setContactAttributes')[0].built.body, { custom_attributes: { order_value_bdt: 1500 } });
  assert.match(root.text(), /Order value saved/);
});

// --- follow-up --------------------------------------------------------------------------------------------------

test('follow-up quick buttons Today / Tomorrow / 3 days save the Dhaka date with the note', async () => {
  const expected = { Today: '2026-12-02', Tomorrow: '2026-12-03', '3 days': '2026-12-05' };
  for (const [label, date] of Object.entries(expected)) {
    const { root, rec } = await openSidebar();
    await openTab(root, 'Follow-up');
    one(root, 'ariful-sb-follow-note').value = 'call back about price';
    await buttonWithText(root, label).click();
    await settle();

    const writes = rec.ops('setConversationAttributes');
    assert.equal(writes.length, 1, label);
    assert.deepEqual(writes[0].built.body, { custom_attributes: { follow_up_date: date, follow_up_note: 'call back about price' }, merge: true }, label);
    assert.match(root.text(), /Follow-up saved/);
  }
});

test('follow-up: manual date + note, a note without a date is refused, and Clear removes both', async () => {
  const { root, rec } = await openSidebar();
  await openTab(root, 'Follow-up');

  one(root, 'ariful-sb-follow-note').value = 'only a note';
  await one(root, 'ariful-sb-follow-save').click();
  assert.match(root.text(), /Pick a date for the note/);
  assert.equal(rec.ops('setConversationAttributes').length, 0);

  one(root, 'ariful-sb-follow-date').value = '2026-12-10';
  await one(root, 'ariful-sb-follow-save').click();
  await settle();
  assert.deepEqual(rec.ops('setConversationAttributes')[0].built.body.custom_attributes, { follow_up_date: '2026-12-10', follow_up_note: 'only a note' });

  await one(root, 'ariful-sb-follow-clear').click();
  await settle();
  const removed = rec.ops('removeConversationAttributes')[0];
  assert.deepEqual(removed.built.body, { custom_attributes: ['follow_up_date', 'follow_up_note'] });
  assert.match(root.text(), /Follow-up cleared/);
});

// --- the new pure helpers in logic.js ---------------------------------------------------------------------------

test('logic: label titles are normalized the way Chatwoot wants them', () => {
  assert.equal(L.normalizeLabelTitle('Hot Lead'), 'hot-lead');
  assert.equal(L.normalizeLabelTitle('  VIP!! '), 'vip');
  assert.equal(L.normalizeLabelTitle('a_b-c'), 'a_b-c');
  assert.equal(L.normalizeLabelTitle('গরম লড'), 'গরম-লড'); // Chatwoot's own rule drops vowel signs, so the test uses base letters
  assert.equal(L.normalizeLabelTitle('a'), null, 'Chatwoot needs 2 or more characters');
  assert.equal(L.normalizeLabelTitle('!!!'), null);
  assert.equal(L.normalizeLabelTitle(''), null);
  assert.equal(L.normalizeLabelTitle('x'.repeat(100)).length, 40);
});

test('logic: planNewLabel and the createLabel request', () => {
  assert.deepEqual(L.planNewLabel({ title: 'New', color: '#112233', existing: [] }), { ok: true, title: 'new', color: '#112233' });
  assert.equal(L.planNewLabel({ title: '', color: '#112233', existing: [] }).reason, 'empty');
  assert.equal(L.planNewLabel({ title: 'Order', color: '#112233', existing: [{ title: 'order' }] }).reason, 'exists');
  assert.equal(L.planNewLabel({ title: 'ok', color: 'red', existing: [] }).reason, 'invalid_color');
  assert.throws(() => L.buildRequest('createLabel', { accountId: 1, title: '??', color: '#112233' }), /invalid label title/);
  assert.equal(L.buildRequest('createLabel', { accountId: 1, title: 'ok', color: 'bad' }).body.color, '#1f93ff');
});

test('logic: stage names, quick dates, chat id from the address, profile', () => {
  assert.equal(L.stageName('Intake'), 'New Lead');
  assert.equal(L.stageName('Not qualified'), 'Not Interested');
  assert.equal(L.stageName('Converted'), 'Order Confirmed');
  assert.equal(L.stageName('Custom'), 'Custom');

  const now = new Date('2026-12-31T20:00:00Z'); // 2027-01-01 02:00 in Dhaka
  assert.equal(L.quickFollowUpDate('today', now), '2027-01-01');
  assert.equal(L.quickFollowUpDate('tomorrow', now), '2027-01-02');
  assert.equal(L.quickFollowUpDate('in3days', now), '2027-01-04');
  assert.equal(L.quickFollowUpDate('later', now), null);
  assert.equal(L.addDaysIso('2028-02-28', 1), '2028-02-29');
  assert.equal(L.addDaysIso('nope', 1), null);

  assert.equal(L.conversationIdFromPath('/app/accounts/1/conversations/42'), 42);
  assert.equal(L.conversationIdFromPath('/app/accounts/1/inbox/3/conversations/7/'), 7);
  assert.equal(L.conversationIdFromPath('/app/accounts/1/contacts/7'), null);
  assert.equal(L.conversationIdFromPath('/app/accounts/1/conversations/0'), null);

  const profile = L.profileInfo(CONVERSATION);
  assert.deepEqual(JSON.parse(JSON.stringify(profile)), {
    name: 'Rahim Uddin', phone: '+8801712345678', whatsapp: '+8801712345678', email: 'rahim@example.test',
    address: 'Dhaka, Bangladesh', leadSource: 'Meta Ad', adId: 'ad-998877'
  });
  assert.equal(L.profileInfo({}).name, '');
});

// --- the first-response SLA badge (docs/sla.md) ------------------------------------------------------------

test('SLA badge: hidden without a target, counts down with one, turns "Breached" and shows "Replied in" after a reply', async () => {
  const created = Date.parse('2026-12-02T09:50:00Z') / 1000;
  const conversationWith = (extra) => () => ({ ...JSON.parse(JSON.stringify(CONVERSATION)), inbox_id: 7, created_at: created, ...extra });
  const badge = (root) => root.find((el) => el.tokens().includes('ariful-sb-sla'))[0];

  // no target for the inbox: nothing shown
  let opened = await openSidebar({ requestOverrides: { conversationShow: conversationWith({}), slaGet: () => ({ targets: {} }) } });
  assert.equal(badge(opened.root).hidden, true);

  // 15 minute target, 10 minutes gone: 5 left
  opened = await openSidebar({ requestOverrides: { conversationShow: conversationWith({}), slaGet: () => ({ targets: { 7: 15 } }) } });
  assert.equal(badge(opened.root).hidden, false);
  assert.equal(badge(opened.root).textContent, 'SLA 5m left');
  assert.ok(badge(opened.root).tokens().includes('running'));
  assert.equal(opened.rec.ops('slaGet')[0].built.path, '/panel/api/sla?account_id=1');

  // 5 minute target: breached by 5 minutes
  opened = await openSidebar({ requestOverrides: { conversationShow: conversationWith({}), slaGet: () => ({ targets: { 7: 5 } }) } });
  assert.equal(badge(opened.root).textContent, 'Breached 5m');
  assert.ok(badge(opened.root).tokens().includes('breached'));

  // replied after 3 minutes
  opened = await openSidebar({ requestOverrides: { conversationShow: conversationWith({ first_reply_created_at: created + 180 }), slaGet: () => ({ targets: { 7: 15 } }) } });
  assert.equal(badge(opened.root).textContent, 'Replied in 3m');

  // the bridge says nothing useful: no badge, no error
  opened = await openSidebar({ requestOverrides: { conversationShow: conversationWith({}), slaGet: new Error('down') } });
  assert.equal(badge(opened.root).hidden, true);
});

// --- customer journey tab ----------------------------------------------------------------------------------

test('the Journey tab draws the timeline from the bridge and links to Orders and Templates', async () => {
  const events = [
    { at: '2026-12-02T09:00:00.000Z', kind: 'ad', title: 'Came from an ad', detail: 'ad id: ad-998877' },
    { at: '2026-12-02T09:01:00.000Z', kind: 'stage', title: 'Stage: Converted', detail: 'Meta event Purchase: sent' }
  ];
  const { root, rec } = await openSidebar({ requestOverrides: { timelineGet: () => ({ events }) } });
  assert.equal(rec.ops('timelineGet').length, 0, 'nothing is asked until the tab is opened');
  await openTab(root, 'Journey');
  assert.equal(rec.ops('timelineGet')[0].built.path, '/panel/api/timeline?account_id=1&conversation_id=42');
  const text = root.text();
  assert.match(text, /Came from an ad/);
  assert.match(text, /Meta event Purchase: sent/);
  const links = byClass(root, 'ariful-sb-link');
  assert.deepEqual(links.map((l) => l.href), ['/panel/orders?account_id=1', '/panel/templates?account_id=1&conversation_id=42']);
  assert.ok(links.every((l) => l.rel === 'noopener noreferrer'));
});

test('the Journey tab says so when the timeline cannot be loaded or is empty', async () => {
  let opened = await openSidebar({ requestOverrides: { timelineGet: new Error('down') } });
  await openTab(opened.root, 'Journey');
  assert.match(opened.root.text(), /could not be loaded/);
  opened = await openSidebar({ requestOverrides: { timelineGet: () => ({ events: [] }) } });
  await openTab(opened.root, 'Journey');
  assert.match(opened.root.text(), /Nothing recorded/);
});

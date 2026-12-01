'use strict';

// Runs the REAL panel.js and logic.js inside a small fake page (node:vm), so the
// glue is exercised without a browser: the handshake, which messages are
// trusted, what each click writes and in which order, and what is shown when
// something goes wrong. Chatwoot is replaced by a recording fetch; nothing
// reaches a network.
//
// The fake page throws if innerHTML is ever set, so building HTML from data
// would fail these tests.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PANEL_DIR = path.join(__dirname, '..', 'panel');
const HTML = fs.readFileSync(path.join(PANEL_DIR, 'index.html'), 'utf8');
const LOGIC_SOURCE = fs.readFileSync(path.join(PANEL_DIR, 'logic.js'), 'utf8');
const PANEL_SOURCE = fs.readFileSync(path.join(PANEL_DIR, 'panel.js'), 'utf8');

const ORIGIN = 'https://crm.example.test';

const SESSION = {
  'access-token': 'tok-123',
  'token-type': 'Bearer',
  client: 'client-1',
  expiry: '1790000000',
  uid: 'agent@example.com'
};
const COOKIE = `theme=dark; cw_d_session_info=${encodeURIComponent(JSON.stringify(SESSION))}`;

// --- a tiny fake page ----------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.vars = {};
    this.classes = new Set();
    this.hidden = false;
    this.disabled = false;
    this.focused = false;
    this.value = '';
    this.className = '';
    this.href = '';
    this.target = '';
    this.rel = '';
    this.type = '';
    this._text = '';
    this.style = { setProperty: (name, value) => { this.vars[name] = value; } };
    this.classList = {
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name);
        else this.classes.delete(name);
        return on;
      },
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
      contains: (name) => this.classes.has(name)
    };
  }

  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get innerHTML() { throw new Error('innerHTML must not be used'); }
  set innerHTML(_value) { throw new Error('innerHTML must not be used'); }

  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...nodes) { this.children = [...nodes]; this._text = ''; }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
  focus() { this.focused = true; }
  emit(type, event = {}) { for (const handler of this.listeners[type] || []) handler(event); }
  click() { this.emit('click'); }
}

function bootPanel({ cookie = COOKIE, standalone = false } = {}) {
  // Every element with an id in the real index.html exists in the fake page.
  const all = [];
  const byId = new Map();
  for (const match of HTML.matchAll(/<(\w+)([^>]*)>/g)) {
    const idMatch = /\sid="([\w-]+)"/.exec(match[2]);
    if (!idMatch) continue;
    const element = new FakeElement(match[1]);
    element.id = idMatch[1];
    element.hidden = /\shidden(\s|$)/.test(match[2]);
    byId.set(idMatch[1], element);
    all.push(element);
  }

  const posted = [];
  const parentWindow = {
    postMessage: (data, targetOrigin) => posted.push({ data, targetOrigin }),
    location: { pathname: '/app/accounts/1/conversations/42' }
  };

  const fetchLog = [];
  const harness = {
    ids: (id) => byId.get(id),
    posted,
    fetchLog,
    parentWindow,
    serverLabels: ['order'],
    handler: null,
    windowListeners: {}
  };

  // What Chatwoot answers, unless a test replaces it.
  harness.handler = (call) => {
    const { method, url, body } = call;
    if (method === 'GET' && url.endsWith('/labels') && !url.includes('/conversations/')) {
      return { status: 200, body: JSON.stringify({ payload: [
        { id: 1, title: 'order', color: '#1F93FF' },
        { id: 2, title: 'vip', color: '#9333ea' }
      ] }) };
    }
    if (url.includes('/conversations/') && url.endsWith('/labels')) {
      if (method === 'POST') harness.serverLabels = body.labels;
      return { status: 200, body: JSON.stringify({ payload: harness.serverLabels }) };
    }
    return { status: 200, body: '{}' };
  };

  const fetchMock = async (url, options) => {
    const call = {
      url,
      method: options.method,
      headers: { ...options.headers },
      body: options.body === undefined ? null : JSON.parse(options.body),
      credentials: options.credentials
    };
    fetchLog.push(call);
    const result = harness.handler(call);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => result.body };
  };

  const documentStub = {
    cookie,
    documentElement: { dataset: {} },
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => { const element = new FakeElement(tag); all.push(element); return element; },
    querySelectorAll: (selector) => (selector === 'button' ? all.filter((e) => e.tagName === 'BUTTON') : [])
  };

  const sandbox = {
    document: documentStub,
    fetch: fetchMock,
    setInterval: () => 1,
    clearInterval: () => {},
    location: { origin: ORIGIN },
    addEventListener: (type, handler) => { (harness.windowListeners[type] = harness.windowListeners[type] || []).push(handler); }
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.parent = standalone ? sandbox : parentWindow;
  vm.createContext(sandbox);
  vm.runInContext(LOGIC_SOURCE, sandbox, { filename: 'logic.js' });
  vm.runInContext(PANEL_SOURCE, sandbox, { filename: 'panel.js' });

  harness.document = documentStub;
  harness.deliver = (data, from = {}) => {
    const event = {
      origin: 'origin' in from ? from.origin : ORIGIN,
      source: 'source' in from ? from.source : parentWindow,
      data
    };
    for (const handler of harness.windowListeners.message || []) handler(event);
  };
  harness.deliverContext = (data, from) => harness.deliver(JSON.stringify({ event: 'appContext', data }), from);

  harness.stageButtons = () => harness.ids('stages').children;
  harness.chips = () => harness.ids('labels').children;
  harness.status = () => harness.ids('status');
  harness.writes = (fromIndex = 0) => fetchLog.slice(fromIndex).filter((call) => call.method !== 'GET');
  return harness;
}

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// A real-shaped appContext. `edit` can change the data before it is sent.
function contextData(edit) {
  const data = {
    conversation: {
      id: 42,
      account_id: 1,
      inbox_id: 3,
      channel: 'Channel::Whatsapp',
      additional_attributes: {},
      labels: ['order'],
      custom_attributes: { meta_lead_stage: 'Qualified', follow_up_date: '', follow_up_note: '' },
      meta: {
        sender: {
          id: 501,
          name: 'Rahim',
          phone_number: '+8801712345678',
          custom_attributes: { order_value_bdt: 1500 }
        }
      }
    },
    contact: {},
    currentAgent: { id: 7, name: 'Agent A', email: 'agent@example.com' },
    customAttributes: [],
    theme: 'light'
  };
  if (edit) edit(data);
  return data;
}

async function readyPanel(options, edit) {
  const panel = bootPanel(options);
  panel.deliverContext(contextData(edit));
  await settle();
  return panel;
}

const noOrderValue = (data) => {
  delete data.conversation.meta.sender.custom_attributes.order_value_bdt;
  data.conversation.custom_attributes = {};
};

const stageIndex = { Intake: 0, Qualified: 1, 'Not qualified': 2, Converted: 3, Lost: 4 };

// --- 1. the handshake and who is trusted -------------------------------------------

test('it asks the dashboard for the context with the exact origin, never "*"', () => {
  const panel = bootPanel();
  assert.equal(panel.posted.length, 1);
  assert.equal(panel.posted[0].data, 'chatwoot-dashboard-app:fetch-info');
  assert.equal(panel.posted[0].targetOrigin, ORIGIN);
  assert.equal(panel.ids('notice').hidden, false);
  assert.equal(panel.ids('main').hidden, true);
});

test('a message from another origin or another window is ignored', () => {
  const panel = bootPanel();
  const valid = contextData();

  panel.deliverContext(valid, { origin: 'https://evil.example.test' });
  panel.deliverContext(valid, { source: {} });
  panel.deliverContext(valid, { source: null });
  panel.deliverContext(valid, { origin: 'null' });
  assert.equal(panel.ids('main').hidden, true, 'the panel must still be waiting');
  assert.equal(panel.stageButtons().length, 0);

  panel.deliverContext(valid);
  assert.equal(panel.ids('main').hidden, false);
  assert.equal(panel.stageButtons().length, 5);
});

test('a trusted sender with junk data changes nothing', () => {
  const panel = bootPanel();
  panel.deliver('not json');
  panel.deliver(JSON.stringify({ event: 'other' }));
  panel.deliver(JSON.stringify({ event: 'appContext', data: { conversation: { id: '1/../../x', account_id: 1 } } }));
  panel.deliver({ event: 'appContext' });
  assert.equal(panel.ids('main').hidden, true);
});

test('opened on its own it says so and asks nobody for data', () => {
  const panel = bootPanel({ standalone: true });
  assert.equal(panel.posted.length, 0);
  assert.equal(panel.windowListeners.message, undefined);
  assert.match(panel.ids('notice').textContent, /সরাসরি/);
  assert.equal(panel.ids('main').hidden, true);
});

// --- 2. what is shown ----------------------------------------------------------------

test('five coloured stage buttons, the current one marked, with what it means for Meta', async () => {
  const panel = await readyPanel();
  const buttons = panel.stageButtons();

  assert.deepEqual(buttons.map((b) => b.textContent), ['Intake', '✓ Qualified', 'Not qualified', 'Converted', 'Lost']);
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false', 'false', 'false']);
  assert.deepEqual(buttons.map((b) => b.vars['--c']), ['#2457c5', '#0b7a6b', '#9a5b00', '#1a7f43', '#c0262d']);
  assert.match(panel.ids('stage-hint').textContent, /QualifiedLead/);
  assert.equal(panel.ids('contact-name').textContent, 'Rahim');
  assert.equal(panel.ids('order').value, '1500');
});

test('in a website inbox the panel says nothing goes to Meta', async () => {
  const panel = await readyPanel({}, (d) => { d.conversation.channel = 'Channel::WebWidget'; });
  assert.match(panel.ids('stage-hint').textContent, /Meta-তে কিছু যাবে না/);
});

test('the dark theme is passed on to the page', async () => {
  const panel = await readyPanel({}, (d) => { d.theme = 'dark'; });
  assert.equal(panel.document.documentElement.dataset.theme, 'dark');
});

test('a context with no Meta stage yet shows no button as chosen', async () => {
  const panel = await readyPanel({}, (d) => { d.conversation.custom_attributes = {}; });
  assert.deepEqual(panel.stageButtons().map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'false', 'false', 'false']);
  assert.match(panel.ids('stage-hint').textContent, /এখনো/);
});

// --- 3. saving the stage --------------------------------------------------------------------

test('a stage click is written with the agent\'s own session, on this origin, with merge', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  panel.stageButtons()[stageIndex.Intake].click();
  await settle();

  const writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'POST');
  assert.equal(writes[0].url, '/api/v1/accounts/1/conversations/42/custom_attributes');
  assert.deepEqual(writes[0].body, { custom_attributes: { meta_lead_stage: 'Intake' }, merge: true });
  assert.deepEqual(writes[0].headers, {
    'access-token': 'tok-123',
    client: 'client-1',
    uid: 'agent@example.com',
    'token-type': 'Bearer',
    expiry: '1790000000',
    'content-type': 'application/json',
    accept: 'application/json'
  });
  assert.equal(writes[0].credentials, 'same-origin');

  assert.equal(panel.stageButtons()[0].textContent, '✓ Intake');
  assert.equal(panel.status().className, 'status ok');
  assert.match(panel.status().textContent, /Intake/);
  assert.match(panel.ids('stage-hint').textContent, /LeadSubmitted/);
});

test('clicking the stage that is already chosen writes nothing', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;
  panel.stageButtons()[stageIndex.Qualified].click();
  await settle();
  assert.equal(panel.fetchLog.length, before);
});

test('every request goes to a relative /api/ path', async () => {
  const panel = await readyPanel();
  panel.stageButtons()[stageIndex.Lost].click();
  await settle();
  assert.ok(panel.fetchLog.length >= 3);
  for (const call of panel.fetchLog) assert.match(call.url, /^\/api\/v1\/accounts\/1\//);
});

// --- 4. Converted and the order value ----------------------------------------------------------

test('Converted with no order value warns first and writes nothing', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const before = panel.fetchLog.length;

  panel.stageButtons()[stageIndex.Converted].click();
  await settle();

  assert.equal(panel.fetchLog.length, before, 'nothing may be written yet');
  assert.equal(panel.ids('confirm').hidden, false);
  assert.match(panel.ids('confirm-text').textContent, /Purchase/);
  assert.equal(panel.stageButtons()[stageIndex.Converted].textContent, 'Converted');
});

test('"enter the value first" goes back to the field; "Converted anyway" writes the stage', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const before = panel.fetchLog.length;

  panel.stageButtons()[stageIndex.Converted].click();
  panel.ids('confirm-fix').click();
  await settle();
  assert.equal(panel.ids('confirm').hidden, true);
  assert.equal(panel.ids('order').focused, true);
  assert.equal(panel.fetchLog.length, before);

  panel.stageButtons()[stageIndex.Converted].click();
  panel.ids('confirm-go').click();
  await settle();

  const writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { custom_attributes: { meta_lead_stage: 'Converted' }, merge: true });
  assert.equal(panel.ids('confirm').hidden, true);
  assert.equal(panel.stageButtons()[stageIndex.Converted].textContent, '✓ Converted');
});

test('a typed order value is saved BEFORE the Converted stage', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const before = panel.fetchLog.length;

  const order = panel.ids('order');
  order.value = '2,500';
  order.emit('input');
  panel.stageButtons()[stageIndex.Converted].click();
  await settle();

  const writes = panel.writes(before);
  assert.deepEqual(writes.map((w) => `${w.method} ${w.url}`), [
    'PATCH /api/v1/accounts/1/contacts/501',
    'POST /api/v1/accounts/1/conversations/42/custom_attributes'
  ]);
  assert.deepEqual(writes[0].body, { custom_attributes: { order_value_bdt: 2500 } });
  assert.deepEqual(writes[1].body, { custom_attributes: { meta_lead_stage: 'Converted' }, merge: true });
  assert.equal(panel.ids('confirm').hidden, true);
  assert.equal(panel.status().className, 'status ok');
});

test('if saving the value fails, the stage is NOT written', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const before = panel.fetchLog.length;

  const order = panel.ids('order');
  order.value = '2500';
  order.emit('input');
  // contact PATCH fails; everything else would succeed
  panel.handler = (call) => (call.method === 'PATCH' ? { status: 500, body: '' } : { status: 200, body: '{}' });
  panel.stageButtons()[stageIndex.Converted].click();
  await settle();

  const writes = panel.writes(before);
  assert.deepEqual(writes.map((w) => w.method), ['PATCH']);
  assert.equal(panel.status().className, 'status error');
  assert.equal(panel.stageButtons()[stageIndex.Converted].textContent, 'Converted');
});

test('with the value already saved, Converted is a single stage write', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;
  panel.stageButtons()[stageIndex.Converted].click();
  await settle();

  const writes = panel.writes(before);
  assert.deepEqual(writes.map((w) => `${w.method} ${w.url}`), ['POST /api/v1/accounts/1/conversations/42/custom_attributes']);
  assert.equal(panel.ids('confirm').hidden, true);
});

test('an unusable typed value blocks Converted and points at the field', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;
  const order = panel.ids('order');
  order.value = 'abc';
  order.emit('input');

  panel.stageButtons()[stageIndex.Converted].click();
  await settle();

  assert.equal(panel.fetchLog.length, before);
  assert.equal(panel.status().className, 'status error');
  assert.match(panel.status().textContent, /ঠিক নয়/);
  assert.equal(order.focused, true);
});

test('the save button writes the order value to the contact; Enter does the same', async () => {
  const panel = await readyPanel();
  const order = panel.ids('order');

  let before = panel.fetchLog.length;
  order.value = '১,৮০০';
  order.emit('input');
  panel.ids('order-save').click();
  await settle();
  let writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'PATCH');
  assert.deepEqual(writes[0].body, { custom_attributes: { order_value_bdt: 1800 } });
  assert.equal(panel.status().className, 'status ok');

  before = panel.fetchLog.length;
  order.value = '2000';
  order.emit('input');
  order.emit('keydown', { key: 'Enter' });
  await settle();
  writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body, { custom_attributes: { order_value_bdt: 2000 } });
});

test('saving an unchanged or invalid order value writes nothing', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  panel.ids('order-save').click(); // still 1500
  await settle();
  const order = panel.ids('order');
  order.value = '-5';
  order.emit('input');
  panel.ids('order-save').click();
  await settle();

  assert.equal(panel.fetchLog.length, before);
  assert.equal(panel.status().className, 'status error');
});

test('a value saved while the stage was already Converted tells the agent how to send Purchase', async () => {
  const panel = await readyPanel({}, (d) => {
    noOrderValue(d);
    d.conversation.custom_attributes = { meta_lead_stage: 'Converted' };
  });
  const order = panel.ids('order');
  order.value = '3000';
  order.emit('input');
  panel.ids('order-save').click();
  await settle();
  assert.match(panel.status().textContent, /আবার Converted/);
});

test('with no contact the order value cannot be saved', async () => {
  const panel = await readyPanel({}, (d) => { d.conversation.meta.sender.id = undefined; });
  assert.equal(panel.ids('order').disabled, true);
  assert.equal(panel.ids('order-save').disabled, true);
});

// --- 5. labels ------------------------------------------------------------------------------------

test('labels show Chatwoot\'s own colours and which are on', async () => {
  const panel = await readyPanel();
  const chips = panel.chips();
  assert.deepEqual(chips.map((c) => c.textContent), ['✓ order', 'vip']);
  assert.deepEqual(chips.map((c) => c.vars['--c']), ['#1f93ff', '#9333ea']);
  assert.deepEqual(chips.map((c) => c.getAttribute('aria-pressed')), ['true', 'false']);
});

test('a label click reads the list now, changes one label and writes the whole list', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  panel.chips()[1].click(); // vip on
  await settle();

  const calls = panel.fetchLog.slice(before);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'GET /api/v1/accounts/1/conversations/42/labels',
    'POST /api/v1/accounts/1/conversations/42/labels'
  ]);
  assert.deepEqual(calls[1].body, { labels: ['order', 'vip'] });
  assert.deepEqual(panel.chips().map((c) => c.textContent), ['✓ order', '✓ vip']);

  panel.chips()[0].click(); // order off
  await settle();
  assert.deepEqual(panel.fetchLog[panel.fetchLog.length - 1].body, { labels: ['vip'] });
  assert.deepEqual(panel.chips().map((c) => c.textContent), ['order', '✓ vip']);
});

test('labels are written from the fresh server list, not a stale copy', async () => {
  const panel = await readyPanel();
  panel.serverLabels = ['order', 'added-by-someone-else'];
  const before = panel.fetchLog.length;

  panel.chips()[1].click(); // vip on
  await settle();

  const post = panel.writes(before)[0];
  assert.deepEqual(post.body, { labels: ['order', 'added-by-someone-else', 'vip'] });
});

test('if the label list cannot be read, nothing is written', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;
  panel.handler = () => ({ status: 500, body: '' });

  panel.chips()[1].click();
  await settle();

  assert.deepEqual(panel.writes(before), []);
  assert.equal(panel.status().className, 'status error');
  assert.match(panel.status().textContent, /সার্ভারে/);
});

test('labels still work when the account label list cannot be loaded', async () => {
  const panel = bootPanel();
  panel.handler = (call) => (call.url.endsWith('/labels') && !call.url.includes('/conversations/')
    ? { status: 403, body: '' }
    : { status: 200, body: JSON.stringify({ payload: ['order'] }) });
  panel.deliverContext(contextData());
  await settle();

  assert.deepEqual(panel.chips().map((c) => c.textContent), ['✓ order']);
  assert.match(panel.ids('labels-hint').textContent, /তালিকা আনা যায়নি/);
});

// --- 6. follow-up ------------------------------------------------------------------------------------

function typeFollowUp(panel, date, note) {
  const dateField = panel.ids('follow-date');
  const noteField = panel.ids('follow-note');
  dateField.value = date;
  dateField.emit('input');
  noteField.value = note;
  noteField.emit('input');
}

test('a follow-up date and note are written together', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  typeFollowUp(panel, '2099-12-24', 'ফোন করুন');
  panel.ids('follow-save').click();
  await settle();

  const writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/v1/accounts/1/conversations/42/custom_attributes');
  assert.deepEqual(writes[0].body, {
    custom_attributes: { follow_up_date: '2099-12-24', follow_up_note: 'ফোন করুন' },
    merge: true
  });
  assert.equal(panel.status().className, 'status ok');
});

test('an empty note removes the old note instead of writing an empty string', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  typeFollowUp(panel, '2099-12-24', '');
  panel.ids('follow-save').click();
  await settle();

  const writes = panel.writes(before);
  assert.deepEqual(writes.map((w) => w.url.split('/').pop()), ['custom_attributes', 'destroy_custom_attributes']);
  assert.deepEqual(writes[0].body, { custom_attributes: { follow_up_date: '2099-12-24' }, merge: true });
  assert.deepEqual(writes[1].body, { custom_attributes: ['follow_up_note'] });
});

test('clearing the follow-up removes both attributes and empties the fields', async () => {
  const panel = await readyPanel({}, (d) => {
    d.conversation.custom_attributes = { meta_lead_stage: 'Qualified', follow_up_date: '2099-01-01', follow_up_note: 'x' };
  });
  assert.equal(panel.ids('follow-date').value, '2099-01-01');
  const before = panel.fetchLog.length;

  panel.ids('follow-clear').click();
  await settle();

  const writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/v1/accounts/1/conversations/42/destroy_custom_attributes');
  assert.deepEqual(writes[0].body, { custom_attributes: ['follow_up_date', 'follow_up_note'] });
  assert.equal(panel.ids('follow-date').value, '');
  assert.equal(panel.ids('follow-note').value, '');
});

test('a past date is saved but the agent is told', async () => {
  const panel = await readyPanel();
  typeFollowUp(panel, '2020-01-01', '');
  panel.ids('follow-save').click();
  await settle();
  assert.equal(panel.status().className, 'status ok');
  assert.match(panel.status().textContent, /আজকের আগের/);
});

test('a note without a date, or a bad date, is refused without a request', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  typeFollowUp(panel, '', 'ফোন করুন');
  panel.ids('follow-save').click();
  await settle();
  assert.match(panel.status().textContent, /তারিখ দিতে হবে/);

  typeFollowUp(panel, '2026-02-30', '');
  panel.ids('follow-save').click();
  await settle();
  assert.match(panel.status().textContent, /তারিখ ঠিক নয়/);

  assert.equal(panel.fetchLog.length, before);
});

// --- 7. when things go wrong ----------------------------------------------------------------------------

test('with no login session nothing is sent and the agent is told to log in again', async () => {
  const panel = await readyPanel({ cookie: 'theme=dark' });
  assert.equal(panel.fetchLog.length, 0, 'not even the label lists are requested');

  panel.stageButtons()[stageIndex.Intake].click();
  await settle();

  assert.equal(panel.fetchLog.length, 0);
  assert.equal(panel.status().className, 'status error');
  assert.match(panel.status().textContent, /লগইন/);
  assert.equal(panel.stageButtons()[stageIndex.Intake].textContent, 'Intake');
});

test('an error from Chatwoot is shown in words and the buttons work again', async () => {
  const panel = await readyPanel();
  panel.handler = () => ({ status: 500, body: '<html>boom</html>' });

  panel.stageButtons()[stageIndex.Intake].click();
  await settle();

  assert.equal(panel.status().className, 'status error');
  assert.match(panel.status().textContent, /সার্ভারে/);
  assert.equal(panel.status().textContent.includes('boom'), false, 'the server text must not be shown');
  assert.equal(panel.stageButtons()[stageIndex.Intake].textContent, 'Intake');
  assert.equal(panel.stageButtons().every((b) => b.disabled === false), true);
  assert.equal(panel.ids('refresh').disabled, false);
});

test('the right message for each kind of failure', async () => {
  const cases = [
    [401, /লগইন/], [403, /অনুমতি/], [404, /পাওয়া যায়নি/], [422, /নেয়নি/], [502, /সার্ভারে/]
  ];
  for (const [status, pattern] of cases) {
    const panel = await readyPanel();
    panel.handler = () => ({ status, body: '' });
    panel.stageButtons()[stageIndex.Lost].click();
    await settle();
    assert.match(panel.status().textContent, pattern, String(status));
  }
});

test('a network failure is reported, not thrown', async () => {
  const panel = await readyPanel();
  panel.handler = () => { throw new Error('connection refused'); };
  panel.stageButtons()[stageIndex.Lost].click();
  await settle();
  assert.equal(panel.status().className, 'status error');
  assert.equal(panel.status().textContent.includes('connection refused'), false);
});

// --- 8. refresh and updates from the dashboard -------------------------------------------------------------

test('a new context for the same conversation does not overwrite what the agent is typing', async () => {
  const panel = await readyPanel();
  const order = panel.ids('order');
  order.value = '999';
  order.emit('input');

  panel.deliverContext(contextData((d) => { d.theme = 'dark'; }));
  await settle();

  assert.equal(order.value, '999');
  assert.equal(panel.document.documentElement.dataset.theme, 'dark');
});

test('another conversation starts clean', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const order = panel.ids('order');
  order.value = '999';
  order.emit('input');
  panel.stageButtons()[stageIndex.Converted].click(); // typed value differs from the saved one
  await settle();

  panel.stageButtons()[stageIndex.Intake].click();
  await settle();
  order.value = '777';
  order.emit('input');

  panel.deliverContext(contextData((d) => {
    d.conversation.id = 43;
    d.conversation.custom_attributes = { meta_lead_stage: 'Lost' };
  }));
  await settle();

  assert.equal(order.value, '1500');
  assert.equal(panel.ids('confirm').hidden, true);
  assert.equal(panel.stageButtons()[stageIndex.Lost].textContent, '✓ Lost');
});

test('a write started in one conversation is not redirected to the next one', async () => {
  const panel = await readyPanel();
  const before = panel.fetchLog.length;

  panel.stageButtons()[stageIndex.Intake].click(); // conversation 42; the answer is not back yet
  panel.deliverContext(contextData((d) => {
    d.conversation.id = 43;
    d.conversation.custom_attributes = { meta_lead_stage: 'Lost' };
  }));
  await settle();

  const writes = panel.writes(before);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/v1/accounts/1/conversations/42/custom_attributes');
  assert.deepEqual(writes[0].body, { custom_attributes: { meta_lead_stage: 'Intake' }, merge: true });
  // the screen of conversation 43 is untouched by the answer for 42
  assert.equal(panel.stageButtons()[stageIndex.Lost].textContent, '✓ Lost');
  assert.equal(panel.stageButtons()[stageIndex.Intake].textContent, 'Intake');
});

test('a typed value and the Converted stage both go to the conversation that was open at the click', async () => {
  const panel = await readyPanel({}, noOrderValue);
  const before = panel.fetchLog.length;
  const order = panel.ids('order');
  order.value = '4200';
  order.emit('input');

  panel.stageButtons()[stageIndex.Converted].click(); // conversation 42, contact 501
  panel.deliverContext(contextData((d) => {
    d.conversation.id = 43;
    d.conversation.meta.sender.id = 777;
  }));
  await settle();

  assert.deepEqual(panel.writes(before).map((w) => `${w.method} ${w.url}`), [
    'PATCH /api/v1/accounts/1/contacts/501',
    'POST /api/v1/accounts/1/conversations/42/custom_attributes'
  ]);
});

test('refresh asks the dashboard again and drops unsaved typing', async () => {
  const panel = await readyPanel();
  const order = panel.ids('order');
  order.value = '999';
  order.emit('input');
  const postedBefore = panel.posted.length;
  const fetchBefore = panel.fetchLog.length;

  panel.ids('refresh').click();
  await settle();
  assert.equal(panel.posted.length, postedBefore + 1);
  assert.ok(panel.fetchLog.length > fetchBefore, 'the label lists are loaded again');

  panel.deliverContext(contextData());
  await settle();
  assert.equal(order.value, '1500');
});

// --- 9. contact links ----------------------------------------------------------------------------------------------

test('contact links are plain tel: and wa.me links, honestly labelled', async () => {
  const panel = await readyPanel();
  const links = panel.ids('contact-links').children;

  assert.equal(links.length, 2);
  assert.equal(links[0].href, 'tel:+8801712345678');
  assert.match(links[0].textContent, /ফোন কল/);
  assert.equal(links[1].href, 'https://wa.me/8801712345678');
  assert.equal(links[1].target, '_blank');
  assert.equal(links[1].rel, 'noopener noreferrer');
  assert.match(links[1].textContent, /WhatsApp চ্যাট/);
  assert.match(panel.ids('contact-hint').textContent, /WhatsApp কল নয়/);
  for (const link of links) assert.doesNotMatch(link.textContent, /WhatsApp\s*call/i);
});

test('a local number gets only the tel: link and says why', async () => {
  const panel = await readyPanel({}, (d) => { d.conversation.meta.sender.phone_number = '01712345678'; });
  const links = panel.ids('contact-links').children;
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'tel:01712345678');
  assert.match(panel.ids('contact-hint').textContent, /\+880/);
});

test('a contact with no phone shows no links', async () => {
  const panel = await readyPanel({}, (d) => { d.conversation.meta.sender.phone_number = ''; });
  assert.equal(panel.ids('contact-links').children.length, 0);
  assert.match(panel.ids('contact-hint').textContent, /ফোন নম্বর নেই/);
});

test('data from Chatwoot is shown as text, never as HTML', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const panel = bootPanel();
  panel.serverLabels = [hostile]; // Chatwoot reports this label on the conversation
  panel.deliverContext(contextData((d) => {
    d.conversation.meta.sender.name = hostile;
    d.conversation.labels = [hostile];
  }));
  await settle();

  assert.equal(panel.ids('contact-name').textContent, hostile);
  assert.ok(panel.chips().some((chip) => chip.textContent.includes(hostile)));
});

'use strict';

// Tests for bridge/panel/agents-manager.js (the Level dropdown on Settings > Agents). A small fake page
// stands in for the dashboard and Chatwoot's endpoints are replaced by a recording request function.
// Nothing is drawn in a browser and nothing leaves this machine.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const AM = require('../panel/agents-manager');

// --- a tiny fake page ------------------------------------------------------------------------------------

class FakeEvent {
  constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); this.target = null; }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.parentNode = null;
    this._classes = new Set();
    this._text = '';
    this.value = '';
    this.type = '';
    const self = this;
    this.classList = {
      add: (name) => self._classes.add(name),
      remove: (name) => self._classes.delete(name),
      contains: (name) => self._classes.has(name)
    };
  }

  get className() { return [...this._classes].join(' '); }
  set className(value) { this._classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get textContent() { return [this._text, ...this.children.map((c) => c.textContent)].filter((t) => t !== '').join(' '); }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(_value) { throw new Error('innerHTML must never be used'); }
  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.children;
    return list[list.indexOf(this) + 1] || null;
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); }
  appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.children.push(child); return child; }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = ref ? this.children.indexOf(ref) : -1;
    child.parentNode = this;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; return child; }
  dispatchEvent(event) {
    event.target = this;
    for (const fn of this.listeners[event.type] || []) fn(event);
    return true;
  }
  find(predicate, found = []) {
    if (predicate(this)) found.push(this);
    for (const child of this.children) child.find(predicate, found);
    return found;
  }
}

function el(tag, props = {}, kids = []) {
  const node = new FakeElement(tag);
  if (props.text !== undefined) node.textContent = props.text;
  if (props.value !== undefined) node.value = props.value;
  if (props.type !== undefined) node.type = props.type;
  if (props.className) node.className = props.className;
  for (const kid of kids) node.appendChild(kid);
  return node;
}

function fakeDocument() {
  const body = new FakeElement('body');
  const doc = {
    body,
    documentElement: body,
    listeners: {},
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    defaultView: { Event: FakeEvent }
  };
  return doc;
}

const nativeSelect = (value) => el('select', { value }, [el('option', { value: 'agent', text: 'Agent' }), el('option', { value: 'administrator', text: 'Administrator' })]);

// Chatwoot's add-agent form: name, email, role select.
function addForm() {
  const select = nativeSelect('agent');
  const email = el('input', { type: 'email', value: '' });
  const form = el('form', {}, [el('input', { type: 'text' }), email, el('label', {}, [el('span', { text: 'Role' }), select])]);
  return { form, select, email };
}

// Chatwoot's edit-agent form: no email field.
function editForm(role) {
  const select = nativeSelect(role);
  const form = el('form', {}, [el('input', { type: 'text' }), el('label', {}, [el('span', { text: 'Role' }), select])]);
  return { form, select };
}

// A people-list row: name, email, role, verified, an edit button.
function row(email, role) {
  const editButton = el('button', {}, [el('span', { text: 'edit' })]);
  const roleSpan = el('span', { text: role });
  const li = el('li', {}, [el('span', { text: 'Some Name' }), el('span', { text: email }), el('span', { text: '|' }), roleSpan, editButton]);
  return { li, roleSpan, editButton };
}

function fakeRequest(levels, overrides = {}) {
  const log = [];
  const request = async (method, accountId, body) => {
    log.push({ method, accountId, body });
    if (overrides[method]) return overrides[method](body, log);
    if (method === 'GET') return { levels };
    return { ...body };
  };
  return { request, log };
}

function setup({ levels = [], overrides = {} } = {}) {
  const doc = fakeDocument();
  const rec = fakeRequest(levels, overrides);
  const timers = [];
  const manager = AM.createAgentsManager({
    document: doc,
    request: rec.request,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    now: () => 1000
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  // runs the waiting work; the messages' own 6-second removal timers are left for toastGone()
  const runTimers = async () => {
    for (;;) {
      const index = timers.findIndex((t) => t.ms !== AM.TOAST_MS);
      if (index < 0) break;
      timers.splice(index, 1)[0].fn();
      await settle();
    }
  };
  const toastGone = () => { for (const t of timers.splice(0)) t.fn(); };
  return { doc, rec, manager, timers, settle, runTimers, toastGone };
}

const PAGE = '/app/accounts/3/settings/agents/list';
const levelRows = [
  { user_id: 1, email: 'boss@example.test', role: 'administrator', level: 'administrator' },
  { user_id: 2, email: 'mgr@example.test', role: 'agent', level: 'manager' },
  { user_id: 3, email: 'agent@example.test', role: 'agent', level: 'agent' }
];

async function open(t, options) {
  const s = setup(options);
  s.manager.check(PAGE);
  await s.settle();
  await s.settle();
  return s;
}

const ourSelect = (form) => form.find((e) => e.tagName === 'SELECT' && e.classList.contains(AM.CLASS.select))[0];

// --- pure helpers ------------------------------------------------------------------------------------------

test('it only wakes up on the Agents settings pages', () => {
  assert.equal(AM.isAgentsPage('/app/accounts/3/settings/agents/list'), true);
  assert.equal(AM.isAgentsPage('/app/accounts/3/settings/agents'), true);
  assert.equal(AM.isAgentsPage('/app/accounts/3/settings/inboxes/list'), false);
  assert.equal(AM.isAgentsPage('/app/accounts/3/conversations/5'), false);
  assert.equal(AM.isAgentsPage(undefined), false);
  assert.equal(AM.accountIdOf('/app/accounts/3/settings/agents/list'), 3);
});

test('levels map to native roles: only Administrator is a native administrator', () => {
  assert.equal(AM.nativeRoleFor('administrator'), 'administrator');
  assert.equal(AM.nativeRoleFor('manager'), 'agent');
  assert.equal(AM.nativeRoleFor('agent'), 'agent');
  assert.equal(AM.levelFor('administrator', 'manager'), 'administrator');
  assert.equal(AM.levelFor('agent', 'manager'), 'manager');
  assert.equal(AM.levelFor('agent', undefined), 'agent');
});

test('the extra request is only planned when it is needed', () => {
  assert.deepEqual(AM.planPush({ mode: 'add', initial: 'agent', chosen: 'manager' }), { level: 'manager' });
  assert.equal(AM.planPush({ mode: 'add', initial: 'agent', chosen: 'agent' }), null);
  assert.equal(AM.planPush({ mode: 'add', initial: 'agent', chosen: 'administrator' }), null);
  assert.deepEqual(AM.planPush({ mode: 'edit', initial: 'agent', chosen: 'manager' }), { level: 'manager' });
  assert.deepEqual(AM.planPush({ mode: 'edit', initial: 'manager', chosen: 'agent' }), { level: 'agent' });
  assert.deepEqual(AM.planPush({ mode: 'edit', initial: 'manager', chosen: 'administrator' }), { level: 'administrator' });
  assert.equal(AM.planPush({ mode: 'edit', initial: 'manager', chosen: 'manager' }), null);
  assert.equal(AM.planPush({ mode: 'edit', initial: 'agent', chosen: 'owner' }), null);
});

test('error messages are plain and match the server codes', () => {
  assert.match(AM.errorMessage({ status: 403, body: { error: 'Only administrators can change levels' } }), /administrators/);
  assert.match(AM.errorMessage({ status: 409, body: { error: 'self_change' } }), /own level/);
  assert.match(AM.errorMessage({ status: 409, body: { error: 'last_administrator' } }), /at least one administrator/);
  assert.match(AM.errorMessage({ status: 0 }), /Network/);
  assert.match(AM.errorMessage({ status: 401 }), /logged out/);
  assert.match(AM.errorMessage(null), /not saved/);
});

test('three levels are offered, in order: Administrator, Manager, Agent', () => {
  assert.deepEqual(AM.LEVELS.map((l) => l.label), ['Administrator', 'Manager', 'Agent']);
});

// --- the add form --------------------------------------------------------------------------------------------

test('the add form gets a three-level select, the native one is hidden, and Agent is the default', async (t) => {
  const s = await open(t, { levels: levelRows });
  const { form, select } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);

  const ours = ourSelect(form);
  assert.ok(ours, 'our select is there');
  assert.deepEqual(ours.children.map((o) => o.textContent), ['Administrator', 'Manager', 'Agent']);
  assert.equal(ours.value, 'agent');
  assert.equal(select.classList.contains(AM.CLASS.hidden), true);
  assert.equal(select.value, 'agent');
});

test('choosing Manager keeps the native select on agent; choosing Administrator sets it to administrator', async (t) => {
  const s = await open(t, { levels: levelRows });
  const { form, select } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  const ours = ourSelect(form);
  const seen = [];
  select.addEventListener('change', () => seen.push(select.value));

  ours.value = 'administrator';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(select.value, 'administrator');

  ours.value = 'manager';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(select.value, 'agent');
  assert.deepEqual(seen, ['administrator', 'agent']);
});

test('the form is only enhanced once, even after many looks', async (t) => {
  const s = await open(t, { levels: levelRows });
  const { form } = addForm();
  s.doc.body.appendChild(form);
  for (let i = 0; i < 5; i += 1) s.manager.check(PAGE);
  assert.equal(form.find((e) => e.classList.contains(AM.CLASS.select)).length, 1);
});

test('adding a Manager: after Chatwoot saves, our endpoint is called with the email and level manager', async (t) => {
  const s = await open(t, { levels: levelRows });
  const { form, email } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  email.value = 'New.Person@Example.test ';
  const ours = ourSelect(form);
  ours.value = 'manager';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));

  s.manager.onSubmit({ target: form });
  assert.equal(s.rec.log.filter((c) => c.method === 'PATCH').length, 0, 'not before Chatwoot had time to save');
  await s.runTimers();

  const patches = s.rec.log.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { email: 'new.person@example.test', level: 'manager' });
  assert.equal(patches[0].accountId, 3);
});

test('adding an Agent or an Administrator needs no extra request', async (t) => {
  const s = await open(t, { levels: levelRows });
  for (const choice of ['agent', 'administrator']) {
    const { form, email } = addForm();
    s.doc.body.appendChild(form);
    s.manager.check(PAGE);
    email.value = `${choice}@example.test`;
    const ours = ourSelect(form);
    ours.value = choice;
    ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    s.manager.onSubmit({ target: form });
  }
  await s.runTimers();
  assert.equal(s.rec.log.filter((c) => c.method === 'PATCH').length, 0);
});

test('a new person who does not exist yet (404) is retried, then saved', async (t) => {
  let calls = 0;
  const s = await open(t, {
    levels: levelRows,
    overrides: {
      PATCH: (body) => {
        calls += 1;
        if (calls < 3) { const e = new Error('http 404'); e.status = 404; throw e; }
        return body;
      }
    }
  });
  const { form, email } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  email.value = 'late@example.test';
  const ours = ourSelect(form);
  ours.value = 'manager';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  s.manager.onSubmit({ target: form });
  await s.runTimers();
  assert.equal(calls, 3);
  assert.ok(s.doc.body.find((e) => /Level saved: Manager/.test(e.textContent)).length >= 1, 'a success message is shown');
});

test('when saving finally fails, the person is told in plain words', async (t) => {
  const s = await open(t, {
    levels: levelRows,
    overrides: { PATCH: () => { const e = new Error('http 409'); e.status = 409; e.body = { error: 'self_change' }; throw e; } }
  });
  const { form, select } = editForm('administrator');
  const people = row('boss@example.test', 'administrator');
  s.doc.body.appendChild(people.li);
  s.manager.onClick({ target: people.editButton.children[0] });
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  const ours = ourSelect(form);
  ours.value = 'agent';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  s.manager.onSubmit({ target: form });
  await s.runTimers();
  const toasts = s.doc.body.find((e) => e.classList.contains(AM.CLASS.toastError));
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].textContent, /own level/);
  assert.equal(select.value, 'agent');
  s.toastGone();
  assert.equal(s.doc.body.find((e) => e.classList.contains(AM.CLASS.toastError)).length, 0, 'the message goes away by itself');
});

// --- the edit form -------------------------------------------------------------------------------------------

test('the edit form of a Manager starts on Manager (native select stays agent)', async (t) => {
  const s = await open(t, { levels: levelRows });
  const people = row('mgr@example.test', 'agent');
  s.doc.body.appendChild(people.li);
  s.manager.onClick({ target: people.editButton.children[0] });
  const { form, select } = editForm('agent');
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  assert.equal(ourSelect(form).value, 'manager');
  assert.equal(select.value, 'agent');
});

test('the edit form of an administrator starts on Administrator', async (t) => {
  const s = await open(t, { levels: levelRows });
  const people = row('boss@example.test', 'administrator');
  s.doc.body.appendChild(people.li);
  s.manager.onClick({ target: people.editButton });
  const { form } = editForm('administrator');
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  assert.equal(ourSelect(form).value, 'administrator');
});

test('editing Agent -> Manager saves by the remembered email; an unchanged level sends nothing', async (t) => {
  const s = await open(t, { levels: levelRows });
  const people = row('agent@example.test', 'agent');
  s.doc.body.appendChild(people.li);
  s.manager.onClick({ target: people.editButton });
  const { form } = editForm('agent');
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);

  s.manager.onSubmit({ target: form });
  await s.runTimers();
  assert.equal(s.rec.log.filter((c) => c.method === 'PATCH').length, 0, 'nothing changed, nothing sent');

  const ours = ourSelect(form);
  ours.value = 'manager';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  s.manager.onSubmit({ target: form });
  await s.runTimers();
  const patches = s.rec.log.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { email: 'agent@example.test', level: 'manager' });
});

test('editing Manager -> Agent clears the level through our endpoint', async (t) => {
  const s = await open(t, { levels: levelRows });
  const people = row('mgr@example.test', 'agent');
  s.doc.body.appendChild(people.li);
  s.manager.onClick({ target: people.editButton });
  const { form } = editForm('agent');
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  const ours = ourSelect(form);
  ours.value = 'agent';
  ours.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  s.manager.onSubmit({ target: form });
  await s.runTimers();
  assert.deepEqual(s.rec.log.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ email: 'mgr@example.test', level: 'agent' }]);
});

test('an edit form for an unknown person is left to Chatwoot (no hidden select, nothing broken)', async (t) => {
  const s = await open(t, { levels: levelRows });
  const { form, select } = editForm('agent');
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  assert.equal(ourSelect(form), undefined);
  assert.equal(select.classList.contains(AM.CLASS.hidden), false);
});

// --- the people list -------------------------------------------------------------------------------------------

test('the role text of a Manager reads Manager in the people list; others are untouched', async (t) => {
  const s = await open(t, { levels: levelRows });
  const mgr = row('mgr@example.test', 'agent');
  const plain = row('agent@example.test', 'agent');
  const boss = row('boss@example.test', 'administrator');
  const stranger = row('who@example.test', 'agent');
  for (const r of [mgr, plain, boss, stranger]) s.doc.body.appendChild(r.li);
  s.manager.check(PAGE);
  assert.equal(mgr.roleSpan.textContent, 'Manager');
  assert.equal(plain.roleSpan.textContent, 'agent');
  assert.equal(boss.roleSpan.textContent, 'administrator');
  assert.equal(stranger.roleSpan.textContent, 'agent');
});

test('a person who is no longer a Manager gets the role text back', async (t) => {
  const s = await open(t, { levels: [{ user_id: 2, email: 'mgr@example.test', role: 'agent', level: 'agent' }] });
  const stale = row('mgr@example.test', 'Manager');
  s.doc.body.appendChild(stale.li);
  s.manager.check(PAGE);
  assert.equal(stale.roleSpan.textContent, 'Agent');
});

// --- safety ----------------------------------------------------------------------------------------------------

test('a person who is not an administrator (403) never sees the dropdown, and nothing is retried', async (t) => {
  const s = setup({ overrides: { GET: () => { const e = new Error('http 403'); e.status = 403; throw e; } } });
  s.manager.check(PAGE);
  await s.settle();
  await s.settle();
  const { form, select } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check(PAGE);
  s.manager.check(PAGE);
  await s.settle();
  assert.equal(ourSelect(form), undefined);
  assert.equal(select.classList.contains(AM.CLASS.hidden), false);
  assert.equal(s.rec.log.filter((c) => c.method === 'GET').length, 1);
});

test('other pages are never touched and make no request', async (t) => {
  const s = setup({ levels: levelRows });
  const { form, select } = addForm();
  s.doc.body.appendChild(form);
  s.manager.check('/app/accounts/3/settings/inboxes/list');
  await s.settle();
  assert.equal(s.rec.log.length, 0);
  assert.equal(select.classList.contains(AM.CLASS.hidden), false);
});

test('a form without a role select is left alone', async (t) => {
  const s = await open(t, { levels: levelRows });
  const other = el('form', {}, [el('select', {}, [el('option', { value: 'a', text: 'A' })])]);
  s.doc.body.appendChild(other);
  s.manager.check(PAGE);
  assert.equal(ourSelect(other), undefined);
});

test('the source never writes HTML and sets no inline style', () => {
  const source = fs.readFileSync(path.join(__dirname, '../panel/agents-manager.js'), 'utf8');
  const code = source.replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code));
  assert.ok(!/\.style\b|setAttribute\(\s*['"]style/.test(code));
  assert.ok(!/localStorage|sessionStorage/.test(code));
});

test('the css hides the native select with a class', () => {
  const css = fs.readFileSync(path.join(__dirname, '../panel/agents-manager.css'), 'utf8');
  assert.match(css, /\.ariful-native-hidden\s*\{\s*display:\s*none\s*!important/);
});

'use strict';

// Tests for bridge/panel/ui-tweaks.js (hide "Upgrade" blocks, show our name
// instead of "Chatwoot"). The script runs against a tiny fake page: no browser,
// no jsdom. The pure helpers are the real ones from the file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const T = require('../panel/ui-tweaks');
const panel = require('../panel');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'panel', 'ui-tweaks.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'panel', 'ui-tweaks.css'), 'utf8');

// --- a tiny fake page ------------------------------------------------------------

class Text {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.parentNode = null;
  }
  get textContent() { return this.nodeValue; }
}

class El {
  constructor(tag, attrs = {}, children = []) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.parentNode = null;
    this.childNodes = [];
    this.classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
    this.classList = {
      add: (name) => this.classes.add(name),
      contains: (name) => this.classes.has(name)
    };
    for (const child of children) this.append(child);
  }
  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  appendChild(child) { return this.append(child); }
  append(child) {
    const node = typeof child === 'string' ? new Text(child) : child;
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
}

const el = (tag, attrs, ...children) => new El(tag, attrs, children);
const ctx = (pathname) => ({ pathname, hidden: new Set() });
const SETTINGS = '/app/accounts/1/settings/general';
const CONVERSATIONS = '/app/accounts/1/conversations/42';
const isHidden = (node) => node.classes.has(T.HIDE_CLASS);

// --- "Chatwoot" -> our name -------------------------------------------------------------

test('the brand is Ariful Islam CRM', () => {
  assert.equal(T.BRAND, 'Ariful Islam CRM');
  assert.equal(T.rebrand('Login to Chatwoot now'), 'Login to Ariful Islam CRM now');
  assert.equal(T.rebrand('Chatwoot and Chatwoot'), 'Ariful Islam CRM and Ariful Islam CRM');
  assert.equal(T.rebrand('Chatwoots'), 'Chatwoots', 'only the whole word');
});

test('every known interface sentence really contains the word, and no markup or placeholder', () => {
  assert.ok(T.KNOWN_STRINGS.length >= 40);
  for (const sentence of T.KNOWN_STRINGS) {
    assert.match(sentence, /Chatwoot/);
    assert.doesNotMatch(sentence, /[<>{}|@]/);
  }
});

test('the tab title is changed', () => {
  const doc = { title: 'Chatwoot' };
  T.rebrandTitle(doc);
  assert.equal(doc.title, 'Ariful Islam CRM');

  const other = { title: 'My inbox' };
  T.rebrandTitle(other);
  assert.equal(other.title, 'My inbox');
});

test('a known interface sentence is changed on every page, even a conversation page', () => {
  for (const pathname of [SETTINGS, CONVERSATIONS, '/app/accounts/1/contacts']) {
    const node = new Text('Powered by Chatwoot');
    const page = el('div', {}, node);
    T.scan(page, ctx(pathname));
    assert.equal(node.nodeValue, 'Powered by Ariful Islam CRM', pathname);
  }
});

test('other text with the word is changed only on settings and login style pages', () => {
  const sentence = 'Ask the Chatwoot team about something new';
  const onSettings = new Text(sentence);
  T.scan(el('p', {}, onSettings), ctx(SETTINGS));
  assert.equal(onSettings.nodeValue, 'Ask the Ariful Islam CRM team about something new');

  const onLogin = new Text('Welcome to Chatwoot');
  T.scan(el('h1', {}, onLogin), ctx('/app/login'));
  assert.equal(onLogin.nodeValue, 'Welcome to Ariful Islam CRM');

  for (const pathname of [CONVERSATIONS, '/app/accounts/1/contacts/9', '/app/accounts/1/inbox-view/3', '/app/accounts/1/dashboard']) {
    const node = new Text(sentence);
    T.scan(el('p', {}, node), ctx(pathname));
    assert.equal(node.nodeValue, sentence, pathname);
  }
});

test('which pages allow the generic replacement', () => {
  for (const yes of ['/app/accounts/1/settings/inboxes/list', '/app/login', '/auth/sign_in', '/installation/onboarding', '/app/accounts/12/captain/assistants', '/super_admin/accounts']) {
    assert.equal(T.genericAllowed(yes), true, yes);
  }
  for (const no of ['/app/accounts/1/conversations/5', '/app/accounts/1/contacts', '/app/accounts/1/inbox-view/1', '/app/accounts/1/dashboard', '/', '']) {
    assert.equal(T.genericAllowed(no), false, no);
  }
});

// --- never touch messages and inputs -------------------------------------------------------

test('message text, rich text, editors, inputs and cards are never changed, on any page', () => {
  const said = 'Is Chatwoot better than my CRM?';
  const nodes = [];
  const wrap = (node, holder) => { nodes.push(node); holder.append(node); return holder; };

  const page = el('main', {},
    wrap(new Text(said), el('div', { 'data-message-id': '7' })),
    wrap(new Text(said), el('div', { class: 'message-bubble-container flex' })),
    wrap(new Text(said), el('span', { class: 'prose prose-bubble' })),
    wrap(new Text(said), el('div', { class: 'ProseMirror' })),
    wrap(new Text(said), el('div', { contenteditable: 'true' })),
    wrap(new Text(said), el('div', { contenteditable: '' })),
    wrap(new Text(said), el('textarea')),
    wrap(new Text(said), el('pre')),
    wrap(new Text(said), el('code')),
    wrap(new Text(said), el('div', { class: 'relative conversation border-b' })),
    el('div', { 'data-message-id': '8' }, el('p', {}, el('b', {}, (() => { const n = new Text(said); nodes.push(n); return n; })())))
  );

  for (const pathname of [SETTINGS, CONVERSATIONS, '/app/login']) {
    T.scan(page, ctx(pathname));
    for (const node of nodes) assert.equal(node.nodeValue, said, pathname);
  }
});

test('even an exact interface sentence is left alone inside a message', () => {
  const node = new Text('Powered by Chatwoot');
  const page = el('div', { 'data-message-id': '1' }, node);
  T.scan(page, ctx(SETTINGS));
  assert.equal(node.nodeValue, 'Powered by Chatwoot');
});

test('an input keeps its value and a textarea keeps its text; only placeholders change', () => {
  const input = el('input', { value: 'Chatwoot', placeholder: 'Search Chatwoot' });
  const area = el('textarea', { placeholder: 'Ask Chatwoot' }, 'I like Chatwoot');
  const label = el('button', { title: 'About Chatwoot', 'aria-label': 'Chatwoot menu' });
  T.scan(el('div', {}, input, area, label), ctx(SETTINGS));

  assert.equal(input.attrs.value, 'Chatwoot');
  assert.equal(input.attrs.placeholder, 'Search Ariful Islam CRM');
  assert.equal(area.childNodes[0].nodeValue, 'I like Chatwoot');
  assert.equal(area.attrs.placeholder, 'Ask Ariful Islam CRM');
  assert.equal(label.attrs.title, 'About Ariful Islam CRM');
  assert.equal(label.attrs['aria-label'], 'Ariful Islam CRM menu');
});

test('attributes are left alone on conversation pages and inside messages', () => {
  const input = el('input', { placeholder: 'Chatwoot' });
  T.scan(el('div', {}, input), ctx(CONVERSATIONS));
  assert.equal(input.attrs.placeholder, 'Chatwoot');

  const inside = el('span', { title: 'Chatwoot' });
  T.scan(el('div', { 'data-message-id': '1' }, inside), ctx(SETTINGS));
  assert.equal(inside.attrs.title, 'Chatwoot');
});

test('scanning twice changes nothing more (no loop)', () => {
  const node = new Text('Login to Chatwoot');
  const page = el('div', {}, el('h1', {}, node));
  T.scan(page, ctx('/app/login'));
  const once = node.nodeValue;
  T.scan(page, ctx('/app/login'));
  assert.equal(node.nodeValue, once);
  assert.equal(once, 'Login to Ariful Islam CRM');
});

// --- "Upgrade" blocks ---------------------------------------------------------------------------

function paywall() {
  const button = el('button', {}, 'Upgrade now');
  const block = el('div', { class: 'flex flex-col max-w-md shadow' },
    el('span', {}, 'Upgrade to create custom roles'),
    el('p', {}, 'Upgrade your plan to get access to advanced features.'),
    button
  );
  const page = el('main', {}, el('h1', {}, 'Custom roles'), block);
  return { page, block, button };
}

test('an "Upgrade now" button hides the small block around it', () => {
  const { page, block, button } = paywall();
  T.scan(page, ctx(SETTINGS));
  assert.equal(isHidden(block), true);
  assert.equal(isHidden(page), false, 'the page itself stays');
  assert.equal(isHidden(button), false, 'the block is hidden as a whole');
});

test('the other labels of the paywalls count too', () => {
  for (const label of ['Upgrade', 'See plans', 'View plans', 'Upgrade to Business', 'Upgrade to Premium', 'UPGRADE NOW']) {
    const button = el('button', {}, label);
    const block = el('div', {}, el('p', {}, 'Locked'), button);
    T.scan(el('main', {}, block), ctx(SETTINGS));
    assert.equal(isHidden(block), true, label);
  }
  const link = el('a', { href: '/app/accounts/1/upgrade' }, 'Upgrade now');
  const holder = el('div', {}, link);
  T.scan(el('main', {}, holder), ctx(SETTINGS));
  assert.equal(isHidden(holder), true);
});

test('a block that holds a form field is never hidden as a whole: only the button goes', () => {
  const button = el('button', {}, 'Upgrade now');
  const form = el('div', {}, el('input', { value: 'typed text' }), button);
  T.scan(el('main', {}, form), ctx(SETTINGS));
  assert.equal(isHidden(form), false);
  assert.equal(isHidden(button), true);
});

test('a big block is not hidden: only the button goes', () => {
  const long = el('p', {}, 'x'.repeat(800));
  const button = el('button', {}, 'Upgrade now');
  const block = el('div', {}, long, button);
  T.scan(el('main', {}, block), ctx(SETTINGS));
  assert.equal(isHidden(block), false);
  assert.equal(isHidden(button), true);
});

test('the climb stops at the page frame', () => {
  const button = el('button', {}, 'Upgrade now');
  const main = el('main', {}, button);
  const app = el('div', { id: 'app' }, main);
  T.scan(app, ctx(SETTINGS));
  assert.equal(isHidden(app), false);
  assert.equal(isHidden(main), false);
  assert.equal(isHidden(button), true);
});

test('text that only looks like a trigger is not one', () => {
  const cases = [
    el('button', {}, 'Upgrade your cat food order'),
    el('button', {}, 'Save'),
    el('div', {}, 'Upgrade now'),
    el('span', {}, 'Upgrade now')
  ];
  for (const node of cases) {
    const block = el('div', {}, node);
    T.scan(el('main', {}, block), ctx(SETTINGS));
    assert.equal(isHidden(block), false);
    assert.equal(isHidden(node), false);
  }
});

test('a customer message that says "Upgrade now" never hides anything', () => {
  const inMessage = el('button', {}, 'Upgrade now');
  const message = el('div', { 'data-message-id': '5' }, inMessage);
  const card = el('div', { class: 'conversation' }, el('div', { role: 'button' }, 'Upgrade now'));
  T.scan(el('main', {}, message, card), ctx(CONVERSATIONS));
  assert.equal(isHidden(inMessage), false);
  assert.equal(isHidden(message), false);
  assert.equal(isHidden(card), false);
  assert.equal(isHidden(card.childNodes[0]), false);
});

// --- paywall sentences without a button ---------------------------------------------------------------

test('the paywall sentences are plain interface sentences and include the ones without a button', () => {
  assert.ok(T.PAYWALL_STRINGS.length >= 50);
  for (const sentence of [
    'The custom role feature is only available in the paid plans.',
    'Please reach out to your administrator for the upgrade.',
    'API access tokens are available on paid plans.',
    'Upgrade to access balanced assignment and agent capacity management.',
    'Custom assignment policies are available on the Business plan',
    'View plans in Shopify'
  ]) {
    assert.equal(T.isPaywallText(sentence), true, sentence);
  }
  for (const text of ['Premium', 'Learn more', 'Agents', 'Save', 'Delete', 'Upgrade your cat food order']) {
    assert.equal(T.isPaywallText(text), false, text);
  }
  assert.ok(T.PAYWALL_STRINGS.every((text) => !/[<>{}]/.test(text)), 'no markup or placeholder');
});

test('a button-less paywall sentence is hidden, wherever it is', () => {
  const sentence = el('p', {}, 'Please reach out to your administrator for the upgrade.');
  const note = el('span', {}, '  API access tokens are   available on paid plans. ');
  const keep = el('p', {}, 'Your tokens are listed below.');
  const page = el('main', {}, el('div', {}, sentence), el('div', {}, note), keep);
  T.scan(page, ctx(SETTINGS));
  assert.equal(isHidden(sentence) || isHidden(sentence.parentNode), true);
  assert.equal(isHidden(note) || isHidden(note.parentNode), true);
  assert.equal(isHidden(keep), false);
  assert.equal(isHidden(page), false);
});

test('a paywall sentence that shares its element with other text hides nothing', () => {
  const mixed = el('p', {}, 'Please reach out to your administrator for the upgrade.', ' And pay us.');
  const page = el('main', {}, mixed);
  T.scan(page, ctx(SETTINGS));
  assert.equal(isHidden(mixed), false);
  assert.equal(isHidden(page), false);
});

test('a customer or agent who types a paywall sentence in a message or a field hides nothing', () => {
  const bubble = el('div', { class: 'message-bubble-container' }, el('p', {}, 'API access tokens are available on paid plans.'));
  const field = el('textarea', {}, 'Please reach out to your administrator for the upgrade.');
  const editor = el('div', { contenteditable: 'true' }, el('p', {}, 'The SLA feature is only available in the paid plans.'));
  const page = el('div', {}, bubble, field, editor);
  T.scan(page, ctx(CONVERSATIONS));
  for (const node of [bubble, bubble.childNodes[0], field, editor, editor.childNodes[0], page]) assert.equal(isHidden(node), false);
});

test('a paywall sentence that mentions Chatwoot is hidden, not rebranded', () => {
  const p = el('p', {}, 'Use webhooks to receive real-time events from your Chatwoot account.');
  T.scan(el('main', {}, el('div', {}, p)), ctx(SETTINGS));
  assert.equal(isHidden(p) || isHidden(p.parentNode), true);
});

test('links to GitHub and Discord of Chatwoot are hidden, other GitHub links stay', () => {
  const links = [
    el('a', { href: 'https://github.com/chatwoot/chatwoot/releases/tag/v4.20.2' }, 'v4.20.2'),
    el('a', { href: 'https://discord.gg/cJXdrwS' }, 'Discord'),
    el('a', { href: 'https://help.chatwoot.com/x' }, 'Help')
  ];
  const mine = el('a', { href: 'https://github.com/itminanpublications-lang/ArifulislamCrm' }, 'Ours');
  T.scan(el('div', {}, ...links, mine), ctx(SETTINGS));
  for (const link of links) assert.equal(isHidden(link), true, link.attrs.href);
  assert.equal(isHidden(mine), false);
});

test('"Open billing" and "View plans in Shopify" buttons count as upgrade buttons', () => {
  for (const label of ['Open billing', 'View plans in Shopify']) {
    const button = el('button', {}, label);
    const block = el('div', {}, el('span', {}, 'x'), button);
    T.scan(el('main', {}, block), ctx(SETTINGS));
    assert.equal(isHidden(block) || isHidden(button), true, label);
  }
});

// --- other languages, and a page that became empty ---------------------------------------------------------------

const BN_POWERED = 'Chatwoot দ্বারা পরিচালিত';
const BN_SAML = 'SAML সিঙ্গেল সাইন-অন এবং অন্যান্য উন্নত নিরাপত্তা বৈশিষ্ট্যগুলিতে অ্যাক্সেস পেতে একটি এন্টারপ্রাইজ প্ল্যানে আপগ্রেড করুন।.';

test('a shipped sentence of another language (Bengali) that says Chatwoot is rebranded on every page', () => {
  const node = new Text(BN_POWERED);
  el('div', {}, node);
  const next = T.nextText(node, CONVERSATIONS);
  assert.ok(next && next.startsWith(T.BRAND), next);
  // an unknown sentence with the word is still left alone on a conversation page
  const other = new Text('Chatwoot is a word a customer typed');
  el('div', {}, other);
  assert.equal(T.nextText(other, CONVERSATIONS), null);
});

test('a paywall sentence of another language (Bengali) is hidden like the English ones', () => {
  assert.equal(T.isPaywallText(BN_SAML), true);
  const p = el('p', {}, BN_SAML);
  T.scan(el('main', {}, el('div', {}, p)), ctx(SETTINGS));
  assert.equal(isHidden(p) || isHidden(p.parentNode), true);
});

test('the sentence key is stable and tidies spaces', () => {
  assert.equal(T.sentenceKey('  Only   this '), T.sentenceKey('Only this'));
  assert.notEqual(T.sentenceKey('Only this'), T.sentenceKey('Only that'));
  assert.ok(Number.isSafeInteger(T.sentenceKey('x')));
});

function fakeDoc() {
  return { createElement: (tag) => new El(tag), createTextNode: (value) => new Text(value) };
}
const notices = (root) => {
  const found = [];
  const walk = (n) => { if (n.nodeType === 1) { if (n.classes.has(T.NOTICE_CLASS)) found.push(n); n.childNodes.forEach(walk); } };
  walk(root);
  return found;
};

test('a page whose only content was a paywall gets one short neutral sentence', () => {
  const first = el('p', {}, 'Please reach out to your administrator for the upgrade.');
  const second = el('h2', {}, 'The custom role feature is only available in the paid plans.');
  const body = el('div', { class: 'content' }, second, first);
  const page = el('main', {}, el('h1', {}, 'Custom roles'), body);
  const context = { ...ctx(SETTINGS), document: fakeDoc() };
  T.scan(page, context);
  T.scan(page, context);
  const found = notices(page);
  assert.equal(found.length, 1, 'one sentence, even after scanning twice');
  assert.equal(found[0].textContent, T.NOTICE_TEXT);
  assert.equal(found[0].parentNode, body);
  assert.equal(isHidden(page), false);
});

test('no sentence is added while other visible text is still on the page', () => {
  const paywallText = el('p', {}, 'Please reach out to your administrator for the upgrade.');
  const keep = el('p', {}, 'Your roles are listed below.');
  const body = el('div', {}, paywallText, keep);
  const page = el('main', {}, body);
  T.scan(page, { ...ctx(SETTINGS), document: fakeDoc() });
  assert.equal(notices(page).length, 0);
});

test('a page with a form field is never given the sentence or hidden as a whole', () => {
  const sentence = el('p', {}, 'Please reach out to your administrator for the upgrade.');
  const body = el('div', {}, sentence, el('input', { type: 'text' }));
  const page = el('main', {}, body);
  T.scan(page, { ...ctx(SETTINGS), document: fakeDoc() });
  assert.equal(notices(page).length, 0);
  assert.equal(isHidden(body), false);
});

// --- links and menu entries --------------------------------------------------------------------------

test('links to Chatwoot sites are hidden, with their menu row', () => {
  const docs = el('a', { href: 'https://www.chatwoot.com/hc/user-guide/en' }, 'Documentation');
  const row = el('li', {}, docs);
  const change = el('a', { href: 'https://www.chatwoot.com/changelog/' }, 'Changelog');
  const short = el('a', { href: 'https://chwt.app/captain-docs' }, 'Learn more');
  const status = el('a', { href: 'https://status.chatwoot.com/incidents' }, 'Status');
  T.scan(el('ul', {}, row, el('div', {}, change), el('div', {}, short), el('div', {}, status)), ctx(CONVERSATIONS));
  assert.equal(isHidden(docs), true);
  assert.equal(isHidden(row), true);
  assert.equal(isHidden(change), true);
  assert.equal(isHidden(short), true);
  assert.equal(isHidden(status), true);
});

test('menu entries that lead to paid-only pages are hidden', () => {
  const entries = [
    '/app/accounts/1/settings/custom-roles/list',
    '/app/accounts/1/settings/sla/list',
    '/app/accounts/1/settings/audit-logs/list',
    '/app/accounts/1/captain/assistants',
    '/app/accounts/1/companies'
  ];
  for (const href of entries) {
    const link = el('a', { href }, 'Entry');
    const row = el('li', {}, link);
    T.scan(el('ul', {}, row), ctx(CONVERSATIONS));
    assert.equal(isHidden(link), true, href);
    assert.equal(isHidden(row), true, href);
  }
});

test('ordinary links stay', () => {
  for (const href of ['/app/accounts/1/settings/agents/list', '/app/accounts/1/contacts', 'https://example.com/chatwoot', 'https://wa.me/8801712345678', '']) {
    const link = el('a', { href }, 'Link');
    T.scan(el('div', {}, link), ctx(SETTINGS));
    assert.equal(isHidden(link), false, href);
  }
});

test('a customer\'s link to chatwoot.com inside a message stays', () => {
  const link = el('a', { href: 'https://www.chatwoot.com/pricing' }, 'look at this');
  const message = el('div', { class: 'prose' }, link);
  T.scan(el('div', { 'data-message-id': '2' }, message), ctx(CONVERSATIONS));
  assert.equal(isHidden(link), false);
});

// --- files -----------------------------------------------------------------------------------------------

test('the script makes no network call, stores nothing, builds no HTML and uses no eval', () => {
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const pattern of [/\bfetch\s*\(/, /XMLHttpRequest/, /sendBeacon/, /WebSocket/, /localStorage/, /sessionStorage/, /document\.cookie/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\beval\s*\(/, /new Function/, /document\.write/]) {
    assert.doesNotMatch(code, pattern, String(pattern));
  }
  assert.doesNotMatch(code, /['"`]https?:\/\//i, 'no URL literal that could be fetched');
});

test('the script never writes input values', () => {
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\.value\s*=[^=]/);
  assert.doesNotMatch(code, /textContent\s*=[^=]/);
});

test('the CSS hides only through the hide class and link rules, and changes no layout', () => {
  assert.match(CSS, /\.ariful-hide\s*\{\s*display:\s*none\s*!important/);
  assert.doesNotMatch(CSS, /@import|url\(/);
  for (const block of CSS.replace(/\/\*[\s\S]*?\*\//g, '').split('}')) {
    const body = block.split('{')[1];
    if (body) assert.match(body.trim(), /^display:\s*none\s*!important;?$/);
  }
  assert.match(CSS, /\[data-message-id\] \*/, 'links in messages are excluded');
});

test('the bridge serves both files under /panel/ as JavaScript and CSS', async () => {
  const server = http.createServer((req, res) => (panel.handles(req.url) ? panel.handle(req, res) : res.end('x')));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
  try {
    const js = await get('/panel/ui-tweaks.js');
    assert.equal(js.status, 200);
    assert.match(js.type, /^text\/javascript/);
    assert.equal(js.body, SOURCE);
    const css = await get('/panel/ui-tweaks.css');
    assert.equal(css.status, 200);
    assert.match(css.type, /^text\/css/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

'use strict';

// Static checks on the Lead Panel files. The panel runs on the CRM's own origin
// with the agent's session in reach, under a CSP that blocks inline code, so
// these rules are guarded here: no HTML built from data, no inline style or
// script, no outside code, and every id the script looks up exists in the page.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PANEL_DIR = path.join(__dirname, '..', 'panel');
const read = (name) => fs.readFileSync(path.join(PANEL_DIR, name), 'utf8');

// Comments may talk about forbidden things ("there is no innerHTML"), so scan code only.
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/\s.*$/gm, '');
}

const PANEL_JS = stripComments(read('panel.js'));
const LOGIC_JS = stripComments(read('logic.js'));
const HTML = read('index.html');
const CSS = read('panel.css');

const FORBIDDEN = [
  [/\binnerHTML\b/, 'innerHTML'],
  [/\bouterHTML\b/, 'outerHTML'],
  [/\binsertAdjacentHTML\b/, 'insertAdjacentHTML'],
  [/\bdocument\.write(ln)?\b/, 'document.write'],
  [/\beval\s*\(/, 'eval'],
  [/\bnew\s+Function\s*\(/, 'new Function'],
  [/\bsetAttribute\(\s*['"]style['"]/, 'setAttribute("style")'],
  [/\.srcdoc\b/, 'srcdoc'],
  [/\blocalStorage\b/, 'localStorage'],
  [/\bsessionStorage\b/, 'sessionStorage'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\bimportScripts\b/, 'importScripts'],
  [/\bWebSocket\b/, 'WebSocket'],
  [/fetch\(\s*[`'"]https?:/, 'fetch to an absolute URL'],
  [/postMessage\([^)]*['"]\*['"]\s*\)/, "postMessage to '*'"],
  [/console\.[a-z]+\([^)]*(session|cookie|token)/i, 'logging the session']
];

for (const [name, source] of [['panel.js', PANEL_JS], ['logic.js', LOGIC_JS]]) {
  test(`${name} uses none of the forbidden constructs`, () => {
    for (const [pattern, label] of FORBIDDEN) {
      assert.doesNotMatch(source, pattern, `${name} uses ${label}`);
    }
  });
}

test('logic.js stays pure: no DOM, no network, no timers, no storage', () => {
  // `fetch` is matched as a call: the protocol string 'chatwoot-dashboard-app:fetch-info' is allowed.
  for (const pattern of [/\bdocument\b/, /\bwindow\b/, /\bnavigator\b/, /\bfetch\s*\(/, /\bsetTimeout\b/, /\bsetInterval\b/, /\blocation\b/]) {
    assert.doesNotMatch(LOGIC_JS, pattern);
  }
});

test('panel.js checks origin and source through logic.js, and shows data as text only', () => {
  assert.match(PANEL_JS, /L\.isAllowedMessage\(event,\s*\{\s*origin:\s*window\.location\.origin,\s*source:\s*window\.parent\s*\}\)/);
  assert.match(PANEL_JS, /\.textContent\s*=/);
  assert.match(PANEL_JS, /credentials:\s*'same-origin'/);
  assert.match(PANEL_JS, /window\.parent\.postMessage\(L\.HANDSHAKE_MESSAGE,\s*window\.location\.origin\)/);
});

test('panel.js only ever fetches a path built by logic.js, never a literal URL', () => {
  const fetches = PANEL_JS.match(/fetch\([^)]*\)/g) || [];
  assert.ok(fetches.length >= 1);
  for (const call of fetches) assert.match(call, /^fetch\(request\.path\b/);
});

test('index.html has no inline script, style, handler or outside resource', () => {
  assert.doesNotMatch(HTML, /<style\b/i);
  assert.doesNotMatch(HTML, /\sstyle\s*=/i);
  assert.doesNotMatch(HTML, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(HTML, /javascript:/i);
  assert.doesNotMatch(HTML, /(src|href)\s*=\s*["'](https?:)?\/\//i);
  assert.doesNotMatch(HTML, /<iframe\b|<object\b|<embed\b|<form\b/i);
});

test('index.html loads logic.js first, then panel.js, and nothing else', () => {
  const scripts = [...HTML.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
  assert.deepEqual(scripts, ['logic.js', 'panel.js']);
  assert.equal((HTML.match(/<script\b/gi) || []).length, 2);
});

test('every id panel.js looks up exists in index.html', () => {
  const wanted = new Set();
  for (const match of PANEL_JS.matchAll(/\$\(\s*'([\w-]+)'\s*\)/g)) wanted.add(match[1]);
  for (const match of PANEL_JS.matchAll(/getElementById\(\s*'([\w-]+)'\s*\)/g)) wanted.add(match[1]);
  assert.ok(wanted.size >= 15, `found only ${wanted.size} ids`);

  const present = new Set([...HTML.matchAll(/\sid="([\w-]+)"/g)].map((m) => m[1]));
  for (const id of wanted) assert.ok(present.has(id), `panel.js uses #${id}, which index.html does not have`);
});

test('the page is for a narrow column and sets colours only through CSS variables', () => {
  assert.match(CSS, /max-width:\s*3[0-9]{2}px/);
  assert.match(CSS, /var\(--c\)/);
  assert.doesNotMatch(CSS, /@import/);
  assert.doesNotMatch(CSS, /url\(/);
});

test('the Bengali texts are present and the English product words stay exact', () => {
  assert.match(HTML, /<title>Lead panel<\/title>/);
  assert.match(HTML, /লিড প্যানেল/);
  assert.match(read('panel.js'), /WhatsApp কল নয়/);
  assert.doesNotMatch(read('panel.js') + HTML, /WhatsApp\s+calling/i);
});

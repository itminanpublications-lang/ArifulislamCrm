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

test('index.html loads logic.js first, then softphone.js, then panel.js, and nothing else', () => {
  const scripts = [...HTML.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]);
  assert.deepEqual(scripts, ['logic.js', 'softphone.js', 'panel.js']);
  assert.equal((HTML.match(/<script\b/gi) || []).length, 3);
});

// --- WhatsApp calling in the browser (softphone.js, call-widget.js) ---------------------------

const SOFTPHONE_JS = stripComments(read('softphone.js'));
const WIDGET_JS = stripComments(read('call-widget.js'));
const SIDEBAR_JS = stripComments(read('sidebar.js'));

for (const [name, source] of [['softphone.js', SOFTPHONE_JS], ['call-widget.js', WIDGET_JS], ['sidebar.js', SIDEBAR_JS]]) {
  test(`${name} uses none of the forbidden constructs`, () => {
    for (const [pattern, label] of FORBIDDEN) {
      assert.doesNotMatch(source, pattern, `${name} uses ${label}`);
    }
  });

  test(`${name} calls the bridge only through paths built by logic.js`, () => {
    for (const call of source.match(/fetch\([^)]*\)/g) || []) {
      assert.doesNotMatch(call, /['"`]\s*https?:|['"`]\//, `${name}: ${call}`);
    }
    assert.doesNotMatch(source, /['"`]https?:\/\/(?!stun)/i, `${name} has an absolute URL`);
  });
}

test('softphone.js: the microphone and WebRTC live only in softphone.js, never in panel.js or logic.js', () => {
  assert.match(SOFTPHONE_JS, /getUserMedia/);
  assert.match(SOFTPHONE_JS, /RTCPeerConnection/);
  assert.match(SOFTPHONE_JS, /stun:stun\.l\.google\.com:19302/);
  assert.doesNotMatch(PANEL_JS + LOGIC_JS, /getUserMedia|RTCPeerConnection/);
});

test('call-widget.js: builds its screen with createElement and textContent only, with no sound file', () => {
  assert.match(WIDGET_JS, /createElement/);
  assert.match(WIDGET_JS, /\.textContent\s*=/);
  assert.doesNotMatch(WIDGET_JS, /\.(mp3|ogg|wav)\b/i);
  assert.match(WIDGET_JS, /AudioContext/);
});

test('call-widget.css is plain CSS: no import, no url(), no outside resource', () => {
  const widgetCss = read('call-widget.css');
  assert.doesNotMatch(widgetCss, /@import|url\(/);
  assert.match(widgetCss, /\.ariful-cw\b/);
});

test('every call error code logic.js knows has Bengali words in softphone.js', () => {
  const block = /errors:\s*\{([\s\S]*?)\n    \}/.exec(SOFTPHONE_JS);
  assert.ok(block, 'errors table not found in softphone.js');
  const worded = new Set([...block[1].matchAll(/^\s*([a-z_]+):\s*'/gm)].map((m) => m[1]));
  for (const code of ['calling_disabled', 'no_call_permission', 'mic_denied', 'mic_missing', 'call_in_progress', 'bad_state', 'bad_sdp', 'too_many_streams', 'internal_error']) {
    assert.ok(worded.has(code), `softphone.js has no Bengali text for "${code}"`);
  }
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

// --- WhatsApp call permission (Phase 1) ---------------------------------------------------

const BRIDGE_DIR = path.join(__dirname, '..');
const API_SOURCE = stripComments(fs.readFileSync(path.join(BRIDGE_DIR, 'panel-api.js'), 'utf8'));

test('every error code the bridge call-permission route can return has its own words in panel.js', () => {
  const codes = new Set(['cooldown', 'limit']); // sent with a dynamic code by blockedResponse()
  for (const match of API_SOURCE.matchAll(/fail\(res,\s*\d+,\s*'([a-z_]+)'/g)) codes.add(match[1]);
  const table = /const FAILURE_STATUS = \{([\s\S]*?)\n\};/.exec(API_SOURCE);
  assert.ok(table, 'FAILURE_STATUS not found in panel-api.js');
  for (const match of table[1].matchAll(/^\s*([a-z_]+):\s*\d+/gm)) codes.add(match[1]);
  // not reachable from the panel: an unknown path, and Meta's "auth" (the bridge says meta_auth)
  codes.delete('not_found');
  codes.delete('auth');
  assert.ok(codes.size >= 20, `found only ${codes.size} codes`);

  const block = /callErrors:\s*\{([\s\S]*?)\n    \},/.exec(PANEL_JS);
  assert.ok(block, 'callErrors not found in panel.js');
  const worded = new Set([...block[1].matchAll(/^\s*([a-z_]+):\s*'/gm)].map((m) => m[1]));
  for (const code of codes) assert.ok(worded.has(code), `panel.js has no Bengali text for the bridge code "${code}"`);
});

test('the panel only ever builds the call-permission request from ids; no phone number is in panel.js', () => {
  assert.doesNotMatch(PANEL_JS, /\bphone\b[^;\n]*\bbuildRequest\(/);
  assert.match(PANEL_JS, /L\.buildRequest\('callPermissionRequest',\s*\{\s*accountId:\s*ctx\.accountId,\s*conversationId:\s*ctx\.conversationId\s*\}\)/);
  assert.match(LOGIC_JS, /body:\s*\{\s*account_id:\s*accountId,\s*conversation_id:\s*idOf\('conversation id',\s*a\.conversationId\)\s*\}/);
});

test('the call box says plainly that no WhatsApp call can be placed from here yet', () => {
  assert.match(read('panel.js'), /এখান থেকে এখনো WhatsApp কল করা যায় না/);
  assert.doesNotMatch(read('panel.js') + HTML, /(RTCPeerConnection|getUserMedia|navigator\.mediaDevices)/);
});

test('sidebar.js builds everything with createElement/textContent and only fetches paths built by logic.js', () => {
  assert.match(SIDEBAR_JS, /createElement/);
  assert.match(SIDEBAR_JS, /\.textContent\s*=/);
  assert.match(SIDEBAR_JS, /credentials:\s*'same-origin'/);
  assert.match(SIDEBAR_JS, /L\.buildRequest\(operation,\s*args\)/);
  assert.doesNotMatch(SIDEBAR_JS, /setAttribute\(\s*['"]style['"]/);
  assert.doesNotMatch(SIDEBAR_JS, /\.style\.(?!setProperty)\w+\s*=/);
});

test('sidebar.css is scoped to .ariful-sb and uses no outside resource', () => {
  const css = read('sidebar.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /url\(|@import/i);
  for (const block of css.split('}')) {
    const selectors = block.split('{')[0].trim();
    if (!selectors) continue;
    for (const selector of selectors.split(',').map((s) => s.trim())) {
      assert.match(selector, /\.ariful-sb|^(html|body)\.dark \.ariful-sb|^(textarea|a)\.ariful-sb|^\.ariful-sb|^\.ariful-sb button/, `unscoped selector: ${selector}`);
    }
  }
});

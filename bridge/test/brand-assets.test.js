'use strict';

// The placeholder brand files (docs/logo.md), the logo setup script, and the static checks for the Meta
// settings page (bridge/panel/settings.*): same rules as the Lead Panel, because it runs on the same
// origin with the agent's session in reach.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const OVERLAY_PUBLIC = path.join(ROOT, 'chatwoot-image', 'overlay', 'public');
const BRAND = path.join(OVERLAY_PUBLIC, 'brand-assets');
const PANEL = path.join(__dirname, '..', 'panel');

const SVGS = { 'logo.svg': [400, 80], 'logo_dark.svg': [400, 80], 'logo_thumbnail.svg': [512, 512] };
const PNGS = { 'favicon-16x16.png': 16, 'favicon-32x32.png': 32, 'favicon-96x96.png': 96, 'favicon-512x512.png': 512, 'apple-touch-icon.png': 180 };

test('the three logo SVGs exist, are plain SVG with the documented size and no script or outside link', () => {
  for (const [name, [width, height]] of Object.entries(SVGS)) {
    const text = fs.readFileSync(path.join(BRAND, name), 'utf8');
    assert.match(text, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, name);
    assert.match(text, new RegExp(`width="${width}"`), `${name} width`);
    assert.match(text, new RegExp(`height="${height}"`), `${name} height`);
    assert.match(text, /viewBox="0 0 \d+ \d+"/, name);
    assert.doesNotMatch(text, /<script|<foreignObject|\son\w+\s*=|href\s*=|url\(|@import|<image/i, name);
    assert.match(text, /PLACEHOLDER/, `${name} says it is a placeholder`);
  }
});

test('the favicon PNGs are real PNG files of the documented sizes', () => {
  for (const [name, size] of Object.entries(PNGS)) {
    const data = fs.readFileSync(path.join(OVERLAY_PUBLIC, name));
    assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} signature`);
    assert.equal(data.readUInt32BE(16), size, `${name} width`);
    assert.equal(data.readUInt32BE(20), size, `${name} height`);
  }
});

test('the image build checks the brand files, and docs/logo.md names every file', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'chatwoot-image', 'Dockerfile'), 'utf8');
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'logo.md'), 'utf8');
  for (const name of [...Object.keys(SVGS), ...Object.keys(PNGS)]) {
    assert.ok(dockerfile.includes(name), `Dockerfile checks ${name}`);
    assert.ok(doc.includes(`\`${name}\``), `docs/logo.md names ${name}`);
  }
  for (const setting of ['LOGO', 'LOGO_DARK', 'LOGO_THUMBNAIL']) assert.ok(doc.includes(`\`${setting}\``));
});

test('setup/part_g_logo.rb sets the three installation configs to the brand files', () => {
  const ruby = fs.readFileSync(path.join(ROOT, 'setup', 'part_g_logo.rb'), 'utf8');
  assert.match(ruby, /'LOGO' => '\/brand-assets\/logo\.svg'/);
  assert.match(ruby, /'LOGO_DARK' => '\/brand-assets\/logo_dark\.svg'/);
  assert.match(ruby, /'LOGO_THUMBNAIL' => '\/brand-assets\/logo_thumbnail\.svg'/);
  assert.match(ruby, /GlobalConfig\.clear_cache/);
});

// --- the settings page ---------------------------------------------------------------------------------------------

const read = (name) => fs.readFileSync(path.join(PANEL, name), 'utf8');
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/\s.*$/gm, '');

test('settings.js builds the page with textContent only and fetches only paths built by logic.js', () => {
  const js = stripComments(read('settings.js'));
  for (const pattern of [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write/, /\beval\s*\(/, /\bnew\s+Function\s*\(/,
    /\blocalStorage\b/, /\bsessionStorage\b/, /\bXMLHttpRequest\b/, /fetch\(\s*[`'"]https?:/, /\.style\.\w+\s*=/, /console\.[a-z]+\([^)]*(session|cookie|token)/i]) {
    assert.doesNotMatch(js, pattern);
  }
  assert.match(js, /\.textContent\s*=/);
  assert.match(js, /credentials:\s*'same-origin'/);
  for (const call of js.match(/fetch\([^)]*\)/g) || []) assert.match(call, /^fetch\(request\.path\b/);
});

test('settings.html: no inline script, style or handler, loads only logic.js, settings.js and brand-ui.js, and every looked-up id exists', () => {
  const html = read('settings.html');
  assert.doesNotMatch(html, /<style\b|\sstyle\s*=|\son[a-z]+\s*=|javascript:|<iframe|<form\b/i);
  assert.doesNotMatch(html, /(src|href)\s*=\s*["'](https?:)?\/\//i);
  assert.deepEqual([...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]), ['logic.js', 'settings.js', 'brand-ui.js', 'sla-ui.js']);
  assert.equal((html.match(/<script\b/gi) || []).length, 4);
  const ids = new Set([...html.matchAll(/\sid="([\w-]+)"/g)].map((m) => m[1]));
  for (const [, id] of stripComments(read('settings.js')).matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.has(id), `settings.js looks up #${id}`);
  assert.doesNotMatch(read('settings.css').replace(/\/\*[\s\S]*?\*\//g, ''), /url\(|@import/i);
});

test('the settings page and API never contain a token field', () => {
  const sources = ['settings.js', 'settings.html'].map(read).join('\n') + fs.readFileSync(path.join(__dirname, '..', 'panel-settings.js'), 'utf8');
  assert.doesNotMatch(sources, /META_ACCESS_TOKEN|api_access_token|Bearer\s/);
});

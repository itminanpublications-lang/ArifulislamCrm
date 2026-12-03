'use strict';

// Tests for the logo / favicon upload: bridge/brand.js (storage, file checks, public serving),
// bridge/panel-brand.js (the administrator-only API) behind the real panel-api router with a fake
// Chatwoot, and static checks of the Settings page part, the Caddy block and the default files.
// Nothing leaves this machine.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const brandLib = require('../brand');
const { createPanelApi } = require('../panel-api');
const L = require('../panel/logic');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULTS = path.join(__dirname, '..', 'panel', 'brand-defaults');
const PANEL = path.join(__dirname, '..', 'panel');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-brand-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
let dirCounter = 0;
const newDir = () => path.join(tmp, `brand-${(dirCounter += 1)}`);

// --- file builders ---------------------------------------------------------------------------------------------

// A PNG the server accepts: signature, IHDR with the given size, IEND (the pixels are not needed by the checks).
function png(width, height, pad = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, Buffer.alloc(pad, 1), iend]);
}

function ico(width, height) {
  const payload = png(width, height);
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = width % 256;
  header[7] = height % 256;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(payload.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, payload]);
}

function webp() {
  const body = Buffer.concat([Buffer.from('WEBP'), Buffer.from('VP8L'), Buffer.alloc(8)]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length, 0);
  return Buffer.concat([Buffer.from('RIFF'), size, body]);
}

const SVG_OK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100"><rect width="100" height="100" fill="#2457c5"/></svg>';
const svg = (text = SVG_OK) => Buffer.from(text, 'utf8');
const b64 = (buf) => buf.toString('base64');
const allSizes = () => Object.fromEntries(brandLib.ICON_SIZES.map((size) => [size, png(size, size)]));
const allSizesB64 = () => Object.fromEntries(brandLib.ICON_SIZES.map((size) => [size, b64(png(size, size))]));

let clock = Date.parse('2026-12-02T10:00:00Z');
const now = () => (clock += 1000);

function store(dir = newDir()) {
  return { dir, brand: brandLib.createBrand({ dir, now }) };
}

// --- what a file really is -------------------------------------------------------------------------------------

test('the file type comes from the first bytes: png, webp, ico and svg are told apart, a renamed file is nothing', () => {
  assert.equal(brandLib.detectType(png(10, 10)), 'png');
  assert.equal(brandLib.detectType(webp()), 'webp');
  assert.equal(brandLib.detectType(ico(32, 32)), 'ico');
  assert.equal(brandLib.detectType(svg()), 'svg');
  assert.equal(brandLib.detectType(Buffer.from('MZ\x90\x00 not an image at all, an exe renamed to .png')), null);
  assert.equal(brandLib.detectType(Buffer.from('<html><body>hi</body></html>')), null);
  assert.equal(brandLib.detectType(png(10, 10).subarray(0, 30)), null, 'a cut-off png');
});

test('SVG: a plain logo is fine, anything that could run or load something is refused', () => {
  assert.equal(brandLib.svgProblem(svg()), null);
  assert.equal(brandLib.svgProblem(svg('<?xml version="1.0"?>\n<!-- made by hand -->\n' + SVG_OK)), null);
  const fine = [
    '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use href="#g"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,iVBORw0KGgo="/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#fff}</style><text>A &amp; B</text></svg>'
  ];
  for (const text of fine) assert.equal(brandLib.svgProblem(svg(text)), null, text);

  const bad = {
    script: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    'script upper case': '<svg xmlns="http://www.w3.org/2000/svg"><SCRIPT>alert(1)</SCRIPT></svg>',
    foreignObject: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
    'onload handler': '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    'onclick handler': '<svg xmlns="http://www.w3.org/2000/svg"><rect onclick = "x()"/></svg>',
    'outside href': '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png"/></svg>',
    'outside xlink:href': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="http://evil.example/a.svg#x"/></svg>',
    'unquoted href': '<svg xmlns="http://www.w3.org/2000/svg"><a href=//evil.example>x</a></svg>',
    'javascript url': '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>',
    'outside url()': '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.example/x)"/></svg>',
    'css import': '<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://evil.example/a.css";</style></svg>',
    'css url': '<svg xmlns="http://www.w3.org/2000/svg"><style>a{background:url(//evil.example/x)}</style></svg>',
    doctype: '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    entity: '<!ENTITY x "y"><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
    'numeric entity': '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"/></svg>',
    'html data url': '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>',
    'svg data url': '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
    'animate href': '<svg xmlns="http://www.w3.org/2000/svg"><a><animate attributeName="href" values="x"/></a></svg>',
    iframe: '<svg xmlns="http://www.w3.org/2000/svg"><iframe src="x"/></svg>',
    embed: '<svg xmlns="http://www.w3.org/2000/svg"><embed src="x"/></svg>'
  };
  for (const [name, text] of Object.entries(bad)) assert.ok(brandLib.svgProblem(svg(text)), `${name} must be refused`);

  assert.equal(brandLib.svgProblem(Buffer.from('<html></html>')), 'bad_svg');
  assert.equal(brandLib.svgProblem(Buffer.from('<svg xmlns="x"><rect/>')), 'bad_svg', 'no closing tag');
  assert.equal(brandLib.svgProblem(Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe, 0x3e])), 'bad_svg', 'not utf-8');
});

// --- the store -------------------------------------------------------------------------------------------------

test('a logo is accepted as PNG, SVG or WebP, with the audit line; a different type replaces the old file', () => {
  const { dir, brand } = store();
  for (const [file, expected] of [[png(400, 80), 'png'], [svg(), 'svg'], [webp(), 'webp']]) {
    const result = brand.setLogo('logo', file, 'admin@example.test');
    assert.equal(result.ok, true, expected);
    assert.equal(result.view.slots.logo.type, expected);
    assert.equal(result.view.slots.logo.updatedBy, 'admin@example.test');
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('logo.')), ['logo.webp'], 'old files are gone');
  const audit = brand.view().audit;
  assert.equal(audit.length, 3);
  assert.equal(audit[0].action, 'upload');
  assert.equal(audit[0].slot, 'logo');
  assert.equal(audit[0].by, 'admin@example.test');
  assert.ok(Date.parse(audit[0].at) > Date.parse(audit[2].at));
});

test('a logo that is too big, the wrong type, a renamed exe, an unsafe SVG or an empty file is refused, and nothing is stored', () => {
  const { dir, brand } = store();
  const cases = [
    [png(10, 10, brandLib.MAX_LOGO_BYTES), 'too_large'],
    [Buffer.from('MZ\x90\x00 pretending to be logo.png'), 'bad_type'],
    [ico(32, 32), 'bad_type'],
    [svg('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), 'unsafe_svg'],
    [png(9000, 10), 'bad_dimensions'],
    [Buffer.alloc(0), 'empty']
  ];
  for (const [file, error] of cases) {
    const result = brand.setLogo('logo', file, 'admin@example.test');
    assert.equal(result.ok, false, error);
    assert.equal(result.error, error);
  }
  assert.equal(brand.setLogo('nope', png(10, 10), 'a').error, 'bad_slot');
  assert.equal(brand.setLogo('favicon', png(10, 10), 'a').error, 'bad_slot', 'the favicon has its own upload');
  assert.equal(brand.view().slots.logo.custom, false);
  assert.equal(brand.view().audit.length, 0);
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test('a favicon needs every size as an exact-size PNG; ICO and SVG originals are checked and must be square', () => {
  const { brand } = store();
  assert.equal(brand.setFavicon({ sizes: allSizes() }, 'a').ok, true);

  const missing = allSizes();
  delete missing[96];
  assert.deepEqual(brand.setFavicon({ sizes: missing }, 'a'), { ok: false, error: 'missing_size', size: 96 });

  const wrong = allSizes();
  wrong[32] = png(33, 33);
  assert.deepEqual(brand.setFavicon({ sizes: wrong }, 'a'), { ok: false, error: 'bad_dimensions', size: 32 });

  const notPng = allSizes();
  notPng[16] = Buffer.from('GIF89a not a png');
  assert.equal(brand.setFavicon({ sizes: notPng }, 'a').error, 'bad_type');

  const big = allSizes();
  big[512] = png(512, 512, brandLib.MAX_FAVICON_BYTES);
  assert.equal(brand.setFavicon({ sizes: big }, 'a').error, 'too_large');

  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'ico', data: ico(32, 32) } }, 'a').ok, true);
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'ico', data: ico(32, 16) } }, 'a').error, 'not_square');
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'ico', data: Buffer.from('nope nope nope nope nope') } }, 'a').error, 'bad_type');
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'svg', data: svg() } }, 'a').ok, true);
  const wide = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100"/></svg>';
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'svg', data: svg(wide) } }, 'a').error, 'not_square');
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'svg', data: svg('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>') } }, 'a').error, 'unsafe_svg');
  assert.equal(brand.setFavicon({ sizes: allSizes(), original: { kind: 'exe', data: png(1, 1) } }, 'a').error, 'bad_type');
});

test('every public path serves the shipped default when nothing is uploaded, with the right type', () => {
  const { brand } = store();
  const expected = {
    '/brand-assets/logo.svg': 'svg',
    '/brand-assets/logo_dark.svg': 'svg',
    '/brand-assets/logo_thumbnail.svg': 'svg',
    '/favicon.ico': 'ico',
    '/favicon-16x16.png': 'png',
    '/favicon-32x32.png': 'png',
    '/favicon-96x96.png': 'png',
    '/apple-touch-icon.png': 'png',
    '/android-icon-192x192.png': 'png',
    '/favicon-512x512.png': 'png'
  };
  assert.deepEqual(Object.keys(expected).sort(), [...brandLib.PUBLIC_PATHS].sort(), 'the list is exactly the ten paths');
  for (const [urlPath, type] of Object.entries(expected)) {
    const found = brand.fileFor(urlPath);
    assert.ok(found, urlPath);
    assert.equal(found.type, type, urlPath);
    assert.equal(found.custom, false);
    assert.deepEqual(found.bytes, fs.readFileSync(path.join(DEFAULTS, urlPath.replace(/^\//, ''))), urlPath);
  }
  assert.equal(brand.fileFor('/favicon.png'), null);
  assert.equal(brand.fileFor('/brand-assets/other.svg'), null);
  assert.equal(brand.fileFor('/../server.js'), null);
});

test('the default files are real: PNG sizes, an ICO that holds a PNG, plain SVGs', () => {
  const sizes = { 'favicon-16x16.png': 16, 'favicon-32x32.png': 32, 'favicon-96x96.png': 96, 'apple-touch-icon.png': 180, 'android-icon-192x192.png': 192, 'favicon-512x512.png': 512 };
  for (const [name, size] of Object.entries(sizes)) {
    const data = fs.readFileSync(path.join(DEFAULTS, name));
    assert.deepEqual(brandLib.pngInfo(data), { width: size, height: size }, name);
  }
  assert.equal(brandLib.detectType(fs.readFileSync(path.join(DEFAULTS, 'favicon.ico'))), 'ico');
  for (const name of ['logo.svg', 'logo_dark.svg', 'logo_thumbnail.svg']) {
    assert.equal(brandLib.svgProblem(fs.readFileSync(path.join(DEFAULTS, 'brand-assets', name))), null, name);
  }
});

test('uploaded files take over the right paths; the dark logo falls back to the logo; reset brings the defaults back', () => {
  const { brand } = store();
  const logo = png(400, 80, 5);
  brand.setLogo('logo', logo, 'a');
  assert.deepEqual(brand.fileFor('/brand-assets/logo.svg').bytes, logo);
  assert.deepEqual(brand.fileFor('/brand-assets/logo_dark.svg').bytes, logo, 'no dark logo: the logo');
  const dark = png(400, 80, 9);
  brand.setLogo('logo_dark', dark, 'a');
  assert.deepEqual(brand.fileFor('/brand-assets/logo_dark.svg').bytes, dark);
  assert.equal(brand.fileFor('/brand-assets/logo.svg').type, 'png', 'the type follows the stored file, not the path');

  // favicon: every size lands on its own path; no ICO uploaded: /favicon.ico is the 32 PNG
  brand.setFavicon({ sizes: allSizes() }, 'a');
  assert.deepEqual(brand.fileFor('/favicon-16x16.png').bytes, png(16, 16));
  assert.deepEqual(brand.fileFor('/apple-touch-icon.png').bytes, png(180, 180));
  assert.deepEqual(brand.fileFor('/android-icon-192x192.png').bytes, png(192, 192));
  assert.deepEqual(brand.fileFor('/favicon-512x512.png').bytes, png(512, 512));
  assert.deepEqual(brand.fileFor('/favicon.ico').bytes, png(32, 32));
  assert.equal(brand.fileFor('/favicon.ico').type, 'png');
  assert.deepEqual(brand.fileFor('/brand-assets/logo_thumbnail.svg').bytes, png(512, 512));

  // an ICO and an SVG original: /favicon.ico is the ICO, the thumbnail is the SVG
  const original = ico(32, 32);
  brand.setFavicon({ sizes: allSizes(), original: { kind: 'ico', data: original } }, 'a');
  assert.deepEqual(brand.fileFor('/favicon.ico').bytes, original);
  assert.equal(brand.fileFor('/favicon.ico').type, 'ico');
  brand.setFavicon({ sizes: allSizes(), original: { kind: 'svg', data: svg() } }, 'a');
  assert.equal(brand.fileFor('/brand-assets/logo_thumbnail.svg').type, 'svg');
  assert.equal(brand.fileFor('/favicon.ico').type, 'png', 'the earlier ICO is gone');

  for (const slot of ['logo', 'logo_dark', 'favicon']) assert.equal(brand.reset(slot, 'a').ok, true);
  for (const urlPath of brandLib.PUBLIC_PATHS) assert.equal(brand.fileFor(urlPath).custom, false, urlPath);
  assert.equal(brand.reset('logo', 'a').unchanged, true, 'a second reset changes nothing');
  assert.equal(brand.reset('nope', 'a').error, 'bad_slot');
});

test('uploads survive a restart; the audit keeps only the last 20 changes, newest first', () => {
  const { dir, brand } = store();
  for (let i = 0; i < 23; i += 1) brand.setLogo('logo', png(10 + i, 10, i), `admin${i}@example.test`);
  const audit = brand.view().audit;
  assert.equal(audit.length, 20);
  assert.equal(audit[0].by, 'admin22@example.test');
  assert.equal(audit[19].by, 'admin3@example.test');

  const again = brandLib.createBrand({ dir, now });
  assert.equal(again.view().audit.length, 20);
  assert.equal(again.view().slots.logo.custom, true);
  assert.deepEqual(again.fileFor('/brand-assets/logo.svg').bytes, png(32, 10, 22));
  assert.ok(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8').includes('"logo"'));
});

// --- the public pictures over HTTP -----------------------------------------------------------------------------

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      method,
      path: urlPath,
      headers: { ...(payload && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(payload ? { 'content-length': payload.length } : {}), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const json = (res) => {
  try { return JSON.parse(res.buffer.toString('utf8')); } catch { return null; }
};

const servers = [];
after(async () => {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
});

test('the public pictures: 200 with the right content type and no login, ETag/304, HEAD, no POST, no other path', async () => {
  const { brand } = store();
  const handler = brandLib.createPublicHandler(brand);
  const server = await listen((req, res) => (handler.handles(req.url) ? handler.handle(req, res) : (res.writeHead(404), res.end('other'))));
  servers.push(server);

  const types = { svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' };
  for (const urlPath of brandLib.PUBLIC_PATHS) {
    const res = await request(server, 'GET', `/panel/brand/public${urlPath}`);
    assert.equal(res.status, 200, urlPath);
    const type = brandLib.detectType(res.buffer);
    assert.equal(res.headers['content-type'], types[type], urlPath);
    assert.match(res.headers.etag, /^"[0-9a-f]{32}"$/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.match(res.headers['content-security-policy'], /default-src 'none'/);
    assert.deepEqual(res.buffer, fs.readFileSync(path.join(DEFAULTS, urlPath.replace(/^\//, ''))), urlPath);

    const cached = await request(server, 'GET', `/panel/brand/public${urlPath}?v=3`, { headers: { 'if-none-match': res.headers.etag } });
    assert.equal(cached.status, 304, urlPath);
    assert.equal(cached.buffer.length, 0);
    const stale = await request(server, 'GET', `/panel/brand/public${urlPath}`, { headers: { 'if-none-match': '"old"' } });
    assert.equal(stale.status, 200);
  }

  const head = await request(server, 'HEAD', '/panel/brand/public/favicon.ico');
  assert.equal(head.status, 200);
  assert.equal(head.buffer.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);

  assert.equal((await request(server, 'POST', '/panel/brand/public/favicon.ico', { body: 'x' })).status, 405);
  assert.equal((await request(server, 'GET', '/panel/brand/public/favicon.png')).status, 404);
  assert.equal((await request(server, 'GET', '/panel/brand/public/../server.js')).status, 404);
  assert.equal((await request(server, 'GET', '/panel/brand/public/%2e%2e/server.js')).status, 404);
  assert.equal((await request(server, 'GET', '/panel/brand/public/')).status, 404);
  assert.equal((await request(server, 'GET', '/panel/other')).status, 404, 'not ours');

  for (const urlPath of ['/panel/brand/logo', '/panel/brand/logo-dark', '/panel/brand/favicon']) {
    const res = await request(server, 'GET', `${urlPath}?v=1`);
    assert.equal(res.status, 200, urlPath);
    assert.ok(brandLib.detectType(res.buffer), urlPath);
  }
});

test('an uploaded SVG is served as image/svg+xml with a CSP that lets it do nothing when opened alone', async () => {
  const { brand } = store();
  brand.setLogo('logo', svg(), 'a');
  const handler = brandLib.createPublicHandler(brand);
  const server = await listen((req, res) => handler.handle(req, res));
  servers.push(server);
  const res = await request(server, 'GET', '/panel/brand/public/brand-assets/logo.svg');
  assert.equal(res.headers['content-type'], 'image/svg+xml');
  assert.match(res.headers['content-security-policy'], /default-src 'none'/);
  assert.match(res.headers['content-security-policy'], /sandbox/);
  assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
  assert.deepEqual(res.buffer, svg());
});

// --- the administrator API -------------------------------------------------------------------------------------

const PROFILES = {
  'admin@example.test': { status: 200, body: { accounts: [{ id: 1, role: 'administrator' }] } },
  'agent@example.test': { status: 200, body: { accounts: [{ id: 1, role: 'agent' }] } },
  'stale@example.test': { status: 401, body: null },
  'down@example.test': { status: 0, body: null }
};
const fakeChatwoot = {
  ACCOUNT_ID: 1,
  getProfileAsAgent: async (session) => PROFILES[session.uid] || { status: 401, body: null }
};

async function startApi() {
  const { dir, brand } = store();
  const api = createPanelApi({
    config: { enabled: false }, client: null, chatwoot: fakeChatwoot, requests: {}, agentLimiter: {}, log: () => {}, now, brand
  });
  const pub = brandLib.createPublicHandler(brand);
  const server = await listen((req, res) => (pub.handles(req.url) ? pub.handle(req, res) : api.handle(req, res)));
  servers.push(server);
  return { server, brand, dir };
}

const as = (uid) => (uid === null ? {} : { 'access-token': 'tok-abc-123', client: 'client-1', uid });

test('administrator: reads the page data, uploads a logo, the public path then serves it without any login', async () => {
  const { server } = await startApi();
  const first = await request(server, 'GET', '/panel/api/brand?account_id=1', { headers: as('admin@example.test') });
  assert.equal(first.status, 200);
  assert.equal(json(first).slots.logo.custom, false);
  assert.equal(json(first).limits.logoBytes, 1024 * 1024);
  assert.equal(json(first).limits.faviconBytes, 256 * 1024);
  assert.deepEqual(json(first).limits.iconSizes, [16, 32, 96, 180, 192, 512]);

  const logo = png(400, 80, 7);
  const up = await request(server, 'POST', '/panel/api/brand/logo', { headers: as('admin@example.test'), body: { account_id: 1, slot: 'logo', data: b64(logo) } });
  assert.equal(up.status, 200);
  assert.equal(json(up).slots.logo.custom, true);
  assert.equal(json(up).slots.logo.updatedBy, 'admin@example.test');
  assert.equal(json(up).audit[0].action, 'upload');

  const seen = await request(server, 'GET', '/brand-assets-not-routed');
  assert.equal(seen.status, 404);
  const open = await request(server, 'GET', '/panel/brand/public/brand-assets/logo.svg');
  assert.equal(open.status, 200, 'no session needed to look at the logo');
  assert.deepEqual(open.buffer, logo);
  assert.equal(open.headers['content-type'], 'image/png');

  const dark = await request(server, 'POST', '/panel/api/brand/logo', { headers: as('admin@example.test'), body: { account_id: 1, slot: 'logo_dark', data: b64(svg()) } });
  assert.equal(dark.status, 200);
  assert.equal((await request(server, 'GET', '/panel/brand/public/brand-assets/logo_dark.svg')).headers['content-type'], 'image/svg+xml');

  const reset = await request(server, 'POST', '/panel/api/brand/reset', { headers: as('admin@example.test'), body: { account_id: 1, slot: 'logo' } });
  assert.equal(reset.status, 200);
  assert.equal(json(reset).slots.logo.custom, false);
  assert.deepEqual((await request(server, 'GET', '/panel/brand/public/brand-assets/logo.svg')).buffer, fs.readFileSync(path.join(DEFAULTS, 'brand-assets', 'logo.svg')));
});

test('administrator: favicon upload with the generated sizes and an ICO; /favicon.ico then serves the ICO', async () => {
  const { server } = await startApi();
  const original = ico(32, 32);
  const up = await request(server, 'POST', '/panel/api/brand/favicon', {
    headers: as('admin@example.test'),
    body: { account_id: 1, sizes: allSizesB64(), original: { kind: 'ico', data: b64(original) } }
  });
  assert.equal(up.status, 200);
  assert.equal(json(up).slots.favicon.custom, true);
  assert.equal(json(up).slots.favicon.original, 'ico');
  assert.deepEqual((await request(server, 'GET', '/panel/brand/public/favicon.ico')).buffer, original);
  assert.deepEqual((await request(server, 'GET', '/panel/brand/public/apple-touch-icon.png')).buffer, png(180, 180));
  assert.deepEqual((await request(server, 'GET', '/panel/brand/public/android-icon-192x192.png')).buffer, png(192, 192));

  const reset = await request(server, 'POST', '/panel/api/brand/reset', { headers: as('admin@example.test'), body: { account_id: 1, slot: 'favicon' } });
  assert.equal(reset.status, 200);
  assert.deepEqual((await request(server, 'GET', '/panel/brand/public/favicon.ico')).buffer, fs.readFileSync(path.join(DEFAULTS, 'favicon.ico')));
});

test('who may use it: an agent gets 404, no session 401, a stale session 401, a cross-site request 403, the wrong account 400', async () => {
  const { server, brand } = await startApi();
  const logoBody = { account_id: 1, slot: 'logo', data: b64(png(10, 10)) };

  for (const [method, urlPath, body] of [
    ['GET', '/panel/api/brand?account_id=1'],
    ['POST', '/panel/api/brand/logo', logoBody],
    ['POST', '/panel/api/brand/favicon', { account_id: 1, sizes: allSizesB64() }],
    ['POST', '/panel/api/brand/reset', { account_id: 1, slot: 'logo' }]
  ]) {
    assert.equal((await request(server, method, urlPath, { headers: as('agent@example.test'), body })).status, 404, `agent ${urlPath}`);
    assert.equal((await request(server, method, urlPath, { headers: as(null), body })).status, 401, `no session ${urlPath}`);
    assert.equal((await request(server, method, urlPath, { headers: as('stale@example.test'), body })).status, 401, `stale ${urlPath}`);
    assert.equal((await request(server, method, urlPath, { headers: as('down@example.test'), body })).status, 502, `chatwoot down ${urlPath}`);
    assert.equal((await request(server, method, urlPath, { headers: { ...as('admin@example.test'), 'sec-fetch-site': 'cross-site' }, body })).status, 403, `cross-site ${urlPath}`);
    assert.equal((await request(server, method, urlPath, { headers: { ...as('admin@example.test'), origin: 'https://evil.example', host: 'crm.example.test' }, body })).status, 403, `other origin ${urlPath}`);
  }
  assert.equal((await request(server, 'GET', '/panel/api/brand?account_id=2', { headers: as('admin@example.test') })).status, 400);
  assert.equal((await request(server, 'POST', '/panel/api/brand/logo', { headers: as('admin@example.test'), body: { ...logoBody, account_id: 2 } })).status, 400);
  assert.equal(brand.view().slots.logo.custom, false, 'nothing was stored by any refused request');
  assert.equal(brand.view().audit.length, 0);
});

test('bad uploads are answered with a reason and store nothing', async () => {
  const { server, brand } = await startApi();
  const admin = as('admin@example.test');
  const post = (urlPath, body) => request(server, 'POST', urlPath, { headers: admin, body });

  const exe = await post('/panel/api/brand/logo', { account_id: 1, slot: 'logo', data: b64(Buffer.from('MZ\x90\x00this is an exe renamed to logo.png')) });
  assert.equal(exe.status, 400);
  assert.equal(json(exe).error, 'bad_type');

  const unsafe = await post('/panel/api/brand/logo', { account_id: 1, slot: 'logo', data: b64(svg('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>')) });
  assert.equal(json(unsafe).error, 'unsafe_svg');

  const huge = await post('/panel/api/brand/logo', { account_id: 1, slot: 'logo', data: b64(png(10, 10, brandLib.MAX_LOGO_BYTES + 10)) });
  assert.equal(huge.status, 413);
  assert.equal(json(huge).error, 'too_large');

  const garbage = await post('/panel/api/brand/logo', { account_id: 1, slot: 'logo', data: '***not base64***' });
  assert.equal(json(garbage).error, 'bad_data');
  assert.equal(json(await post('/panel/api/brand/logo', { account_id: 1, slot: 'logo' })).error, 'empty');
  assert.equal(json(await post('/panel/api/brand/logo', { account_id: 1, slot: 'banner', data: b64(png(10, 10)) })).error, 'bad_slot');
  assert.equal(json(await post('/panel/api/brand/reset', { account_id: 1, slot: 'banner' })).error, 'bad_slot');

  const sizes = allSizesB64();
  sizes[180] = b64(png(180, 181));
  const wrong = await post('/panel/api/brand/favicon', { account_id: 1, sizes });
  assert.equal(wrong.status, 400);
  assert.equal(json(wrong).error, 'bad_dimensions');
  assert.equal(json(wrong).size, 180);
  const lacking = allSizesB64();
  delete lacking[512];
  assert.equal(json(await post('/panel/api/brand/favicon', { account_id: 1, sizes: lacking })).error, 'missing_size');
  const square = await post('/panel/api/brand/favicon', { account_id: 1, sizes: allSizesB64(), original: { kind: 'ico', data: b64(ico(32, 16)) } });
  assert.equal(json(square).error, 'not_square');

  const tooBig = await request(server, 'POST', '/panel/api/brand/logo', {
    headers: { ...admin, 'content-type': 'application/json' },
    body: `{"account_id":1,"slot":"logo","data":"${'A'.repeat(4 * 1024 * 1024)}"}`
  });
  assert.equal(tooBig.status, 413);

  assert.equal((await request(server, 'PUT', '/panel/api/brand/logo', { headers: admin, body: { account_id: 1 } })).status, 405);
  assert.equal((await request(server, 'POST', '/panel/api/brand', { headers: admin, body: { account_id: 1 } })).status, 405);
  assert.equal((await request(server, 'GET', '/panel/api/brand/nothing?account_id=1', { headers: admin })).status, 404);
  assert.equal(brand.view().slots.logo.custom, false);
  assert.equal(brand.view().slots.favicon.custom, false);
  assert.equal(brand.view().audit.length, 0);
});

// --- the Settings page part, the Caddy block, the files --------------------------------------------------------

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('brand-ui.js compiles, builds the page with textContent only and has no inline style', () => {
  const source = read(PANEL, 'brand-ui.js');
  assert.doesNotThrow(() => new vm.Script(source, { filename: 'brand-ui.js' }));
  const js = stripComments(source);
  for (const pattern of [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write/, /\beval\s*\(/, /\bnew\s+Function\s*\(/,
    /\blocalStorage\b/, /\bsessionStorage\b/, /\bXMLHttpRequest\b/, /fetch\(\s*[`'"]https?:/, /\.style\.\w+\s*=/, /console\.[a-z]+\([^)]*(session|cookie|token)/i]) {
    assert.doesNotMatch(js, pattern, String(pattern));
  }
  assert.match(js, /fetch\(request\.path/, 'it fetches only the paths logic.js built');
  assert.match(js, /L\.buildRequest\('brandGet'/);
});

test('settings.html: the Logo part has no inline script or style, loads only our own scripts, and every id the script looks up exists', () => {
  const html = read(PANEL, 'settings.html');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\sstyle\s*=|\son[a-z]+\s*=/i);
  assert.deepEqual([...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]), ['logic.js', 'settings.js', 'brand-ui.js', 'sla-ui.js']);
  const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  for (const [, id] of stripComments(read(PANEL, 'brand-ui.js')).matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.has(id), `brand-ui.js looks up #${id}`);
  assert.match(html, /id="brand-card"[^>]*\bhidden\b/, 'hidden until the bridge says this is an administrator');
  for (const accept of [...html.matchAll(/type="file"[^>]*accept="([^"]+)"/g)].map((m) => m[1])) assert.doesNotMatch(accept, /html|script/);
  assert.doesNotMatch(read(PANEL, 'settings.css').replace(/\/\*[\s\S]*?\*\//g, ''), /url\(|@import/i);
});

test('logic.js builds the brand requests and refuses a wrong slot', () => {
  const get = L.buildRequest('brandGet', { accountId: 1 });
  assert.deepEqual(get, { method: 'GET', path: '/panel/api/brand?account_id=1' });
  const logo = L.buildRequest('brandLogo', { accountId: 1, slot: 'logo_dark', data: 'QUJD' });
  assert.equal(logo.path, '/panel/api/brand/logo');
  assert.deepEqual(logo.body, { account_id: 1, slot: 'logo_dark', data: 'QUJD' });
  assert.throws(() => L.buildRequest('brandLogo', { accountId: 1, slot: 'favicon', data: 'QUJD' }));
  assert.throws(() => L.buildRequest('brandLogo', { accountId: 1, slot: 'logo' }));
  const fav = L.buildRequest('brandFavicon', { accountId: 1, sizes: { 16: 'QQ==' }, original: { kind: 'svg', data: 'QQ==' } });
  assert.equal(fav.path, '/panel/api/brand/favicon');
  assert.deepEqual(fav.body.original, { kind: 'svg', data: 'QQ==' });
  assert.deepEqual(L.buildRequest('brandReset', { accountId: 1, slot: 'favicon' }).body, { account_id: 1, slot: 'favicon' });
  assert.throws(() => L.buildRequest('brandReset', { accountId: 1, slot: 'banner' }));
});

test('the Caddy block: the same ten paths in the snippet and in docs/logo.md, a rewrite to the bridge, no dollar sign', () => {
  const snippet = read(ROOT, 'docs', 'bridge-service-snippet.yaml');
  const doc = read(ROOT, 'docs', 'logo.md');
  const matcherLine = (text) => (text.match(/@brand_files path (.+)/) || [])[1];
  assert.ok(matcherLine(snippet), 'the snippet has the matcher');
  assert.deepEqual(matcherLine(snippet).trim().split(/\s+/).sort(), [...brandLib.PUBLIC_PATHS].sort());
  assert.equal(matcherLine(doc), matcherLine(snippet).trim(), 'docs/logo.md has the same line');
  assert.match(snippet, /handle @brand_files \{\s*rewrite \* \/panel\/brand\/public\{path\}\s*reverse_proxy bridge:3000\s*\}/);
  assert.match(doc, /rewrite \* \/panel\/brand\/public\{path\}/);
  const start = snippet.indexOf('@brand_files path');
  const block = snippet.slice(start, snippet.indexOf('handle /panel/*', start));
  assert.doesNotMatch(block, /\$/, 'a dollar sign in the Caddy text would be read by Docker Compose');
  assert.ok(start < snippet.indexOf('handle /panel/*'), 'before the panel and the default rails proxy');
  assert.ok(snippet.indexOf('handle @brand_files') < snippet.lastIndexOf('reverse_proxy rails:3000'));
  assert.match(doc, /not verified/i);
  for (const word of ['Login page', 'Super Admin', '**no**']) assert.ok(doc.includes(word), `docs/logo.md says: ${word}`);
});

test('stack-check requests every logo path through the real Caddy and checks status, content type and bytes', () => {
  const script = read(ROOT, '.github', 'scripts', 'stack-check.sh');
  for (const urlPath of brandLib.PUBLIC_PATHS) assert.ok(script.includes(`check_brand ${urlPath} `), `stack-check covers ${urlPath}`);
  assert.match(script, /image\/svg\+xml/);
  assert.match(script, /image\/x-icon/);
  assert.match(script, /brand-defaults/);
});

test('every default file ships in the bridge image folder, and the Dockerfile copies the folder (it is not in .dockerignore)', () => {
  for (const urlPath of brandLib.PUBLIC_PATHS) assert.ok(fs.existsSync(path.join(DEFAULTS, urlPath.replace(/^\//, ''))), urlPath);
  assert.match(read(__dirname, '..', 'Dockerfile'), /^COPY \. \.$/m);
  assert.doesNotMatch(read(__dirname, '..', '.dockerignore'), /brand|panel/);
});

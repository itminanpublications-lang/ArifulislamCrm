'use strict';

// Tests for the /panel/ static route (bridge/panel.js). No Chatwoot, no Meta,
// no real bridge: a throwaway HTTP server on a random local port wraps the
// same handler server.js uses.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const panel = require('../panel');

let server;
let port;

before(async () => {
  server = http.createServer((req, res) => {
    if (panel.handles(req.url)) {
      panel.handle(req, res);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('OTHER-ROUTE');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// The raw path is sent exactly as given, so traversal attempts reach the server.
function request(method, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function assertSecurityHeaders(res) {
  const csp = res.headers['content-security-policy'];
  assert.ok(csp, 'Content-Security-Policy header is missing');
  assert.match(csp, /(^|;\s*)default-src 'self'(;|$)/);
  assert.match(csp, /(^|;\s*)frame-ancestors 'self'(;|$)/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
}

test('GET /panel/ serves the placeholder page with the security headers', async () => {
  const res = await request('GET', '/panel/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/html/);
  assertSecurityHeaders(res);
  assert.match(res.body, /Lead panel/);
});

test('the CSP allows nothing from a third party', () => {
  // Only 'self', 'none' and nothing else: no host names, no wildcards, no unsafe-*.
  // The one extra is blob: for img-src, so the Settings page can preview a picture before upload.
  for (const directive of panel.CSP.split(';').map((d) => d.trim())) {
    const [name, ...sources] = directive.split(/\s+/);
    for (const source of sources) {
      const allowed = name === 'img-src' ? ["'self'", 'blob:'] : ["'self'", "'none'"];
      assert.ok(allowed.includes(source), `unexpected CSP source: ${name} ${source}`);
    }
  }
  assert.doesNotMatch(panel.CSP, /unsafe-|\*|https?:|data:/);
  assert.match(panel.CSP, /img-src 'self' blob:(;|$)/);
});

test('HEAD /panel/ returns the headers and no body', async () => {
  const res = await request('HEAD', '/panel/');
  assert.equal(res.status, 200);
  assert.equal(res.body, '');
  assertSecurityHeaders(res);
});

test('GET /panel/index.html and /panel/panel.css are served', async () => {
  const html = await request('GET', '/panel/index.html');
  assert.equal(html.status, 200);
  const css = await request('GET', '/panel/panel.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);
  assertSecurityHeaders(css);
});

test('GET /panel (no slash) redirects to /panel/', async () => {
  const res = await request('GET', '/panel');
  assert.equal(res.status, 308);
  assert.equal(res.headers.location, '/panel/');
  assertSecurityHeaders(res);
});

test('a query string does not change what is served', async () => {
  const res = await request('GET', '/panel/?conversation=5');
  assert.equal(res.status, 200);
  assert.match(res.body, /Lead panel/);
});

test('an unknown file is 404 and still carries the headers', async () => {
  for (const rawPath of ['/panel/missing.js', '/panel/missing.html', '/panel/sub/', '/panel/notes.txt']) {
    const res = await request('GET', rawPath);
    assert.equal(res.status, 404, rawPath);
    assertSecurityHeaders(res);
  }
});

test('path tricks never reach files outside bridge/panel/', async () => {
  const attempts = [
    '/panel/../server.js',
    '/panel/%2e%2e/server.js',
    '/panel/%2E%2E/server.js',
    '/panel/..%2fserver.js',
    '/panel/%2e%2e%2fserver.js',
    '/panel/..%5cserver.js',
    '/panel/a\\..\\server.js',
    '/panel/../.env',
    '/panel/../datasets.json',
    '/panel/../../etc/passwd',
    '/panel//server.js',
    '/panel/.hidden',
    '/panel/.env',
    '/panel/index.html%00.js',
    '/panel/%00',
    '/panel/%zz',
    '/panel/..',
    '/panel/.'
  ];
  for (const rawPath of attempts) {
    const res = await request('GET', rawPath);
    assert.ok([400, 404].includes(res.status), `${rawPath} gave ${res.status}`);
    assert.doesNotMatch(res.body, /use strict|require\(/, `${rawPath} leaked source`);
    assert.doesNotMatch(res.body, /root:/, `${rawPath} leaked a system file`);
  }
});

test('POST, PUT and DELETE on /panel/ are 405', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await request(method, '/panel/');
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'GET, HEAD');
  }
});

test('only the exact lowercase prefix belongs to the panel', () => {
  assert.equal(panel.handles('/panel'), true);
  assert.equal(panel.handles('/panel/'), true);
  assert.equal(panel.handles('/panel/x?y=1'), true);
  assert.equal(panel.handles('/panelx'), false);
  assert.equal(panel.handles('/PANEL/'), false);
  assert.equal(panel.handles('/webhook'), false);
  assert.equal(panel.handles('/healthz'), false);
  assert.equal(panel.handles('/'), false);
});

test('a /panel/ path can never become /webhook or /healthz', async () => {
  for (const rawPath of ['/panel/../webhook', '/panel/%2e%2e/healthz', '/panel/..%2fwebhook']) {
    const res = await request('GET', rawPath);
    assert.ok([400, 404].includes(res.status), rawPath);
    assert.doesNotMatch(res.body, /"ok":true/, rawPath);
  }
});

// --- the files themselves: no third-party code, no inline script ----------

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

test('panel HTML has no inline script, no event handlers, no third-party URLs', () => {
  const files = walk(panel.PANEL_DIR);
  assert.ok(files.length > 0, 'bridge/panel/ is empty');

  for (const file of files.filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(file, 'utf8');
    const name = path.relative(panel.PANEL_DIR, file);

    for (const tag of html.match(/<script\b[^>]*>/gi) || []) {
      const src = /\bsrc\s*=\s*["']([^"']*)["']/i.exec(tag);
      assert.ok(src, `${name}: inline <script> would be blocked by the CSP: ${tag}`);
      assert.doesNotMatch(src[1], /^(https?:)?\/\//i, `${name}: third-party script ${src[1]}`);
      assert.doesNotMatch(src[1], /^data:/i, `${name}: data: script`);
    }
    assert.doesNotMatch(html, /<script\b[^>]*>\s*[^<\s]/i, `${name}: inline script body`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${name}: inline event handler`);
    assert.doesNotMatch(html, /javascript:/i, `${name}: javascript: URL`);
    assert.doesNotMatch(html, /(src|href)\s*=\s*["'](https?:)?\/\//i, `${name}: third-party resource`);
  }
});

test('panel CSS imports nothing from another origin', () => {
  for (const file of walk(panel.PANEL_DIR).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(css, /@import\s+(url\()?["']?(https?:)?\/\//i, path.basename(file));
    assert.doesNotMatch(css, /url\(\s*["']?(https?:)?\/\//i, path.basename(file));
  }
});

'use strict';

// Static hosting for the CRM side panel at /panel/.
//
// Caddy sends /panel/* to this service and everything else to Chatwoot, so the
// panel is on the SAME origin as the CRM and can use the logged-in agent's own
// Chatwoot session. That makes this page security-sensitive: a script running
// here could read the agent's session cookie. So:
//
//   * Content-Security-Policy allows scripts and styles only from this origin
//     ('self'). No inline script, no third-party script, no eval.
//   * frame-ancestors 'self': only the CRM itself may embed the panel.
//   * Only files inside bridge/panel/ with a known extension are served, by an
//     allow-list of path characters, so no path trick can reach server.js,
//     the state directory or an .env file.
//
// This module never touches /webhook or /healthz. server.js routes on the exact
// raw path, and a path that merely starts with /panel/ cannot become one of
// those routes.

const fs = require('node:fs');
const path = require('node:path');

const PANEL_DIR = path.join(__dirname, 'panel');
const PREFIX = '/panel/';

// default-src 'self' covers script, style, img, font and fetch/XHR to this
// origin. The other directives are the ones default-src does not cover.
const CSP = [
  "default-src 'self'",
  // a picture chosen on the Settings page is previewed from a blob: URL before it is uploaded
  "img-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-ancestors 'self'"
].join('; ');

const SECURITY_HEADERS = {
  'content-security-policy': CSP,
  'x-frame-options': 'SAMEORIGIN',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'no-cache'
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// Every path segment starts with a letter, digit, "_" or "-", then may contain
// letters, digits, "." "_" "-". So there is no "..", no hidden file, no
// backslash, no NUL, no empty segment and no trailing slash.
const SAFE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

function rawPathOf(url) {
  return String(url || '').split('?')[0].split('#')[0];
}

// Case-sensitive on purpose: only the exact prefix belongs to the panel.
function handles(url) {
  const p = rawPathOf(url);
  return p === '/panel' || p.startsWith(PREFIX);
}

function resolveFile(rawPath) {
  let rest = rawPath.slice(PREFIX.length);
  if (rest === '') rest = 'index.html';
  // The Meta settings page. The page itself holds no data; its API (panel-settings.js) answers 404 to
  // everyone who is not a Chatwoot administrator, and the page then shows "not found".
  if (rest === 'settings') rest = 'settings.html';
  // The audit log and the SLA breached list: static pages whose data APIs answer by role (panel-audit.js, panel-sla.js).
  if (rest === 'audit') rest = 'audit.html';
  if (rest === 'sla') rest = 'sla.html';
  // Orders, agent performance, duplicate contacts, WhatsApp templates: static pages, data APIs answer by role.
  for (const page of ['orders', 'performance', 'duplicates', 'templates']) if (rest === page) rest = `${page}.html`;

  let decoded;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }
  if (!SAFE_PATH.test(decoded)) return null;

  const type = TYPES[path.extname(decoded).toLowerCase()];
  if (!type) return null;

  const full = path.join(PANEL_DIR, decoded);
  if (!full.startsWith(PANEL_DIR + path.sep)) return null;
  return { full, type };
}

function reply(res, status, extraHeaders, body, isHead) {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    'content-length': payload.length
  });
  res.end(isHead ? undefined : payload);
}

function handle(req, res) {
  const isHead = req.method === 'HEAD';
  if (req.method !== 'GET' && !isHead) {
    reply(res, 405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }, 'method not allowed');
    return;
  }

  const rawPath = rawPathOf(req.url);
  if (rawPath === '/panel') {
    reply(res, 308, { location: PREFIX, 'content-type': 'text/plain; charset=utf-8' }, 'moved to /panel/', isHead);
    return;
  }

  const target = resolveFile(rawPath);
  if (!target) {
    reply(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found', isHead);
    return;
  }

  fs.readFile(target.full, (err, data) => {
    if (err) {
      reply(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found', isHead);
      return;
    }
    reply(res, 200, { 'content-type': target.type }, data, isHead);
  });
}

module.exports = { handles, handle, resolveFile, CSP, SECURITY_HEADERS, PANEL_DIR };

'use strict';

// The CRM's logo and favicon, uploaded by a Chatwoot administrator from the Settings page and kept in the
// /state volume, so changing them never needs a rebuild or a restart.
//
//   /state/brand/meta.json     what is uploaded (type, size, hash, who, when) for logo, logo_dark, favicon
//   /state/brand/audit.json    the last 20 changes (who, when, what)
//   /state/brand/<files>       logo.<png|svg|webp>, logo_dark.<..>, favicon-<size>.png, favicon.ico, favicon.svg
//
// Chatwoot asks for its logo and icons at fixed paths (/brand-assets/logo.svg, /favicon.ico, ...). Caddy
// rewrites exactly those paths to /panel/brand/public/<same path> on this service (docs/logo.md), and this
// module answers from the uploaded file, or from the default file shipped inside the image
// (bridge/panel/brand-defaults/). Rails is never asked, so there is no proxy loop.
//
// Nothing is trusted from the browser: the type comes from the file's own first bytes, sizes and square
// shape are read from the bytes, and an SVG that could run anything or load anything is refused.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_LOGO_BYTES = 1024 * 1024;
const MAX_FAVICON_BYTES = 256 * 1024;
const MAX_PNG_SIDE = 8192;
const ICON_SIZES = [16, 32, 96, 180, 192, 512];
const AUDIT_KEPT = 20;
const SLOTS = ['logo', 'logo_dark', 'favicon'];
const LOGO_TYPES = ['png', 'svg', 'webp'];

const CONTENT_TYPES = { png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon' };

// Chatwoot's fixed paths, and where each one comes from when nothing is uploaded.
const PUBLIC_PATHS = [
  '/brand-assets/logo.svg',
  '/brand-assets/logo_dark.svg',
  '/brand-assets/logo_thumbnail.svg',
  '/favicon.ico',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/favicon-96x96.png',
  '/apple-touch-icon.png',
  '/android-icon-192x192.png',
  '/favicon-512x512.png'
];
const SIZE_OF_PATH = {
  '/favicon-16x16.png': 16,
  '/favicon-32x32.png': 32,
  '/favicon-96x96.png': 96,
  '/apple-touch-icon.png': 180,
  '/android-icon-192x192.png': 192,
  '/favicon-512x512.png': 512
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---------- reading what a file really is ----------

function pngInfo(buf) {
  if (buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buf.toString('latin1', 12, 16) !== 'IHDR' || buf.readUInt32BE(8) !== 13) return null;
  if (buf.toString('latin1', buf.length - 8, buf.length - 4) !== 'IEND') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function isWebp(buf) {
  return buf.length >= 16 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP' && buf.readUInt32LE(4) + 8 <= buf.length;
}

// A real ICO: the header, then entries that point inside the file. Returns the entry sizes.
function icoInfo(buf) {
  if (buf.length < 22 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const count = buf.readUInt16LE(4);
  if (count < 1 || count > 32 || buf.length < 6 + count * 16) return null;
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const at = 6 + i * 16;
    const width = buf[at] || 256;
    const height = buf[at + 1] || 256;
    const length = buf.readUInt32LE(at + 8);
    const offset = buf.readUInt32LE(at + 12);
    if (length < 1 || offset < 6 + count * 16 || offset + length > buf.length) return null;
    sizes.push({ width, height });
  }
  return { sizes };
}

function detectType(buf) {
  if (pngInfo(buf)) return 'png';
  if (isWebp(buf)) return 'webp';
  if (icoInfo(buf)) return 'ico';
  if (buf.length > 4 && !buf.includes(0)) {
    const head = buf.subarray(0, 2048).toString('utf8').replace(/^﻿/, '').replace(/^\s*(<\?xml[^>]*\?>\s*|<!--[\s\S]*?-->\s*)*/, '');
    if (/^<svg[\s>]/i.test(head)) return 'svg';
  }
  return null;
}

// ---------- SVG: refuse anything that could run code or load something from outside ----------

const BAD_ELEMENT = /<\s*(script|foreignobject|iframe|object|embed|audio|video|canvas|link|meta|base|set|handler|listener)\b/i;

function svgProblem(buf) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return 'bad_svg';
  }
  text = text.replace(/^﻿/, '');
  if (text.includes('\0')) return 'bad_svg';
  const body = text.replace(/^\s*(<\?xml[^>]*\?>\s*|<!--[\s\S]*?-->\s*)*/, '');
  if (!/^<svg[\s>]/i.test(body) || !/<\/svg\s*>/i.test(body)) return 'bad_svg';

  if (/<!doctype|<!entity/i.test(text)) return 'unsafe_svg';
  if (BAD_ELEMENT.test(text)) return 'unsafe_svg';
  if (/[\s"'/]on[a-z]+\s*=/i.test(text)) return 'unsafe_svg';
  if (/javascript\s*:|vbscript\s*:|expression\s*\(|-moz-binding|behavior\s*:|@import/i.test(text)) return 'unsafe_svg';
  if (/attributename\s*=\s*["']?\s*(xlink:)?href/i.test(text)) return 'unsafe_svg';
  if (/&#|&(?!(amp|lt|gt|quot|apos);)/i.test(text)) return 'unsafe_svg';

  // any link must stay inside the file: "#id", or a small embedded picture
  const hrefs = text.match(/(?:xlink:)?href\s*=\s*("[^"]*"|'[^']*'|[^\s>]*)/gi) || [];
  for (const found of hrefs) {
    const value = found.replace(/^(?:xlink:)?href\s*=\s*/i, '').replace(/^["']|["']$/g, '').trim();
    if (value.startsWith('#')) continue;
    if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i.test(value)) continue;
    return 'unsafe_svg';
  }
  for (const found of text.match(/url\s*\(\s*[^)]*\)/gi) || []) {
    const value = found.replace(/^url\s*\(\s*/i, '').replace(/\s*\)$/, '').replace(/^["']|["']$/g, '').trim();
    if (!value.startsWith('#')) return 'unsafe_svg';
  }
  if (/\bdata:(?!image\/(png|jpeg|jpg|gif|webp);base64,)/i.test(text)) return 'unsafe_svg';
  return null;
}

// The SVG's own shape, when it says one: square within 1 percent. Unknown is allowed (the browser checks too).
function svgIsSquare(buf) {
  const tag = (buf.toString('utf8').match(/<svg\b[^>]*>/i) || [''])[0];
  const num = (name) => {
    const found = tag.match(new RegExp(`[\\s"']${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(?:px)?\\s*["']`, 'i'));
    return found ? Number(found[1]) : NaN;
  };
  let width = num('width');
  let height = num('height');
  const box = tag.match(/viewBox\s*=\s*["']\s*([-0-9.eE]+)[\s,]+([-0-9.eE]+)[\s,]+([-0-9.eE]+)[\s,]+([-0-9.eE]+)\s*["']/i);
  if (box) {
    width = Number(box[3]);
    height = Number(box[4]);
  }
  if (!(width > 0) || !(height > 0)) return true;
  return Math.abs(width - height) / Math.max(width, height) <= 0.01;
}

// ---------- uploads ----------

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || value.length === 0) return { error: 'empty' };
  if (value.length > Math.ceil((maxBytes * 4) / 3) + 8) return { error: 'too_large' };
  if (value.length % 4 !== 0 || !BASE64.test(value)) return { error: 'bad_data' };
  const data = Buffer.from(value, 'base64');
  if (data.length === 0) return { error: 'empty' };
  if (data.length > maxBytes) return { error: 'too_large' };
  return { data };
}

function checkLogo(buf) {
  if (buf.length > MAX_LOGO_BYTES) return { error: 'too_large' };
  const type = detectType(buf);
  if (!type || !LOGO_TYPES.includes(type)) return { error: 'bad_type' };
  if (type === 'png') {
    const info = pngInfo(buf);
    if (!info.width || !info.height || info.width > MAX_PNG_SIDE || info.height > MAX_PNG_SIDE) return { error: 'bad_dimensions' };
  }
  if (type === 'svg') {
    const problem = svgProblem(buf);
    if (problem) return { error: problem };
  }
  return { type };
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // nothing to remove
  }
}

function createBrand({ dir, defaultsDir, env = process.env, now = () => Date.now() } = {}) {
  const root = dir || env.BRAND_DIR || '/state/brand';
  const defaults = defaultsDir || path.join(__dirname, 'panel', 'brand-defaults');
  const metaFile = path.join(root, 'meta.json');
  const auditFile = path.join(root, 'audit.json');
  const defaultCache = new Map();

  let meta = {};
  let audit = [];

  function readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  function load() {
    const m = readJson(metaFile);
    meta = m && typeof m === 'object' && !Array.isArray(m) ? m : {};
    const a = readJson(auditFile);
    audit = Array.isArray(a) ? a.slice(0, AUDIT_KEPT) : [];
  }
  load();

  function saveMeta() {
    writeAtomic(metaFile, JSON.stringify(meta, null, 2));
  }

  function record(who, action, slot, detail) {
    audit.unshift({ at: new Date(now()).toISOString(), by: String(who || ''), action, slot, ...detail });
    audit = audit.slice(0, AUDIT_KEPT);
    try {
      writeAtomic(auditFile, JSON.stringify(audit, null, 2));
    } catch {
      // the picture is saved; only the history line is lost
    }
  }

  const slotFile = (name) => path.join(root, name);

  function readStored(name) {
    try {
      return fs.readFileSync(slotFile(name));
    } catch {
      return null;
    }
  }

  function stored(name, type) {
    const bytes = readStored(name);
    return bytes ? { bytes, type } : null;
  }

  function logoFile(slot) {
    const entry = meta[slot];
    return entry && entry.file ? stored(entry.file, entry.type) : null;
  }

  function faviconPng(size) {
    return meta.favicon && meta.favicon.sizes && meta.favicon.sizes.includes(size) ? stored(`favicon-${size}.png`, 'png') : null;
  }

  function defaultFile(relative) {
    if (defaultCache.has(relative)) return defaultCache.get(relative);
    let found = null;
    try {
      const bytes = fs.readFileSync(path.join(defaults, relative));
      const type = detectType(bytes);
      if (type) found = { bytes, type };
    } catch {
      found = null;
    }
    defaultCache.set(relative, found);
    return found;
  }

  // What a public path serves right now: { bytes, type, custom } or null (unknown path).
  function fileFor(urlPath) {
    if (!PUBLIC_PATHS.includes(urlPath)) return null;
    let custom = null;
    if (urlPath === '/brand-assets/logo.svg') custom = logoFile('logo');
    else if (urlPath === '/brand-assets/logo_dark.svg') custom = logoFile('logo_dark') || logoFile('logo');
    else if (urlPath === '/brand-assets/logo_thumbnail.svg') {
      custom = (meta.favicon && meta.favicon.svg && stored('favicon.svg', 'svg')) || faviconPng(512);
    } else if (urlPath === '/favicon.ico') {
      custom = (meta.favicon && meta.favicon.ico && stored('favicon.ico', 'ico')) || faviconPng(32);
    } else custom = faviconPng(SIZE_OF_PATH[urlPath]);

    const chosen = custom || defaultFile(urlPath.replace(/^\//, ''));
    if (!chosen) return null;
    return { bytes: chosen.bytes, type: chosen.type, custom: Boolean(custom) };
  }

  // The three pictures the settings page shows: name -> public path of what is in use.
  const PREVIEWS = { logo: '/brand-assets/logo.svg', 'logo-dark': '/brand-assets/logo_dark.svg', favicon: '/favicon-512x512.png' };
  const previewFor = (name) => (PREVIEWS[name] ? fileFor(PREVIEWS[name]) : null);

  function describeSlot(slot) {
    const entry = meta[slot];
    if (!entry) return { custom: false };
    return {
      custom: true,
      type: entry.type || null,
      size: entry.size || 0,
      version: entry.hash ? entry.hash.slice(0, 12) : '',
      updatedAt: entry.at || null,
      updatedBy: entry.by || null,
      ...(slot === 'favicon' ? { original: entry.original || null } : {})
    };
  }

  function view() {
    return {
      slots: { logo: describeSlot('logo'), logo_dark: describeSlot('logo_dark'), favicon: describeSlot('favicon') },
      audit: audit.slice(0, AUDIT_KEPT),
      limits: { logoBytes: MAX_LOGO_BYTES, faviconBytes: MAX_FAVICON_BYTES, iconSizes: ICON_SIZES, logoTypes: LOGO_TYPES }
    };
  }

  function fileError(err) {
    return { ok: false, error: 'write_failed', reason: err && err.message };
  }

  function setLogo(slot, buf, who) {
    if (slot !== 'logo' && slot !== 'logo_dark') return { ok: false, error: 'bad_slot' };
    if (!Buffer.isBuffer(buf) || buf.length === 0) return { ok: false, error: 'empty' };
    const checked = checkLogo(buf);
    if (checked.error) return { ok: false, error: checked.error };
    const file = `${slot}.${checked.type}`;
    try {
      writeAtomic(slotFile(file), buf);
      const old = meta[slot];
      meta[slot] = { type: checked.type, file, size: buf.length, hash: sha(buf), at: new Date(now()).toISOString(), by: String(who || '') };
      saveMeta();
      if (old && old.file && old.file !== file) removeFile(slotFile(old.file));
    } catch (err) {
      return fileError(err);
    }
    record(who, 'upload', slot, { type: checked.type, size: buf.length });
    return { ok: true, view: view() };
  }

  // sizes: { "16": Buffer, ... } with every one of ICON_SIZES; original: { kind: 'png'|'ico'|'svg', data: Buffer } or null.
  function setFavicon({ sizes, original }, who) {
    const png = {};
    for (const size of ICON_SIZES) {
      const buf = sizes && sizes[size];
      if (!Buffer.isBuffer(buf) || buf.length === 0) return { ok: false, error: 'missing_size', size };
      if (buf.length > MAX_FAVICON_BYTES) return { ok: false, error: 'too_large', size };
      const info = pngInfo(buf);
      if (!info) return { ok: false, error: 'bad_type', size };
      if (info.width !== size || info.height !== size) return { ok: false, error: 'bad_dimensions', size };
      png[size] = buf;
    }

    let ico = null;
    let svg = null;
    let kind = 'png';
    if (original) {
      kind = original.kind;
      const data = original.data;
      if (!Buffer.isBuffer(data) || data.length === 0) return { ok: false, error: 'empty' };
      if (data.length > MAX_FAVICON_BYTES) return { ok: false, error: 'too_large' };
      if (kind === 'png') {
        const info = pngInfo(data);
        if (!info) return { ok: false, error: 'bad_type' };
        if (info.width !== info.height) return { ok: false, error: 'not_square' };
      } else if (kind === 'ico') {
        const info = icoInfo(data);
        if (!info) return { ok: false, error: 'bad_type' };
        if (info.sizes.some((s) => s.width !== s.height)) return { ok: false, error: 'not_square' };
        ico = data;
      } else if (kind === 'svg') {
        if (detectType(data) !== 'svg') return { ok: false, error: 'bad_type' };
        const problem = svgProblem(data);
        if (problem) return { ok: false, error: problem };
        if (!svgIsSquare(data)) return { ok: false, error: 'not_square' };
        svg = data;
      } else return { ok: false, error: 'bad_type' };
    }

    try {
      for (const size of ICON_SIZES) writeAtomic(slotFile(`favicon-${size}.png`), png[size]);
      if (ico) writeAtomic(slotFile('favicon.ico'), ico);
      else removeFile(slotFile('favicon.ico'));
      if (svg) writeAtomic(slotFile('favicon.svg'), svg);
      else removeFile(slotFile('favicon.svg'));
      meta.favicon = {
        type: 'png',
        sizes: ICON_SIZES.slice(),
        ico: Boolean(ico),
        svg: Boolean(svg),
        original: kind,
        size: png[512].length,
        hash: sha(Buffer.concat(ICON_SIZES.map((s) => png[s]).concat(ico ? [ico] : [], svg ? [svg] : []))),
        at: new Date(now()).toISOString(),
        by: String(who || '')
      };
      saveMeta();
    } catch (err) {
      return fileError(err);
    }
    record(who, 'upload', 'favicon', { type: kind, size: png[512].length });
    return { ok: true, view: view() };
  }

  function reset(slot, who) {
    if (!SLOTS.includes(slot)) return { ok: false, error: 'bad_slot' };
    const entry = meta[slot];
    if (!entry) return { ok: true, view: view(), unchanged: true };
    try {
      delete meta[slot];
      saveMeta();
    } catch (err) {
      meta[slot] = entry;
      return fileError(err);
    }
    if (slot === 'favicon') {
      for (const size of ICON_SIZES) removeFile(slotFile(`favicon-${size}.png`));
      removeFile(slotFile('favicon.ico'));
      removeFile(slotFile('favicon.svg'));
    } else if (entry.file) removeFile(slotFile(entry.file));
    record(who, 'reset', slot, {});
    return { ok: true, view: view() };
  }

  return { view, setLogo, setFavicon, reset, fileFor, previewFor, audit: () => audit.slice(), reload: load };
}

// ---------- serving (public, no login: the login page needs the logo) ----------

const PUBLIC_PREFIX = '/panel/brand/public';
const PREVIEW_PATHS = { '/panel/brand/logo': 'logo', '/panel/brand/logo-dark': 'logo-dark', '/panel/brand/favicon': 'favicon' };

const BRAND_HEADERS = {
  // an image has no reason to run or load anything, so an SVG opened on its own gets nothing at all
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-cache'
};

function pathOnly(url) {
  return String(url || '').split('?')[0].split('#')[0];
}

function handlesPublic(url) {
  const p = pathOnly(url);
  return p === PUBLIC_PREFIX || p.startsWith(`${PUBLIC_PREFIX}/`) || Object.prototype.hasOwnProperty.call(PREVIEW_PATHS, p);
}

function matches(header, etag) {
  if (typeof header !== 'string') return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((part) => part.trim().replace(/^W\//, '') === etag);
}

function createPublicHandler(brand) {
  function reply(res, status, headers, body) {
    const payload = body === undefined ? Buffer.alloc(0) : body;
    res.writeHead(status, { ...BRAND_HEADERS, ...headers, 'content-length': payload.length });
    res.end(payload);
  }

  function handle(req, res) {
    const isHead = req.method === 'HEAD';
    if (req.method !== 'GET' && !isHead) {
      reply(res, 405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }, Buffer.from('method not allowed'));
      return;
    }
    const p = pathOnly(req.url);
    let found = null;
    if (Object.prototype.hasOwnProperty.call(PREVIEW_PATHS, p)) found = brand.previewFor(PREVIEW_PATHS[p]);
    else if (p.startsWith(`${PUBLIC_PREFIX}/`)) found = brand.fileFor(p.slice(PUBLIC_PREFIX.length));
    if (!found) {
      reply(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, isHead ? undefined : Buffer.from('not found'));
      return;
    }
    const etag = `"${sha(found.bytes).slice(0, 32)}"`;
    const headers = { 'content-type': CONTENT_TYPES[found.type] || 'application/octet-stream', etag };
    if (matches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { ...BRAND_HEADERS, etag });
      res.end();
      return;
    }
    if (isHead) {
      res.writeHead(200, { ...BRAND_HEADERS, ...headers, 'content-length': found.bytes.length });
      res.end();
      return;
    }
    reply(res, 200, headers, found.bytes);
  }

  return { handles: handlesPublic, handle };
}

// the one shared store, like settings.js: server.js and the tests use it
let shared = null;
function getShared() {
  if (!shared) shared = createBrand();
  return shared;
}
function setShared(value) {
  shared = value;
}

module.exports = {
  MAX_LOGO_BYTES,
  MAX_FAVICON_BYTES,
  ICON_SIZES,
  PUBLIC_PATHS,
  PUBLIC_PREFIX,
  CONTENT_TYPES,
  BRAND_HEADERS,
  detectType,
  pngInfo,
  icoInfo,
  svgProblem,
  decodeBase64,
  createBrand,
  createPublicHandler,
  getShared,
  setShared
};

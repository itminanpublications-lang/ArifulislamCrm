// The "Logo and favicon" part of the CRM Settings page (/panel/settings). Administrators only: the bridge's
// /panel/api/brand answers 404 to everyone else, and then this part of the page stays hidden.
//
// Same rules as settings.js: text is shown with textContent only (no innerHTML, no inline style), requests
// use the agent's own session from the dashboard cookie on this same origin, and request paths come from
// logic.js. The favicon sizes (16, 32, 96, 180, 192, 512) are drawn here, in the browser, on a canvas; the
// bridge checks every file again from its own bytes.

(function () {
  'use strict';

  const L = window.PanelLogic;
  const $ = (id) => document.getElementById(id);
  const card = $('brand-card');
  if (!L || !card) return;

  const ICON_SIZES = [16, 32, 96, 180, 192, 512];
  const LOGO_BYTES = 1024 * 1024;
  const FAVICON_BYTES = 256 * 1024;
  const SLOT_NAMES = { logo: 'Logo', logo_dark: 'Dark logo', favicon: 'Favicon' };

  const TEXT = {
    working: 'Working…',
    saved: 'Saved. Refresh the CRM tab to see it (login page, dashboard and Super Admin).',
    resetDone: 'Back to the default.',
    custom: (type, size, when, who) => `Uploaded ${type.toUpperCase()}, ${Math.ceil(size / 1024)} KB${when ? `, ${when}` : ''}${who ? ` by ${who}` : ''}.`,
    isDefault: 'Using the default placeholder.',
    darkFallback: ' No dark logo uploaded: the normal logo is used in dark mode.',
    smallIcon: (side) => `The picture is only ${side}px wide. It will look blurry; 512px or more is best.`,
    actions: { upload: 'uploaded', reset: 'reset to default' },
    errors: {
      too_large: 'The file is too big (logo: 1 MB, favicon: 256 KB).',
      bad_type: 'This file type is not allowed (logo: PNG, SVG or WebP; favicon: PNG, ICO or SVG).',
      bad_dimensions: 'The picture size is not allowed.',
      bad_svg: 'This SVG file is not valid.',
      unsafe_svg: 'This SVG contains script or outside links, so it was refused. Export a plain SVG.',
      not_square: 'The favicon must be a square picture.',
      missing_size: 'An icon size is missing. Try again.',
      bad_data: 'The file could not be read. Try again.',
      empty: 'Choose a file first (or the file is empty).',
      write_failed: 'The server could not save the file. Try again.',
      bad_request: 'The upload was not accepted.',
      cannot_read: 'The browser could not read this picture.',
      cannot_draw: 'The browser could not make the icon sizes.',
      session_expired: 'You are logged out. Open the CRM, log in, then reload this page.',
      forbidden: 'You are not allowed to do this.',
      not_found: 'Not found.',
      invalid: 'This value is not valid.',
      server: 'Server problem. Try again in a moment.',
      network: 'Network problem. Try again.',
      unknown: 'Something went wrong. Try again.'
    }
  };

  const els = {
    status: $('brand-status'),
    audit: $('brand-audit'),
    auditEmpty: $('brand-audit-empty'),
    logo: { img: $('logo-img'), file: $('logo-file'), save: $('logo-save'), reset: $('logo-reset'), info: $('logo-info') },
    dark: { img: $('dark-img'), file: $('dark-file'), save: $('dark-save'), reset: $('dark-reset'), info: $('dark-info') },
    fav: { img: $('fav-img'), file: $('fav-file'), save: $('fav-save'), reset: $('fav-reset'), info: $('fav-info') }
  };

  const state = { accountId: null, busy: false, view: null, blobUrls: {} };

  // --- helpers ---

  function setStatus(kind, message) {
    els.status.className = kind ? `st-status ${kind}` : 'st-status';
    els.status.textContent = message || '';
  }

  function setBusy(value) {
    state.busy = value;
    for (const part of [els.logo, els.dark, els.fav]) {
      part.save.disabled = value;
      part.reset.disabled = value || part.reset.dataset.custom !== 'yes';
    }
  }

  async function api(request) {
    const session = L.readSession(document.cookie);
    if (!session) {
      const error = new Error('http 401');
      error.status = 401;
      throw error;
    }
    let response;
    try {
      response = await fetch(request.path, {
        method: request.method,
        headers: L.authHeaders(session),
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        credentials: 'same-origin',
        cache: 'no-store'
      });
    } catch {
      const error = new Error('http 0');
      error.status = 0;
      throw error;
    }
    const body = L.parseResponseBody(await response.text());
    if (!response.ok) {
      const error = new Error(`http ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  }

  function errorText(error) {
    const code = error && error.body && error.body.error;
    if (code && TEXT.errors[code]) return TEXT.errors[code];
    if (error && error.code && TEXT.errors[error.code]) return TEXT.errors[error.code];
    return TEXT.errors[L.describeHttpError(error && error.status)] || TEXT.errors.unknown;
  }

  function problem(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  function when(iso) {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? '' : L.formatDhakaTime(ms);
  }

  function toBase64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return window.btoa(text);
  }

  async function fileBase64(file) {
    return toBase64(new Uint8Array(await file.arrayBuffer()));
  }

  // --- drawing ---

  function version(view) {
    const slots = (view && view.slots) || {};
    return ['logo', 'logo_dark', 'favicon'].map((name) => (slots[name] && slots[name].version) || '0').join('-');
  }

  function drawSlot(part, slot, fallbackNote) {
    const custom = Boolean(slot && slot.custom);
    part.reset.dataset.custom = custom ? 'yes' : 'no';
    part.reset.disabled = state.busy || !custom;
    part.info.textContent = custom
      ? TEXT.custom(slot.type || 'png', slot.size || 0, when(slot.updatedAt), slot.updatedBy)
      : TEXT.isDefault + (fallbackNote || '');
  }

  function drawAudit(list) {
    els.audit.replaceChildren();
    const rows = Array.isArray(list) ? list : [];
    els.auditEmpty.hidden = rows.length > 0;
    for (const item of rows) {
      const row = document.createElement('tr');
      const cells = [
        when(item.at),
        item.by || '',
        `${SLOT_NAMES[item.slot] || item.slot} ${TEXT.actions[item.action] || item.action || ''}`.trim(),
        item.type ? `${String(item.type).toUpperCase()}${item.size ? `, ${Math.ceil(item.size / 1024)} KB` : ''}` : ''
      ];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        row.appendChild(td);
      }
      els.audit.appendChild(row);
    }
  }

  function draw(view) {
    state.view = view;
    const slots = view.slots || {};
    drawSlot(els.logo, slots.logo);
    drawSlot(els.dark, slots.logo_dark, slots.logo && slots.logo.custom && !(slots.logo_dark && slots.logo_dark.custom) ? TEXT.darkFallback : '');
    drawSlot(els.fav, slots.favicon);
    const v = encodeURIComponent(version(view));
    els.logo.img.src = `/panel/brand/logo?v=${v}`;
    els.dark.img.src = `/panel/brand/logo-dark?v=${v}`;
    els.fav.img.src = `/panel/brand/favicon?v=${v}`;
    drawAudit(view.audit);
    card.hidden = false;
  }

  // a chosen file is shown at once, before it is uploaded
  function previewChosen(part, key) {
    const file = part.file.files && part.file.files[0];
    if (state.blobUrls[key]) window.URL.revokeObjectURL(state.blobUrls[key]);
    state.blobUrls[key] = null;
    if (!file) return;
    state.blobUrls[key] = window.URL.createObjectURL(file);
    part.img.src = state.blobUrls[key];
  }

  // --- favicon sizes ---

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new window.Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(problem('cannot_read'));
      img.src = url;
    });
  }

  function canvasPng(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(problem('cannot_draw'))), 'image/png');
    });
  }

  function kindOf(file) {
    const name = String(file.name || '').toLowerCase();
    if (file.type === 'image/svg+xml' || name.endsWith('.svg')) return 'svg';
    if (file.type === 'image/png' || name.endsWith('.png')) return 'png';
    if (file.type === 'image/x-icon' || file.type === 'image/vnd.microsoft.icon' || name.endsWith('.ico')) return 'ico';
    return null;
  }

  async function makeSizes(file) {
    const url = window.URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      if (!width || !height) throw problem('cannot_read');
      if (width !== height) throw problem('not_square');
      const sizes = {};
      for (const size of ICON_SIZES) {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d');
        if (!context) throw problem('cannot_draw');
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(img, 0, 0, size, size);
        const blob = await canvasPng(canvas);
        sizes[size] = toBase64(new Uint8Array(await blob.arrayBuffer()));
      }
      return { sizes, side: width };
    } finally {
      window.URL.revokeObjectURL(url);
    }
  }

  // --- actions ---

  async function run(work) {
    if (state.busy) return;
    setBusy(true);
    setStatus('', TEXT.working);
    try {
      const done = await work();
      setStatus('ok', done || TEXT.saved);
    } catch (error) {
      if (error && error.status === 404) {
        card.hidden = true;
        setStatus('', '');
      } else setStatus('error', errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function chosen(part, limit) {
    const file = part.file.files && part.file.files[0];
    if (!file) throw problem('empty');
    if (file.size > limit) throw problem('too_large');
    return file;
  }

  function onLogo(part, slot) {
    return () => run(async () => {
      const file = part.file.files && part.file.files[0];
      if (!file) throw problem('empty');
      chosen(part, LOGO_BYTES);
      const data = await fileBase64(file);
      draw(await api(L.buildRequest('brandLogo', { accountId: state.accountId, slot, data })));
      part.file.value = '';
      return TEXT.saved;
    });
  }

  function onFavicon() {
    return run(async () => {
      const file = els.fav.file.files && els.fav.file.files[0];
      if (!file) throw problem('empty');
      chosen(els.fav, FAVICON_BYTES);
      const kind = kindOf(file);
      if (!kind) throw problem('bad_type');
      const made = await makeSizes(file);
      const args = { accountId: state.accountId, sizes: made.sizes };
      if (kind !== 'png') args.original = { kind, data: await fileBase64(file) };
      draw(await api(L.buildRequest('brandFavicon', args)));
      els.fav.file.value = '';
      return made.side < 512 ? `${TEXT.saved} ${TEXT.smallIcon(made.side)}` : TEXT.saved;
    });
  }

  function onReset(part, slot) {
    return () => run(async () => {
      draw(await api(L.buildRequest('brandReset', { accountId: state.accountId, slot })));
      part.file.value = '';
      return TEXT.resetDone;
    });
  }

  async function load() {
    try {
      draw(await api(L.buildRequest('brandGet', { accountId: state.accountId })));
    } catch {
      // not an administrator (404), logged out or the bridge is down: this part just stays hidden
      card.hidden = true;
    }
  }

  // --- start ---

  function start() {
    const id = Number(new URLSearchParams(window.location.search).get('account_id'));
    state.accountId = Number.isSafeInteger(id) && id > 0 ? id : null;
    if (!state.accountId) return;

    els.logo.save.addEventListener('click', onLogo(els.logo, 'logo'));
    els.dark.save.addEventListener('click', onLogo(els.dark, 'logo_dark'));
    els.fav.save.addEventListener('click', onFavicon);
    els.logo.reset.addEventListener('click', onReset(els.logo, 'logo'));
    els.dark.reset.addEventListener('click', onReset(els.dark, 'logo_dark'));
    els.fav.reset.addEventListener('click', onReset(els.fav, 'favicon'));
    els.logo.file.addEventListener('change', () => previewChosen(els.logo, 'logo'));
    els.dark.file.addEventListener('change', () => previewChosen(els.dark, 'dark'));
    els.fav.file.addEventListener('change', () => previewChosen(els.fav, 'fav'));
    load();
  }

  start();
})();

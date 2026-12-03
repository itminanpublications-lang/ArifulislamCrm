'use strict';

// The logo / favicon upload API of the CRM Settings page, for Chatwoot ADMINISTRATORS only
// (the same check as the Meta settings: panel-admin.js). The pictures themselves are served,
// to everyone, by brand.js (the login page needs the logo).
//
//   GET  /panel/api/brand?account_id=N          what is uploaded, the last 20 changes, the limits
//   POST /panel/api/brand/logo                  {account_id, slot: "logo"|"logo_dark", data: base64}
//   POST /panel/api/brand/favicon               {account_id, sizes: {"16":b64,...,"512":b64}, original?: {kind, data: b64}}
//   POST /panel/api/brand/reset                 {account_id, slot: "logo"|"logo_dark"|"favicon"}
//
// The type, size and shape of every file are checked here from its own bytes (brand.js).

const { createAdminGuard } = require('./panel-admin');
const brandLib = require('./brand');

const PREFIX = '/panel/api/brand';
// six PNGs of up to 256 KB each, as base64, plus the original
const MAX_BODY_BYTES = 3 * 1024 * 1024;

const ERROR_STATUS = {
  too_large: 413,
  write_failed: 500
};

function handles(pathname) {
  return pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
}

function createBrandRoutes({ chatwoot, brand, audit = null, send, fail, log, deps }) {
  const { readJsonBody } = deps;
  const admin = createAdminGuard({ chatwoot, fail, deps });

  function answer(res, result, extra = {}) {
    if (result.ok) return send(res, 200, result.view);
    const status = ERROR_STATUS[result.error] || 400;
    return fail(res, status, result.error, extra);
  }

  async function post(req, res, handler) {
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (body.error) return fail(res, body.status, body.error);
    const ok = await admin(req, res, body.value.account_id);
    if (!ok) return undefined;
    return handler(ok.session.uid, body.value);
  }

  async function handle(req, res, url) {
    const path = url.pathname;

    if (path === PREFIX) {
      if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
      const ok = await admin(req, res, url.searchParams.get('account_id'));
      if (ok) send(res, 200, brand.view());
      return undefined;
    }

    if (path !== `${PREFIX}/logo` && path !== `${PREFIX}/favicon` && path !== `${PREFIX}/reset`) return fail(res, 404, 'not_found');
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });

    if (path === `${PREFIX}/logo`) {
      return post(req, res, (who, value) => {
        const decoded = brandLib.decodeBase64(value.data, brandLib.MAX_LOGO_BYTES);
        if (decoded.error) return fail(res, ERROR_STATUS[decoded.error] || 400, decoded.error);
        const result = brand.setLogo(value.slot, decoded.data, who);
        log('info', { msg: 'brand: logo upload', by: who, slot: value.slot, ok: result.ok, error: result.error });
        if (result.ok && audit) audit.record('logo_changed', who, `Logo uploaded (${value.slot === 'logo_dark' ? 'dark mode' : 'light'}, ${decoded.data.length} bytes)`);
        return answer(res, result);
      });
    }

    if (path === `${PREFIX}/favicon`) {
      return post(req, res, (who, value) => {
        const given = value.sizes && typeof value.sizes === 'object' && !Array.isArray(value.sizes) ? value.sizes : {};
        const sizes = {};
        for (const size of brandLib.ICON_SIZES) {
          const decoded = brandLib.decodeBase64(given[size], brandLib.MAX_FAVICON_BYTES);
          if (decoded.error) return fail(res, ERROR_STATUS[decoded.error] || 400, decoded.error === 'empty' ? 'missing_size' : decoded.error, { size });
          sizes[size] = decoded.data;
        }
        let original = null;
        if (value.original !== undefined && value.original !== null) {
          const given = value.original;
          if (typeof given !== 'object' || Array.isArray(given)) return fail(res, 400, 'bad_request');
          const decoded = brandLib.decodeBase64(given.data, brandLib.MAX_FAVICON_BYTES);
          if (decoded.error) return fail(res, ERROR_STATUS[decoded.error] || 400, decoded.error);
          original = { kind: given.kind, data: decoded.data };
        }
        const result = brand.setFavicon({ sizes, original }, who);
        log('info', { msg: 'brand: favicon upload', by: who, ok: result.ok, error: result.error });
        if (result.ok && audit) audit.record('favicon_changed', who, 'Favicon uploaded');
        return answer(res, result, result.size ? { size: result.size } : {});
      });
    }

    return post(req, res, (who, value) => {
      const result = brand.reset(value.slot, who);
      log('info', { msg: 'brand: reset', by: who, slot: value.slot, ok: result.ok, error: result.error });
      if (result.ok && audit) audit.record('brand_reset', who, `Reset to default: ${String(value.slot)}`);
      return answer(res, result);
    });
  }

  return { handles, handle };
}

module.exports = { PREFIX, MAX_BODY_BYTES, handles, createBrandRoutes };

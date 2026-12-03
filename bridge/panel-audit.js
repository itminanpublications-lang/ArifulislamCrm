'use strict';

// The bridge's audit rows for the /panel/audit page, for Chatwoot ADMINISTRATORS only (panel-admin.js).
//
//   GET /panel/api/audit?account_id=N&user=&kind=&from=&to=&limit=    {"events":[{at, kind, actor, summary, source}]}
//
// The rows of the Chatwoot side come from Chatwoot's own API (/api/v1/accounts/N/ariful/audit, same rule), the
// page puts the two together.

const { createAdminGuard } = require('./panel-admin');

const PREFIX = '/panel/api/audit';

function handles(pathname) {
  return pathname === PREFIX;
}

function createAuditRoutes({ chatwoot, audit, send, fail, deps }) {
  const admin = createAdminGuard({ chatwoot, fail, deps });

  async function handle(req, res, url) {
    if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
    const ok = await admin(req, res, url.searchParams.get('account_id'));
    if (!ok) return undefined;
    const q = url.searchParams;
    const events = audit.query({ user: q.get('user'), kind: q.get('kind'), from: q.get('from'), to: q.get('to'), limit: q.get('limit') });
    return send(res, 200, { events });
  }

  return { handles, handle };
}

module.exports = { PREFIX, handles, createAuditRoutes };

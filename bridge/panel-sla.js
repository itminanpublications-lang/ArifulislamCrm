'use strict';

// The SLA targets API of the CRM (see sla.js, sla-logic.js).
//
//   GET  /panel/api/sla?account_id=N                       {targets: {"<inbox id>": minutes}}  any person of the account
//   POST /panel/api/sla  {account_id, inbox_id, minutes}   minutes = whole number 1..10080, or null to remove  administrators only
//
// Who is who is asked of Chatwoot (panel-admin.js), never guessed. The timers and the breached list are worked
// out in the browser from Chatwoot's own conversation data and these targets.

const { createAdminGuard, createMemberGuard } = require('./panel-admin');

const PREFIX = '/panel/api/sla';
const ERROR_STATUS = { write_failed: 500, too_many: 409 };

function handles(pathname) {
  return pathname === PREFIX;
}

function createSlaRoutes({ chatwoot, sla, audit, send, fail, log, deps }) {
  const { readJsonBody } = deps;
  const admin = createAdminGuard({ chatwoot, fail, deps });
  const member = createMemberGuard({ chatwoot, fail, deps });

  async function handle(req, res, url) {
    if (req.method === 'GET') {
      const ok = await member(req, res, url.searchParams.get('account_id'));
      if (ok) send(res, 200, sla.view());
      return undefined;
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });

    const body = await readJsonBody(req);
    if (body.error) return fail(res, body.status, body.error);
    const ok = await admin(req, res, body.value.account_id);
    if (!ok) return undefined;
    const minutes = body.value.minutes === null ? null : body.value.minutes;
    const result = sla.set(body.value.inbox_id, minutes, ok.session.uid);
    log('info', { msg: 'sla: target saved', by: ok.session.uid, inbox_id: body.value.inbox_id, minutes, ok: result.ok, error: result.error });
    if (!result.ok) return fail(res, ERROR_STATUS[result.error] || 400, result.error);
    if (audit) {
      audit.record('sla_changed', ok.session.uid,
        minutes === null ? `SLA: first-response target removed for inbox ${body.value.inbox_id}` : `SLA: inbox ${body.value.inbox_id} first-response target ${minutes} min`);
    }
    return send(res, 200, result.view);
  }

  return { handles, handle };
}

module.exports = { PREFIX, handles, createSlaRoutes };

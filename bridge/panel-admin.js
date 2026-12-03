'use strict';

// Who is who is asked of Chatwoot, not guessed: the browser's own session headers are forwarded to Chatwoot's
// /api/v1/profile, and the role for THIS account is read from the answer.
// Used by the Meta settings page, the logo upload, the audit log, SLA targets and the order / performance /
// duplicate / template pages (panel-settings.js, panel-brand.js, panel-audit.js, panel-sla.js, panel-orders.js ...).
//
//   cross-site request            403
//   no session headers            401
//   wrong account                 400
//   session rejected by Chatwoot  401
//   Chatwoot not reachable        502
//   not allowed (by the guard)    404 (as if the page did not exist)
//
// Three guards: administrator only, administrator or Manager ("staff"), and any person of the account ("member").

// A Manager (Settings > Agents > Level) is a native "agent" whose permissions list, as Chatwoot's profile shows it,
// carries the manage permissions our overlay gives that level (chatwoot-image/overlay/lib/ariful_crm/roles.rb).
// An ordinary agent has the "agent" permission only. Not verified against a live profile answer.
const MANAGER_PERMISSIONS = ['report_manage', 'contact_manage'];

function isStaff(account) {
  if (!account) return false;
  if (account.role === 'administrator') return true;
  const permissions = Array.isArray(account.permissions) ? account.permissions : [];
  return MANAGER_PERMISSIONS.every((name) => permissions.includes(name));
}

function createGuard({ chatwoot, fail, deps }, mode) {
  const { readSession, isSameOrigin, toPositiveInt } = deps;

  // Returns { session, role, staff, userId, email, name } for an allowed person, or answers the request and returns null.
  return async function guard(req, res, accountIdValue) {
    if (!isSameOrigin(req.headers)) {
      fail(res, 403, 'cross_origin');
      return null;
    }
    const session = readSession(req.headers);
    if (!session) {
      fail(res, 401, 'no_session');
      return null;
    }
    if (toPositiveInt(accountIdValue) !== chatwoot.ACCOUNT_ID) {
      fail(res, 400, 'wrong_account');
      return null;
    }

    const answer = await chatwoot.getProfileAsAgent(session);
    if (answer.status === 401 || answer.status === 403) {
      fail(res, 401, 'session_rejected');
      return null;
    }
    if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') {
      fail(res, 502, 'chatwoot_unreachable');
      return null;
    }
    const accounts = Array.isArray(answer.body.accounts) ? answer.body.accounts : [];
    const mine = accounts.find((account) => account && toPositiveInt(account.id) === chatwoot.ACCOUNT_ID);
    if (!mine || (mode === 'administrator' && mine.role !== 'administrator') || (mode === 'staff' && !isStaff(mine))) {
      fail(res, 404, 'not_found');
      return null;
    }
    return {
      session,
      role: mine.role,
      staff: isStaff(mine),
      userId: toPositiveInt(answer.body.id),
      email: typeof answer.body.email === 'string' ? answer.body.email : session.uid,
      name: typeof answer.body.name === 'string' ? answer.body.name : ''
    };
  };
}

const createAdminGuard = (options) => createGuard(options, 'administrator');
// Any person of the account (administrator, Manager or agent): used where agents may read, e.g. the SLA targets.
const createMemberGuard = (options) => createGuard(options, 'member');
// Administrator or Manager.
const createStaffGuard = (options) => createGuard(options, 'staff');

module.exports = { createAdminGuard, createMemberGuard, createStaffGuard, isStaff, MANAGER_PERMISSIONS };

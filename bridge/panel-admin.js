'use strict';

// Who is a Chatwoot ADMINISTRATOR is asked of Chatwoot, not guessed: the browser's own session headers are
// forwarded to Chatwoot's /api/v1/profile, and the role for THIS account must be "administrator".
// Used by the Meta settings page and the logo upload (panel-settings.js, panel-brand.js).
//
//   cross-site request            403
//   no session headers            401
//   wrong account                 400
//   session rejected by Chatwoot  401
//   Chatwoot not reachable        502
//   not an administrator          404 (as if the page did not exist)

function createGuard({ chatwoot, fail, deps }, requireAdministrator) {
  const { readSession, isSameOrigin, toPositiveInt } = deps;

  // Returns { session } for an administrator (member when requireAdministrator is false), or answers the request and returns null.
  return async function admin(req, res, accountIdValue) {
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
    if (!mine || (requireAdministrator && mine.role !== 'administrator')) {
      fail(res, 404, 'not_found');
      return null;
    }
    return { session };
  };
}

const createAdminGuard = (options) => createGuard(options, true);
// Any person of the account (administrator, Manager or agent): used where agents may read, e.g. the SLA targets.
const createMemberGuard = (options) => createGuard(options, false);

module.exports = { createAdminGuard, createMemberGuard };

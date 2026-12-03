# Ariful Islam CRM: the audit log of this account, as JSON for the /panel/audit page.
#
#   GET /api/v1/accounts/:account_id/ariful/audit?user=&kind=&from=&to=&limit=
#
# Only an ADMINISTRATOR of the account may read it (everybody else gets 403). Rows are newest first;
# kinds are listed in ArifulCrm::AuditLog::KINDS. Super Admin sign-ins belong to no account and are only in
# the Super Admin console's own audit page.
class Api::V1::Accounts::ArifulAuditController < Api::V1::Accounts::BaseController
  before_action :ariful_require_administrator

  def index
    rows = ArifulCrm::AuditLog.query(
      account_id: Current.account.id,
      user: params[:user], kind: params[:kind], from: params[:from], to: params[:to], limit: params[:limit]
    )
    render json: { kinds: ArifulCrm::AuditLog::KINDS, events: rows }
  end

  private

  def ariful_require_administrator
    return if Current.account_user&.administrator?

    render json: { error: 'Only administrators can read the audit log' }, status: :forbidden
  end
end

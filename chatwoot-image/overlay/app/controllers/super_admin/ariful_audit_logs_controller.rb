# Super Admin > Audit log: every audit row of ours across all accounts (levels, roles, stages, labels, Super Admin
# sign-ins and account logins), with filters and a CSV download (?format=csv).
class SuperAdmin::ArifulAuditLogsController < SuperAdmin::ApplicationController
  include ArifulCrm::SuperAdminOnly

  def show
    @filters = params.permit(:user, :kind, :from, :to, :account_id).to_h.symbolize_keys
    @filters[:account_id] = @filters[:account_id].to_i if @filters[:account_id].to_s.match?(/\A\d+\z/)
    @filters.delete(:account_id) unless @filters[:account_id].is_a?(Integer)
    @filters[:limit] = request.format.csv? ? ArifulCrm::AuditLog::MAX_LIMIT : 300
    @rows = ArifulCrm::AuditLog.query(@filters)
    @kinds = ArifulCrm::AuditLog::KINDS

    respond_to do |format|
      format.html
      format.csv do
        send_data ArifulCrm::AuditLog.to_csv(@rows), type: 'text/csv; charset=utf-8',
                                                     filename: "audit-log-#{Time.zone.today}.csv"
      end
    end
  end
end

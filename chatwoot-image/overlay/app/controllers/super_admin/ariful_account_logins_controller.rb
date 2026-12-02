# POST /super_admin/accounts/:id/ariful_login: the "Login" button of an account row.
# Only for a signed-in Super Admin (everybody else: 404), CSRF-protected.
class SuperAdmin::ArifulAccountLoginsController < SuperAdmin::ApplicationController
  include ArifulCrm::SuperAdminOnly

  def create
    account = Account.find_by(id: params[:id])
    return head :not_found if account.nil?

    url = ArifulCrm::AccountLogin.perform(account: account, super_admin: current_super_admin, ip: request.remote_ip)
    if url.nil?
      return redirect_to super_admin_accounts_path, alert: "#{account.name} has no administrator to log in as."
    end

    # `head ... location:`, not redirect_to: redirect_to writes the whole URL, one-time token included, to the log.
    head :see_other, location: url
  end
end

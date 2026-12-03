# Super Admin > Roles (Ariful Islam CRM). Shows every user of every account with
# their level, lets a Super Admin switch an agent between Agent and Manager, and
# shows what each role can access. Administrators keep their native role.
class SuperAdmin::ArifulRolesController < SuperAdmin::ApplicationController
  include ArifulCrm::SuperAdminOnly

  def show
    @accounts = Account.order(:id).includes(account_users: :user)
    @matrix = ArifulCrm::RoleMatrix.rows
    @permissions = ArifulCrm::RoleMatrix::ROLES.index_with { |role| ArifulCrm::RoleMatrix.permissions_for(role) }
  end

  def update
    account = Account.find_by(id: params[:account_id])
    account_user = account&.account_users&.find_by(user_id: params[:user_id])
    level = params[:level].to_s

    return back(alert: 'That user is not in that account.') if account_user.nil?
    return back(alert: 'Administrators keep their Chatwoot role; change it in Chatwoot.') if account_user.administrator?
    return back(alert: 'Choose Agent or Manager.') unless ArifulCrm::Roles::SETTABLE_LEVELS.include?(level)

    before = ArifulCrm::Roles.level_of(account_user)
    ArifulCrm::Roles.set_level!(account, account_user.user_id, level)
    ArifulCrm::AuditLog.record_level(account: account, actor: current_super_admin, target_user: account_user.user,
                                     from: before, to: level, ip: request.remote_ip)
    Rails.logger.info("[ariful_crm] roles: super admin #{current_super_admin.id} set user #{account_user.user_id} to #{level} in account #{account.id}")
    back(notice: "#{account_user.user.name} is now #{level.capitalize} in #{account.name}.")
  end

  private

  def back(flash_options)
    redirect_to super_admin_ariful_roles_path, flash_options
  end
end

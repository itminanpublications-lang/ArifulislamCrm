# Ariful Islam CRM: the logic behind Settings > Agents > "Level" (Administrator / Manager / Agent).
#
# The dashboard's own Agents page only knows two native roles. Our dropdown (bridge/panel/agents-manager.js)
# shows three levels and saves through ArifulCrm::LevelsApi, called by
# Api::V1::Accounts::ArifulLevelsController, which only an administrator of the account may use.
#
#   administrator -> native role administrator, no stored level
#   manager       -> native role agent + Account#internal_attributes['ariful_crm']['levels'][user_id] = 'manager'
#   agent         -> native role agent, no stored level
#
# No migration: levels live in the key ArifulCrm::Roles already uses.
module ArifulCrm
  module LevelsApi
    LEVELS = [Roles::ADMINISTRATOR, Roles::MANAGER, Roles::AGENT].freeze

    module_function

    # Every person of the account with their current level.
    def list(account)
      account.account_users.includes(:user).order(:id).map do |account_user|
        {
          user_id: account_user.user_id,
          email: account_user.user.email,
          name: account_user.user.name,
          role: account_user.role,
          level: Roles.level_of(account_user)
        }
      end
    end

    # Returns { status:, body: }. `actor` is the administrator's AccountUser.
    def apply(account:, actor:, level:, user_id: nil, email: nil, ip: nil)
      level = level.to_s
      return failure(422, 'invalid_level') unless LEVELS.include?(level)

      target = find_target(account, user_id, email)
      return failure(404, 'not_found') if target.nil?
      return failure(409, 'self_change') if target.user_id == actor.user_id && level != Roles::ADMINISTRATOR
      return failure(409, 'last_administrator') if target.administrator? && level != Roles::ADMINISTRATOR && last_administrator?(account, target)

      before = Roles.level_of(target)
      # One "level_changed" row below instead of a second "role_changed" row from the AccountUser hook. The hook runs
      # when the transaction commits, so the suppression has to wrap the whole transaction.
      AuditLog.suppress do
        ActiveRecord::Base.transaction { change_level!(account, target, level) }
      end
      AuditLog.record_level(account: account, actor: actor.user, target_user: target.user, from: before, to: level, ip: ip)

      Rails.logger.info("[ariful_crm] levels: administrator #{actor.user_id} set user #{target.user_id} to #{level} in account #{account.id}")
      current = AccountUser.find_by(id: target.id)
      { status: 200, body: { user_id: target.user_id, email: target.user.email, role: current.role, level: Roles.level_of(current) } }
    rescue ActiveRecord::RecordInvalid => e
      failure(422, 'invalid', e.message)
    end

    def change_level!(account, target, level)
      if level == Roles::ADMINISTRATOR
        target.update!(role: :administrator) unless target.administrator?
        Roles.clear_level!(account, target.user_id)
      else
        target.update!(role: :agent) if target.administrator?
        Roles.set_level!(account, target.user_id, level)
      end
    end

    def find_target(account, user_id, email)
      scope = account.account_users.includes(:user)
      return scope.find_by(user_id: user_id) if user_id.to_s.match?(/\A\d+\z/)

      address = email.to_s.strip.downcase
      return nil if address.empty?

      scope.joins(:user).find_by('LOWER(users.email) = ?', address)
    end

    def last_administrator?(account, target)
      account.account_users.where(role: :administrator).where.not(id: target.id).none?
    end

    def failure(status, code, message = nil)
      body = { error: code }
      body[:message] = message if message
      { status: status, body: body }
    end
  end
end

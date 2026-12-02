# Ariful Islam CRM: the "Manager" level.
#
# Chatwoot's community edition knows two roles per account: agent and
# administrator. A Manager is a NATIVE AGENT plus a level kept in our own key of
# Account#internal_attributes (a JSON column that already exists), per user id:
#
#   account.internal_attributes['ariful_crm']['levels'] = { '<user id>' => 'manager' }
#
# Nobody is a Manager until one is set here, so the default for everyone is the
# native role. An administrator stays an administrator whatever is stored.
# No database migration; this file is our own code.
module ArifulCrm
  module Roles
    KEY = 'ariful_crm'.freeze
    MANAGER = 'manager'.freeze
    AGENT = 'agent'.freeze
    ADMINISTRATOR = 'administrator'.freeze
    SETTABLE_LEVELS = [AGENT, MANAGER].freeze

    # Permission names the dashboard already understands (its routes and menus
    # check them). Conversation visibility is left as it is for agents.
    MANAGER_PERMISSIONS = %w[agent report_manage contact_manage knowledge_base_manage].freeze

    module_function

    def levels(account)
      data = account&.internal_attributes
      section = data.is_a?(Hash) ? data[KEY] : nil
      levels = section.is_a?(Hash) ? section['levels'] : nil
      levels.is_a?(Hash) ? levels : {}
    end

    # 'administrator', 'manager' or 'agent' (nil when there is no account user).
    def level_of(account_user)
      return nil if account_user.nil?
      return ADMINISTRATOR if account_user.administrator?

      levels(account_user.account)[account_user.user_id.to_s] == MANAGER ? MANAGER : AGENT
    end

    def manager?(account_user)
      level_of(account_user) == MANAGER
    end

    # level: 'manager' or 'agent' (agent removes the entry).
    def set_level!(account, user_id, level)
      raise ArgumentError, "level must be one of #{SETTABLE_LEVELS.join(', ')}" unless SETTABLE_LEVELS.include?(level.to_s)

      account.with_lock do
        attributes = (account.internal_attributes || {}).deep_dup
        section = attributes[KEY].is_a?(Hash) ? attributes[KEY] : {}
        levels = section['levels'].is_a?(Hash) ? section['levels'] : {}
        if level.to_s == MANAGER
          levels[user_id.to_s] = MANAGER
        else
          levels.delete(user_id.to_s)
        end
        attributes[KEY] = section.merge('levels' => levels)
        account.update!(internal_attributes: attributes)
      end
      level.to_s
    end

    def clear_level!(account, user_id)
      return unless levels(account).key?(user_id.to_s)

      set_level!(account, user_id, AGENT)
    end
  end
end

# Prepended to AccountUser (see ArifulCrm::Extensions).
#   * permissions: a Manager gets the manage permissions the dashboard knows;
#     agents and administrators are unchanged (super).
#   * a new agent/manager, or a role change to agent, joins every inbox.
#   * a removed account user loses the stored level.
module ArifulCrm
  module AccountUserExtension
    def self.prepended(base)
      base.after_create_commit :ariful_join_inboxes_after_create
      base.after_update_commit :ariful_join_inboxes_after_role_change, if: :saved_change_to_role?
      base.after_update_commit :ariful_audit_role_change, if: :saved_change_to_role?
      base.after_destroy_commit :ariful_forget_level
    end

    def permissions
      return super unless ArifulCrm::Roles.manager?(self)

      ArifulCrm::Roles::MANAGER_PERMISSIONS.dup
    end

    private

    def ariful_audit_role_change
      ArifulCrm::AuditLog.record_role(self)
    rescue StandardError => e
      Rails.logger.error("[ariful_crm] audit role change failed: #{e.class}: #{e.message}")
    end

    def ariful_join_inboxes_after_create
      ariful_join_inboxes
    end

    def ariful_join_inboxes_after_role_change
      ariful_join_inboxes
    end

    def ariful_join_inboxes
      ArifulCrm::AutoInboxMembership.safely('add to inboxes') do
        ArifulCrm::AutoInboxMembership.add_account_user_to_inboxes(self)
      end
    end

    def ariful_forget_level
      # read the account again: this object may hold a copy from before the level was set
      fresh = Account.find_by(id: account_id)
      ArifulCrm::Roles.clear_level!(fresh, user_id) if fresh
    rescue StandardError => e
      Rails.logger.error("[ariful_crm] forget level failed: #{e.class}: #{e.message}")
    end
  end
end

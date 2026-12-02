# Ariful Islam CRM: agents and managers are members of every inbox of their
# account without anyone having to tick "Collaborators" by hand. Chatwoot shows
# an agent only the conversations of the inboxes they belong to.
#
# Switch: ARIFUL_AUTO_INBOX_MEMBERSHIP (default true; false, 0, no, off turn it
# off). Everything here is idempotent: a membership that exists is left alone.
# Administrators are not added; they see every inbox already.
module ArifulCrm
  module AutoInboxMembership
    OFF_VALUES = %w[false 0 no off].freeze

    module_function

    def enabled?
      !OFF_VALUES.include?(ENV.fetch('ARIFUL_AUTO_INBOX_MEMBERSHIP', 'true').to_s.strip.downcase)
    end

    # Returns how many memberships were created.
    def add_account_user_to_inboxes(account_user)
      return 0 unless enabled?
      return 0 if account_user.nil? || !account_user.agent? || account_user.account.nil?

      account_user.account.inboxes.sum { |inbox| ensure_member(inbox, account_user.user_id) }
    end

    def add_agents_to_inbox(inbox)
      return 0 unless enabled?
      return 0 if inbox.nil? || inbox.account.nil?

      inbox.account.account_users.agent.sum { |account_user| ensure_member(inbox, account_user.user_id) }
    end

    # For an account that already exists (used by the tests and by hand).
    def sync_account!(account)
      return 0 unless enabled?

      account.account_users.agent.sum { |account_user| add_account_user_to_inboxes(account_user) }
    end

    def ensure_member(inbox, user_id)
      return 0 if InboxMember.exists?(inbox_id: inbox.id, user_id: user_id)

      InboxMember.create!(inbox_id: inbox.id, user_id: user_id)
      1
    rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
      0
    end

    # A membership problem must never break creating an agent or an inbox.
    def safely(what)
      yield
    rescue StandardError => e
      Rails.logger.error("[ariful_crm] #{what} failed: #{e.class}: #{e.message}")
      0
    end
  end
end

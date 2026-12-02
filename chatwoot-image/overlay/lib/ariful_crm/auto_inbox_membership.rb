# Ariful Islam CRM: agents and managers are members of every inbox of their
# account without anyone having to tick "Collaborators" by hand. Chatwoot shows
# an agent only the conversations of the inboxes they belong to.
#
# Switch: ARIFUL_AUTO_INBOX_MEMBERSHIP (default true; false, 0, no, off turn it
# off). Everything here is idempotent: a membership that exists is left alone.
# Administrators are not added; they see every inbox already.
#
# The lists of inboxes and agents are always read from the database (never from
# an association an object may have cached), so a stale object cannot miss one.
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
      return 0 if account_user.nil? || !account_user.agent?

      Inbox.where(account_id: account_user.account_id).pluck(:id).sum do |inbox_id|
        ensure_member(inbox_id, account_user.user_id)
      end
    end

    def add_agents_to_inbox(inbox)
      return 0 unless enabled?
      return 0 if inbox.nil? || inbox.account_id.nil?

      AccountUser.agent.where(account_id: inbox.account_id).pluck(:user_id).sum do |user_id|
        ensure_member(inbox.id, user_id)
      end
    end

    # For an account that already exists (used by the tests and by hand).
    def sync_account!(account)
      return 0 unless enabled?

      inbox_ids = Inbox.where(account_id: account.id).pluck(:id)
      user_ids = AccountUser.agent.where(account_id: account.id).pluck(:user_id)
      user_ids.sum { |user_id| inbox_ids.sum { |inbox_id| ensure_member(inbox_id, user_id) } }
    end

    def ensure_member(inbox_id, user_id)
      return 0 if InboxMember.exists?(inbox_id: inbox_id, user_id: user_id)

      InboxMember.create!(inbox_id: inbox_id, user_id: user_id)
      1
    rescue ActiveRecord::RecordNotUnique
      0
    rescue ActiveRecord::RecordInvalid => e
      Rails.logger.warn("[ariful_crm] membership not created (inbox #{inbox_id}, user #{user_id}): #{e.message}")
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

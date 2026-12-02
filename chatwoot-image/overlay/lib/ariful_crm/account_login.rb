# Super Admin "Login" on an account row: a passwordless login as the account's
# first administrator, using Chatwoot's own impersonation link, plus a row in the
# audits table (Audited::Audit, which already exists; no migration).
#
# The one-time token is never logged: it only travels in the Location header of
# the response (the caller must use `head ... location:`, not `redirect_to`,
# because redirect_to logs the whole URL).
module ArifulCrm
  module AccountLogin
    ACTION = 'ariful_login_as'.freeze

    module_function

    # The earliest administrator of the account, or nil.
    def administrator_of(account)
      account.account_users.administrator.order(:created_at, :id).first&.user
    end

    # Returns the URL to send the super admin to, or nil when the account has no
    # administrator. Writes the audit row and a log line (without the token).
    def perform(account:, super_admin:, ip:)
      user = administrator_of(account)
      return nil if user.nil?

      url = "#{user.generate_sso_link_with_impersonation(super_admin)}&sso_account_id=#{account.id}"
      record(account: account, user: user, super_admin: super_admin, ip: ip)
      ImpersonationLogger.log('link_created', user: user, super_admin_id: super_admin.id, ip: ip, via: 'account_row')
      url
    end

    def record(account:, user:, super_admin:, ip:)
      Audited::Audit.create!(
        auditable_id: account.id,
        auditable_type: 'Account',
        associated_id: user.id,
        associated_type: 'User',
        user_id: super_admin.id,
        user_type: 'User',
        username: super_admin.email,
        action: ACTION,
        audited_changes: {
          'super_admin_id' => super_admin.id,
          'super_admin_email' => super_admin.email,
          'as_user_id' => user.id,
          'as_user_email' => user.email,
          'account_id' => account.id,
          'account_name' => account.name
        },
        comment: "Super Admin #{super_admin.email} logged in as #{user.email} (account #{account.id})",
        remote_address: ip.to_s
      )
    end

    # Newest first.
    def recent(limit = 200)
      Audited::Audit.where(action: ACTION).order(id: :desc).limit(limit).map do |audit|
        changes = audit.audited_changes.is_a?(Hash) ? audit.audited_changes : {}
        {
          at: audit.created_at,
          super_admin: changes['super_admin_email'] || audit.username,
          as_user: changes['as_user_email'],
          account_id: audit.auditable_id,
          account_name: changes['account_name'],
          ip: audit.remote_address
        }
      end
    end
  end
end

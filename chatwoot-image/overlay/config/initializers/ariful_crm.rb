# Ariful Islam CRM overlay (not part of Chatwoot). Applies our own code from
# lib/ariful_crm/ on top of the stock classes: the Manager level, automatic inbox
# membership, and two Super Admin pages plus a Login button on account rows.
# No core file is edited.

# Routes are added before Chatwoot's own are drawn, so nothing can shadow them.
# Only strings are used here: the controllers load later.
Rails.application.routes.prepend do
  # The Agents page "Level" dropdown (Administrator / Manager / Agent). Administrators only; see
  # app/controllers/api/v1/accounts/ariful_levels_controller.rb.
  get '/api/v1/accounts/:account_id/ariful/levels', to: 'api/v1/accounts/ariful_levels#index', defaults: { format: 'json' }
  patch '/api/v1/accounts/:account_id/ariful/levels', to: 'api/v1/accounts/ariful_levels#update', defaults: { format: 'json' }

  # Our audit log (who changed what, when). Administrators only; see ArifulCrm::AuditLog.
  get '/api/v1/accounts/:account_id/ariful/audit', to: 'api/v1/accounts/ariful_audit#index', defaults: { format: 'json' }

  devise_scope :super_admin do
    namespace :super_admin do
      get 'ariful/roles', to: 'ariful_roles#show', as: :ariful_roles
      post 'ariful/roles', to: 'ariful_roles#update'
      get 'ariful/login_log', to: 'ariful_login_logs#show', as: :ariful_login_log
      get 'ariful/audit_log', to: 'ariful_audit_logs#show', as: :ariful_audit_log
      post 'accounts/:id/ariful_login', to: 'ariful_account_logins#create', as: :ariful_account_login
    end
  end
end

# A Super Admin signing in to the console is written to the audit log. Never breaks the sign-in.
Warden::Manager.after_authentication do |super_admin, auth, opts|
  Rails.logger.info("[ariful_crm] sign-in hook: #{super_admin.class} scope=#{opts[:scope]}")
  next unless opts[:scope].to_s == 'super_admin' || super_admin.is_a?(SuperAdmin)

  row = ArifulCrm::AuditLog.record_super_admin_login(super_admin, auth.request.ip)
  Rails.logger.info("[ariful_crm] sign-in hook: audit row #{row&.id.inspect} written")
rescue StandardError => e
  Rails.logger.error("[ariful_crm] super admin login audit failed: #{e.class}: #{e.message}")
end

Rails.application.config.to_prepare do
  ArifulCrm::Extensions.apply!
end

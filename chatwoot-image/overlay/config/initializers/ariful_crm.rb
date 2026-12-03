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

  devise_scope :super_admin do
    namespace :super_admin do
      get 'ariful/roles', to: 'ariful_roles#show', as: :ariful_roles
      post 'ariful/roles', to: 'ariful_roles#update'
      get 'ariful/login_log', to: 'ariful_login_logs#show', as: :ariful_login_log
      post 'accounts/:id/ariful_login', to: 'ariful_account_logins#create', as: :ariful_account_login
    end
  end
end

Rails.application.config.to_prepare do
  ArifulCrm::Extensions.apply!
end

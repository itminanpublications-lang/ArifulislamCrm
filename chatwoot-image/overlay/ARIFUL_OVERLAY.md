# Overlay

Files in `chatwoot-image/overlay/` are copied into `/app` of our Chatwoot image on
top of the stock community-edition files. Our own code only; no file from
Chatwoot's `enterprise/` directory, no secrets, and Chatwoot's `/app/LICENSE` is
not touched.

Stage B1 (this overlay):
- `config/initializers/ariful_crm.rb`: applies the prepends in `to_prepare`.
- `lib/ariful_crm/roles.rb`: the Manager level (stored in `Account#internal_attributes`).
- `lib/ariful_crm/account_user_extension.rb`: Manager permissions, join inboxes.
- `lib/ariful_crm/inbox_extension.rb`: a new inbox gets every agent and manager.
- `lib/ariful_crm/auto_inbox_membership.rb`: the idempotent membership logic.
- `lib/ariful_crm/policy_extensions.rb`: what a Manager may do (reports, contact
  import/export, knowledge-base articles and categories).
- `lib/ariful_crm/extensions.rb`: the list of prepends.

No core file is edited and there is no database migration. See `docs/manager-role.md`.

Stage B2 + C (Super Admin), all under `app/` and `lib/` of the overlay:
- `app/controllers/super_admin/ariful_roles_controller.rb` + `app/views/super_admin/ariful_roles/`:
  the Roles page (levels per user, Agent <-> Manager, read-only access matrix).
- `app/controllers/super_admin/ariful_login_logs_controller.rb` + view: the Login log.
- `app/controllers/super_admin/ariful_account_logins_controller.rb`: the Login button's action.
- `app/views/super_admin/accounts/_collection.html.erb`: a copy of Chatwoot's partial with
  one added button on account rows.
- `lib/ariful_crm/{super_admin_only,role_matrix,account_login,super_admin_navigation}.rb`.
- `config/initializers/ariful_crm.rb` also adds the four routes (prepended, before Chatwoot's own).
See `docs/super-admin-roles-and-login.md`.

Stage D (image 4.20.2-ce.4: branding, Agents Level endpoint):
- `lib/ariful_crm/branding.rb`: the product name (`ArifulCrm::Branding::NAME`) used by the Super Admin views.
- `app/views/super_admin/application/{_brand,_standalone,_javascript,_help_link,_favicons}.html.erb`,
  `app/views/layouts/super_admin/application.html.erb`, `app/views/super_admin/settings/{show,_upgrade_button_community}.html.erb`:
  copies of Chatwoot's views with the Chatwoot name, GitHub/Discord/sales links, the support chat widget
  and the "Switch to Enterprise edition" button removed. Each file starts with a note saying so.
- `config/locales/zz_ariful_brand.en.yml`: the English texts of `en.yml` that say "Chatwoot", reworded.
- `lib/ariful_crm/levels_api.rb` + `app/controllers/api/v1/accounts/ariful_levels_controller.rb` + two routes:
  the Agents page "Level" dropdown saves here (administrators only, no migration). See `docs/agents-level-dropdown.md`.
- The dashboard (Vue app) is NOT rebuilt: its text and paywall prompts are changed by `bridge/panel/*.js`
  through DASHBOARD_SCRIPTS. See `docs/branding-coverage.md`.

Image 4.20.2-ce.5 (mails, all languages, audit log):
- `app/views/layouts/mailer/base.liquid`, `app/views/mailers/administrator_notifications/**/*.liquid`,
  `app/views/devise/mailer/confirmation_instructions.html.erb`: copies of Chatwoot's mail templates with the name removed.
- `lib/ariful_crm/mailer_brand.rb`: rebrands mail subjects; `lib/ariful_crm/extensions.rb` also sets the default sender.
- `config/initializers/ariful_i18n_brand.rb` + `Branding.rebrand_translations!`: scrubs "Chatwoot" in every language at boot.
- `lib/ariful_crm/audit_log.rb`, `conversation_audit.rb`, `i18n_brand.rb`, `app/controllers/api/v1/accounts/ariful_audit_controller.rb`,
  `app/controllers/super_admin/ariful_audit_logs_controller.rb` + view, two routes, a Warden hook for Super Admin
  sign-ins, hooks on Conversation / AccountUser: our own audit log (`docs/audit-log.md`). Uses the existing audits
  table, no migration.

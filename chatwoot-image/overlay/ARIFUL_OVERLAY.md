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

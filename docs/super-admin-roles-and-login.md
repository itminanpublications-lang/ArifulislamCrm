# Super Admin: Roles page, Login button, Login log (stages B2 + C)

Part of our own Chatwoot image (`chatwoot-image/overlay/`). Only a signed-in Super
Admin can use any of it; everybody else gets a plain 404. Every POST is
CSRF-protected. No database migration, no core file edited.

## Roles (`/super_admin/ariful/roles`, sidebar "Roles")

- Every account, every user, their level: Administrator (native), Manager or Agent.
- A dropdown and Save switch an **agent** between Agent and Manager. The level is
  stored exactly like stage B1: `Account.internal_attributes['ariful_crm']['levels']`.
  The change shows in the permissions the dashboard receives after the person
  reloads. Administrators cannot be changed here (they keep their Chatwoot role).
- A read-only table of what Administrator, Manager and Agent can access. It is not
  typed by hand: each row asks the real Chatwoot policies (with our prepends) about a
  stand-in user of each level.

## Login button (accounts list, every account row)

- Button "Login" on each account row (not on the nested lists of an account page).
  It opens a new tab.
- The action picks the account's **first administrator** (earliest created), builds
  Chatwoot's own passwordless impersonation link (`generate_sso_link_with_impersonation`)
  and adds `sso_account_id=<account id>`, so the dashboard opens on that account.
  An account with no administrator shows a message and does nothing.
- The redirect is sent with `head :see_other, location:` and not `redirect_to`, because
  `redirect_to` writes the full URL, one-time token included, into the Rails log.
  The existing impersonation log line (`[SUPER_ADMIN_IMPERSONATION] link_created ...`)
  has no token.

## Login log (`/super_admin/ariful/login_log`, sidebar "Login log")

Each Login writes one row to `Audited::Audit` (the `audits` table that already exists):
action `ariful_login_as`, the account, the user logged in as, the Super Admin (id and
email), the IP and the time. The page lists the last 200, newest first.

## Checks

`chatwoot-image/test/ariful_super_admin_check.rb` runs in the "Build Chatwoot image"
workflow against the built image with real Rails, Postgres and Redis, over real
requests: non-super-admins are refused, a level change saves and shows in the
permissions, CSRF is enforced, Login redirects to the first administrator and writes an
audit row, the token is not in the log, and the pages list what they should.

## Not verified

Not seen in a real browser: the layout uses only classes already in Chatwoot's Super
Admin stylesheet (existing button, card, table and badge partials, the `select` style and
icons already used elsewhere), so it should look like the other pages, but that was not
looked at. The Login button opens the CRM's own `/app/login?...` link; whether the
dashboard lands on the chosen account for a user who belongs to several accounts is
based on reading the login code, not tried. The prepended sidebar helper relies on
Ruby 3's behaviour for `prepend` on an already-included module; the check looks for the
two sidebar links in the rendered page.

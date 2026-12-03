# Manager role (stage B1)

Part of our own Chatwoot image (`chatwoot-image/overlay/`). Chatwoot's community
edition has two roles, agent and administrator. A **Manager** is a native agent
plus a level kept in our own key of `Account#internal_attributes`:

```json
{ "ariful_crm": { "levels": { "<user id>": "manager" } } }
```

Nobody is a Manager until it is set, so everyone keeps their native role. An
administrator stays an administrator whatever is stored. No database migration.

## What each role gets

| | Administrator | Manager | Agent |
|---|---|---|---|
| Permissions sent to the dashboard | `administrator` | `agent`, `report_manage`, `contact_manage`, `knowledge_base_manage` | `agent` |
| Conversations of their inboxes | all inboxes | their inboxes | their inboxes |
| Reports | yes | yes | no |
| Contacts: import, export | yes | yes | no |
| Contacts: delete | yes | no | no |
| Knowledge base articles and categories | yes | yes | no |
| Settings (agents, inboxes, automation, portals, account) | yes | no | no |

The dashboard already hides or shows its menus from these permission names, so no
frontend change is needed. The backend checks are our own prepended policies
(`ReportPolicy`, `ContactPolicy`, `ArticlePolicy`, `CategoryPolicy`); the data
import/export policies follow `ContactPolicy`. Conversation-visibility names
(`conversation_manage`, ...) are deliberately not added.

## Setting a level: the Agents page dropdown

Settings > Agents now has a **Level** dropdown (Administrator / Manager / Agent) in the add form and in the edit
form, and the people list shows "Manager" for a Manager. See `docs/agents-level-dropdown.md` (needs the image
`4.20.2-ce.4` and the DASHBOARD_SCRIPTS lines of `docs/dashboard-scripts-ui-tweaks.md`). The Super Admin
Roles page still works as before.

## Setting a level from a console (still possible)

In a Rails console or runner of the new image:

```ruby
account = Account.find(1)
ArifulCrm::Roles.set_level!(account, User.find_by(email: 'someone@example.com').id, 'manager')
ArifulCrm::Roles.set_level!(account, User.find_by(email: 'someone@example.com').id, 'agent') # back to agent
```

The person must be an agent in that account. They see the change after reloading
the dashboard (permissions are read at login/profile load).

## Automatic inbox membership

Chatwoot shows an agent only the conversations of the inboxes they belong to.
With `ARIFUL_AUTO_INBOX_MEMBERSHIP` (default `true`; `false`, `0`, `no`, `off`
disable it):
- a new agent or manager joins every inbox of the account;
- a new inbox gets every agent and manager;
- an administrator who becomes an agent joins every inbox.

Administrators are not added (they see every inbox). It never creates a duplicate,
and a failure is logged and never blocks creating the agent or inbox. Existing
accounts are caught up with `ArifulCrm::AutoInboxMembership.sync_account!(account)`.

## Tests

`chatwoot-image/test/ariful_roles_check.rb` runs in the "Build Chatwoot image"
workflow inside the built image, against a real Rails, Postgres and Redis: the
permission lists, the policies, and the automatic membership.

## Not verified

Run only in CI so far, not in the live CRM. The dashboard's menu behaviour for
these permission names comes from reading its v4.20.2 source. Whether Chatwoot's
"Agents" screen still shows a Manager as "Agent" (it does not know the level) is
expected, not checked. Anything that needs a Manager to open a settings page that
is administrator-only needs the frontend rebuild (stage A3).

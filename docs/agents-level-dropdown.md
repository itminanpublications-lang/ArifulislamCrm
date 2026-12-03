# Settings > Agents: the Level dropdown (Administrator / Manager / Agent)

Chatwoot's community Agents page only knows two roles. Our dashboard script adds a third choice, **Manager**,
using the level that `docs/manager-role.md` describes. Nothing is rebuilt and nothing is migrated.

## What the person sees

- **Add agent** form: next to Role there is a **Level** dropdown: Administrator, Manager, Agent (default Agent).
- **Edit** (the pencil on a row): the same dropdown, starting on the person's current level.
- The people list shows **Manager** in the role column for managers.
- A small message appears after saving ("Level saved: Manager") or, if it failed, why (plain words).
- Only an administrator can change a level. Anyone else gets 403 from the endpoint, never sees the dropdown, and
  Chatwoot's own page works as before.

## How it works

| Level | Native role (Chatwoot) | Stored level |
|---|---|---|
| Administrator | `administrator` | none |
| Manager | `agent` | `Account#internal_attributes['ariful_crm']['levels'][user_id] = 'manager'` |
| Agent | `agent` | none |

1. `bridge/panel/agents-manager.js` puts a three-level select next to Chatwoot's Role select and hides the native
   one. Choosing a level drives the native select (Administrator -> `administrator`, Manager/Agent -> `agent`), so
   Chatwoot's own **Save** still creates / updates the person.
2. After Chatwoot saved, the script calls our endpoint (add form: only for Manager; edit form: only when the level
   changed). On "Add agent" the person may not exist for a second, so a 404 is retried for a few seconds.
3. The endpoint is in the Rails overlay: `GET|PATCH /api/v1/accounts/:account_id/ariful/levels`
   (`app/controllers/api/v1/accounts/ariful_levels_controller.rb`, `lib/ariful_crm/levels_api.rb`). It uses
   Chatwoot's own sign-in and answers 403 unless the caller is an administrator of that account.
   `PATCH {email|user_id, level}`:
   - 422 `invalid_level`; 404 `not_found` (also for a person of another account);
   - 409 `self_change`: an administrator cannot lower their own level;
   - 409 `last_administrator`: the last administrator cannot be lowered;
   - 200 `{user_id,email,role,level}`.

## What you need to do (nothing was applied to the live system)

1. Deploy the image `4.20.2-ce.4` (built by `.github/workflows/build-chatwoot.yml`).
2. Set `DASHBOARD_SCRIPTS` to the twelve lines of `docs/dashboard-scripts-ui-tweaks.md` (or run
   `setup/part_h_frontend_config.rb`).
3. Hard-refresh the dashboard.

## Not verified

- **The real Agents page.** The script finds the Role select by its two options (`administrator`, `agent`) inside a
  `<form>`, the email by `input[type=email]`, and the person of an edit form from the row whose button was clicked
  (the edit form has no email field). That was read from Chatwoot v4.20.2's source (`AddAgent.vue`, `EditAgent.vue`,
  `Index.vue`), tested with a fake page, **not** in a real browser. If a part is not found, nothing is changed and
  Chatwoot's own page keeps working (but then there is no Manager choice).
- **The endpoint in a real Rails** is checked in CI (`chatwoot-image/test/ariful_levels_check.rb`): 401/403 for
  non-administrators, all level changes, the refusals. Not checked against the live installation.
- The people list text is changed by replacing the role text; a Vue re-render may put the old word back for a moment,
  the script puts "Manager" back at its next look (about every 1.5 s).

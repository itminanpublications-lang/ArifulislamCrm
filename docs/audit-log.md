# Audit log (our own, image 4.20.2-ce.5)

Who changed what, and when. Chatwoot's own audit-log screen is an enterprise feature and is **not** used or unlocked;
this is our own code. Only administrators see it.

## What is recorded

| Kind | When | Recorded by |
|---|---|---|
| Level changed | Administrator / Manager / Agent set on Settings > Agents, or by a Super Admin on the Roles page | Rails overlay |
| Role changed | the native role changed any other way (Chatwoot's own Agents page) | Rails overlay |
| Stage changed | `meta_lead_stage` of a conversation changed (from -> to) | Rails overlay |
| Labels changed | labels added or removed on a conversation | Rails overlay |
| Super Admin sign-in | a Super Admin signs in to the Super Admin console | Rails overlay (Warden hook) |
| Super Admin login as | a Super Admin used "Login" on an account row | Rails overlay (existing) |
| Settings changed | the Meta settings (dry run, test mode, test event code) saved on `/panel/settings` | bridge |
| Logo / favicon uploaded, reset | the logo upload on `/panel/settings` | bridge |
| SLA target changed | a first-response target set or removed (`docs/sla.md`) | bridge |
| Contacts merged | two duplicate contacts merged on `/panel/duplicates` (`docs/orders-journey-people.md`) | bridge |
| WhatsApp template submitted / sent | a template submitted to Meta, or a template / quick-reply / form message sent from a conversation | bridge |

Every row has the time (UTC), the person (email), what changed, and for Rails rows the IP address.

Nothing secret is written: for the Meta test event code only "changed / cleared" is recorded, never its value, and no
token or secret is ever involved.

## Where to read it

- **Administrators of an account:** `/panel/audit?account_id=N` (a link "Open the audit log" on `/panel/settings`).
  Filters: user (email or name part), kind, from and to dates. **Download CSV** saves exactly the rows on screen.
  It joins the bridge's rows with Chatwoot's own rows (`GET /api/v1/accounts/N/ariful/audit`, administrators only,
  everybody else gets 403). If the image is older than 4.20.2-ce.5 the page says the Chatwoot rows are missing and still
  shows the bridge rows.
- **Super Admin:** *Audit log* in the Super Admin menu (`/super_admin/ariful/audit_log`), all accounts, with the
  same filters, an account id filter, and `Download CSV`. Includes Super Admin sign-ins, which belong to no account.

Agents and Managers get "not found" on the page and 403 from the API.

## How it works

- Rails rows go to the existing `audits` table (`Audited::Audit`, no migration), with an action that starts with
  `ariful.` (the older "Login as" rows keep `ariful_login_as`). `ArifulCrm::AuditLog` writes and reads them.
- The person is `Current.user` (the signed-in agent of that request). A change made by a background job or an
  automation has no person and shows as "system".
- A level change from our dropdown writes **one** "Level changed" row; the native role change it causes is not written
  a second time.
- Recording never breaks the action it records: a failure is logged and ignored.
- The bridge keeps its rows in `/state/audit.jsonl` (one line each, newest 5000 kept, the file is rewritten without
  the oldest when it grows past that). Set `AUDIT_FILE` to move it.
- CSV cells that start with `=`, `+`, `-`, `@`, a tab or a return get a leading quote, so a spreadsheet does not run
  them as a formula.

## Limits (honest)

- Only changes made after 4.20.2-ce.5 is running (and, for the bridge, after the new bridge is running) are recorded.
- Stage and label changes are recorded from the conversation save. A change made directly in the database, or by a
  Rails console without `Current.user`, shows as "system" or not at all.
- A password change, an inbox change and other settings that are not in the table above are **not** recorded.
- The two parts are joined in the browser, so the page shows at most 2000 rows per source at once.
- Not verified on the live system. Checked: `bridge/test/audit-sla.test.js` (store, filters, CSV, routes) and
  `chatwoot-image/test/ariful_audit_check.rb` (run by CI in the built image: hooks, API roles, filters, Super Admin
  page and CSV). The real Super Admin sign-in check prints a note and passes if the sign-in form cannot be used
  in CI; then the Warden hook is not proven there. In CI the hook fires and logs "audit row N written" on a form
  post, but the check's row count did not rise (before 3, after 3), so the Super Admin sign-in row is NOT verified
  end to end; only the direct `record_super_admin_login` call is verified. Test one real sign-in after deploy.

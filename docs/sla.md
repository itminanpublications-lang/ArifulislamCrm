# SLA: first-response target (our own simple version)

Chatwoot's SLA feature is an enterprise feature and is **not** used or unlocked. This is our own small version: one
number per inbox, the **first-response target in minutes**.

## Set it

Administrators: `/panel/settings` > **SLA: first-response target**. One row per inbox; type the minutes (1 to 10080)
and press Save. Empty and Save removes the target. Each change is written to the audit log (`docs/audit-log.md`).

Targets are kept by the bridge in `/state/sla.json` (`SLA_FILE` moves it). Every agent of the account may read the
targets (`GET /panel/api/sla`), only administrators may change them (`POST /panel/api/sla`).

## What agents see

- **Lead Panel badge** (top of the right sidebar, under the title): `SLA 12m left` (blue), `Breached 5m` (red),
  `Replied in 3m` (green) or `Replied late (40m)` (orange). Nothing is shown for an inbox without a target. The
  badge moves on with every page check (every few seconds); it is not a second-by-second clock.
- **SLA breached page:** `/panel/sla?account_id=N` (link on the settings page), open to every agent. It lists the
  open conversations of the account that have no agent reply yet and are past their inbox's target, most overdue
  first, with a link to each conversation.

## How the time is counted

- The clock starts when the conversation is created and stops at Chatwoot's own `first_reply_created_at` (the first
  reply by an agent; not automation or a private note).
- It runs around the clock: **no business hours, no holidays**.
- The breached page checks the newest 250 open conversations, and only what the signed-in agent may see in Chatwoot.
- Timers and the list are worked out in the browser (`bridge/panel/sla-logic.js`); nothing is stored per conversation.

## Needs

`DASHBOARD_SCRIPTS` must have the twelve lines of `docs/dashboard-scripts-ui-tweaks.md` (the new line is
`/panel/sla-logic.js`, before `sidebar.js`); `setup/part_h_frontend_config.rb` sets them. Not applied live.

## Limits (honest)

- No escalation, no notification, no pause when waiting on the customer, no resolution-time target.
- A conversation that is reassigned or reopened keeps its original creation time.
- If Chatwoot does not send `first_reply_created_at` for a conversation, it counts as "no reply yet".
- Not verified in a real dashboard: `bridge/test/audit-sla.test.js` and `sidebar.test.js` use a fake page and fake
  answers. The shape of the open-conversations list (`data.payload`, 25 per page) and of `first_reply_created_at`
  (unix seconds or ISO text, both handled) comes from reading Chatwoot's source.

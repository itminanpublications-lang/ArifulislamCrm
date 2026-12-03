# Chatwoot → Meta Conversions API bridge

Turns Chatwoot conversation **label** changes into Meta Conversions API
events. Local test setup; no public port.

```
chatwoot rails --(account webhook: conversation_updated + message_created)--> bridge --> graph.facebook.com
```

## Label mapping

| Label added | Meta event | Extra data |
| --- | --- | --- |
| `order` | `Lead` | — |
| `confirmed` | `Purchase` | `value` = contact's `order_value_bdt`, `currency` = `BDT` |
| anything else | custom event named after the label | — |

A `confirmed` label whose contact has no positive `order_value_bdt` is **not
sent** and **not recorded**, so removing and re-adding the label retries it
once the value is filled in.

## Payload

Follows Meta's Conversions API for CRM / Conversion Leads spec:

- `action_source` = `system_generated` (top level)
- `custom_data.event_source` = `crm`
- `custom_data.lead_event_source` = `LEAD_EVENT_SOURCE`
- `user_data.ph` — digits only, leading zeros removed, country code kept, SHA-256
- `user_data.em` — trimmed, lowercased, SHA-256
- `user_data.external_id` — SHA-256 of `cw-contact-<id>`
- `event_id` = `cw-<account>-<conversation>-<label>`, stable so Meta
  deduplicates retries (same `event_id` + `event_name`, 48 hour window)
- `test_event_code` sits at the top level next to `data`, only while
  `TEST_MODE=true` and a code is set

The access token is sent as an `Authorization: Bearer` header, never in the
`access_token` query parameter, so it cannot leak into a URL or a log.

## Which dataset

Looked up in this order:

1. `byInboxId["<inbox_id>"]`
2. `default`

The table comes from the environment first: `META_DATASET_ID` is the default and
`META_DATASET_BY_INBOX` is JSON `{"<inbox id>":"<dataset id>"}`. `datasets.json` is
still read when it exists (local development) and the environment wins over it.
A host with no file mounts, such as Hostinger Docker Manager, uses the environment.

## Running as a container image (ghcr.io)

`ghcr.io/itminanpublications-lang/arifulislamcrm-bridge:latest` (and `:<commit sha>`)
is built by `.github/workflows/build-bridge.yml` after `Bridge check` passes, and is
pushed only if a smoke test of the real container passes. `docs/bridge-service-snippet.yaml`
holds the `bridge:` and `caddy:` service blocks for the live YAML, with every
environment variable explained.

- The process runs as the unprivileged `node` user. `/state` is the only writable path.
- The image declares no port and the YAML publishes none: the bridge is reached as
  `bridge:3000` inside the Docker network.
- `.dockerignore` keeps `.env*`, `datasets.json`, tests and state files out of the image.
- A missing or `CHANGE_ME` variable never crash-loops the container. The first lines
  of the log (`startup config check`, then one `config problem` per issue) name the
  variables that are missing and what each one switches off. Values are never logged.
  `/healthz` reports the same under `config`.

## The side panel at `/panel/`

`bridge/panel/` is served as static files at `/panel/` with
`Content-Security-Policy: default-src 'self'; ...; frame-ancestors 'self'` and no
third-party script. Caddy routes `/panel/*` to the bridge and everything else to
Chatwoot, so the panel is on the same origin as the CRM. That is what will let it use
the logged-in agent's own Chatwoot session, and it is also why the page must never
load outside code. It holds the Lead Panel (stage, order value, labels, follow-up, contact links); see the WhatsApp call-permission section below for its one bridge route, `/panel/api/whatsapp/call-permission`.

More pages of the panel (details and the list of what is not verified: [docs/orders-journey-people.md](../docs/orders-journey-people.md)):

| Page | What it is | Who |
| --- | --- | --- |
| `/panel/orders` | orders from the sales ledger: filter by date, agent, status, Purchase sent to Meta yes/no with the last result, CSV; no "create order" | staff: all, agent: own |
| Journey tab (Lead Panel) | one timeline per customer: ad and click id, first message, stage changes, labels, calls, notes, order | any agent who may open the chat |
| `/panel/performance` | per agent and date range: conversations, resolved, first response time, orders and value, CSV | administrator, Manager |
| `/panel/duplicates` | contacts sharing a phone or email: preview and merge with Chatwoot's own merge, audited | administrator, Manager |
| `/panel/templates` | WhatsApp templates (list, create and submit to Meta, send an approved one), quick replies and Flow ("form") messages | agents send, staff create |
| `/panel/audit`, `/panel/sla`, `/panel/settings` | audit log, first-response SLA list, Meta settings and logo | administrator (SLA list: everyone) |

## Security

- Every request must carry a valid `X-Chatwoot-Signature`
  (`sha256=` + HMAC-SHA256 of `"{timestamp}.{body}"`), checked in constant time.
- `X-Chatwoot-Timestamp` older or newer than `SIGNATURE_MAX_AGE_SECONDS`
  (default 300) is rejected.
- With no `CHATWOOT_WEBHOOK_SECRET`, every request is rejected.
- The log masks the access token and the webhook secret.

## Never sending a label twice

`/state/sent.json`, on the `bridge_state` Docker volume, records every
`account:conversation:label` already sent. Chatwoot resends the whole `labels`
array on every `conversation_updated` (status changes, assignee changes, and so
on), so this store is what stops duplicates. A dry run records nothing.

## Commands

```powershell
docker compose -f D:\chatwoot\docker-compose.bridge.yml up -d
docker compose -f D:\chatwoot\docker-compose.bridge.yml logs -f bridge
docker compose -f D:\chatwoot\docker-compose.bridge.yml stop
```

Health check, from inside the Chatwoot network:

```powershell
docker compose -f D:\chatwoot\docker-compose.yaml exec -T rails curl -s http://bridge:3000/healthz
```

## Going live

1. Put the real token in `META_ACCESS_TOKEN`.
2. Copy the code from Events Manager → Data Sources → your dataset → Test
   Events into `META_TEST_EVENT_CODE`, keep `TEST_MODE=true`.
3. Set `DRY_RUN=false` and recreate the container.
4. When testing is finished: clear `META_TEST_EVENT_CODE` and set
   `TEST_MODE=false`. Meta requires the code to be absent in production.

## Resetting the duplicate store

```powershell
docker compose -f D:\chatwoot\docker-compose.bridge.yml exec -T bridge rm -f /state/sent.json
docker compose -f D:\chatwoot\docker-compose.bridge.yml restart bridge
```

# Follow-up reminders

A second, independent job in the same container: `followups.js`. It has nothing
to do with the Meta webhook path above and keeps its own state file.

## What an agent does

1. Open a conversation, right-hand panel, **Conversation custom attributes**.
2. Set **Follow-up date** and, optionally, **Follow-up note**.
3. Resolve or snooze the conversation and move on.

On that date the job reopens the conversation if needed, adds the
`follow-up-due` label, and posts a **private** note that @mentions the assignee
(or says `Unassigned`) with the note text. The customer never sees anything:
Chatwoot drops private messages before any channel delivery
(`Base::SendOnChannelService#invalid_message?`).

To push a follow-up back, set a later **Follow-up date**. It reminds again on
that day. Remove the label when you are done with it.

## Schedule

Once `FOLLOWUP_STARTUP_DELAY_SECONDS` after boot, then every
`FOLLOWUP_INTERVAL_MINUTES`. "Today" is computed in `FOLLOWUP_TIMEZONE`
(Asia/Dhaka) by the bridge, because Chatwoot's date-attribute filter is a plain
`::date` comparison and carries no timezone of its own.

## Two tokens, on purpose

| Token | Used for | Why |
| --- | --- | --- |
| `CHATWOOT_BOT_TOKEN` | reopen, labels, private note | the note is authored by "Follow-up Bot", not by a person |
| `CHATWOOT_ADMIN_TOKEN` | searching for due conversations | `BOT_ACCESSIBLE_ENDPOINTS` does not let a bot token call `conversations#filter` |

`CHATWOOT_ADMIN_TOKEN` belongs to the dedicated `Automation` user
(`automation@localhost.local`), not to a human account. Its password was
generated during setup and never stored, so the token is the only way in.
Both tokens are in the log mask list.

## Each date reminds once

The state key is `{account}:{conversation}:{follow_up_date}` in
`/state/followups.json`. A new date is a new key, so changing the date produces
a new reminder; re-running on the same date does nothing. A reminder is only
recorded once the reopen, the label and the note have all succeeded, so a
failure part-way through is retried on the next run.

## Mentions only reach some users

`Messages::MentionService` notifies a mentioned user only if they are an
account administrator or a member of that inbox. Anyone else is dropped
silently. If you add plain agents later, add them to the inbox too.

## If one bad date stops everything

The filter compiles to `(custom_attributes ->> 'follow_up_date')::date`. A
single conversation holding a non-date string there makes Postgres raise and
the whole query fail, so no reminders go out. The job then logs the failure at
`error` level and re-reads the conversations through `conversations#index`
(which does not cast) to name the offending conversation id. Clear or correct
that conversation's Follow-up date.

## Checking on it

`/healthz` carries a `followups` block: last run time, whether it succeeded,
the last error, how many were reminded and the total recorded.

## Resetting the reminder store

```powershell
docker compose -f D:\chatwoot\docker-compose.bridge.yml exec -T bridge rm -f /state/followups.json
docker compose -f D:\chatwoot\docker-compose.bridge.yml restart bridge
```

Careful: this makes every currently-due conversation remind again.

# Which labels send Meta events

`CAPI_EVENT_LABELS` in `bridge/.env` is an **allowlist**. Only the labels named
there become Meta events; every other label is logged as `not in allowlist` and
ignored.

This exists because the bridge used to turn *any* label into a custom event,
so the reminder job's internal `follow-up-due` label was reported to Meta as a
conversion.

It **fails closed**: an empty or missing key sends nothing at all and logs an
`error` line at startup. Ignored labels are not recorded as sent, so adding one
to the allowlist later lets it fire.

# Lead source tracking

`referral.js` captures Meta Click-to-WhatsApp referral data from
`message_created` webhooks. The account webhook is subscribed to both
`conversation_updated` and `message_created` (`setup/auto_setup.rb` makes sure
of it and only ever adds events, never removes one); `message_created` is routed
straight to this module and never reaches the CAPI label logic.

## What is stored where

| Field | Lives on | From |
| --- | --- | --- |
| `lead_source` | contact | derived from the referral |
| `fb_ad_id` | conversation | `referral.source_id` |
| `ctwa_clid` | conversation | `referral.ctwa_clid`, raw |
| `fb_ad_source_url` | conversation | `referral.source_url` |

The ad fields are on the **conversation** on purpose: one contact can click
several ads over time, and on the contact each click would overwrite the last,
so a later conversion would be attributed to the wrong ad.

## lead_source mapping

1. `source_url` contains `instagram.com` → **Instagram** (checked first: an
   Instagram-placed CTWA ad still arrives as `source_type: "ad"`, and the URL
   is the only thing that distinguishes it)
2. `source_type: "ad"` → **Facebook Ads**
3. `source_type: "post"` → **Facebook Organic**
4. anything else → **Other**

**An existing `lead_source` is never overwritten.** An agent's own choice wins;
the ad fields are still recorded. For everything that is not a CTWA ad, agents
pick `lead_source` from the dropdown by hand.

## Two gotchas worth remembering

- `POST /conversations/{id}/custom_attributes` **replaces** the whole hash
  unless `merge: true` is sent. Without it, writing an ad field would wipe
  `follow_up_date` and silently break the reminder job. The client always sends
  `merge: true`.
- `PATCH /contacts/{id}` merges server side, so it does not have this problem.
- `contacts#show` and `contacts#update` are not on the agent-bot allowlist, so
  they use `CHATWOOT_ADMIN_TOKEN`. The conversation write uses the bot token.

`ctwa_clid` is never written to the log, only reported as present or absent.

## Testing without a WhatsApp inbox

Referral data only arrives on a `Channel::Whatsapp` inbox. To exercise the path
without one, `setup\test_referral_webhook.js` builds a synthetic signed
`message_created` payload and posts it to the bridge from inside the container,
so the webhook secret never leaves it:

```powershell
Get-Content D:\chatwoot\setup\test_referral_webhook.js -Raw | docker compose -f D:\chatwoot\docker-compose.bridge.yml exec -T bridge node - ad
```

Scenarios: `ad`, `instagram`, `post`, `plain`.

## A benign feedback loop

Writing conversation custom attributes makes Chatwoot dispatch
`conversation_updated`, which comes back to the bridge. It is harmless: the
label allowlist filters internal labels and the duplicate store covers the rest,
so nothing is sent twice. Expect to see those extra lines in the log.

# Sales ledger

`ledger.js` writes one durable row per confirmed sale to a SQLite database at
`/state/sales.db`, on the same `bridge_state` volume as the other state files.

Why a ledger rather than deriving the report from Chatwoot on demand: Chatwoot
does not record **who** added a label (`taggings.tagger_id` is nil), and a
label's `created_at` is lost when the label is removed and re-added. So "which
agent sold this, and on what day" can only be captured at the moment of
confirmation.

SQLite comes from Node's built-in `node:sqlite` - no npm package and no
database credentials. The container runs with
`--no-warnings=ExperimentalWarning` to silence its experimental notice; every
other warning still prints.

## The rule

Evaluated from the whole label array on every `conversation_updated`, not from
"which label was just added". That makes it idempotent and self-healing - it
survives replays and missed webhooks:

- `cancelled` present → status `cancelled`
- otherwise → status `confirmed`

When both labels are present, `cancelled` wins; Chatwoot does not record label
order, so there is nothing to infer intent from. A `cancelled` label on a
conversation that was never confirmed is ignored and logged. Removing
`confirmed` does **not** delete the row - a sale is not undone by a label edit.

**Never double count** is a storage guarantee, not application logic:
`conversation_id` is the PRIMARY KEY and the insert is
`ON CONFLICT DO NOTHING`.

## Independent of the Meta path

The ledger reads the full label array and consults neither
`CAPI_EVENT_LABELS` nor the duplicate store, and both directions are wrapped in
`try/catch`. A sale is recorded when the Meta send fails, when `TEST_MODE` or
`DRY_RUN` is on, when the contact has no phone or email to hash, and even if
`confirmed` were removed from the CAPI allowlist.

A cancelled row keeps its `value_bdt`, but the report counts value for
confirmed rows only.

# Sales report

`report.js` serves totals per agent and per lead source, by day / week / month,
with a date range and CSV export of every row.

## Where it listens

A **separate** port, `REPORT_PORT` (3100), published in
`docker-compose.bridge.yml` as `127.0.0.1:3100` only. The webhook port 3000
stays unpublished, so even a mistake in the login below cannot expose the
webhook surface.

Loopback binding is the real protection - the internet cannot reach this at
all. The login protects against anything else on this machine and is what would
make it safe behind a reverse proxy later. **On a VPS this needs HTTPS and a
real proxy**; plain HTTP is acceptable here only because the traffic never
leaves the machine.

Note: `docker` binds the host port even when the app inside refuses to listen,
so a port scan shows 3100 open. Nothing answers it - the connection is closed
immediately.

## Fail closed

With no `REPORT_PASSWORD`, or one shorter than 12 characters, the listener
**refuses to start** and logs an `error`. The ledger keeps recording sales
regardless; the report is a view, not the record.

```powershell
# set REPORT_PASSWORD in bridge/.env yourself, then:
docker compose -f D:\chatwoot\docker-compose.bridge.yml up -d --force-recreate bridge
```

Then open http://127.0.0.1:3100 and log in as `REPORT_USER`.

## Login throttling

After `REPORT_MAX_FAILURES` (5) failed logins, that IP is blocked for
`REPORT_BLOCK_MINUTES` (15) and gets HTTP 429 with `Retry-After`. Counters are
per IP, cleared by a successful login, and held in memory - a restart clears
them, which is acceptable for a loopback-only page and avoids another state
file. `X-Forwarded-For` is deliberately ignored: nothing proxies this listener,
so trusting it would let a caller dodge the block.

Passwords are compared with a constant-time digest comparison, and both the
user and the password are always checked so neither fails faster.

## Checking on it

`/healthz` on the internal port carries `ledger` and `report` blocks, including
`report.refused_reason` when the listener declined to start.

## Resetting the ledger

```powershell
docker compose -f D:\chatwoot\docker-compose.bridge.yml exec -T bridge sh -c "rm -f /state/sales.db /state/sales.db-wal /state/sales.db-shm"
docker compose -f D:\chatwoot\docker-compose.bridge.yml restart bridge
```

This destroys the sales history and it cannot be recovered from Chatwoot - the
confirmation dates and the assignee-at-the-time are not stored anywhere else.

# WhatsApp call permission (Lead Panel, Phase 1)

In a WhatsApp conversation the Lead Panel can **ask the customer for permission to
call them** and show the answer: no permission, temporary (with its end date, in
Dhaka time), or permanent. It does **not** place a call. Calling inside the CRM is a
later phase. The panel's plain `ফোন কল` (`tel:`) and `WhatsApp চ্যাট` (`wa.me`) buttons
stay exactly as they were and still do not call through WhatsApp.

It is **off by default**. With `WHATSAPP_CALLS_ENABLED=false` (or the token / phone
number id missing) the bridge never talks to Meta for this, the route answers
`{"enabled":false}`, and the panel shows no call-permission box.

## Settings

All of them are in `docs/bridge-service-snippet.yaml` with `CHANGE_ME` placeholders
(a value left as `CHANGE_ME` counts as not set) and in `bridge/.env.example`.

| Variable | Needed | What it is |
|---|---|---|
| `WHATSAPP_CALLS_ENABLED` | yes | `true` turns it on. Default `false`. |
| `WHATSAPP_ACCESS_TOKEN` | yes | Meta system-user token that can send WhatsApp messages. Never logged, never in `/healthz`. |
| `WHATSAPP_PHONE_NUMBER_ID` | yes | The Phone Number ID (digits), not the phone number. |
| `WHATSAPP_INBOX_ID` | recommended | Chatwoot inbox id of that number. Without it a customer of any WhatsApp inbox could be sent a request from this one number (the bridge warns at start-up). |
| `WHATSAPP_CALL_PERMISSION_TEXT` | no | The sentence the customer sees. Empty = built-in Bengali text. |
| `WHATSAPP_CALL_PERMISSION_TEMPLATE` / `_LANG` | no | Approved template with a call-permission button, for customers whose last message is older than 24 hours. Empty = none. |
| `WHATSAPP_CALL_PERMISSION_STATE_FILE` | no | Default `/state/call_permission_requests.json`. |

On the Meta side (not done by this code): calling must be enabled for the number,
the number must be on the Cloud API, and its messaging limit must be 2,000 or more.

## How a request is checked

The panel calls `GET/POST /panel/api/whatsapp/call-permission` on its own origin
(Caddy already sends `/panel/*` to the bridge; nothing in Caddy changed). Every step is
decided by the bridge, not the browser:

1. The request must be same-origin (`Sec-Fetch-Site` / `Origin`) and carry JSON.
2. The agent's own Chatwoot session headers are **forwarded to Chatwoot** to read the
   conversation. If Chatwoot says that agent may not see it, nothing else happens.
   No admin token is used for this check.
3. The customer's number is taken **from Chatwoot only**. The browser sends two ids
   (`account_id`, `conversation_id`) and never a number; one that is sent anyway is ignored.
4. The conversation must be on the `Channel::Whatsapp` channel, in `WHATSAPP_INBOX_ID` if set.
5. Meta is asked first (`GET /{PHONE_NUMBER_ID}/call_permissions`): permanent permission
   or a full Meta limit stops the request there.
6. Then the bridge's own limits: 1 request per customer per 24 hours and 2 per 7 days
   (the same limits Meta applies), kept as a hash in `/state`, plus 20 requests per
   agent per hour. A second click while one is in flight is refused.
7. Inside the 24 hour window a free-form `call_permission_request` is sent; outside it,
   the template if one is set, otherwise nothing is sent and the panel says why.
8. On success a **private note** is added to the conversation (who asked, and by which
   route) using the bot token; if that token is missing, or the note fails, the request still
   counts as sent and the answer says `"noted":false`.

Logs never contain the customer's number or the token. Errors from Meta are turned into
short codes (`limit`, `uncallable`, `calling_not_enabled`, ...), and the panel shows
fixed Bengali text for each, never Meta's own text.

## Checking on it

`/healthz` carries a `whatsapp_calls` block: `flag`, `enabled`, `missing` (variable
names only), `inbox_restricted`, `template_configured`, and `requests` (the log file,
how many customers it holds, and the last write error).

## Not verified yet

Everything above is covered by offline tests with fakes. It has **not** been run against
a real Meta account or a real Chatwoot, so the exact answers of `call_permissions`
(field names, limits), the template route, and Meta's error codes follow Meta's
documentation and must be tried once with a test number before the flag is turned on.

# Sales report behind Caddy

On the VPS the report is served at `https://<domain>/report/`: Caddy routes
`/report/*` to `bridge:3100` with `handle_path` (the prefix is stripped), no port is
published, and `REPORT_TRUST_PROXY=true` makes the login blocking count the real visitor
(Caddy's `X-Forwarded-For`). Every link on the page is relative, the login is unchanged,
and every answer now has a Content-Security-Policy and `Cache-Control: no-store`. The exact
Caddy lines are in `docs/report-behind-caddy.md` and `docs/bridge-service-snippet.yaml`.

# WhatsApp calling backend (Phase 2)

The bridge can place, receive, answer and end WhatsApp calls for the Lead Panel (the
panel's own softphone, with WebRTC in the browser, is the next step; this is the backend
it will talk to). It is **off** unless `WHATSAPP_CALLS_ENABLED=true` AND `WHATSAPP_APP_SECRET`
are set (plus the token and number id of Phase 1).

- **Webhook tee** `POST /webhooks/whatsapp/*` (`webhook-tee.js`): Caddy sends Meta's POSTs here
  first. The bridge forwards the **exact bytes and headers** (including `X-Hub-Signature-256`) to
  Chatwoot on the same path and answers Meta with **Chatwoot's** status, headers and body. Only
  after that, separately, it verifies the signature with `WHATSAPP_APP_SECRET` and hands `calls`
  events to the state machine. A bug in our part never changes what Meta gets. If calling is off the
  route only forwards. The route accepts bodies up to 3 MB (every other route keeps its small limit).
  Meta's GET (verification) goes straight to Chatwoot through Caddy. If the bridge is down Caddy
  sends the POST to Chatwoot directly.
- **State machine** (`calls.js`, SQLite `WHATSAPP_CALLS_DB_FILE`): `ringing -> pre_accepted ->
  connected -> ended`, or `dialing -> ringing -> connected -> ended` for our own calls, plus
  `rejected`, `missed`, `failed`. Duplicates are dropped by call id + event + time; a finished call
  never moves back. No phone number and no SDP is stored (the SDP lives in memory while the call is live).
- **Graph client** (`whatsapp.js`): `POST /{PHONE_NUMBER_ID}/calls` with `connect`, `pre_accept`,
  `accept`, `reject`, `terminate`, on `META_API_VERSION`.
- **Panel API** (`panel-calls.js`, same agent-session check as Phase 1): `/panel/api/whatsapp/calls/`
  `config`, `active`, `events` (Server-Sent Events), `start`, `pre_accept`, `accept`, `reject`,
  `terminate`. The number and the conversation come from Chatwoot only; starting needs Meta's
  permission status; limits: 20 calls an hour per agent, 5 per customer per 24 hours, one live call
  per customer.
- **End of a call**: a private note in the conversation (direction, status, duration, who).
- **Ring timeout** `CALL_RING_SECONDS`: an unanswered incoming call is rejected, an unanswered outgoing
  one is hung up.

Settings: `docs/bridge-service-snippet.yaml` and `.env.example` (`WHATSAPP_APP_SECRET`,
`WHATSAPP_CALL_ICE_SERVERS`, `CALL_RING_SECONDS`, `WHATSAPP_CALLS_DB_FILE`). The Caddy lines and the
full design are in `docs/whatsapp-calling-backend.md`.

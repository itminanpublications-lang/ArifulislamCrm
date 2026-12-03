# Chatwoot CRM

Self-hosted [Chatwoot](https://github.com/chatwoot/chatwoot) 4.20.2 with four
add-on services that turn it into a sales CRM for a WhatsApp-first shop:

- the **Meta Lead Stage** conversation attribute drives **Meta Conversions API for Business Messaging** events (LeadSubmitted, QualifiedLead, Purchase)
- **follow-up reminders** so no lead is forgotten
- **lead source tracking** from Click-to-WhatsApp ads
- a **sales ledger** with a per-agent report
- a Lead Panel with **orders**, a **customer journey** timeline, **agent performance**, a **duplicate contact** merge and **WhatsApp templates and forms** (see [docs/orders-journey-people.md](docs/orders-journey-people.md)), plus our own **audit log** and first-response **SLA** (`docs/audit-log.md`, `docs/sla.md`)

Everything is Docker Compose. Chatwoot itself is unmodified — no patched source,
no custom image. The add-ons are separate compose projects that join Chatwoot's
own Docker network, so `docker-compose.yaml` stays exactly as upstream ships it
apart from two lines (host port and the Postgres password reference).

> **This is a local test setup.** Several defaults here are deliberately
> insecure for localhost and **must** change before this runs on a VPS. See
> [Before a VPS](#before-a-vps).

## Folders

| Folder | What it is |
| --- | --- |
| `bridge/` | A small Node service (no npm dependencies). Receives Chatwoot webhooks and runs: Meta CAPI for Business Messaging events from the `meta_lead_stage` conversation attribute, follow-up reminders on a timer, lead source capture from Click-to-WhatsApp ads, and the sales ledger plus its report. Labels are for internal use only and do not send Meta events. See [bridge/README.md](bridge/README.md) for the detail. |
| `setup/` | Idempotent provisioning and test scripts, run through `rails runner`. These create labels, custom attributes, the agent bot and the automation user, and exercise each feature. Safe to re-run. |
| `tunnel/` | nginx config for a Cloudflare quick tunnel that exposes **only** `/webhooks/whatsapp/` to the internet. |

No automation tool is installed alongside the CRM. n8n, Make, Zapier or anything
else connects from outside over Chatwoot's own webhooks and API — see
[Connect any external tool](#connect-any-external-tool).

### The compose files

| File | Project | Publishes |
| --- | --- | --- |
| `docker-compose.yaml` | `chatwoot` | `127.0.0.1:3001` → Chatwoot |
| `docker-compose.bridge.yml` | `chatwoot-bridge` | `127.0.0.1:3100` → sales report only |
| `docker-compose.tunnel.yml` | `chatwoot-tunnel` | nothing — outbound tunnel only |

Everything binds to `127.0.0.1`. Nothing is reachable from the LAN or the
internet except the Cloudflare tunnel's single webhook path.

## Starting it

### 1. Configuration

Copy each example file and fill in your own values. **None of these are in git.**

```powershell
Copy-Item .env.example .env
Copy-Item bridge\.env.example bridge\.env
Copy-Item bridge\datasets.example.json bridge\datasets.json
```

| File | What you must set |
| --- | --- |
| `.env` | `SECRET_KEY_BASE`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD` (long random strings) |
| `bridge/.env` | `META_ACCESS_TOKEN`, `CHATWOOT_WEBHOOK_SECRET`, `CHATWOOT_BOT_TOKEN`, `CHATWOOT_ADMIN_TOKEN`, `REPORT_PASSWORD` (12+ chars), `WHATSAPP_BUSINESS_ACCOUNT_ID` (required for WhatsApp events), `PAGE_ID` (fallback only: the Messenger page_id is read from the inbox; also sent on the WhatsApp path without a click id) |
| `bridge/datasets.json` | your Meta dataset (pixel) id |

The Chatwoot tokens come from `setup/create_followup_bot_print_token.rb`,
`setup/create_automation_user_print_token.rb` and
`setup/create_webhook_print_secret.rb`. Those scripts **generate and print**
secrets — they do not contain any. Nothing in this repository holds a
credential.

### 2. First run

```powershell
docker compose -f docker-compose.yaml pull
```

```powershell
docker compose -f docker-compose.yaml run --rm rails bundle exec rails db:chatwoot_prepare
```

### 3. Start, in this order

```powershell
docker compose -f docker-compose.yaml up -d
```

```powershell
docker compose -f docker-compose.bridge.yml up -d
```

```powershell
docker compose -f docker-compose.tunnel.yml up -d
```

Then open http://localhost:3001 and create the admin account. The tunnel's
public hostname changes on every restart; read it from its log:

```powershell
docker compose -f docker-compose.tunnel.yml logs tunnel | Select-String trycloudflare
```

### 4. Provision the CRM

Each script is idempotent. Run them through `rails runner`:

```powershell
Get-Content -Raw setup\part_a_labels_and_attributes.rb | docker compose -f docker-compose.yaml exec -T rails bundle exec rails runner -
```

| Script | What it does |
| --- | --- |
| `part_a_labels_and_attributes.rb` | conversation labels and contact attributes |
| `part_c_branding.rb` | installation and brand name |
| `part_d_followup_attributes.rb` | `follow_up_date`, `follow_up_note`, the `follow-up-due` label |
| `part_e_lead_source_attributes.rb` | `lead_source` plus the ad-tracking attributes |
| `part_g_logo.rb` | `LOGO`, `LOGO_DARK`, `LOGO_THUMBNAIL` point at our brand files (`docs/logo.md`) |
| `part_h_frontend_config.rb` | `DASHBOARD_SCRIPTS` (10 lines) and the brand link settings (`docs/branding-coverage.md`) |
| `create_followup_bot_print_token.rb` | the agent bot that posts reminder notes |
| `create_automation_user_print_token.rb` | the admin user the ledger search uses |
| `create_webhook_print_secret.rb` | the account webhook pointing at the bridge |

### Checking on it

```powershell
docker compose -f docker-compose.yaml exec -T rails curl -s http://bridge:3000/healthz
```

That one call reports the CAPI state, the reminder job, referral capture, the
sales ledger and whether the report listener started. The sales report itself is
at http://127.0.0.1:3100 behind a login.

## How the pieces talk

```
                    ┌─────────────┐
   Meta CTWA ad ───▶ │   Chatwoot  │ ◀── agents, http://localhost:3001
                    │    rails    │
                    └──┬───────┬──┘
         account webhooks│       │ REST API
                         ▼       ▲
                    ┌─────────────┐
                    │   bridge    │──▶ Meta Conversions API
                    │  (node)     │──▶ sales ledger (SQLite, Docker volume)
                    └─────────────┘──▶ report on 127.0.0.1:3100
```

The bridge is reached as `bridge:3000` inside Chatwoot's network and publishes
no host port for webhooks. External tools are not on this network at all — they
reach Chatwoot from the outside, as described next.

## Connect any external tool

Nothing is installed alongside the CRM for automation. n8n, Make, Zapier, a
Lambda or your own server all connect the same way: Chatwoot posts events out
over a webhook, and the tool acts back through the REST API.

### 1. Add the webhook

**Settings → Integrations → Webhooks → Add new webhook.** Give it your tool's
HTTPS URL, tick only the events you need, and **set a secret** — without one
Chatwoot sends no signature and your endpoint cannot tell a real delivery from
anyone who guesses the URL.

A webhook can be account-wide or scoped to a single inbox.

### 2. The events

These are the only values Chatwoot accepts
(`Webhook::ALLOWED_WEBHOOK_EVENTS`):

| | | |
| --- | --- | --- |
| `conversation_created` | `conversation_updated` | `conversation_status_changed` |
| `conversation_typing_on` | `conversation_typing_off` | `message_created` |
| `message_updated` | `contact_created` | `contact_updated` |
| `inbox_created` | `inbox_updated` | `webwidget_triggered` |
| `article_created` | `article_updated` | `article_deleted` |

`conversation_updated` fires on a label change, a status change, an assignee
change and a custom-attribute change, and it carries the conversation's **full**
label array every time — not a delta. Diff it against your own stored state
rather than assuming a change means "just added".

### 3. Two things that will bite you

**Deliveries are never retried.** `WebhookJob` has no retry policy, and
`Webhooks::Trigger` rescues every error and only writes
`Invalid webhook URL ...` to the Rails log. If your endpoint is down, that
event is gone — there is no queue and no replay.

**The timeout is 5 seconds** (`WEBHOOK_TIMEOUT`, default 5). A slow endpoint is
a lost event.

So acknowledge with a `200` immediately and do the work asynchronously, and for
anything that matters, reconcile against the API on a timer instead of trusting
delivery. The bridge's own follow-up job works this way: it polls for due
conversations rather than relying on a webhook having arrived.

### 4. Verify `X-Chatwoot-Signature`

Every signed delivery carries three headers:

| Header | Meaning |
| --- | --- |
| `X-Chatwoot-Timestamp` | unix seconds, when Chatwoot signed it |
| `X-Chatwoot-Signature` | `sha256=` + HMAC-SHA256 hex |
| `X-Chatwoot-Delivery` | a delivery id, useful for your own dedup |

The signed string is `"{timestamp}.{rawBody}"`:

```js
const expected = crypto
  .createHmac('sha256', SECRET)
  .update(`${timestamp}.${rawBody}`)
  .digest('hex');
// header is "sha256=<expected>"
```

Three rules:

1. Hash the **raw** body, byte for byte, before any JSON parsing. Re-serialising
   changes the bytes and the signature will never match.
2. Compare in **constant time** (`crypto.timingSafeEqual` or your language's
   equivalent), not with `==`.
3. **Reject stale timestamps** — more than a few minutes old — or a captured
   delivery can be replayed at any time.

A working implementation is in [bridge/server.js](bridge/server.js)
(`verifySignature`), including the 300-second age window.

In a no-code tool, keep the secret in that tool's credential store and do the
HMAC in a code step. Never put the secret in a URL or a workflow body.

### 5. Act back through the API

Send the token in an `api_access_token` header. There are two kinds, and the
difference matters:

| Token | Where | Scope |
| --- | --- | --- |
| **Agent / admin** | Profile Settings → Access Token | everything that user's role allows |
| **Agent bot** | created via `setup/create_followup_bot_print_token.rb` | restricted by a hard allowlist |

An agent bot token is limited to `conversations#show`, `toggle_status`,
`toggle_priority`, `custom_attributes`, `create`, `update`,
`messages#create`, `assignments#create` and `labels#index|create`. It **cannot
list or filter conversations**. Prefer it for a write-only integration — a
leaked bot token cannot read your whole inbox.

Send a message:

```
POST /api/v1/accounts/{account_id}/conversations/{conversation_id}/messages
api_access_token: <token>

{ "content": "Your order is on the way", "message_type": "outgoing", "private": false }
```

`"private": true` makes it an internal note the customer never sees.

Read and then set labels:

```
GET  /api/v1/accounts/{account_id}/conversations/{conversation_id}/labels
POST /api/v1/accounts/{account_id}/conversations/{conversation_id}/labels

{ "labels": ["order", "confirmed"] }
```

Reopen a resolved or snoozed conversation:

```
POST /api/v1/accounts/{account_id}/conversations/{conversation_id}/toggle_status
{ "status": "open" }
```

### 6. Three API traps

- **`{conversation_id}` in these paths is the conversation's *display id*** —
  the number agents see — not the database id. The webhook payload's
  `id` field is already the display id.
- **Setting labels replaces the whole list.** `GET` them first and send the full
  set back, or you silently drop every other label on the conversation.
- **`conversations/{id}/custom_attributes` also replaces the whole hash**, unless
  you send `"merge": true`. Without it you would wipe `follow_up_date` and any
  other attribute.

### 7. If Chatwoot refuses your URL

Webhook delivery goes through Chatwoot's SSRF guard. Public HTTPS URLs are fine.
A private or internal address is refused unless
`SAFE_FETCH_ALLOW_PRIVATE_NETWORK=true`, which is a **local-test setting only**
— see [Before a VPS](#before-a-vps). Look for
`Hostname '...' has no public ip addresses` in the sidekiq log.

> The sidekiq log records the webhook secret in plain text on every delivery at
> INFO level. Keep that log private, and rotate the secret if it leaks.

## Before a VPS

This repository is configured for localhost. At minimum:

1. **`SAFE_FETCH_ALLOW_PRIVATE_NETWORK` must be `false`.** It is `true` in local
   use only so Chatwoot will post webhooks to `bridge:3000`. It disables an
   anti-SSRF guard.
2. **The report needs HTTPS and a real reverse proxy.** It uses HTTP Basic auth,
   which is only acceptable because the traffic never leaves the machine.
3. **Replace the quick tunnel** with a named Cloudflare tunnel or a proper
   reverse proxy. The quick tunnel's hostname changes on every restart, so
   Facebook, Instagram and WhatsApp embedded signup cannot be configured
   against it.
4. **Turn off Meta test mode**: clear `META_TEST_EVENT_CODE` and set
   `TEST_MODE=false`, or events will not count as conversions.
5. **Rotate every secret** that was used locally.

## Licence

Chatwoot is licensed by its own authors; see the
[Chatwoot repository](https://github.com/chatwoot/chatwoot). The code in
`bridge/` and `setup/` is specific to this deployment.

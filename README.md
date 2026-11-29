# Chatwoot CRM

Self-hosted [Chatwoot](https://github.com/chatwoot/chatwoot) 4.20.2 with four
add-on services that turn it into a sales CRM for a WhatsApp-first shop:

- conversation labels drive **Meta Conversions API** events (Lead, Purchase)
- **follow-up reminders** so no lead is forgotten
- **lead source tracking** from Click-to-WhatsApp ads
- a **sales ledger** with a per-agent report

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
| `bridge/` | A small Node service (no npm dependencies). Receives Chatwoot webhooks and runs three jobs: Meta CAPI events from labels, follow-up reminders on a timer, and the sales ledger plus its report. See [bridge/README.md](bridge/README.md) for the detail. |
| `setup/` | Idempotent provisioning and test scripts, run through `rails runner`. These create labels, custom attributes, the agent bot and the automation user, and exercise each feature. Safe to re-run. |
| `n8n/` | Optional [n8n](https://n8n.io) automation, as its own compose project. See [n8n/README.md](n8n/README.md). |
| `tunnel/` | nginx config for a Cloudflare quick tunnel that exposes **only** `/webhooks/whatsapp/` to the internet. |

### The compose files

| File | Project | Publishes |
| --- | --- | --- |
| `docker-compose.yaml` | `chatwoot` | `127.0.0.1:3001` → Chatwoot |
| `docker-compose.bridge.yml` | `chatwoot-bridge` | `127.0.0.1:3100` → sales report only |
| `docker-compose.n8n.yml` | `chatwoot-n8n` | `127.0.0.1:5678` → n8n editor |
| `docker-compose.tunnel.yml` | `chatwoot-tunnel` | nothing — outbound tunnel only |

Everything binds to `127.0.0.1`. Nothing is reachable from the LAN or the
internet except the Cloudflare tunnel's single webhook path.

## Starting it

### 1. Configuration

Copy each example file and fill in your own values. **None of these are in git.**

```powershell
Copy-Item .env.example .env
Copy-Item bridge\.env.example bridge\.env
Copy-Item n8n\.env.example n8n\.env
Copy-Item bridge\datasets.example.json bridge\datasets.json
```

| File | What you must set |
| --- | --- |
| `.env` | `SECRET_KEY_BASE`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD` (long random strings) |
| `bridge/.env` | `META_ACCESS_TOKEN`, `CHATWOOT_WEBHOOK_SECRET`, `CHATWOOT_BOT_TOKEN`, `CHATWOOT_ADMIN_TOKEN`, `REPORT_PASSWORD` (12+ chars) |
| `n8n/.env` | `N8N_ENCRYPTION_KEY` (64 hex characters) |
| `bridge/datasets.json` | your Meta dataset (pixel) id |

The Chatwoot tokens come from `setup/create_followup_bot_print_token.rb`,
`setup/create_automation_user_print_token.rb` and
`setup/create_webhook_print_secret.rb`. Those scripts **generate and print**
secrets — they do not contain any. Nothing in this repository holds a
credential.

> Back up `n8n/.env`. Without that exact `N8N_ENCRYPTION_KEY`, every credential
> stored in n8n becomes undecryptable.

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
docker compose -f docker-compose.n8n.yml up -d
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
no host port for webhooks. n8n joins the same network as `n8n:5678`.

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

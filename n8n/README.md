# n8n alongside Chatwoot

Separate compose project (`chatwoot-n8n`) on Chatwoot's own Docker network.
Editor published on `127.0.0.1:5678` only. Nothing in `docker-compose.yaml`,
`D:\chatwoot\.env`, the bridge or the tunnel is touched by this.

## Commands

```powershell
docker compose -f D:\chatwoot\docker-compose.n8n.yml up -d
docker compose -f D:\chatwoot\docker-compose.n8n.yml logs -f n8n
docker compose -f D:\chatwoot\docker-compose.n8n.yml stop
```

## First run — your step

Open http://localhost:5678 and create the owner account. Current n8n has no
`N8N_BASIC_AUTH_*` variables; user management is built in, so the password is
set in that first-run form. Use a password manager.

If that page loads but the login will not stick, n8n is refusing to set its
session cookie over plain HTTP. Add `N8N_SECURE_COOKIE=false` to the
`environment:` list and recreate the container. It is left at the secure
default here because browsers normally accept secure cookies on `localhost`.

## How Chatwoot reaches n8n

Add a second account webhook in Chatwoot: Settings → Integrations → Webhooks.

- URL: `http://n8n:5678/webhook/chatwoot`
- Events: only what the workflow needs, e.g. `message_created`

`n8n` is the service's network alias, the same way the CAPI bridge answers as
`bridge`. This works because `SAFE_FETCH_ALLOW_PRIVATE_NETWORK=true` is set on
Chatwoot; without it Chatwoot refuses private hostnames.

This webhook is independent of the bridge's `conversation_updated` webhook.
Adding one does not affect the other.

n8n URL forms:

| Path | When it listens |
| --- | --- |
| `/webhook-test/<path>` | only while the editor has the workflow open |
| `/webhook/<path>` | always, once the workflow is active |

### Verifying Chatwoot's signature

Chatwoot signs every webhook and n8n's Webhook node cannot check an HMAC on its
own. `NODE_FUNCTION_ALLOW_BUILTIN=crypto` is set so a Code node can:

```js
const crypto = require('crypto');
const ts = $input.first().json.headers['x-chatwoot-timestamp'];
const given = String($input.first().json.headers['x-chatwoot-signature'] || '')
  .replace(/^sha256=/, '');
const expected = crypto
  .createHmac('sha256', 'PUT_THE_WEBHOOK_SECRET_IN_A_CREDENTIAL')
  .update(`${ts}.${rawBody}`)
  .digest('hex');
```

Set the Webhook node to include headers and the raw body. Reject anything whose
`x-chatwoot-timestamp` is more than 5 minutes old. The working version of this
logic is in `D:\chatwoot\bridge\server.js`.

## How n8n reaches Chatwoot

HTTP Request node:

```
POST http://rails:3000/api/v1/accounts/1/conversations/{conversationId}/messages
```

Authenticate with a **Header Auth** credential: header name `api_access_token`,
value an agent access token from Chatwoot → Profile Settings → Access Token.

Keep that token in n8n's credential store only. Do not put it in a workflow
node, an environment variable or a chat message.

There is no first-party Chatwoot node in core n8n, so HTTP Request is the
dependable route. A community node exists if you prefer one.

## N8N_ENCRYPTION_KEY

`n8n/.env` holds `N8N_ENCRYPTION_KEY`, generated as 64 hex characters and never
printed. n8n encrypts every stored credential with it.

**Back this file up.** Without that exact key the credentials inside the
`n8n_data` volume cannot be decrypted, and every credential has to be entered
again.

## Data

Everything lives in the named volume `chatwoot-n8n_n8n_data`
(`/home/node/.n8n`): the SQLite database, workflows and encrypted credentials.
`stop` keeps it. `down -v` destroys it.

# WhatsApp calling backend (Phase 2, step 1)

The bridge side of calling inside the CRM. The panel's own softphone (WebRTC in the
browser, buttons, ringing sound) is the next step; this is what it will talk to.
Everything here is **off by default**: `WHATSAPP_CALLS_ENABLED` stays `false`.

Nothing here edits the live YAML. The Caddy lines below are for you to paste.

## 1. What it takes to turn on

All of these, in the bridge environment (`docs/bridge-service-snippet.yaml`):

| Variable | |
|---|---|
| `WHATSAPP_CALLS_ENABLED=true` | the switch (default `false`) |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | Phase 1 (permission box) |
| `WHATSAPP_APP_SECRET` | **new**: checks Meta's webhook signature |
| `WHATSAPP_INBOX_ID` | recommended (Phase 1) |
| `CALL_RING_SECONDS` | optional, default 45 (10 to 120) |
| `WHATSAPP_CALL_ICE_SERVERS` | optional JSON list for the browser's WebRTC |
| `WHATSAPP_CALLS_DB_FILE` | default `/state/calls.db` |

Without `WHATSAPP_APP_SECRET` the call-permission box (Phase 1) still works, calling stays off,
the start-up log says so (`whatsapp_calls_webhook`), and the webhook route only forwards.

On the Meta side: the app subscribed to the **`calls`** webhook field of the number, calling enabled
for it, and the number's webhook callback pointing at `https://<your domain>/webhooks/whatsapp/<phone>`
(the address Chatwoot already uses for messages).

## 2. The exact Caddy lines

Inside the site block `crm.itminanpublications.com { ... }` (the full block is in
`docs/bridge-service-snippet.yaml`, which the "Stack check" workflow runs for real):

```
    # Meta's WhatsApp webhooks: POSTs go to the bridge first, rails is the fallback.
    @whatsapp_webhook {
        method POST
        path /webhooks/whatsapp/*
    }
    handle @whatsapp_webhook {
        reverse_proxy bridge:3000 rails:3000 {
            lb_policy first
            lb_try_duration 3s
            lb_try_interval 250ms
            max_fails 1
            fail_duration 10s
        }
    }

    handle /panel/* {
        reverse_proxy bridge:3000 {
            flush_interval -1
        }
    }
```

- `bridge:3000 rails:3000` with `lb_policy first`: the bridge is tried first; if it cannot be reached
  (stopped, not pulled, crashed), Caddy retries the **same** request on rails within `lb_try_duration`.
  After one failure the bridge is skipped for `fail_duration` (10 s), so the next webhooks go straight to rails.
- Only **POST** is matched. Meta's GET (the verification handshake) is not, so it goes to rails through your
  existing `handle { reverse_proxy rails:3000 }` at the end.
- The matcher block `@whatsapp_webhook` and its `handle` go **before** the final catch-all `handle`.
- `flush_interval -1` on `/panel/*` makes Caddy pass the panel's Server-Sent Events (call events) on at once.
  (Caddy normally does this for `text/event-stream` anyway; it is stated so it does not depend on that.)
- Do not put a dollar sign in the heredoc: Docker Compose would treat it as a variable.

To turn it off again, remove the `@whatsapp_webhook` block and its `handle`, and recreate caddy: Meta's webhooks
then go to rails as before.

## 3. How a webhook is handled

1. Caddy sends `POST /webhooks/whatsapp/<phone>` to the bridge (or, if the bridge is down, to rails).
2. The bridge reads the body (up to **3 MB**, on this route only), sends the **same bytes** and the same headers
   (including `X-Hub-Signature-256`) to Chatwoot on the same path and query, and writes **Chatwoot's** status, headers
   and body back to Meta. If Chatwoot cannot be reached, Meta gets `502` (never `200`) and retries.
3. **Only after** Meta has its answer, and only if calling is on, the bridge checks the signature
   (`sha256=` + HMAC-SHA256 of the exact bytes with `WHATSAPP_APP_SECRET`, constant time). A wrong or missing signature is
   ignored (logged without the body); Chatwoot already has the webhook either way.
4. `calls` events (`connect`, `terminate`, and `statuses[]` with `RINGING`, `ACCEPTED`, `REJECTED`) for **our number id**
   go to the state machine, one at a time, each once (call id + event + time; a repeat from Meta is dropped).
   An event whose handling crashed is handled again when Meta sends it again.
5. Whatever happens in steps 3 and 4, including exceptions and a failing logger, cannot change the answer of step 2.

## 4. The call states

Incoming (`USER_INITIATED`): `ringing` -> `pre_accepted` -> `connected` -> `ended`; or `rejected`, `missed` (nobody answered),
`failed`. Outgoing (`BUSINESS_INITIATED`): `dialing` -> `ringing` -> `connected` -> `ended`; or `rejected`, `missed`, `failed`.
A finished call never moves again (an earlier "missed" may still learn that it was a rejection). No phone number is stored
(the customer is a SHA-256 key); the SDP offer/answer is kept in memory while the call is live and goes to the agent's
browser through the event stream.

When a call ends, a **private note** is added to the conversation: direction, status, duration and who handled it, for
example `WhatsApp call (incoming): completed. Duration: 2m 5s. Handled by: agent@example.com.`

`CALL_RING_SECONDS`: a call still ringing after that is rejected (incoming) or hung up (outgoing) by the bridge; one Meta never
closes is closed locally two minutes later, and a "connected" one after four hours.

## 5. The panel API (`/panel/api/whatsapp/calls/...`)

Same agent-session check as Phase 1: the agent's own Chatwoot headers are forwarded to Chatwoot, which says whether that agent
may see the conversation. The customer's number, channel and inbox come from Chatwoot only; the browser sends ids and SDPs, never a
number. A call belongs to one conversation: access to conversation A does not allow acting on a call of conversation B.

| | |
|---|---|
| `GET config` | ICE servers, ring time, limits |
| `GET active` | the live call of the conversation (with its SDP) |
| `GET events` | Server-Sent Events: `hello` (the live call), then `call` events; max 5 streams per agent, 30 minutes each, a heartbeat every 15 s |
| `POST start` | `{sdp_offer}`: needs Meta's permission status (temporary or permanent, can call); limits below |
| `POST pre_accept`, `accept` | `{call_id, sdp_answer}` for an incoming call |
| `POST reject`, `terminate` | `{call_id}` |

Limits: one live call per conversation and per customer, 20 calls an hour per agent, 5 per customer per 24 hours, a double click
sends one request. SDPs must be real-looking (`v=0...`, at most 16 KB); they are never logged.

## 6. How it is tested

- `bridge/test/calls.test.js`: the state machine, the store, duplicates, out-of-order events, the note, the limits' counters, the ring timeout.
- `bridge/test/webhook-tee.test.js`: a fake Chatwoot and signed fake Meta payloads: identical bytes and headers, Chatwoot's answer, 502
  when Chatwoot is down, 3 MB, bad signature, duplicates, crashes in our code, off switch.
- `bridge/test/panel-calls.test.js`: the panel API over HTTP with fake Chatwoot and Meta: who may ask, start and its permission and limits,
  actions, the event stream.
- `bridge/test/whatsapp.test.js`: the documented request bodies, the signature check, reading `calls` webhooks.
- The **Stack check** workflow runs the real `caddy:2` with the snippet's Caddyfile, the real bridge image and a fake rails: the tee forwards
  identical bytes and the same signature, the answer is rails', Meta's GET goes straight to rails, and with the bridge **stopped** (and before
  it was ever started) Caddy still reaches rails.

## 7. Not verified

- Never run against a real Meta account, a real WhatsApp customer or a real browser. The payload shapes and the `connect | pre_accept |
  accept | reject | terminate` bodies follow Meta's current Calling API pages (user-initiated and business-initiated calls); the error codes
  `138006` and `138037` are from the same pages.
- Whether Meta's webhook for a **call** is delivered to the same callback URL as messages (so that `/webhooks/whatsapp/<phone>` sees it) depends
  on how the app's webhook is configured; the design assumes it is.
- `lb_try_duration` / `lb_policy first` behaviour is proven by the stack check with a stopped container, not with a bridge that hangs.
- The event stream through Caddy was not run end to end in CI (it needs a logged-in Chatwoot session); the headers are tested, and `flush_interval -1` is set.
- The limits (20 an hour, 5 a day) are our own, not Meta's. Whether Meta's own limits are tighter in practice is not known.
- No softphone yet: nothing in the panel places or answers a call until the next step.

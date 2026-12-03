# Meta settings page (`/panel/settings`)

A page inside the CRM, on the same address as the Lead Panel (Caddy already sends `/panel/*` to the bridge).
Only a **Chatwoot administrator** can use it. Everyone else gets 404.

## Who can open it

- The bridge forwards the logged-in person's own session headers to Chatwoot (`GET /api/v1/profile`) and requires
  the role `administrator` for the CRM's account. Agents and Managers (an agent role in Chatwoot) get **404**; no
  session gets 401. No admin token is used.
- The page itself (`/panel/settings`, a static file) holds no data. If the API answers 404 it shows "Not found".
- The Lead Panel in the right sidebar shows a **Settings** link, but only for administrators.
  It opens `/panel/settings?account_id=N` in a new tab.

## What it does

| Field | Meaning |
|---|---|
| Dry run | on: events are only written to the log, nothing goes to Meta |
| Test mode | on: events carry the test event code (Events Manager > Test events) |
| Test event code | letters, digits, `-`, `_`, up to 64 characters |
| Send test Purchase | sends ONE Purchase (sample value 1500 BDT, `cw-test-...` event id) to the default dataset with the test event code, always as a test event; shows Meta's answer. **With Dry run ON it sends nothing** and says so |
| Last 20 events | event name, stage, time (Dhaka), result: sent / dry run / failed / test |

Saving writes `/state/settings.json` (on the `bridge_state` volume) and applies **at once, without a restart**. A key
saved there overrides the environment value (`DRY_RUN`, `TEST_MODE`, `META_TEST_EVENT_CODE`); a key never saved still
follows the environment. The last events are in `/state/events.json`.
The page never shows the Meta token, the dataset id or any other secret, only "set / not set".

## The test event, in 3 steps (as shown on the page)

1. **Paste the Test event code** from Events Manager > your dataset > Test events (looks like `TEST12345`), then
   "Save test event code".
2. **Click "Send test Purchase".**
3. **See the result**: a green or red line, and below it Meta's own answer:
   - *Used the test event code*: yes (with the code), or no when nothing was sent;
   - `events_received` (1 means Meta took the event), `fbtrace_id` (quote it to Meta support), Meta's `messages`;
   - *Error*: Meta's error text, type, code and subcode when it refused;
   - the raw answer (secrets masked) in a box.

**Dry run warning.** While Dry run is ON the page shows an orange banner: *nothing is sent to Meta, not even the
test event*. The button then only writes a `dry run` line to the last-20 list and answers `sent: false`; turn Dry run
off, save, and send again. (This changed in image/bridge of this release: before, the test button sent even in dry run.)

The test answer has these extra fields: `sent`, `dryRun`, `usedTestCode`, `testCode`, `eventsReceived`,
`fbtraceId`, `messages`, `errorDetail {message,type,code,subcode,fbtraceId}`.

**Not built (on purpose):** "send a test Lead / Purchase for a conversation id". It would put a real customer's
hashed phone/email into a test event and needs a conversation lookup on this page; the simple sample Purchase above
is enough to prove the connection. The list in "Last 20 events" shows real events as they happen.

## API (for reference)

`GET /panel/api/settings/me`, `GET /panel/api/settings`, `POST /panel/api/settings`,
`POST /panel/api/settings/test-purchase`, each with `account_id`, the agent's session headers and same-origin rules,
as in `docs/` for the Lead Panel.

## Not verified

Not run against a real Chatwoot or Meta: the administrator check relies on Chatwoot's profile answer having
`accounts[].role`, and the test Purchase is a CRM-style event (`action_source: system_generated`) with a made-up
identifier, so Meta's Test events tool may flag missing match keys even when the request is accepted.

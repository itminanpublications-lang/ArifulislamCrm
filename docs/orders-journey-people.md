# Orders, customer journey, agent performance, duplicate contacts, WhatsApp templates and forms

Our own code, in the bridge (`bridge/`), no change to Chatwoot's source and no enterprise code. All pages are static
files served at `/panel/...`; the data comes from `/panel/api/...`, and every request carries the logged-in agent's
own Chatwoot session, so Chatwoot decides who is who. Nothing here is applied to the live system: deploying the new
bridge image is a separate step.

Who may open what:

| Page | Administrator | Manager | Agent |
|---|---|---|---|
| `/panel/orders` | all orders | all orders | own orders only |
| Journey tab in the Lead Panel | any conversation they may open | same | same |
| `/panel/performance` | yes | yes | not found |
| `/panel/duplicates` (list, preview, merge) | yes | yes | not found |
| `/panel/templates` list and send | yes | yes | yes |
| `/panel/templates` create | yes | yes | not found |

"Manager" is the level of Settings > Agents (`docs/manager-role.md`). The bridge recognises a Manager by the
permissions Chatwoot's profile shows for them (`report_manage` and `contact_manage`, which our overlay gives that level).

Every page needs `?account_id=N` (the Lead Panel links add it).

## D. Orders (`/panel/orders`)

The list of the sales ledger (`ledger.js`): one row per conversation whose lead stage became **Converted** (Order
Confirmed) with an order value, or later **Lost** (Cancelled). Columns: order date (Dhaka day), conversation (link),
agent, status, value (BDT), lead source, **Purchase sent to Meta: yes / no**, and the **last Meta result**
(sent / failed with the reason / dry run / not sent) with its time.

Filters: from / to date, agent (name or id), status, Purchase sent yes / no. **Download CSV** gives the same rows
(a cell starting with `=`, `+`, `-` or `@` gets a leading quote so a spreadsheet never runs it).

There is no "create order" form and no route that writes an order: an order exists only because the lead stage says so.

The Meta result comes from `journey.js`: the stage handler (`stage.js`) now notes, for every stage change it handles,
what happened (`sent`, `failed`, `dry_run`, or why it was skipped). Orders confirmed **before** this version was
deployed have no such note and show "No" / "no Purchase event seen by the bridge", even if the event was sent then.

## E. Customer journey (Journey tab of the Lead Panel)

One list in time order for the open conversation:

- the ad: source, ad id, click id (only its first 12 characters), ad link (written by `referral.js`);
- the first message the customer sent;
- every lead stage change the bridge saw, with the Meta event result;
- label and assignment changes (Chatwoot's own activity messages);
- calls: private notes that mention a call (call permission requests, call notes);
- other private notes;
- the order (confirmed, cancelled).

It also has links to `/panel/orders` and to `/panel/templates` for this conversation. The bridge reads the newest
200 messages of the conversation (10 pages of 20). Stage changes made before this version was deployed are not in the
list (Chatwoot keeps no history of a custom attribute). Label and assignment lines depend on the wording of Chatwoot's
activity messages ("label" / "assign" in the text).

## F. Agent performance (`/panel/performance`)

Per agent and date range (empty = last 30 days; at most one year; days are Dhaka days, `REPORT_UTC_OFFSET`):
conversations handled, resolved, average first response time (Chatwoot's own summary report,
`/api/v2/accounts/N/summary_reports/agent`), orders confirmed and their value (from the ledger, by order date).
Orders with no human assignee are shown in one line below the table. **Download CSV** is the table.

The first response time here is Chatwoot's number (it can differ from our SLA badge, which counts from the conversation
start with no business hours, `docs/sla.md`).

## G. Duplicate contacts (`/panel/duplicates`)

Reads the contact list (newest activity first, `DUPLICATE_SCAN_PAGES` pages of 15, default 100 = 1500 contacts) and
groups contacts that share a phone number (`01712345678`, `+8801712345678` and `008801712345678` are the same) or an
email, also through a third contact. For a pair, **Preview** shows which contact is kept (the oldest), which one is
merged and deleted, how many conversations move, and that it cannot be undone. **Merge now** calls Chatwoot's own
contact merge (`POST /api/v1/accounts/N/actions/contact_merge`). Only two contacts that really share a phone or an
email are merged; anything else is refused (HTTP 422). Each merge is written to the audit log (`docs/audit-log.md`).

Chatwoot keeps the base contact's own name, email and phone; the preview says when the merged contact had a detail the
base lacks, to be added by hand.

## H. WhatsApp templates and forms (`/panel/templates`)

Settings (bridge `.env`; independent of `WHATSAPP_CALLS_ENABLED`):

- `WHATSAPP_BUSINESS_ACCOUNT_ID` (the WABA id, also used for the Meta stage events);
- `WHATSAPP_ACCESS_TOKEN`: a token with `whatsapp_business_management` (templates) and `whatsapp_business_messaging`
  (sending);
- `WHATSAPP_PHONE_NUMBER_ID` (to send), optional `WHATSAPP_INBOX_ID` (only that inbox may send).

Without them the page lists what is missing and nothing talks to Meta.

What it does:

1. **List** the templates of the WABA with their status (APPROVED, PENDING, REJECTED + reason). First 100 only.
2. **Create** (administrators and Managers): name, language, category (Utility / Marketing / Authentication), text with
   `{{1}}`, `{{2}}` (in order, not at the very start or end, an example for each), optional footer and up to 3
   quick-reply buttons. It is **submitted to Meta for approval**; the status shows as PENDING until Meta decides.
   Press "Refresh status" later. Header images/videos, URL and phone buttons are not supported by this page.
3. **Send a template** from a conversation (open the page from the Lead Panel's Journey tab): only an APPROVED template,
   asked of Meta at that moment; the values fill `{{1}}`, `{{2}}`; works **outside the 24 hour window**. The customer's
   number comes from Chatwoot's answer for that conversation, never from the browser. A private note records what was
   sent (a message sent straight to the Cloud API does not appear in the conversation) and the audit log gets a row
   without the number.
4. **Quick replies / form**: up to 3 quick-reply buttons, or a **WhatsApp Flow** ("form") by its Flow id. These are
   session messages: WhatsApp allows them only **inside the 24 hour window**; with the window closed the bridge answers
   409 and the agent uses a template. The Flow itself is built and published in Meta's Flow builder; this page only sends it.

A limit of 60 sends per agent per hour protects the number's quality rating.

### What Meta must approve, and what needs a live test

Meta must approve **every template** before it can be sent (usually minutes to a day; Marketing templates are checked
harder and can be refused; a template's category can be changed by Meta). A Flow must be **published** in Meta's Flow
builder before it can be sent. Quick-reply and Flow messages need no approval but the 24 hour window. The access token
must belong to a system user that has the WhatsApp Business Account and the app.

## Not verified

Everything below was **not run against real Meta, Chatwoot or a browser**. Only the logic with stand-ins is tested
(`bridge/test/ops.test.js`, `bridge/test/sidebar.test.js`).

- Meta's Graph API calls (list / create template, send template, buttons, Flow): the field names follow Meta's public
  documentation from memory of v27.0; no call was made. Error codes are mapped from the documented list.
- The Manager check: the guard relies on Chatwoot's profile showing `permissions` for the account with `report_manage` and
  `contact_manage` for a Manager. If the profile does not include `permissions`, Managers are treated like agents on the
  staff pages (the safe direction).
- Chatwoot's per-agent summary report (`/api/v2/accounts/N/summary_reports/agent`), the contact list
  (`/contacts?page=&sort=-last_activity_at`), the merge endpoint (`/actions/contact_merge`) and the message paging
  (`?before=`): paths and field names from Chatwoot v4.20.2's source, not called here. The report's time unit
  (seconds) is assumed.
- That the Automation user's token may call those endpoints and the merge.
- The pages and the Journey tab in a real browser and in the real right sidebar (checked only with a fake page).
- CSV opening in Excel / Google Sheets.
- The "Purchase sent to Meta" column for orders confirmed before this version (see D).
- Large accounts: the duplicate finder reads at most 1500 contacts per search (cached for 60 seconds).

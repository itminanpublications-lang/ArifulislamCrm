# UI tweaks without rebuilding Chatwoot (stage A2b)

`bridge/panel/ui-tweaks.js` and `bridge/panel/ui-tweaks.css` hide the "Upgrade now"
blocks and show **Ariful Islam CRM** instead of "Chatwoot" in the dashboard. The
bridge already serves everything under `/panel/` on the CRM's own origin (Caddy
sends `/panel/*` to the bridge), so nothing else has to change.

This file only documents the setting. Nothing here edits a live YAML or the live
database; applying it is a separate, deliberate step.

## The exact value of `DASHBOARD_SCRIPTS`

Chatwoot's installation setting `DASHBOARD_SCRIPTS` is added as the last items of
`<body>` on every dashboard page (not on sensitive pages such as the login
token pages). Set it to these twelve lines, exactly and in this order (`defer` scripts run
in order, so `logic.js` and `softphone.js` must come before the scripts that use them):

```html
<link rel="stylesheet" href="/panel/ui-tweaks.css">
<script src="/panel/ui-strings.js" defer></script>
<script src="/panel/ui-tweaks.js" defer></script>
<link rel="stylesheet" href="/panel/call-widget.css">
<script src="/panel/logic.js" defer></script>
<script src="/panel/sla-logic.js" defer></script>
<script src="/panel/softphone.js" defer></script>
<script src="/panel/call-widget.js" defer></script>
<link rel="stylesheet" href="/panel/sidebar.css">
<script src="/panel/sidebar.js" defer></script>
<link rel="stylesheet" href="/panel/agents-manager.css">
<script src="/panel/agents-manager.js" defer></script>
```

- `ui-strings.js`: generated list of the shipped sentences of every language (keys only); must come before `ui-tweaks.js`.
- `sla-logic.js`: the first-response SLA arithmetic (`docs/sla.md`); the Lead Panel's SLA badge needs it.
- `ui-tweaks.*`: hides "Upgrade" blocks and paywall sentences, shows our name.
- `agents-manager.*`: the Administrator / Manager / Agent "Level" dropdown on Settings > Agents
  (`docs/agents-level-dropdown.md`). It does nothing on other pages.
- `logic.js`, `softphone.js`, `call-widget.*`: the WhatsApp call widget (see the end of this
  file; it draws nothing unless calling is switched on).
- `sidebar.*`: the Lead Panel inside the right contact sidebar (see "The sidebar Lead Panel"
  below). If the sidebar is not found it does nothing and the "Lead Panel" tab stays.

All are relative to the CRM's own address, so there is no domain to edit.

### One way to set it

`setup/part_h_frontend_config.rb` sets this value (and the four brand link settings, see
`docs/branding-coverage.md`). By hand, in a Rails console / runner:

```ruby
value = [
  '<link rel="stylesheet" href="/panel/ui-tweaks.css">',
  '<script src="/panel/ui-strings.js" defer></script>',
  '<script src="/panel/ui-tweaks.js" defer></script>',
  '<link rel="stylesheet" href="/panel/call-widget.css">',
  '<script src="/panel/logic.js" defer></script>',
  '<script src="/panel/sla-logic.js" defer></script>',
  '<script src="/panel/softphone.js" defer></script>',
  '<script src="/panel/call-widget.js" defer></script>',
  '<link rel="stylesheet" href="/panel/sidebar.css">',
  '<script src="/panel/sidebar.js" defer></script>',
  '<link rel="stylesheet" href="/panel/agents-manager.css">',
  '<script src="/panel/agents-manager.js" defer></script>'
].join("\n")
config = InstallationConfig.find_or_initialize_by(name: 'DASHBOARD_SCRIPTS')
config.value = value
config.save!
GlobalConfig.clear_cache
```

To switch it off again: set `config.value = nil` (or an empty string) the same way.
Reload the dashboard (hard refresh) after either change.

## What it covers

Hides ("Upgrade now" / "Upgrade" / "See plans" / "View plans" / "Upgrade to Business"
or "Premium" / "Open billing" / "View plans in Shopify" buttons or links, and the small block around them),
and the paywall sentences that have no button ("only available in the paid plans", "reach out to your
administrator for the upgrade", "API access tokens are available on paid plans", ...) one by one:
- Custom Roles, SLA, Audit Logs, Webhooks, SAML/Security, CSAT review notes, Captain,
  Companies, campaign analytics, conversation required attributes, help-center upgrade
  page, billing/translation notes: every place whose paywall has one of those button
  labels. The block is the largest nearby element with short text and no form field.
- Menu entries that lead to paid-only pages (`/settings/custom-roles`, `/settings/sla`,
  `/settings/audit-logs`, `/settings/billing`, `/captain`, `/companies`).
- Links to `chatwoot.com` (and every sub-address such as `help.` / `status.` / `trust.`), `chwt.app`,
  `github.com/chatwoot/...` and the Chatwoot Discord (docs, changelog, status, pricing, GitHub), with their menu row.

Replaces "Chatwoot" with "Ariful Islam CRM":
- the browser tab title;
- any interface sentence that matches one of the 50 English sentences of Chatwoot's
  own locale files, on every page;
- any other text with the word, on settings, login, onboarding, captain, campaigns,
  portals, reports and Super Admin pages only;
- `placeholder`, `title` and `aria-label` of elements on those same pages.

## What it never touches

Message text and bubbles, rich text (`.prose`, editors, `contenteditable`), inputs,
textareas, selects, code blocks, conversation list cards (`.conversation`), and
anything on the conversation, contact, inbox and dashboard pages other than the
exact interface sentences above. It does not write input values and does not
change layout, colours or fonts. It makes no network request and stores nothing.

## What it cannot do (needs stage A3, a real frontend rebuild)

- Text that Chatwoot builds from several pieces, or with HTML in the sentence
  (for example a sentence with a link in the middle), is not an exact match, so on
  conversation/contact/dashboard pages it stays. On settings pages the word is still
  replaced piece by piece.
- Other languages: `ui-strings.js` (generated from the shipped locale files) lets it recognise the known and
  paywall sentences of every language. Text it does not know is only replaced on the pages listed above.
- Paywall sentences are matched by their exact text (English: `PAYWALL_STRINGS`; every language: the generated
  `ui-strings.js`), from Chatwoot v4.20.2's locale files. A sentence a later Chatwoot version words differently is
  not matched; only buttons with an "Upgrade"-style label are.
- If a paywall block is also the whole page (Custom Roles), the page shows one neutral line,
  "This feature is not available in Ariful Islam CRM.", instead of an empty page.
- A name typed by a user, such as an inbox or agent called "Chatwoot", is shown
  changed on settings pages.
- Strings inside images and the Chatwoot logo (set `LOGO`, `LOGO_DARK`,
  `LOGO_THUMBNAIL` in the installation settings instead).
- The email and system messages in `config/locales/en.yml`, the widget and the survey
  page (separate bundles; the widget's "Powered by" uses `WIDGET_BRAND_URL` /
  `BRAND_NAME`).
- It runs after the page loads, so a very short flash of the old text can happen on
  slow devices. The CSS hides links and menu entries before the script runs.

## Not verified

Not run in a real Chatwoot dashboard: the markers it relies on (class names, the
`data-message-id` attribute, button labels) come from reading Chatwoot v4.20.2's
source, and the tests use a small fake page. If the dashboard sends a
Content-Security-Policy that blocks same-origin scripts, the script would not load;
Chatwoot's own source sets none for the dashboard, but the live Caddy/proxy was not
checked.

## The WhatsApp call widget (`/panel/call-widget.js`)

The second script is the always-on incoming-call widget. On every dashboard page it
asks the bridge (`/panel/api/whatsapp/calls/config`, with the agent's own session)
whether calling is on. If calling is off (`WHATSAPP_CALLS_ENABLED` is not `true`, the
default), or the bridge is older, it stops and draws nothing at all.

When calling is on it opens one event stream for the agent's WhatsApp inboxes and, for
a ringing call, shows a popup with the caller's name and Accept / Reject buttons, plus
a ringtone made with WebAudio (no sound file). Accept runs: pre-accept, the browser's
WebRTC connection (microphone, Opus), then accept. Only one open tab answers a call
(Web Locks, or a BroadcastChannel vote where those are missing). The Lead Panel's
"WhatsApp call" button shares this widget's call, because a dashboard-app iframe may
not be allowed to use the microphone.


To take only the widget away, remove `call-widget.css`, `softphone.js` and `call-widget.js`
from the value above (keep `logic.js` while `sidebar.js` is in) and reload.

## The sidebar Lead Panel (`/panel/sidebar.js`)

`sidebar.js` + `sidebar.css` put the Lead Panel at the TOP of Chatwoot's right contact
sidebar, on every conversation page, so agents need no extra tab.

- It watches the page (MutationObserver plus a light poll for address changes). When the
  address is `/app/accounts/N/.../conversations/M` and the right sidebar is found, it inserts
  the panel as the first child of that sidebar and loads the chat through the agent's own
  session (same cookie, same `/api/v1/...` calls as the tab).
- **If the sidebar element is not found it does nothing**: no error, nothing drawn. The old
  "Lead Panel" tab (the Dashboard App iframe) keeps working as the fallback.
- Top mini-menu: **Profile | Stage | Order | Follow-up**.
  - Profile: name, phone, WhatsApp, email, address, lead source, ad id; Call, WhatsApp Message
    and (calling on) WhatsApp Call buttons, with the same `tel:` / `wa.me` / call-permission
    logic as the tab.
  - Stage: big one-tap chips. Shown names: New Lead, Interested, Not Interested, Order
    Confirmed, Lost. The stored values do not change (Intake, Qualified, Not qualified,
    Converted, Lost). Order Confirmed with no order value opens a small amount box; it saves
    the value first, then the stage (the bridge sends Purchase as before). Below: label chips
    (full-list replace, as before) and "+ New label" (name + colour, created in Chatwoot).
  - Order: the order value (BDT).
  - Follow-up: date, note, quick buttons Today / Tomorrow / 3 days (Dhaka calendar), Save, Clear.
- Both `sidebar.js` and the tab use the same pure functions in `logic.js`.

### Not verified

The sidebar is found like this (SIDEBAR_SELECTORS in sidebar.js): in Chatwoot v4.20.2 the Contact
panel is <div class="w-full"> and only it contains <div class="px-2 pb-8 list-group"> (read from
`ContactPanel.vue` in Chatwoot's source), so the panel is inserted as the first child of the parent of
`.list-group`. This was checked against the source, NOT in a live dashboard, and it breaks if a later
Chatwoot version renames that class. If nothing matches, the panel does not appear (the tab
remains). Change the list in `sidebar.js` if it ever needs to follow a new version.

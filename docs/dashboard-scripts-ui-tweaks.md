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
token pages). Set it to these four lines, exactly (the last two are the WhatsApp
call widget, see the end of this file; it draws nothing unless calling is switched on):

```html
<link rel="stylesheet" href="/panel/ui-tweaks.css">
<script src="/panel/ui-tweaks.js" defer></script>
<link rel="stylesheet" href="/panel/call-widget.css">
<script src="/panel/call-widget.js" defer></script>
```

All are relative to the CRM's own address, so there is no domain to edit.

### One way to set it (Rails console / runner, same style as `setup/part_c_branding.rb`)

```ruby
value = [
  '<link rel="stylesheet" href="/panel/ui-tweaks.css">',
  '<script src="/panel/ui-tweaks.js" defer></script>',
  '<link rel="stylesheet" href="/panel/call-widget.css">',
  '<script src="/panel/call-widget.js" defer></script>'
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
or "Premium" buttons or links, and the small block around them):
- Custom Roles, SLA, Audit Logs, Webhooks, SAML/Security, CSAT review notes, Captain,
  Companies, campaign analytics, conversation required attributes, help-center upgrade
  page, billing/translation notes: every place whose paywall has one of those button
  labels. The block is the largest nearby element with short text and no form field.
- Menu entries that lead to paid-only pages (`/settings/custom-roles`, `/settings/sla`,
  `/settings/audit-logs`, `/settings/billing`, `/captain`, `/companies`).
- Links to `chatwoot.com`, `chwt.app`, `status.chatwoot.com`, `trust.chatwoot.com`
  (docs, changelog, status, pricing), with their menu row.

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
- Other languages: the 50 known sentences are English. The generic replacement works
  in any language, but only on the pages listed above.
- A paywall without an "Upgrade" style button (for example the non-admin variant that
  only says "ask your administrator") stays visible. So do paywalls whose button has
  a different label.
- If a paywall block is also the whole page (Custom Roles), the page shows empty
  instead of the paywall; the menu entry is hidden, so it is rarely opened.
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

To take only the widget away, remove its two lines from the value above and reload.

# Branding and paywall clean-up: what is covered, what is not (image 4.20.2-ce.5)

## How it is applied, and why it is not a frontend rebuild

The task was: rebuild the Chatwoot dashboard from the `-ce` image if possible, otherwise overlay views/locales plus
our `DASHBOARD_SCRIPTS` files. **The rebuild was not attempted** (fallback used):

- The official Chatwoot Dockerfile deletes `node_modules` after `assets:precompile`, and the final image has the
  `node` binary but no `npm`/`pnpm`. A rebuild would need a full `pnpm install` plus the vite build of the whole
  dashboard inside our CI, with a cache and ~20 minutes, and **it cannot be tried on this computer (no Docker)**.
  I did not want to ship an untested rebuild of the whole dashboard.
- The workflow now has a **report-only probe step** ("Frontend rebuild probe") that prints whether `pnpm`, `npm`,
  `node_modules`, the vite config and `app/javascript` exist in the base image. It never fails the build. Read its
  output in GitHub Actions if you want to decide on a real rebuild later (that would be a separate stage).

So the changes are made by three layers:

| Layer | What | Where |
|---|---|---|
| 1. Rails overlay (in the image) | Super Admin views, mail templates, mail subjects and sender, all-language text scrub, the levels endpoint, the audit log | `chatwoot-image/overlay/` |
| 2. Dashboard scripts (served by the bridge) | text replacement, paywall hiding, the Level dropdown | `bridge/panel/*.js,*.css` via `DASHBOARD_SCRIPTS` |
| 3. Installation settings | logo, brand links | `setup/part_g_logo.rb`, `setup/part_h_frontend_config.rb` |

Nothing enterprise is read, copied or switched on. No paywalled feature is unlocked: prompts are only hidden.

## 1. "Chatwoot" text and links

### Covered

- **Browser tab title** on every dashboard page (script; the Rails page title already comes from `INSTALLATION_NAME`).
- **English interface sentences** of the dashboard that contain the word (the exact list is `KNOWN_STRINGS` in
  `bridge/panel/ui-tweaks.js`), on every page, including "Login to Chatwoot" on the login page, "Get started with
  Chatwoot", "Powered by Chatwoot" / "Made with Chatwoot" where they appear in the dashboard.
- **Any other "Chatwoot" word** in text, `placeholder`, `title`, `aria-label` on settings, login, onboarding,
  captain, campaigns, portals, reports, upgrade and Super Admin pages.
- **Links** to `chatwoot.com` (all sub-addresses: docs, help, changelog, status, trust, pricing), `chwt.app`,
  `github.com/chatwoot/...` and the Chatwoot Discord are hidden by CSS before the script runs, with their menu row.
- **Super Admin** (server side, `chatwoot-image/overlay/app/views/`):
  - page title `<page> - Ariful Islam CRM`, sign-in page title and logo alt text;
  - the top-left name and the version (the version is plain text, the GitHub release link is gone);
  - **the support chat widget is removed** (it sent the installation id and the Super Admin's name and email to
    Chatwoot's servers);
  - `sales@chatwoot.com` and the "Need help? Discord / chat" row are removed;
  - the per-feature "documentation" links (`_help_link`) and the "Switch to Enterprise edition" button on locked
    feature cards are removed;
  - favicons: our icons (`/favicon-*.png`, `/apple-touch-icon.png`, served from the image's `public/`, or replaced
    from the Settings page); logo: `/brand-assets/logo*.svg` (the sign-in page already used these paths);
  - the Roles page text no longer says "Chatwoot Agent".
- **English texts of the Rails locale** (`config/locales/zz_ariful_brand.en.yml`): the integration descriptions
  (Slack, Webhooks, Dyte), the onboarding heading, two Super Admin messages, and two Captain texts.
- **Login page / widget brand links:** `setup/part_h_frontend_config.rb` points `BRAND_URL`, `WIDGET_BRAND_URL`,
  `TERMS_URL`, `PRIVACY_URL` at our own address (default `https://crm.itminanpublications.com`; both can be changed
  with `ARIFUL_BASE_URL`, `ARIFUL_TERMS_URL`, `ARIFUL_PRIVACY_URL`). **Not applied to the live system.**
- **Error pages:** the static pages in `public/` (404, 422, 500, ...) contain no "Chatwoot" text.

### Added in image 4.20.2-ce.5

- **Mails.** The five templates that said "Chatwoot" are overridden (`app/views/layouts/mailer/base.liquid`, the three
  administrator notification mails, the confirmation mail). The mail **subjects** (hard-coded in Ruby, for example
  "Your Chatwoot account deletion has been scheduled") are rebranded by `ArifulCrm::MailerBrand`, which wraps the one
  method every notification mail goes through. The **sender text** becomes `Ariful Islam CRM <noreply@your-host>` when
  `MAILER_SENDER_EMAIL` is not set (host taken from `FRONTEND_URL`). The `hello@chatwoot.com` line of the inactivity
  mail is replaced by "contact your account administrator".
- **All shipped languages (Rails side, mails and system texts).** At boot every translation of every language,
  Bengali (bn) included, is scanned and the capitalised word "Chatwoot" in a text is replaced by "Ariful Islam CRM"
  (`ArifulCrm::Branding.rebrand_translations!`, `config/initializers/ariful_i18n_brand.rb`). Header names
  (`X-Chatwoot-...`), folder names (`chatwoot/tools`) and longer words (`ChatwootHub`) are left alone.
- **Customer chat widget and survey page.** Their texts already follow `INSTALLATION_NAME` / `BRAND_NAME` (they
  replace the word themselves), and the "Powered by" link follows `WIDGET_BRAND_URL`. `setup/part_h_frontend_config.rb`
  now also sets `INSTALLATION_NAME` and `BRAND_NAME` to "Ariful Islam CRM", so the widget, the survey page and the
  mails say our name. Nothing is patched in the widget.
- **Dashboard, other languages.** `bridge/panel/ui-strings.js` (generated from Chatwoot's own locale files by
  `bridge/tools/gen-ui-strings.js`, keys only, no sentences) lets the script recognise the shipped sentences of every
  language, Bengali included, and the paywall sentences of every language.

### NOT covered (honest list)

- **The widget footer cannot be removed.** Hiding "Powered by ..." is the `disableBranding` feature, which is an
  enterprise feature flag; we do not enable it. The footer stays, but it now says "Powered by Ariful Islam CRM" and
  links to `WIDGET_BRAND_URL`. Chatwoot appends `utm_...` parameters to that link; they are not removed.
- **`MAILER_SENDER_EMAIL` is yours to set.** The default sender above needs a real mailbox on your SMTP service.
  Set `MAILER_SENDER_EMAIL` in the Rails environment (docs only, not applied) to the address you really send from.
- **Other mails.** The conversation reply / transcript mails and the contact import mails have no "Chatwoot" in their
  templates, but any text a customer or agent wrote is of course not changed. Their sender follows the default above.
- **Text built from pieces or with markup/placeholders** outside the settings-style pages (conversation, contact and
  dashboard pages): the script only replaces exact known sentences there, so that customers' words are never touched.
  Known leftover: the Year in Review share text (a placeholder sentence on a non-settings page).
- **Placeholder sentences.** 8 English dashboard/widget/survey sentences with "Chatwoot" also have a placeholder
  (504 across all languages). The generic replacement handles them only on settings, login, onboarding, captain,
  campaigns, portals, reports and Super Admin pages.
- **Widget and survey, other pieces.** Strings inside their bundles that do not run through the name replacement,
  and anything in the customer's own website code, are not touched. Not checked on a live widget.
- **Images:** any Chatwoot logo inside an image (use the `LOGO*` settings; done by `part_g_logo.rb`).
- **Other `en.yml` leaves** that mention Chatwoot as a technical name: the header names `X-Chatwoot-*` and the tools
  folder `chatwoot/tools` are left alone on purpose.
- **A very short flash** of the old text can show on slow devices (the script runs after the page loads). Links are
  hidden by CSS before it runs.
- **Not verified in a real browser or a real mailbox:** every selector, label and page path used by the scripts comes
  from reading Chatwoot v4.20.2's source and fake-page tests. The Rails views, locales, mail subjects and sender are
  checked in CI (`ariful_audit_check.rb`, `ariful_levels_check.rb`), not on the live system, and no mail was sent.

## 2. "Upgrade now" and paywall prompts

### Covered

- Buttons and links with the labels Upgrade, Upgrade now, Upgrade plan, Upgrade to ..., See plans, View plans,
  View plans in Shopify, Open billing: hidden, with the small self-contained block around them.
- **Paywall sentences without a button** (the "only available on paid plans" / "reach out to your administrator
  for the upgrade" variants, `API access tokens are available on paid plans`, the assignment "premium" prompts, ...):
  matched by exact English text (`PAYWALL_STRINGS`, generated from the dashboard's own locale keys with PAYWALL,
  UPGRADE, PAID_PLAN, premium) and hidden. Custom roles, SLA, audit logs, webhooks, SAML, captain, companies,
  campaign analytics, required attributes, help-center upgrade page, translation, billing notes are all in it.
- Menu entries that lead to paid-only pages (`custom-roles`, `sla`, `audit-logs`, `billing`, `captain`, `companies`).
- Super Admin: the "Switch to Enterprise edition" buttons.

### Pages that become empty

When hiding a paywall leaves a block with no text and no form field, the script puts one short neutral line in
it: "This feature is not available in Ariful Islam CRM." (`ui-tweaks.js`, `noteIfEmpty`). It is added once, only
where something was hidden, never when other text or an input remains.

### NOT covered

- A prompt worded differently in a later Chatwoot version is not matched (the sets are generated from v4.20.2;
  re-run `bridge/tools/gen-ui-strings.js` after an upgrade).
- Paywall sentences with a placeholder: the scan of v4.20.2 found none among the PAYWALL / UPGRADE / PAID_PLAN /
  PREMIUM keys, so nothing is matched by pattern.
- Short non-English "Upgrade" button labels that are not in our label list are only hidden when their sentence is in
  the generated paywall set.
- A short label that is not an upgrade label (for example the word "Premium" on a badge) is left alone on purpose.
- Features that are really paid stay locked: nothing is unlocked.

## 3. Agents page Manager dropdown

See `docs/agents-level-dropdown.md`.

## 4. Super Admin branding

Covered in section 1 (Super Admin). Not covered: the Super Admin dashboard widgets that come from Chatwoot's gems
(Administrate) keep their own wording where it does not say "Chatwoot".

## 5. Tests

- Local: `bridge/test/ui-tweaks.test.js`, `agents-manager.test.js`, `settings.test.js`, `brand-assets.test.js`
  (fake page, no browser).
- CI (`build-chatwoot.yml`): the image is built, booted against Postgres + Redis, and
  `ariful_levels_check.rb` checks the levels endpoint, the Super Admin pages (no `chatwoot.com`, `github.com`,
  Discord, support widget; our title and icons) and the English text override; `ariful_audit_check.rb` checks the mail
  subjects and bodies, the default sender, the all-language text scrub and the audit log (`docs/audit-log.md`).

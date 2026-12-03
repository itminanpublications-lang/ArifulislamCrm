# Branding and paywall clean-up: what is covered, what is not (image 4.20.2-ce.4)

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
| 1. Rails overlay (in the image) | Super Admin views, English locale texts, the levels endpoint | `chatwoot-image/overlay/` |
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

### NOT covered (honest list)

- **Text built from pieces or with markup/placeholders** outside the settings-style pages (conversation, contact and
  dashboard pages): the script only replaces exact known sentences there, so that customers' words are never touched.
- **Other languages.** Known sentences and the Rails override are English. (Our dashboard is used in English.)
- **Emails** (Chatwoot's mail templates: account deletion notices, conversation transcript / reply footers, the
  confirmation mail uses `BRAND_NAME` but has a "Chatwoot" fallback). Not overridden.
- **Widget and survey bundles** (the customer-facing chat widget, CSAT survey page): separate bundles, not loaded
  with `DASHBOARD_SCRIPTS`. Their "Powered by" link follows `WIDGET_BRAND_URL`; the text is not changed.
- **Images:** any Chatwoot logo inside an image (use the `LOGO*` settings; done by `part_g_logo.rb`).
- **Other `en.yml` leaves** that mention Chatwoot as a technical name: the header names `X-Chatwoot-*` and the tools
  folder `chatwoot/tools` are left alone on purpose.
- **A very short flash** of the old text can show on slow devices (the script runs after the page loads). Links are
  hidden by CSS before it runs.
- **Not verified in a real browser:** every selector, label and page path used by the scripts comes from reading
  Chatwoot v4.20.2's source and fake-page tests. The Rails views and locale are checked in CI
  (`chatwoot-image/test/ariful_levels_check.rb`), not on the live system.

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

### NOT covered

- A paywall page whose whole content is a prompt shows up **empty** instead of the prompt (the menu entry is hidden,
  so it is rarely opened).
- A prompt worded differently in a later Chatwoot version, in another language, or built with a placeholder
  (for example a sentence with a number in it) is not matched.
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
  Discord, support widget; our title and icons) and the English text override.

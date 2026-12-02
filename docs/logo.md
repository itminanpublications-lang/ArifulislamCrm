# Logo and favicon

There are two ways to change the logo. Use the first one.

1. **Upload on the Settings page (no rebuild, no restart).** A Chatwoot **administrator** opens
   Lead Panel > Settings (`/panel/settings`) and uses the "Logo and favicon" section. See the next part.
2. **Replace the files and rebuild the Chatwoot image.** The old way, kept as a fallback (the last parts of this page).

## 1. Upload on the Settings page

What an administrator can do there:

| Box | Accepts | Limit | Notes |
|---|---|---|---|
| Logo | PNG, SVG or WebP | 1 MB | login page, dashboard sidebar, Super Admin (light) |
| Dark mode logo (optional) | PNG, SVG or WebP | 1 MB | if you upload no dark logo but you upload a logo, the normal logo is used in dark mode |
| Favicon (browser tab icon) | square PNG, ICO or SVG | 256 KB | 512 x 512 or bigger is best |
| Reset to default | | | every box has one; the default file shipped in the bridge image is used again |

* The page shows a preview, who changed what and when (the last 20 changes), and the file's type and size.
* The browser makes the favicon sizes 16, 32, 96, 180 (apple touch icon), 192 and 512 from your one picture. The
  server checks every size again from the file's own bytes (PNG header, exact width and height, size limit).
* The server decides the file type from the file's first bytes, not from its name or the browser's word.
* An SVG with a script, `foreignObject`, an `on...=` handler, a link to anything outside the file, an `@import`, a
  `DOCTYPE`/entity, or a `javascript:` value is **refused**. It is never "cleaned up": export a plain SVG.
* Only administrators can upload or reset (the bridge asks Chatwoot for the role of the logged-in agent; anyone
  else gets "not found"). Anyone, logged in or not, can *view* the pictures (the login page needs them).
* Files live in the bridge's `/state/brand/` (the `bridge_state` volume), so they survive a redeploy.

### The one-time Caddy change (you merge this, nothing here edits your live setup)

Chatwoot asks for its logo and icons at ten fixed paths. Caddy must send exactly those paths to the bridge. The
ready block is already in `docs/bridge-service-snippet.yaml` (inside the Caddy `command:`). These are the lines,
to put in the site block **before** the final `handle { reverse_proxy rails:3000 }`:

```
@brand_files path /brand-assets/logo.svg /brand-assets/logo_dark.svg /brand-assets/logo_thumbnail.svg /favicon.ico /favicon-16x16.png /favicon-32x32.png /favicon-96x96.png /apple-touch-icon.png /android-icon-192x192.png /favicon-512x512.png
handle @brand_files {
    rewrite * /panel/brand/public{path}
    reverse_proxy bridge:3000
}
```

Then recreate the Caddy container. Nothing else changes: `LOGO`, `LOGO_DARK` and `LOGO_THUMBNAIL` already point to
`/brand-assets/...` (`setup/part_g_logo.rb`), so no Chatwoot setting has to be edited.

| Path Chatwoot asks for | Served from |
|---|---|
| `/brand-assets/logo.svg` | uploaded logo, else the default `logo.svg` |
| `/brand-assets/logo_dark.svg` | uploaded dark logo, else the uploaded logo, else the default `logo_dark.svg` |
| `/brand-assets/logo_thumbnail.svg` | uploaded favicon (the SVG if you uploaded an SVG, else the 512 PNG), else the default `logo_thumbnail.svg` |
| `/favicon.ico` | uploaded ICO, else the uploaded favicon as a 32 PNG, else the default `favicon.ico` |
| `/favicon-16x16.png`, `/favicon-32x32.png`, `/favicon-96x96.png` | uploaded favicon (that size), else the default |
| `/apple-touch-icon.png` | uploaded favicon (180), else the default |
| `/android-icon-192x192.png`, `/favicon-512x512.png` | uploaded favicon (192 / 512), else the default |

The defaults are inside the bridge image (`bridge/panel/brand-defaults/`); Rails is never asked, so there is no loop.
The pictures are sent with an `ETag` and `cache-control: no-cache`, so a new logo shows after a refresh.
The bridge also answers the same pictures at `/panel/brand/public/<path>`, and the Settings page previews
`/panel/brand/logo`, `/panel/brand/logo-dark` and `/panel/brand/favicon`.

If the bridge is down these ten paths answer 502 (a missing logo, the CRM keeps working), like `/panel/`.

### Which pages use it

| Page | Covered? | How |
|---|---|---|
| Login page | yes | `LOGO` / `LOGO_DARK` = `/brand-assets/logo.svg` / `logo_dark.svg` (Caddy) |
| Dashboard (sidebar, tab icon) | yes | the same paths, `/favicon-*.png`, `/favicon-512x512.png` |
| Super Admin | yes | its templates write `/brand-assets/logo*.svg` as fixed paths (Caddy); it has no favicon tag, so the browser asks `/favicon.ico` (Caddy) |
| Phone home-screen icon, apple touch icon | yes | `/apple-touch-icon.png`, `/android-icon-192x192.png` |
| Chatwoot's other icon files (`android-icon-36/48/72/96/144`, `apple-icon-*`, `ms-icon-*`, `favicon-badge-*`) | **no** | Chatwoot's own pictures stay (they are used only for the web manifest / Windows tiles / the unread-count tab icon) |
| The website chat widget and emails | **no** | they use other settings (widget logo per inbox, mail template) |

### Not verified

* Not tested in a real browser or a real Chatwoot: the upload page itself, canvas drawing of the sizes (SVG and ICO
  pictures too), browsers' favicon caching, and whether every Chatwoot page really asks for the paths listed above
  (this comes from reading Chatwoot v4.20.2's source).
* The Caddy rule is tested in CI with a real `caddy:2` and the real bridge image (`stack-check`): each path is requested
  through Caddy and must answer 200 with the right content type and the default file. The live server's Caddy was not touched.
* The upload, size/type/SVG checks, role check, audit list and reset are covered by unit tests with fake Chatwoot,
  not by a live Chatwoot.

## 2. Replace the files and rebuild (fallback)

The CRM ships with **placeholder** files. Replace them with your own and rebuild the Chatwoot image
(GitHub Actions "Build Chatwoot image"). Nothing else in the code has to change. With the Caddy rule above in place,
the files in the bridge (`bridge/panel/brand-defaults/`) are the ones shown, so replace those the same way if you
use this route.

## Where the logo is used

| Place | Where it comes from |
|---|---|
| Login page, dashboard sidebar | installation settings `LOGO` and `LOGO_DARK` (dark mode) |
| Browser tab icon (modern browsers) | installation setting `LOGO_THUMBNAIL` |
| Super Admin: login page | the file paths `/brand-assets/logo.svg` and `/brand-assets/logo_dark.svg` (written in Chatwoot's template) |
| Super Admin: top-left icon | the file path `/brand-assets/logo_thumbnail.svg` (written in Chatwoot's template) |
| Older browsers, bookmarks, phone home screen | the PNG files listed below |

The three settings are set to the file paths by `setup/part_g_logo.rb`. The files use the same names as
Chatwoot's own, so Super Admin picks them up too.

## The files (exact names)

Put them in `chatwoot-image/overlay/public/brand-assets/`:

| File | Used for | Size | Notes |
|---|---|---|---|
| `logo.svg` | `LOGO`: login page, sidebar, Super Admin (light) | about 400 x 80 (wide, height 24 to 80) | dark artwork, works on a white background |
| `logo_dark.svg` | `LOGO_DARK`: dark mode | same shape as `logo.svg` | light artwork, works on a dark background |
| `logo_thumbnail.svg` | `LOGO_THUMBNAIL`: tab icon, Super Admin icon | 512 x 512 (square) | no transparent edge needed; rounded corners are fine |

Put the favicon files in `chatwoot-image/overlay/public/` (one level up, Chatwoot reads them from the web root):

| File | Size |
|---|---|
| `favicon-16x16.png` | 16 x 16 |
| `favicon-32x32.png` | 32 x 32 |
| `favicon-96x96.png` | 96 x 96 |
| `favicon-512x512.png` | 512 x 512 |
| `apple-touch-icon.png` | 180 x 180 |

SVG files must be plain SVG (no script, no external image or font link); text in an SVG uses the
viewer's fonts, so convert text to outlines when you make the real logo.

## Steps to change the logo

1. Replace the files above (same names).
2. Commit and push to `main`. GitHub Actions builds a new Chatwoot image; deploy it as you normally do.
3. Once per installation (or after a database restore), run `setup/part_g_logo.rb` (the command is in the file's
   first lines). It sets `LOGO`, `LOGO_DARK` and `LOGO_THUMBNAIL` and clears Chatwoot's config cache.
4. Hard refresh the browser (Ctrl+F5). Browsers keep favicons for a long time; close the tab and open it again if
   the old icon stays.

## Not verified

The placeholder files were not looked at in a running Chatwoot. Super Admin's use of the three file paths and the
login page's use of the `LOGO` setting come from reading Chatwoot v4.20.2's source
(`app/views/super_admin/application/_brand.html.erb`, `_standalone.html.erb`, `config/installation_config.yml`).

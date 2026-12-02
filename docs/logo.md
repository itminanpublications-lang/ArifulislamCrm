# Logo and favicon

The CRM ships with **placeholder** files. Replace them with your own and rebuild the Chatwoot image
(GitHub Actions "Build Chatwoot image"). Nothing else in the code has to change.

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

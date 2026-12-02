# Sales report at https://crm.itminanpublications.com/report/

The bridge's sales report (per agent, per lead source, by day/week/month, CSV) now
works behind a path prefix, so Caddy can serve it on the CRM's own domain. No new
port is published: Caddy reaches it as `bridge:3100` inside the Docker network.

Nothing here edits the live YAML. These are the exact lines to paste yourself.

## 1. Caddyfile lines (inside the `command:` heredoc of the caddy service)

Inside the site block `crm.itminanpublications.com { ... }`, next to the existing
`/panel` lines (the same block is in `docs/bridge-service-snippet.yaml`):

```
    redir /report /report/ 308

    handle_path /report/* {
        reverse_proxy bridge:3100
    }
```

Put the `handle_path` block before the final catch-all `handle { reverse_proxy rails:3000 }`.
`handle_path` strips the `/report` prefix, so the report sees `/` and `/report.csv`.
The whole site block then looks like this:

```
crm.itminanpublications.com {
    redir /panel /panel/ 308
    redir /report /report/ 308

    handle /panel/* {
        reverse_proxy bridge:3000
    }

    handle_path /report/* {
        reverse_proxy bridge:3100
    }

    handle {
        reverse_proxy rails:3000
    }
}
```

## 2. Bridge environment (already in `docs/bridge-service-snippet.yaml`)

```
- REPORT_PORT=3100
- REPORT_USER=admin
- REPORT_PASSWORD=<your own, at least 12 characters>
- REPORT_MAX_FAILURES=5
- REPORT_BLOCK_MINUTES=15
- REPORT_TRUST_PROXY=true        # NEW: count failed logins per real visitor
```

`REPORT_TRUST_PROXY=true` makes the failure blocking use the address Caddy sends in
`X-Forwarded-For` (the last entry) instead of Caddy's own address. Without it, five
wrong passwords from anyone would block the proxy, and so everybody, for 15 minutes.
Leave it `false` when nothing is proxying the report.

## 3. What changed in the report

- Every link and the form are relative (`?period=week`, `report.csv?...`, `./`), so
  the page works at `/` and under `/report/`.
- The login (HTTP Basic, REPORT_USER / REPORT_PASSWORD, constant-time compare, failure
  blocking) is unchanged and still protects every path. With no password, or one
  shorter than 12 characters, the report does not start.
- It had no Content-Security-Policy before; every answer now carries
  `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none';
  frame-ancestors 'none'` (the page has one inline style block and no script), plus
  `Cache-Control: no-store`, `X-Content-Type-Options`, `X-Frame-Options: DENY`.
- Only the `/report/` prefix belongs to the report. `/report.csv`, `/reportx` and the rest
  still go to Chatwoot.

## 4. How it is tested

`bridge/test/report.test.js` (links, login, blocking per client, CSP) and the "Stack check"
workflow, which runs the real `caddy:2` with the snippet's own Caddyfile and the real bridge
image with throw-away test credentials: `/report/` without a login is 401 with a Basic
challenge and a CSP, a wrong password and a wrong user are 401, the right login is 200, the
CSV works, `/report` redirects to `/report/`, and `/panel/` and Chatwoot still route.

## 5. Turning it off

Delete the two Caddy blocks (`redir /report ...` and `handle_path /report/* ...`) and
recreate caddy. The report page is then unreachable from outside again.

## Not verified

Not tried on the live VPS or in a real browser: a browser asking for the Basic login at
`/report/` and keeping it for the page's relative links is standard behaviour but was only
tested with curl. Whether Hostinger Docker Manager passes the edited Caddy `command:`
unchanged is the same as for the existing `/panel/` rule. The CSP was not checked against
every browser (the page has no script, so only inline styling must work).

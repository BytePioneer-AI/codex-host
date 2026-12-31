# CodexHost Artifacts Share Worker

Cloudflare Worker that hosts published Artifacts on isolated per-share origins (`https://<slug>.chost.page/`) backed by a private R2 bucket and D1 metadata index, with a separate authenticated management API on `share-api.chost.dev`.

## Architecture

- **Management API (`share-api.chost.dev/v1/shares`)**: Verifies short-lived Ed25519 JWTs (`aud: "codexhost-artifacts-share"`) issued by `account-worker` (`POST /v1/share-token`) via JWKS, enforces per-account ownership (`WHERE slug = ? AND user_id = ?`), upload limits (10 MiB / 128 files per share, 100 MiB / 50 active shares per account), writes files to private R2 (`shares/<slug>/r<rev>/<relPath>`), and commits metadata in D1.
- **Public Visitor Origin (`*.chost.page`)**: Serves published files only after checking D1 (`revoked_at`, `expires_at`, `access_mode`, `auth_epoch`) on every request. Code-protected shares present a script-free unlock page and issue a host-only `__Host-chost_share` HMAC cookie bound to `slug + auth_epoch + exp`. Every response carries `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow, noarchive`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and strict CSP (`worker-src 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'none'`; `application/pdf` allows same-origin `frame-ancestors 'self'` for embedded preview, and `image/svg+xml` enforces script-free `sandbox` CSP).
- **Daily Cleanup Cron (`0 3 * * *`)**: Deletes R2 objects for revoked/expired shares and superseded old revisions.

## Deployment Setup

1. Create the R2 bucket and D1 database:

```bash
wrangler r2 bucket create codexhost-artifacts-share
wrangler d1 create codexhost-artifacts-share
```

2. Put the returned D1 `database_id` into `wrangler.toml`, then apply migrations:

```bash
wrangler d1 migrations apply codexhost-artifacts-share --remote
```

3. Set the HMAC cookie signing secret (generate 32+ random bytes):

```bash
wrangler secret put SHARE_COOKIE_SECRET
```

4. Verify DNS and routes in Cloudflare:
   - `share-api.chost.dev/*` (management API route)
   - `*.chost.page/*` (wildcard public share route; Universal SSL / Advanced Certificate covering `*.chost.page`)

5. Deploy:

```bash
wrangler deploy
```

## Environment Variables & Bindings

| Name | Type | Description |
| --- | --- | --- |
| `SHARE_BUCKET` | R2 Binding | Private R2 bucket storing `shares/<slug>/r<rev>/<relPath>` |
| `SHARE_DB` | D1 Binding | D1 database with `published_shares` and `share_files` tables |
| `ACCOUNT_JWKS_URL` | Var | Account service JWKS endpoint (`https://account.chost.dev/.well-known/jwks.json`) |
| `ACCOUNT_ISSUER` | Var | Expected JWT `iss` (`https://account.chost.dev`) |
| `SHARE_BASE_DOMAIN` | Var | Base domain for visitor origins (`chost.page`) |
| `SHARE_API_HOST` | Var | Optional management API hostname (`share-api.chost.dev`) |
| `SHARE_COOKIE_SECRET` | Secret | HMAC-SHA256 secret signing `__Host-chost_share` unlock cookies |
| `SHARE_ACCOUNT_QUOTA_BYTES` | Var (optional) | Per-account total byte quota (default `104857600`, 100 MiB) |
| `SHARE_ACCOUNT_MAX_SHARES` | Var (optional) | Per-account active share count limit (default `50`) |
| `SHARE_ACCOUNT_MAX_SUBDOMAINS` | Var (optional) | Per-account personal domain limit (default `1`) |

## Local Tests

```bash
node --test services/artifacts-share-worker/src/index.test.mjs
```

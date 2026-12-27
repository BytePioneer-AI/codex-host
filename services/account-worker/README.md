# codexhost Account & Cloud Sync Worker (`account.chost.dev`)

Cloudflare Worker implementing optional CodexHost account sign-in (GitHub / Apple / Google OAuth + RFC 8628 Device Code), Ed25519 JWT / JWKS issuance (`relayToken` for `services/relay-v2` and `accessToken`), D1-backed session rotation with replay detection, and R2-backed configuration sync (`/v1/sync/*`).

Zero third-party npm dependencies; built with standard Web Crypto APIs, Cloudflare D1, and Cloudflare R2.

## Database Migration & Deployment

```bash
cd services/account-worker
npx wrangler d1 migrations apply codexhost-account --remote
printf '%s' '<ed25519-private-jwk>' | npx wrangler secret put JWT_PRIVATE_JWK
npx wrangler deploy
```

Optional OAuth secrets (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`). `ALLOW_DEV_AUTH` defaults to `"false"` and must remain disabled in production.

## Local Dev Server (for E2E & Integration Testing)

Starts an isolated local HTTP server backed by `node:sqlite` + in-memory/local R2 storage and an ephemeral Ed25519 key pair:

```bash
node services/account-worker/src/local-dev-server.mjs --port 8787
```

Pass `--data-dir /tmp/account-dev` to persist SQLite + R2 objects across restarts.

## Run Unit Tests

```bash
node --test services/account-worker/src/index.test.mjs
```

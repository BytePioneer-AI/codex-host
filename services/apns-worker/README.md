# codexhost APNs Worker (`push.chost.dev`)

Stateless Cloudflare Worker implementing `POST /v2/push/apns` (wire-compatible with `services/relay-v2/internal/relay/apns.go`). It signs short-lived ES256 JWTs with the Apple APNs `.p8` private key stored in Cloudflare Secrets and forwards validated alert and Live Activity payloads to Apple Push Notification service over HTTP/2.

No user data, thread content, or device tokens are persisted.

## Configure Secrets & Deploy

```bash
cd services/apns-worker
npx wrangler secret put APNS_KEY_P8 < /path/to/AuthKey_XXXXXXXXXX.p8
printf '%s' 'XXXXXXXXXX' | npx wrangler secret put APNS_KEY_ID
printf '%s' 'TEAMID1234' | npx wrangler secret put APNS_TEAM_ID
npx wrangler deploy
```

## Run Unit Tests

```bash
node --test services/apns-worker/src/index.test.mjs
```

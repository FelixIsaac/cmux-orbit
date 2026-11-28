# `cmux-orbit-edge` — Zero-Knowledge Cloudflare Edge Companion

`cmux-orbit-edge` is an optional **Cloudflare Worker + Hibernatable Durable Object (SQLite)** companion for `cmux-orbit`.

## What It Provides
- **Offline / Sleeping Mac Viewing**: Your Mac encrypts snapshots locally using **AES-256-GCM + HKDF-SHA256** (`src/shared/e2ee.ts`) and uploads only opaque ciphertext to Durable Object SQLite. Cloudflare never sees plaintext in transit or at rest.
- **Zero-Domain Outbound Relay (`*.workers.dev`)**: Your Mac opens an outbound WebSocket to `/ws/mac` — no open ports, no custom domain required.
- **Offline Command Queue**: Queue encrypted prompts from your phone while your Mac sleeps; the Mac drains and decrypts them automatically on wake.
- **Zero-Trust Email Login**: Supports **Cloudflare Access** (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`) on custom domains, or built-in **6-digit Email OTP** + HMAC-SHA256 `HttpOnly` session cookies on `*.workers.dev`.

## 5-Minute Deploy

```bash
cd edge
bun install

# 1. Configure your secrets (never stored in wrangler.jsonc)
npx wrangler secret put MAC_SYNC_SECRET
npx wrangler secret put SESSION_SIGNING_SECRET
npx wrangler secret put RESEND_API_KEY   # Optional if using Cloudflare Access Email OTP

# 2. Set ALLOWED_EMAILS in wrangler.jsonc (or via dashboard) and deploy
npx wrangler deploy
```

Then run `./bin/cmux-orbit cloudflare setup` on your Mac to link your Edge Worker URL and `MAC_SYNC_SECRET`.

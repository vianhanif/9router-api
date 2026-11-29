# Request arrival timing (524 root-cause split)

**Date:** 2026-11-29
**Type:** observability only — no behaviour change
**Ticket:** ROUTER-015
**Version:** 0.5.124 → 0.5.125

## Why

`ROUTER-014` logged `first_byte.ttfb_ms`, measured from inside `wrapExpressRequest`.
That is **after** Express has received and parsed the body. Cloudflare's 100s clock
starts at edge receipt, so upload time was invisible.

Result: 12 × 524 in 26 minutes while the origin reported **max ttfb 50.8s / max elapsed
51s** — nothing near 100s. The 524 victims left **no `[req]` line at all**, so they
could not be classified.

## Change

Two middlewares in `server.ts`, both before `express.json`/after it:

| evt | when | fields |
|---|---|---|
| `arrival` | first thing on POST `/v1/*`, before body parsing | `content_length`, `encoding` |
| `body_parsed` | after `express.json` | `upload_ms` |

`ttfb_ms` now measures from `req._t0` (arrival), so it is comparable to Cloudflare's
own timer. `upload_ms` directly quantifies body-upload time through the tunnel.

## How this splits the 524s

- **`arrival` present, no `first_byte`** → request reached origin and hung (provider/prefill stall).
- **no `arrival` at all** → the 100s elapsed before the request got to origin (slow upload
  of the ~2.2 MB bodies, or CF queueing). Fix lives outside the app.

## Verification

- `npm run build` exit 0 (`dist/server.js` 307.2 kb)
- `npx vitest run src/routes.test.ts src/supervisedExecutor.test.ts` → 22/22 pass
- Additive logs only; no change to streaming, retry, or error semantics

## Risks

Two extra log lines per POST `/v1/*`. Health checks (`GET /api/health`) are not logged.

## Rollback

Revert this commit.

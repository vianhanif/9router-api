# Early SSE flush (524 fix)

**Date:** 2026-11-29
**Type:** behaviour change (streaming only)
**Ticket:** ROUTER-016
**Version:** 0.5.125 → 0.5.126

## Problem

Cloudflare 524s the API when the origin sends no response headers within 100s.
Measurement (ROUTER-015) showed the edge clock is consumed *before* the request is
usable: client uploads run 1.6–40 KB/s (p50 7.2s, p95 66.5s), and prefill adds 2–50s.
Sum crosses 100s on the tail. History trimming helps proportionally but cannot save a
client at 2 KB/s.

## Change

`server.ts`: a middleware before `express.json` watches the request body prefix for
`"stream": true`. On match it immediately commits:

```
HTTP 200
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no

: ping
```

so Cloudflare's 100s clock stops at arrival. Consequences handled:

| Path | Behaviour |
|---|---|
| Streaming response | chunks written as before |
| Handler returns JSON | payload wrapped in one `data:` frame |
| Handler throws (401/400/503) | error envelope sent as a `data:` frame, not HTTP status |
| Client abort | unchanged |

Disable with `EARLY_SSE_FLUSH=off`.

## Semantics change (accepted)

For requests whose body contains `"stream": true`, the HTTP status is always **200**.
Authentication and validation failures arrive as SSE `data: {"error":...}` frames.
Clients that key retry/backoff on HTTP status must read the error frame instead.
Non-streaming requests are untouched (they were never 524 victims — this only
triggers on `"stream":true`).

## Testing

- `npm run build` → exit 0
- `npx vitest run src/routes.test.ts src/supervisedExecutor.test.ts` → **23/23 pass**
- New test opens a raw HTTP request, writes `"stream":true` **without ending the body**,
  and asserts `200` + `text/event-stream` + `: ping` arrive before the upload completes
- Preview deploy verified against the real Cloudflare edge before prod

## Risks

- A client that aborts an upload upon receiving an early response would break. Verified
  against the edge in preview; if it surfaces, `EARLY_SSE_FLUSH=off` reverts instantly
  (compose env, no rebuild).
- `/v1/*` streaming statuses are no longer meaningful for error taxonomy.

## Rollback

`EARLY_SSE_FLUSH=off` in `docker-compose.yml`, recreate the api container. No rebuild.

## Upgrade path

When clients can be changed: send real compressed bodies and drop this shim.

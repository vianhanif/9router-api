# SSE latency instrumentation (524 diagnosis)

**Date:** 2026-11-29
**Type:** observability only — no behaviour change
**Ticket:** ROUTER-014
**Version:** 0.5.123 → 0.5.124

## Why

Cloudflare reports 51 × **524** in 8 days, all on `9router.vianhanif.link` `/v1/responses`.
A 524 means the edge received **no HTTP response headers** from origin within 100s.
Node flushes headers only on the first body write, so the only number that matters is
**ms from request start to first write**. That number was never logged.

## Change

`server.ts` `wrapExpressRequest` now emits one-line JSON logs, prefixed `[req]`:

| evt | fields | meaning |
|---|---|---|
| `headers_sent` | `status`, `ms` | response object obtained from the handler |
| `first_byte` | `ttfb_ms`, `in_chars` | **the 524 metric** — time to first byte written to the socket |
| `stream_end` | `chunks`, `first_byte_ms`, `aborted` | stream finished or client/edge aborted |
| `json_response` | `status`, `ms` | non-streaming path |
| `error` | `code`, `ms` | classified error path |

`in_chars` is the serialised request body size — a cheap proxy for input size, so
ttfb can be correlated with 550k-token contexts without parsing token counts.

## Usage

```bash
docker logs 9router-api --since 24h 2>&1 | grep '\[req\]' \
  | python3 -c 'import sys,json; [...] '   # filter ttfb_ms > 90000
```

Requests whose `first_byte.ttfb_ms` approaches 100000 are the 524 victims; every such
row also carries `in_chars`, which tells us whether it is prefill size or event-loop stall.

## Verification

- `npm run build` exit 0 (`dist/server.js` 306.6 kb)
- `npx vitest run src/routes.test.ts src/supervisedExecutor.test.ts` → 22/22 pass
- No changes to streaming, retry, or error semantics; logs only

## Risks

Log volume: 2 lines per streaming request. At observed peak (~2.5k req/day) this is
negligible against the existing 10 MB × 3 json-file rotation.

## Rollback

Revert this commit; logging is additive and independently removable.

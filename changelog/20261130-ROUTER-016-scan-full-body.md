# Fix: early SSE flush never fired (stream:true sits at the end of the body)

**Date:** 2026-11-30
**Type:** bugfix on 0.5.126/0.5.127
**Ticket:** ROUTER-016
**Version:** 0.5.127 → 0.5.128

## What was wrong

The early-flush shim scanned only the first 64 KB of the request body for
`"stream": true`. Real payloads put that key **after** the multi-megabyte
`messages` array, so it was never seen.

Measured coverage on production after 0.5.127 shipped:

```
arrivals 262 | early_flush 2 | coverage 0.8%
```

So the 524 guard was effectively inert, and 524s continued.

## Evidence that it was the right guard

Post-deploy correlation (same window):

```
23 requests with ttfb > 95s (max 124.4s)
23/23 had in_chars between 2.27 MB and 2.52 MB
CF reported 28 x 524
```

TTFB here is dominated by body upload (upload_ms p95 = 106s), so flushing at
arrival would stop Cloudflare's 100s clock exactly where the 524s occur.

## Fix

Scan the **whole** body instead of a prefix, with a 32-byte carry so a marker split
across chunk boundaries still matches. Memory stays O(1); cost is O(chunk) per event.

```js
const slice = carry + chunk.toString('utf8');
if (!/"stream"\s*:\s*true/.test(slice)) {
  carry = slice.slice(-32);
  return;
}
```

## Test

New regression test sends a 200 KB body with `"stream":true` **after** the padding
and asserts the early response (200 / SSE / `: ping`) still arrives before the body
finishes. That test fails on 0.5.127.

## Verification

- build exit 0
- `npx vitest run src/routes.test.ts src/supervisedExecutor.test.ts` → 24/24 pass
- Preview: confirm `early_flush` coverage approaches 100% of streaming arrivals in logs
- Prod: watch `524=` in the daily report fall toward zero

## Still true

This does not make requests faster — a 2.4 MB body still takes ~100s to upload on a
slow link, and the client waits. It only stops Cloudflare turning that into an error.

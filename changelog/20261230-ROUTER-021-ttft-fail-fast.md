# Fix: ttft_timeout was retried, doubling the wait before combo fallback

**Date:** 2026-12-30
**Type:** bugfix on 0.6.5 (SHA-pinned deploy; version unchanged)
**Ticket:** ROUTER-021
**Version:** 0.6.5 (no bump — deploy pins API by commit SHA)

## What was wrong

`SupervisedExecutor` retried every error except unauthorized/forbidden, including
`ttft_timeout`. The TTFT timeout is deterministic for a slow upstream on a given
model, so a retry re-ran the same request and burned a second full
`SUPERVISED_REQUEST_TIMEOUT_MS` window (default 30s x 2 ≈ 60s) before the combo
router could fall back to the next model.

Production evidence (48h window, `/v1/responses`):

```
ttft_timeout 40 | "upstream did not respond" 140
paths: /v1/responses 38, /v1/chat/completions 2
models: General -> byteplus deepseek-v4-1-flash-economy / pro-ga / flash
payloads: content_length up to 1 MB, in_chars up to 855k
```

The guard fired at ~60s and only then did the combo fall back and succeed.

## Change

`isRetryableError` now returns `false` for `code === 'ttft_timeout'`, so the
combo router falls back immediately at the first timeout.

## Tests

`vitest run src/supervisedExecutor.test.ts` — 13 passed, including the TTFT
hang-guard test now asserting a single upstream call (no retry).

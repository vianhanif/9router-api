# Fix: CORS middleware broke early-flushed streams (ERR_HTTP_HEADERS_SENT)

**Date:** 2026-11-29
**Type:** bugfix on top of 0.5.126
**Ticket:** ROUTER-016
**Version:** 0.5.126 → 0.5.127

## Bug found in preview

After the early-flush shim committed `200 + : ping`, the CORS middleware (registered
*after* `express.json`) still called `res.header(...)`, throwing:

```
Error [ERR_HTTP_HEADERS_SENT]: Cannot set headers after they are sent to the client
    at ServerResponse.header (express/lib/response.js:686)
```

Client impact: the stream died with HTTP/2 `INTERNAL_ERROR` instead of closing cleanly,
and the auth error never reached the client.

## Fix

CORS now runs **first**, before body parsing and before the early-flush shim. Its
`res.header()` calls can no longer race a committed stream.

## Test hardened

The 524-guard test previously asserted only the first chunk. It now:
- sends the body prefix without ending the upload,
- asserts the early response (200 / SSE / `: ping`) beat the upload tail,
- collects the remainder and asserts the auth failure arrives as an
  `authentication_error` SSE frame and the response closes.

That assertion is what catches this class of regression.

## Verification

- `npm run build` exit 0
- `npx vitest run src/routes.test.ts src/supervisedExecutor.test.ts` → 23/23 pass
- Preview re-deployed and re-tested with a slow-drip upload through the real edge

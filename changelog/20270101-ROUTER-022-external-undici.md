# ROUTER-022 — Externalize undici in API bundle

**Date:** 2027-01-01

## Problem

Deploy `53075528074` built, but the API container crashed on boot:

```
Dynamic require of "node:assert" is not supported
at ../9router/node_modules/undici/lib/dispatcher/client.js
```

Upstream v0.6.13 pulls `undici` into the API bundle through the shared 9router source. esbuild emitted it as CJS-in-ESM, which Node rejects at runtime.

## Change

- `package.json` build: add `--external:undici` so esbuild leaves undici to Node resolution from `node_modules` (already an API dependency and present in the image).
- Bundle size drops from ~1.4 MB to ~378 KB.

## Testing

- `npm run build` passes locally.
- Deploy retry must pass the API smoke test and reach `DEPLOY OK`.

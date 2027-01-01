# ROUTER-022 — Fix API export after upstream v0.6.13

**Date:** 2027-01-01

## Problem

Deploy `53074806597` failed at `9router-api` build:

```
No matching export in "../9router/src/lib/headroom/detect.js" for import "DEFAULT_HEADROOM_URL"
```

Upstream v0.6.13 moved `DEFAULT_HEADROOM_URL` from `src/lib/headroom/detect.js` to `src/lib/db/repos/settingsRepo.js`. `src/exports.js` still re-exported it from `detect.js`.

## Change

- `src/exports.js`: keep `isLoopbackHeadroomUrl`, `findPython310`, `probeProxyRunning` from `detect.js`; import `DEFAULT_HEADROOM_URL` from `settingsRepo.js`.

## Testing

- `npm run build` (esbuild) passes locally.
- Deploy retry must build both images and reach `DEPLOY OK`.

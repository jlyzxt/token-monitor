# Token Monitor CCGuard: local Apple Silicon build

Run from the feature branch on an Apple Silicon Mac with supported arm64 Node.js:

```sh
npm ci
npm run verify
npm run pack:mac:ccguard
```

The command builds and verifies `dist/ccguard/mac-arm64/Token Monitor CCGuard.app`.
It does not install, start, or publish the app, and does not touch a running Hub.
It uses ad-hoc signing (not Developer ID signing or notarization) and omits the
macOS Home Screen widget extension. The optional
`TOKEN_MONITOR_CCGUARD_ELECTRON_DIST` variable takes a path to a trusted, verified
Electron arm64 ZIP of the version pinned by this checkout.

This edition uses bundle ID `com.javis.tokenmonitor.ccguard` and
`~/Library/Application Support/Token Monitor CCGuard` for its desktop and
shared collector data, with `tokscale` under that directory. It has no
official GitHub updater feed and does not run in-app update checks,
downloads or installs. New profiles default to the local Claude quota source
and do not enable the Claude CLI fallback. Existing profiles keep their
settings. Ordinary upstream builds do not include this edition marker.

Before updating an existing CCGuard build, keep a local backup of the app
and its data. Close the app normally first to flush its databases. Replace
only the CCGuard bundle, not the data directory. Check that the Mac resumes
hosting and Windows sends a new Hub update; check that a fresh CCGuard
snapshot reaches the native Claude card. If moving from an official build,
do not run both as Host on the same port; review and migrate the existing Hub
configuration and data separately, without exposing its credentials.

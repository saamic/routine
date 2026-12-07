# Routine — native (Capacitor) build

iOS and Android apps wrapping the Routine PWA. **The repo-root `index.html` is still the only
place content and behaviour live.** This folder does not hold a copy of the app; `npm run build`
generates `www/` from `../index.html` each time, so routine edits made the usual way show up in
the native app after a rebuild.

## What the build changes (scripts/build-web.mjs)

| PWA (web) | Native build |
| --- | --- |
| React 18.3.1 from unpkg | Same UMD builds, bundled locally |
| JSX compiled in the browser by Babel | Compiled ahead of time with esbuild → `www/app.js` (faster launch) |
| Google Fonts | Same Fraunces (opsz + wght) and Inter 400/500, bundled woff2 |
| Service worker + manifest | Removed (the app's files are already on the device) |
| `navigator.vibrate` | Capacitor Haptics (iOS has no vibrate API) |
| `navigator.wakeLock` | `@capacitor-community/keep-awake` |

Each transform checks that it matched exactly once. If `index.html` changes in a way the
script doesn't expect (e.g. the CDN `<script>` tags are rewritten), the build fails with a
message instead of producing a broken app.

Native project tweaks: portrait only, iOS audio session set to `.playback` + mix-with-others so
the timer chime sounds when the ringer switch is on silent and doesn't stop your music, app icon
from `icon-512.png` (Android adaptive icon sized so launcher masks don't clip the sun/moon), and
plain launch screens in the app's light/dark background colours.

## Requirements

- Node **24+** (Capacitor 9's CLI refuses to run on older Node)
- iOS: macOS with a current Xcode; runs on iOS 16+ (Swift Package Manager is used, so you don't need CocoaPods)
- Android: Android Studio (compile/target SDK 37, min SDK 26)

## Use

```sh
cd native
npm install
npm run ios       # build www, cap sync, open Xcode
npm run android   # build www, cap sync, open Android Studio
```

After editing `../index.html`, run `npm run sync` (or `npm run ios` / `npm run android`) and
rebuild from Xcode or Android Studio. The PWA's service-worker cache bump doesn't affect the
native app.

App ID: `co.gatho.routine`. Set your signing team in Xcode (App target → Signing & Capabilities)
before running on a device.

## Notes

- Evernote deeplinks (`evernote:///…`) open the Evernote app directly. Capacitor hands
  non-app URLs to the OS on both platforms.
- Progress is still saved in `localStorage`, same as the web version. On iOS that storage lives
  inside the app and persists normally. It only resets once the routine day rolls over, as before.
- The web version and the native app keep separate saved progress.

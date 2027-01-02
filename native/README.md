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

The iPhone and Mac apps also have a dark icon, which the system uses when icons are set to Dark. Its
source is `icon-dark.svg`; after changing it, export a 1024px PNG over both
`ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-Dark-512@2x.png` and
`../desktop/icon.icon/Assets/dark.png`. Building the Mac icon needs Xcode 26 or later.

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

## Background timers (iOS AlarmKit + Live Activity)

The WebView's JS freezes when the app is backgrounded, so on iOS 26+ each step timer is mirrored
as a system AlarmKit timer: it counts down on the Lock Screen / Dynamic Island and rings like the
Clock app, silent mode included.

- `../index.html` → `useCountdown(…, alarm)` drives it through `window.RoutineNativeAlarm`; that
  global is absent in a browser, so the PWA is unaffected. While a system alarm is ringing, the
  in-app chime is skipped. Stopping it from the Lock Screen runs the in-app Stop path (mobility
  auto-checks the next side).
- `src/native-shim.js` defines `window.RoutineNativeAlarm` (serialises calls per alarm id; detects
  system-UI dismissals from the plugin's `alarmsChanged` events).
- `ios/App/App/RoutineAlarmPlugin.swift`: the Capacitor plugin (`RoutineAlarm`), registered by
  `RoutineBridgeViewController`. AlarmKit is weak-linked, so the app still runs on iOS 16–25.
- `ios/App/RoutineTimerWidget/`: widget extension (iOS 26) drawing the Live Activity, with no buttons
  on purpose (the web UI owns timer state). `ios/App/Shared/RoutineAlarmMetadata.swift` is compiled
  into both targets.

Sound is the default system alarm sound. Android still uses the in-app chime.

The toggle at the top left of the first page (iOS app only) switches timers to a plain local
notification instead ("Notification" vs "Alarm", saved in `localStorage["routine-timer-alert"]`).
Notification mode also works on iOS 16–25, and alarm mode falls back to it when AlarmKit is
unavailable or denied. While the app is open, the in-app chime rings and no banner is shown.

## Wi-Fi sync with the Mac app

The iPhone app and the Mac app (`../desktop`) mirror each other over the local network: mode, step,
checklists and timers. No server or account. Pair once with **Sync** on the first page of both, and
compare the six-digit code.

- `../index.html` → `Sync` decides what syncs and who wins (newest user change, per `localStorage`
  record). It uses `window.RoutineSync`, which is absent in a browser, so the website is unaffected.
- `ios/App/App/RoutineSyncClient.swift` finds the Mac over Bonjour and connects; `RoutineSyncPlugin.swift`
  is its Capacitor bridge and keeps the pairing key in the keychain. The Mac end, and the wire format,
  are in `../desktop/sync.js`. Change the two together.
- iOS suspends the app soon after it leaves the screen, so changes only travel while both apps are open.
  A timer already handed to the phone's system alarm still rings if it is then stopped on the Mac
  while the phone app is closed.

## Session history (iCloud Drive)

Each finished run is saved as one JSON file, `<mode>-<startedAt>.json`, in a folder chosen once from History on the first page (pick or make `iCloud Drive/Routine`; files go in its `history` subfolder). `ios/App/App/RoutineHistoryPlugin.swift` keeps access with a security-scoped bookmark, so it works with the free Apple account (no iCloud entitlement). The Mac app uses `iCloud Drive/Routine` without asking (`../desktop/history.js`). The merge rules are in index.html next to `History`.

## Automatic re-signing (free Apple account)

A free "Personal Team" signs apps for only 7 days. `scripts/resign-ios.sh` rebuilds and reinstalls
the app on one iPhone (over USB or Wi-Fi) with a fresh 7-day profile. It also rebuilds `www/` from
`../index.html`, so the phone picks up local edits. Run it every 4 hours from a launchd agent: it
exits right away until the last install is 4 days old, then tries on every run until one works. It
skips a run if the Mac is asleep or locked, since Xcode can't reach the phone or the keychain then, or
if a routine is in progress on the phone (`scripts/routine-running.mjs`; one untouched for 3 hours
doesn't count), since installing restarts the app. It sends one macOS notification per signing, if it
still hasn't worked a day before the app expires.

Gotcha it handles: Xcode reuses a cached profile until that profile expires, so a plain rebuild
keeps the *old* expiry date. The script deletes Routine's cached profile first.

Setup, once:

1. Pair the phone in Xcode (Window → Devices and Simulators) and tick **Connect via network**.
2. Save `~/Library/LaunchAgents/co.gatho.routine.resign.plist` with `ProgramArguments`
   `/bin/bash <repo>/native/scripts/resign-ios.sh`, `EnvironmentVariables` `ROUTINE_DEVICE_ID`
   (the UDID from `xcrun devicectl list devices`) and `ROUTINE_TEAM_ID`, a
   `StartCalendarInterval` array with 0:00, 4:00, 8:00, 12:00, 16:00 and 20:00, and
   `StandardOutPath` / `StandardErrorPath` set to `~/Library/Logs/routine-resign.log`.
3. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/co.gatho.routine.resign.plist`

Run it now: `launchctl kickstart gui/$(id -u)/co.gatho.routine.resign`, or the script with
`--force` to ignore the 4-day and in-progress checks. Xcode's output from the last build is in
`~/Library/Application Support/routine-resign/last-build.log`.

## Notes

- Evernote deeplinks (`evernote:///…`) open the Evernote app directly. Capacitor hands
  non-app URLs to the OS on both platforms.
- Progress is still saved in `localStorage`, same as the web version. On iOS that storage lives
  inside the app and persists normally. It only resets once the routine day rolls over, as before.
- The website is no longer published (GitHub Pages is off). The iPhone and Mac apps are the only builds,
  and they sync with each other.

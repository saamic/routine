# Routine desktop (Electron)

Mac, Windows and Linux app for the Routine PWA. Like the iOS app, the content and behavior live
only in `../index.html`: `npm run build` converts it into an offline bundle in `www/` using
`../native/scripts/build-web.mjs` (vendored React, bundled fonts, no service worker).

Requires Node 24+.

```sh
cd desktop
npm install
npm start          # build www/ and run the app
npm run dist:mac   # build dist/Routine-<version>-arm64.dmg (and x64)
```

Wide windows and full screen use their own layout, also in `../index.html`: the
`@media (min-width: 760px)` rules near the end of its CSS. Phones never match them, so iOS keeps the
phone layout. Change the design there, not in `www/`.

What the shell adds on top of the page (`main.js`):
- Timers and the chime keep running while the window is hidden (`backgroundThrottling: false`).
- `navigator.wakeLock` keeps the display awake mid-routine.
- Evernote and web links open in their own apps.
- Wi-Fi sync with the iPhone app, Mac only (`sync.js`, `preload.js`; overview in `../native/README.md`).
  It listens only while the window is open and a phone is paired or being paired. The pairing key is saved
  encrypted in `~/Library/Application Support/<app name>/sync-pairing.json`; the secret that decrypts it
  is in your login Keychain ("Routine Safe Storage"). A key saved by an older build is encrypted on the
  next launch. The build is ad-hoc signed, so after each rebuild macOS asks once to let Routine use that
  Keychain item: enter your password and choose Always Allow.

The Mac build is ad-hoc signed, not notarized. That's fine on your own Mac. The first time you open
a downloaded copy, right-click the app → Open. Sharing it without that warning needs a paid Apple
Developer account.

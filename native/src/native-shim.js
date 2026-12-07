// Bridges the two web APIs the PWA relies on that the native WebViews don't provide reliably:
//   - navigator.vibrate: absent on iOS entirely → Capacitor Haptics.
//   - navigator.wakeLock: missing/flaky in WKWebView and Android WebView → KeepAwake.
// The app code in ../index.html calls the standard APIs unchanged; this file swaps the
// implementations underneath when running inside the native shell.
import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";
import { KeepAwake } from "@capacitor-community/keep-awake";

if (Capacitor.isNativePlatform()) {
  const define = (name, value) => {
    try { Object.defineProperty(navigator, name, { value, configurable: true, writable: true }); } catch (e) {}
  };

  // Play the "on" segments of a vibrate pattern ([on, off, on, ...]) as native vibrations.
  define("vibrate", (pattern) => {
    const segs = Array.isArray(pattern) ? pattern : [pattern];
    let at = 0;
    segs.forEach((ms, i) => {
      ms = Number(ms) || 0;
      if (i % 2 === 0 && ms > 0) setTimeout(() => { Haptics.vibrate({ duration: ms }).catch(() => {}); }, at);
      at += ms;
    });
    return true;
  });

  // Minimal Screen Wake Lock shim: request() keeps the screen on until the sentinel is released.
  // Like the real API, the lock is dropped when the app is backgrounded; the app re-requests on
  // visibilitychange, which this honours.
  let active = null;
  const release = async () => {
    if (!active) return;
    active.released = true; active = null;
    try { await KeepAwake.allowSleep(); } catch (e) {}
  };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") release(); });
  define("wakeLock", {
    request: async () => {
      if (active) return active;
      await KeepAwake.keepAwake();
      const sentinel = { type: "screen", released: false, release: async () => { if (active === sentinel) await release(); } };
      active = sentinel;
      return sentinel;
    },
  });
}

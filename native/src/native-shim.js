// Bridges the two web APIs the PWA relies on that the native WebViews don't provide reliably:
//   - navigator.vibrate: absent on iOS entirely → Capacitor Haptics.
//   - navigator.wakeLock: missing/flaky in WKWebView and Android WebView → KeepAwake.
// The app code in ../index.html calls the standard APIs unchanged; this file swaps the
// implementations underneath when running inside the native shell.
//   - window.RoutineNativeAlarm (iOS only): system timers via AlarmKit, so the step timers ring
//     and show on the Lock Screen while the app is backgrounded (the WebView's JS is frozen then).
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";
import { KeepAwake } from "@capacitor-community/keep-awake";

// Backed by ios/App/App/RoutineAlarmPlugin.swift. index.html's useCountdown drives it:
//   schedule(id, seconds, title, onDismiss) → Promise<boolean> (false = unavailable/denied: the
//     page keeps ringing in-app instead). onDismiss fires if the user stops the alarm from the
//     system UI (Lock Screen, Dynamic Island, the ringing alert) rather than in the app.
//   pause(id) / resume(id) / cancel(id): cancel also silences one that is ringing.
//   adopt(id, onDismiss) → Promise<boolean>: re-attach to an alarm scheduled before a page reload.
// Calls for the same id run strictly in order, so a quick Start → Reset can't leave an alarm
// behind (the cancel would otherwise land before the schedule finished).
if (Capacitor.getPlatform() === "ios") {
  const RoutineAlarm = registerPlugin("RoutineAlarm");
  const mine = new Map();   // UPPERCASE id → onDismiss, for alarms this page owns
  const queues = new Map();
  const serial = (id, op) => {
    const next = (queues.get(id) || Promise.resolve()).then(op, op);
    queues.set(id, next.catch(() => {}));
    return next;
  };
  const norm = (id) => String(id).toUpperCase();
  // An owned alarm that vanished without the page cancelling it was stopped by the user.
  const reconcile = (alarms) => {
    const live = new Set((alarms || []).map((a) => norm(a.id)));
    for (const [id, cb] of [...mine]) {
      if (!live.has(id)) { mine.delete(id); try { cb && cb(); } catch (e) {} }
    }
  };
  const refresh = () => RoutineAlarm.list().then((r) => reconcile(r.alarms)).catch(() => {});
  RoutineAlarm.addListener("alarmsChanged", (e) => reconcile(e.alarms));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });

  window.RoutineNativeAlarm = {
    schedule: (id, seconds, title, onDismiss) => serial(norm(id), async () => {
      id = norm(id);
      mine.delete(id);   // replacing it ourselves is not a dismissal
      try { await RoutineAlarm.schedule({ id, seconds, title }); } catch (e) { return false; }
      mine.set(id, onDismiss);
      return true;
    }),
    pause: (id) => serial(norm(id), () => RoutineAlarm.pause({ id: norm(id) }).catch(() => {})),
    resume: (id) => serial(norm(id), () => RoutineAlarm.resume({ id: norm(id) }).catch(() => {})),
    cancel: (id) => serial(norm(id), () => { mine.delete(norm(id)); return RoutineAlarm.cancel({ id: norm(id) }).catch(() => {}); }),
    adopt: (id, onDismiss) => serial(norm(id), async () => {
      id = norm(id);
      try {
        const { alarms } = await RoutineAlarm.list();
        if (!(alarms || []).some((a) => norm(a.id) === id)) return false;
        mine.set(id, onDismiss);
        return true;
      } catch (e) { return false; }
    }),
  };
}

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

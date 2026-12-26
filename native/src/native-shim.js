// Bridges the two web APIs the PWA relies on that the native WebViews don't provide reliably:
//   - navigator.vibrate: absent on iOS entirely → Capacitor Haptics.
//   - navigator.wakeLock: missing/flaky in WKWebView and Android WebView → KeepAwake.
// The app code in ../index.html calls the standard APIs unchanged; this file swaps the
// implementations underneath when running inside the native shell.
//   - window.RoutineNativeAlarm (iOS only): system timers via AlarmKit, so the step timers ring
//     and show on the Lock Screen while the app is backgrounded (the WebView's JS is frozen then),
//     or plain local notifications if the user picks that with the toggle on the first page.
//   - window.RoutineSync (iOS only): Wi-Fi link to the Mac app. desktop/preload.js defines the same
//     object there; index.html's Sync decides what goes over it.
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";
import { KeepAwake } from "@capacitor-community/keep-awake";

// Backed by ios/App/App/RoutineAlarmPlugin.swift. index.html's useCountdown drives it:
//   setMode("alarm" | "notify"): how timers started from now on alert the user. "notify" asks for
//     notification permission right away, so the prompt doesn't appear mid-timer.
//   schedule(id, seconds, title, onDismiss) → Promise<boolean>: true = an AlarmKit alarm will ring,
//     so the page skips its own chime. false = a notification was scheduled instead (notify mode,
//     or AlarmKit unavailable/denied) and the page still chimes while it is open. onDismiss fires
//     if the user stops the alarm from the system UI (Lock Screen, Dynamic Island, the ringing
//     alert) rather than in the app.
//   pause(id) / cancel(id): cancel also silences one that is ringing.
//   resume(id, seconds, title, onDismiss) → Promise<boolean>: like schedule's result. A timer
//     paused under the other mode is re-created in the current one.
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

  let mode = "alarm";
  const unnotify = (id) => RoutineAlarm.unnotify({ id }).catch(() => {});
  const notify = (id, seconds, title) => RoutineAlarm.notify({ id, seconds, title }).catch(() => {});
  const cancelAlarm = (id) => { mine.delete(id); return RoutineAlarm.cancel({ id }).catch(() => {}); };
  // Replaces whatever is scheduled under id (alarm or notification) with one in the current mode.
  const arm = async (id, seconds, title, onDismiss) => {
    mine.delete(id);   // replacing it ourselves is not a dismissal
    await unnotify(id);
    if (mode === "alarm") {
      try {
        await RoutineAlarm.schedule({ id, seconds, title });
        mine.set(id, onDismiss);
        return true;
      } catch (e) {}
    } else {
      await RoutineAlarm.cancel({ id }).catch(() => {});
    }
    await notify(id, seconds, title);
    return false;
  };
  const isAlarm = async (id) => {
    try { const { alarms } = await RoutineAlarm.list(); return (alarms || []).some((a) => norm(a.id) === id); }
    catch (e) { return false; }
  };

  window.RoutineNativeAlarm = {
    setMode: (m) => {
      mode = m === "notify" ? "notify" : "alarm";
      if (mode === "notify") RoutineAlarm.authorizeNotifications().catch(() => {});
    },
    schedule: (id, seconds, title, onDismiss) => serial(norm(id), () => arm(norm(id), seconds, title, onDismiss)),
    // A paused notification is simply removed; resume schedules a new one for the time left.
    pause: (id) => serial(norm(id), () => Promise.all([unnotify(norm(id)), RoutineAlarm.pause({ id: norm(id) }).catch(() => {})])),
    resume: (id, seconds, title, onDismiss) => serial(norm(id), async () => {
      id = norm(id);
      if (mode === "alarm" && (await isAlarm(id))) {
        try { await RoutineAlarm.resume({ id }); mine.set(id, onDismiss); return true; } catch (e) {}
      }
      return arm(id, seconds, title, onDismiss);
    }),
    cancel: (id) => serial(norm(id), () => Promise.all([unnotify(norm(id)), cancelAlarm(norm(id))])),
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

// Backed by ios/App/App/RoutineSyncPlugin.swift.
//   on(cb): cb({ type: "state", status, code?, peer? }) and cb({ type: "message", data }).
//     Statuses are listed in desktop/sync.js.
//   start() / pair() / confirm(code) / cancel() / unpair() / send(string)
if (Capacitor.getPlatform() === "ios") {
  const Link = registerPlugin("RoutineSync");
  const listeners = new Set();
  const emit = (e) => listeners.forEach((cb) => cb(e));
  Link.addListener("state", (s) => emit({ type: "state", ...s }));
  Link.addListener("message", (m) => emit({ type: "message", data: m.data }));
  const call = (name, args) => { Link[name](args).catch(() => {}); };
  window.RoutineSync = {
    role: "phone",
    on: (cb) => { listeners.add(cb); },
    start: () => { Link.start().then((s) => emit({ type: "state", ...s })).catch(() => {}); },
    pair: () => call("pair"), confirm: (code) => call("confirm", { code }), cancel: () => call("cancel"), unpair: () => call("unpair"),
    send: (data) => call("send", { data }),
  };
}

// Backed by ios/App/App/RoutineHistoryPlugin.swift: run history as one JSON file per run, in a folder
// the user picks once in iCloud Drive. All return promises.
//   status() → { folder, ok, error? }   pick() → { folder }   list() → [{ name, modified, downloaded }]
//   read(name) → string   write(name, string)
if (Capacitor.getPlatform() === "ios") {
  const History = registerPlugin("RoutineHistory");
  window.RoutineHistory = {
    status: () => History.status(),
    pick: () => History.pick(),
    list: () => History.list().then((r) => r.files),
    read: (name) => History.read({ name }).then((r) => r.data),
    write: (name, data) => History.write({ name, data }),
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

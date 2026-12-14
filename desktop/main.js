// Electron shell for the Routine PWA. The page itself is ../index.html, converted to an offline
// bundle in www/ by ../native/scripts/build-web.mjs (the same build the iOS/Android app uses).
const { app, BrowserWindow, shell, nativeTheme, session } = require("electron");
const path = require("node:path");

// Same light/dark backgrounds as index.html, so the window never flashes white on launch.
const background = () => (nativeTheme.shouldUseDarkColors ? "#10151F" : "#E9E2E6");

function createWindow() {
  const win = new BrowserWindow({
    width: 480,
    height: 860,
    minWidth: 360,
    minHeight: 600,
    backgroundColor: background(),
    title: "Routine",
    show: false,
    webPreferences: {
      // Step timers and their chime must keep running while the window is hidden or unfocused.
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.once("ready-to-show", () => win.show());

  // Evernote deep links and any web links open in their own apps, never inside this window.
  const isOwnPage = (url) => url.startsWith("file:");
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isOwnPage(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!isOwnPage(url)) { e.preventDefault(); shell.openExternal(url); }
  });

  win.loadFile(path.join(__dirname, "www", "index.html"));
}

// index.html keeps the screen on mid-routine with navigator.wakeLock, which Chromium maps to a
// native display-sleep blocker. That is the only permission the page gets.
function allowWakeLock() {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "screen-wake-lock");
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    allowWakeLock();
    createWindow();
    app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
}

// Electron shell for the Routine PWA. The page itself is ../index.html, converted to an offline
// bundle in www/ by ../native/scripts/build-web.mjs (the same build the iOS/Android app uses).
const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, nativeTheme, session } = require("electron");
const os = require("node:os");
const path = require("node:path");
const { SyncServer } = require("./sync.js");
const { HistoryFolder } = require("./history.js");

// Same light/dark backgrounds as index.html, so the window never flashes white on launch.
const background = () => (nativeTheme.shouldUseDarkColors ? "#10151F" : "#E9E2E6");

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 820,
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
      preload: path.join(__dirname, "preload.js"),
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

  if (process.platform === "darwin") attachSync(win);
  attachHistory(win);
  win.loadFile(path.join(__dirname, "www", "index.html"));
}

// Wi-Fi sync with the iPhone app. It lives and dies with the window: closing it stops listening.
// The pairing key is saved encrypted; safeStorage keeps the encryption secret in the login Keychain.
function attachSync(win) {
  const sealed = safeStorage.isEncryptionAvailable() && {
    seal: (s) => safeStorage.encryptString(s),
    unseal: (b) => safeStorage.decryptString(b),
  };
  const sync = new SyncServer({
    file: path.join(app.getPath("userData"), "sync-pairing.json"),
    name: os.hostname().replace(/\.local$/, ""),
    ...sealed,
  });
  const tell = (event) => { if (!win.isDestroyed()) win.webContents.send("sync", event); };
  sync.on("state", (s) => tell({ type: "state", ...s }));
  sync.on("message", (data) => tell({ type: "message", data }));
  const allowed = new Set(["start", "pair", "confirm", "cancel", "unpair", "send"]);
  const onCall = (e, name, arg) => {
    if (e.sender !== win.webContents || !allowed.has(name)) return;
    sync[name](arg);
    if (name === "start") tell({ type: "state", ...sync.state });
  };
  ipcMain.on("sync", onCall);
  win.on("closed", () => { ipcMain.off("sync", onCall); sync.stop(); });
}

// Session history files, in iCloud Drive on a Mac (see history.js).
function attachHistory(win) {
  const history = new HistoryFolder({
    configFile: path.join(app.getPath("userData"), "history-folder.json"),
    icloud: process.platform === "darwin" ? path.join(os.homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs") : null,
    choose: async (defaultPath) => {
      const r = await dialog.showOpenDialog(win, {
        title: "Choose the folder for your routine history", defaultPath, properties: ["openDirectory", "createDirectory"],
      });
      return r.canceled ? null : r.filePaths[0];
    },
  });
  const allowed = new Set(["status", "pick", "list", "read", "write"]);
  ipcMain.handle("history", (e, name, arg) => {
    if (e.sender !== win.webContents || !allowed.has(name)) throw new Error("not allowed");
    return history[name](arg);
  });
  win.on("closed", () => ipcMain.removeHandler("history"));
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

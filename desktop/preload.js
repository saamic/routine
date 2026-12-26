// Gives the page window.RoutineSync and window.RoutineHistory, the same objects native/src/native-shim.js
// defines on iOS.
const { contextBridge, ipcRenderer } = require("electron");

const call = (name) => (arg) => { ipcRenderer.send("sync", name, arg); };
contextBridge.exposeInMainWorld("RoutineSync", {
  role: "mac",
  on: (cb) => { ipcRenderer.on("sync", (_e, event) => cb(event)); },
  start: call("start"), pair: call("pair"), confirm: call("confirm"), cancel: call("cancel"), unpair: call("unpair"),
  send: call("send"),
});

const ask = (name, arg) => ipcRenderer.invoke("history", name, arg);
contextBridge.exposeInMainWorld("RoutineHistory", {
  status: () => ask("status"), pick: () => ask("pick"), list: () => ask("list"),
  read: (name) => ask("read", name), write: (name, data) => ask("write", { name, data }),
});

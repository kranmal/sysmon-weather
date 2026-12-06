"use strict";
const { contextBridge, ipcRenderer } = require("electron");

// Main window: sends data out. Widgets: receive snapshots.
contextBridge.exposeInMainWorld("wxmonBridge", {
  publish: snapshot => ipcRenderer.send("snapshot:publish", snapshot),
  notify: message => ipcRenderer.send("notify", String(message))
});
contextBridge.exposeInMainWorld("wxmonWidget", {
  onSnapshot: cb => ipcRenderer.on("snapshot", (_e, snap) => cb(snap))
});

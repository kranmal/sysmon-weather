"use strict";
const { contextBridge, ipcRenderer } = require("electron");

// Widgets only: receive sanitized snapshots from the main process.
contextBridge.exposeInMainWorld("wxmonWidget", {
  onSnapshot: cb => ipcRenderer.on("snapshot", (_event, snap) => cb(snap))
});

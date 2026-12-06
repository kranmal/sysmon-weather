"use strict";
const { contextBridge, ipcRenderer } = require("electron");

// Main window only: sends data and alerts out to the main process.
contextBridge.exposeInMainWorld("wxmonBridge", {
  publish: snapshot => ipcRenderer.send("snapshot:publish", snapshot),
  notify: message => ipcRenderer.send("notify", String(message))
});

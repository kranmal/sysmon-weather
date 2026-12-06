"use strict";
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, screen, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");

const WIDGET_SIZES = { medium: { width: 310, height: 250, label: "Medium" }, small: { width: 240, height: 110, label: "Small" }, quake: { width: 240, height: 110, label: "Quake" } };
const WIDGET_GAP = 12, SCREEN_MARGIN = 20;
const AUTOSTART_FILE = path.join(os.homedir(), ".config", "autostart", "wxmon.desktop");
const DEFAULTS = { widgets: { medium: true, small: false, quake: false }, positions: {}, onTop: true, notifications: true };

let settings = { ...DEFAULTS }, mainWin = null, tray = null, quitting = false, lastSnapshot = null;
const widgetWins = {};
const settingsPath = () => path.join(app.getPath("userData"), "settings.json");

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
    settings = { ...DEFAULTS, ...saved, widgets: { ...DEFAULTS.widgets, ...saved.widgets }, positions: { ...saved.positions } };
  } catch { /* first run or unreadable file: keep defaults */ }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsPath()), { recursive: true }); fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2)); }
  catch (e) { console.error("wxmon: cannot save settings:", e.message); }
}
const update = patch => { settings = { ...settings, ...patch }; saveSettings(); refreshMenu(); };

const secureWeb = { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true };

function showMain() { if (!mainWin) return; if (mainWin.isMinimized()) mainWin.restore(); mainWin.show(); mainWin.focus(); }

function createMain() {
  mainWin = new BrowserWindow({ width: 1280, height: 900, backgroundColor: "#0b0e13", title: "wxmon", icon: path.join(__dirname, "assets", "icon.png"), autoHideMenuBar: true, webPreferences: secureWeb });
  mainWin.loadFile("index.html");
  // Closing hides to tray so data keeps flowing to the widgets.
  mainWin.on("close", e => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  mainWin.webContents.on("will-navigate", e => e.preventDefault());
}

function defaultPosition(key) {
  const area = screen.getPrimaryDisplay().workArea;
  let y = area.y + SCREEN_MARGIN;
  for (const k of Object.keys(WIDGET_SIZES)) { if (k === key) break; if (settings.widgets[k]) y += WIDGET_SIZES[k].height + WIDGET_GAP; }
  return { x: area.x + area.width - WIDGET_SIZES[key].width - SCREEN_MARGIN, y };
}
function onScreen(pos, size) {
  return screen.getAllDisplays().some(d => pos.x >= d.bounds.x && pos.y >= d.bounds.y && pos.x + size.width <= d.bounds.x + d.bounds.width && pos.y + size.height <= d.bounds.y + d.bounds.height);
}
function openWidget(key) {
  if (widgetWins[key]) return;
  const size = WIDGET_SIZES[key], saved = settings.positions[key];
  const pos = saved && onScreen(saved, size) ? saved : defaultPosition(key);
  const win = new BrowserWindow({
    ...pos, width: size.width, height: size.height, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: settings.onTop,
    backgroundColor: "#0b0e13", title: "wxmon " + key, webPreferences: secureWeb
  });
  win.setMenu(null);
  win.loadFile("widget.html", { query: { size: key } });
  win.webContents.on("did-finish-load", () => { if (lastSnapshot) win.webContents.send("snapshot", lastSnapshot); });
  win.on("moved", () => { const [x, y] = win.getPosition(); update({ positions: { ...settings.positions, [key]: { x, y } } }); });
  win.on("closed", () => { delete widgetWins[key]; });
  win.webContents.on("will-navigate", e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  widgetWins[key] = win;
}
function closeWidget(key) { if (widgetWins[key]) widgetWins[key].destroy(); }
function toggleWidget(key, on) { update({ widgets: { ...settings.widgets, [key]: on } }); on ? openWidget(key) : closeWidget(key); }
function setOnTop(on) { update({ onTop: on }); Object.values(widgetWins).forEach(w => w.setAlwaysOnTop(on)); }

const autostartEnabled = () => fs.existsSync(AUTOSTART_FILE);
function setAutostart(on) {
  try {
    if (on) {
      fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
      fs.writeFileSync(AUTOSTART_FILE, `[Desktop Entry]\nType=Application\nName=wxmon\nExec="${process.execPath}" "${app.getAppPath()}"\nX-GNOME-Autostart-enabled=true\n`);
    } else fs.rmSync(AUTOSTART_FILE, { force: true });
  } catch (e) { console.error("wxmon: autostart failed:", e.message); }
  refreshMenu();
}

function refreshMenu() {
  if (!tray) return;
  const title = lastSnapshot ? `${Math.round(lastSnapshot.temp)}°C ${lastSnapshot.desc}` : "no data yet";
  tray.setToolTip("wxmon — " + title);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "wxmon — " + title, enabled: false },
    { type: "separator" },
    { label: "Show window", click: showMain },
    { label: "Widgets", submenu: Object.entries(WIDGET_SIZES).map(([key, v]) => ({ label: v.label, type: "checkbox", checked: !!settings.widgets[key], click: item => toggleWidget(key, item.checked) })) },
    { label: "Widgets always on top", type: "checkbox", checked: settings.onTop, click: item => setOnTop(item.checked) },
    { label: "Notifications", type: "checkbox", checked: settings.notifications, click: item => update({ notifications: item.checked }) },
    { label: "Launch at login", type: "checkbox", checked: autostartEnabled(), click: item => setAutostart(item.checked) },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } }
  ]));
}

ipcMain.on("snapshot:publish", (event, snap) => {
  if (!mainWin || event.sender !== mainWin.webContents || !snap || typeof snap !== "object") return;
  lastSnapshot = snap;
  Object.values(widgetWins).forEach(w => w.webContents.send("snapshot", snap));
  refreshMenu();
});
ipcMain.on("notify", (event, message) => {
  if (!mainWin || event.sender !== mainWin.webContents || !settings.notifications || typeof message !== "string" || !Notification.isSupported()) return;
  const n = new Notification({ title: "wxmon", body: message.slice(0, 300), urgency: "critical" });
  n.on("click", showMain);
  n.show();
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", showMain);
  app.whenReady().then(() => {
    loadSettings();
    app.setAppUserModelId("wxmon");
    // Only notifications are allowed; geolocation is unavailable in Electron without a Google key.
    require("electron").session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "notifications"));
    createMain();
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png")).resize({ width: 24, height: 24 }));
    tray.on("click", () => (mainWin.isVisible() ? mainWin.hide() : showMain()));
    refreshMenu();
    Object.keys(WIDGET_SIZES).filter(k => settings.widgets[k]).forEach(openWidget);
  });
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => { /* stay alive in the tray */ });
}

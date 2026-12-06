"use strict";
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, screen, session, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { sanitizeSnapshot, sanitizeSettings, desktopExec } = require("./lib");

const WIDGET_SIZES = { medium: { width: 310, height: 250, label: "Medium" }, small: { width: 240, height: 110, label: "Small" }, quake: { width: 240, height: 110, label: "Quake" } };
const WIDGET_GAP = 12, SCREEN_MARGIN = 20, MIN_VISIBLE_FRACTION = 0.5, MOVE_DEBOUNCE_MS = 400, SETTLE_MS = 3000;
const NOTIFY_LIMIT = 5, NOTIFY_WINDOW_MS = 60 * 1000, NOTIFY_MAX_CHARS = 300;
const EXTERNAL_HOSTS = new Set(["earthquake.usgs.gov", "leafletjs.com", "www.openstreetmap.org"]);
const TILE_USER_AGENT = "wxmon/" + app.getVersion() + " (+https://github.com/kranmal/sysmon-weather)";
const AUTOSTART_FILE = path.join(os.homedir(), ".config", "autostart", "wxmon.desktop");
const DEFAULTS = { widgets: { medium: true, small: false, quake: false }, positions: {}, onTop: true, notifications: true, closeToTray: true };

let settings = sanitizeSettings({}, DEFAULTS), mainWin = null, tray = null, quitting = false, lastSnapshot = null;
const widgetWins = {}, moveTimers = {}, closingByUs = new Set(), notifyTimes = [];
const settingsPath = () => path.join(app.getPath("userData"), "settings.json");
const webPrefs = preload => ({ preload: path.join(__dirname, preload), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, allowRunningInsecureContent: false });
const logError = what => err => console.error("wxmon: " + what + ":", err && err.message ? err.message : err);

const quitOnClose = process.argv.includes("--quit-on-close"); // runtime override, never saved
const closesToTray = () => settings.closeToTray && !quitOnClose;
function loadSettings() {
  try { settings = sanitizeSettings(JSON.parse(fs.readFileSync(settingsPath(), "utf8")), DEFAULTS); }
  catch { settings = sanitizeSettings({}, DEFAULTS); /* first run or unreadable file */ }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsPath()), { recursive: true }); const tmp = settingsPath() + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 }); fs.renameSync(tmp, settingsPath()); }
  catch (e) { logError("cannot save settings")(e); }
}
function update(patch, { menu = true } = {}) { settings = { ...settings, ...patch }; saveSettings(); if (menu) refreshMenu(); }

function showMain() { if (!mainWin) return; if (mainWin.isMinimized()) mainWin.restore(); mainWin.show(); mainWin.focus(); }
const isMainSender = event => !!mainWin && event.sender === mainWin.webContents && event.senderFrame === mainWin.webContents.mainFrame;

function createMain() {
  mainWin = new BrowserWindow({ width: 1280, height: 900, backgroundColor: "#0b0e13", title: "wxmon", icon: path.join(__dirname, "assets", "icon.png"), webPreferences: webPrefs("preload-main.js") });
  mainWin.removeMenu();
  mainWin.loadFile("index.html").catch(logError("cannot load index.html"));
  // Closing hides to the tray so data keeps flowing to the widgets; without a tray the window really closes.
  mainWin.on("close", e => { if (!quitting && closesToTray() && tray) { e.preventDefault(); mainWin.hide(); } });
  mainWin.on("closed", () => { mainWin = null; if (!tray || !closesToTray()) app.quit(); });
}

/* ---------- widgets ---------- */
function visibleEnough(pos, size) {
  const need = size.width * size.height * MIN_VISIBLE_FRACTION;
  return screen.getAllDisplays().some(d => {
    const a = d.workArea, w = Math.min(pos.x + size.width, a.x + a.width) - Math.max(pos.x, a.x), h = Math.min(pos.y + size.height, a.y + a.height) - Math.max(pos.y, a.y);
    return w > 0 && h > 0 && w * h >= need;
  });
}
function defaultPosition(key) {
  const area = screen.getPrimaryDisplay().workArea;
  let y = area.y + SCREEN_MARGIN;
  for (const k of Object.keys(WIDGET_SIZES)) {
    if (k === key) break;
    if (settings.widgets[k] && !settings.positions[k]) y += WIDGET_SIZES[k].height + WIDGET_GAP;
  }
  return { x: area.x + area.width - WIDGET_SIZES[key].width - SCREEN_MARGIN, y };
}
function openWidget(key) {
  if (widgetWins[key]) return;
  const size = WIDGET_SIZES[key], saved = settings.positions[key];
  const pos = saved && visibleEnough(saved, size) ? saved : defaultPosition(key);
  const win = new BrowserWindow({
    x: pos.x, y: pos.y, width: size.width, height: size.height, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: settings.onTop,
    backgroundColor: "#0b0e13", title: "wxmon " + key, webPreferences: webPrefs("preload-widget.js")
  });
  win.removeMenu();
  win.loadFile("widget.html", { query: { size: key } }).catch(logError("cannot load widget.html"));
  win.webContents.on("did-finish-load", () => { if (lastSnapshot) win.webContents.send("snapshot", lastSnapshot); });
  // Linux only emits "move" (not "moved"), and it fires continuously while dragging.
  // The window manager also moves new windows around while placing them, so ignore the settling period.
  const openedAt = Date.now();
  win.on("move", () => {
    if (Date.now() - openedAt < SETTLE_MS) return;
    clearTimeout(moveTimers[key]);
    moveTimers[key] = setTimeout(() => {
      if (win.isDestroyed()) return;
      const [x, y] = win.getPosition();
      update({ positions: { ...settings.positions, [key]: { x, y } } }, { menu: false });
    }, MOVE_DEBOUNCE_MS);
  });
  win.on("closed", () => {
    clearTimeout(moveTimers[key]); delete widgetWins[key];
    const byUs = closingByUs.delete(key);
    if (!quitting && !byUs && settings.widgets[key]) update({ widgets: { ...settings.widgets, [key]: false } }); // closed from the desktop (Alt+F4): keep the tray checkbox in sync
  });
  widgetWins[key] = win;
}
function closeWidget(key) { if (!widgetWins[key]) return; closingByUs.add(key); widgetWins[key].destroy(); }
function toggleWidget(key, on) {
  update({ widgets: { ...settings.widgets, [key]: on } });
  if (on) openWidget(key); else closeWidget(key);
}
function setOnTop(on) { update({ onTop: on }); Object.values(widgetWins).forEach(w => { if (!w.isDestroyed()) w.setAlwaysOnTop(on); }); }

/* ---------- launch at login (Linux autostart entry) ---------- */
const autostartEnabled = () => fs.existsSync(AUTOSTART_FILE);
function setAutostart(on) {
  try {
    if (on) {
      fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
      try { if (fs.lstatSync(AUTOSTART_FILE).isSymbolicLink()) throw new Error("refusing to overwrite a symlink"); } catch (e) { if (e.code !== "ENOENT") throw e; }
      const entry = ["[Desktop Entry]", "Type=Application", "Name=wxmon", desktopExec(process.execPath, app.getAppPath()), "X-GNOME-Autostart-enabled=true", ""].join("\n");
      fs.writeFileSync(AUTOSTART_FILE, entry, { mode: 0o600 });
    } else fs.rmSync(AUTOSTART_FILE, { force: true });
  } catch (e) { logError("autostart failed")(e); }
  refreshMenu(true);
}

/* ---------- tray ---------- */
let menuKey = "";
function refreshMenu(force = false) {
  if (!tray) return;
  const title = lastSnapshot && lastSnapshot.temp !== null ? Math.round(lastSnapshot.temp) + "°C " + lastSnapshot.desc : "no data yet";
  const key = title + JSON.stringify({ ...settings, positions: 0 });
  if (!force && key === menuKey) return; // replacing an open tray menu closes it on some desktops
  menuKey = key;
  tray.setToolTip("wxmon — " + title);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "wxmon — " + title, enabled: false },
    { type: "separator" },
    { label: "Show window", click: showMain },
    { label: "Widgets", submenu: Object.entries(WIDGET_SIZES).map(([key, v]) => ({ label: v.label, type: "checkbox", checked: !!settings.widgets[key], click: item => toggleWidget(key, item.checked) })) },
    { label: "Widgets always on top", type: "checkbox", checked: settings.onTop, click: item => setOnTop(item.checked) },
    { label: "Notifications", type: "checkbox", checked: settings.notifications, click: item => update({ notifications: item.checked }) },
    { label: "Close button hides to tray", type: "checkbox", checked: settings.closeToTray, click: item => update({ closeToTray: item.checked }) },
    { label: "Launch at login", type: "checkbox", checked: autostartEnabled(), click: item => setAutostart(item.checked) },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; app.quit(); } }
  ]));
}
function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png")).resize({ width: 24, height: 24 }));
    tray.on("click", () => { if (mainWin) (mainWin.isVisible() ? mainWin.hide() : showMain()); });
  } catch (e) { tray = null; logError("no tray available, closing the window will quit")(e); }
  refreshMenu();
}

/* ---------- IPC from the main window ---------- */
ipcMain.on("snapshot:publish", (event, snap) => {
  if (!isMainSender(event)) return;
  const clean = sanitizeSnapshot(snap);
  if (!clean) return;
  lastSnapshot = clean;
  Object.values(widgetWins).forEach(w => { if (!w.isDestroyed()) w.webContents.send("snapshot", clean); });
  refreshMenu();
});
ipcMain.on("notify", (event, message) => {
  if (!isMainSender(event) || !settings.notifications || typeof message !== "string" || !Notification.isSupported()) return;
  const now = Date.now();
  while (notifyTimes.length && now - notifyTimes[0] > NOTIFY_WINDOW_MS) notifyTimes.shift();
  if (notifyTimes.length >= NOTIFY_LIMIT) return; // flood protection
  notifyTimes.push(now);
  const body = message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, NOTIFY_MAX_CHARS)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); // some Linux daemons render markup
  const n = new Notification({ title: "wxmon", body });
  n.on("click", showMain);
  n.show();
});

/* ---------- hardening applied to every window ---------- */
app.on("web-contents-created", (_event, contents) => {
  const block = e => e.preventDefault();
  contents.on("will-navigate", block);
  contents.on("will-redirect", block);
  contents.on("will-attach-webview", block);
  contents.setWindowOpenHandler(({ url }) => {
    try { const u = new URL(url); if (u.protocol === "https:" && EXTERNAL_HOSTS.has(u.host)) shell.openExternal(u.href); } catch { /* malformed URL: ignore */ }
    return { action: "deny" };
  });
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", showMain);
  app.whenReady().then(() => {
    loadSettings();
    app.setAppUserModelId("wxmon");
    // Only the main window may use notifications; geolocation and everything else are denied.
    const allowed = (contents, permission) => permission === "notifications" && !!mainWin && contents === mainWin.webContents;
    session.defaultSession.setPermissionRequestHandler((contents, permission, cb) => cb(allowed(contents, permission)));
    session.defaultSession.setPermissionCheckHandler((contents, permission) => allowed(contents, permission));
    // The public OSM tile server asks clients to identify themselves.
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["https://tile.openstreetmap.org/*"] }, (details, cb) => {
      cb({ requestHeaders: { ...details.requestHeaders, "User-Agent": TILE_USER_AGENT, Referer: "https://github.com/kranmal/sysmon-weather" } });
    });
    createMain();
    createTray();
    Object.keys(WIDGET_SIZES).filter(k => settings.widgets[k]).forEach(openWidget);
  });
  app.on("before-quit", () => { quitting = true; });
  app.on("window-all-closed", () => { /* stay alive in the tray */ });
}

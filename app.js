"use strict";
const { finite, fmt, km, ago, compass, nextHours, derivedWarnings, alertKey, validLocation, usgsUrl, isRainviewerHost, SEVERITIES } = WxLib;

const REFRESH_WX_S = 600, REFRESH_EQ_S = 60, REFRESH_RADAR_S = 600;
const FETCH_TIMEOUT_MS = 15000, GEO_TIMEOUT_MS = 8000, NOTIFIED_TTL_MS = 12 * 3600 * 1000;
const NEAR_RADIUS_KM = 500, NEAR_MIN_MAG = 2.5, ALARM_MAG = 4.5, NEAR_ALARM_MAG = 3.5;
const RADAR_STEP_MS = 600, RADAR_MAX_ZOOM = 7, RADAR_PATH = /^\/v2\/radar\/[\w-]+$/;
const GRAPH = { LM: 34, RM: 12, TM: 18, BM: 22 };
const FALLBACK_LOCATION = { lat: 51.5072, lon: -0.1276, name: "London, GB" };
const WMO = {0:"clear",1:"mostly clear",2:"partly cloudy",3:"overcast",45:"fog",48:"rime fog",51:"light drizzle",53:"drizzle",55:"heavy drizzle",56:"freezing drizzle",57:"freezing drizzle",61:"light rain",63:"rain",65:"heavy rain",66:"freezing rain",67:"heavy frz rain",71:"light snow",73:"snow",75:"heavy snow",77:"snow grains",80:"showers",81:"heavy showers",82:"violent showers",85:"snow showers",86:"heavy snow showers",95:"thunderstorm",96:"thunderstorm+hail",99:"severe t-storm+hail"};

const $ = id => document.getElementById(id);
const state = {
  lat: null, lon: null, name: "", locSeq: 0,
  wx: null, wxAt: null, nws: [], nwsError: false, alertItems: [],
  quakes: [], quakesReady: false, eqAt: null, seenQuakes: null, tab: "near", sound: false, errors: {}
};
const hours = n => nextHours(state.wx, n);

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
async function getJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) {
    let reason = "";
    try { const j = await r.json(); if (j && typeof j.reason === "string") reason = ": " + j.reason.slice(0, 80); } catch { /* body is not JSON */ }
    throw Object.assign(new Error(new URL(url).host + " " + r.status + reason), { status: r.status });
  }
  return r.json();
}
const time = ms => (finite(ms) === null ? "" : new Date(ms).toLocaleTimeString());

/* ---------- status (one entry per data source) ---------- */
function setSource(name, error) {
  state.errors = { ...state.errors, [name]: error || null };
  const errs = Object.entries(state.errors).filter(([, v]) => v);
  $("st").className = "status " + (errs.length ? "err" : "ok");
  $("upd").textContent = (errs.length ? errs.map(([k, v]) => k + ": " + v).join(" · ") : ["wx " + time(state.wxAt), "eq " + time(state.eqAt)].filter(s => s.length > 3).join(" · ")).slice(0, 120);
}
window.addEventListener("unhandledrejection", e => {
  setSource("script", String((e.reason && e.reason.message) || e.reason));
  setTimeout(() => setSource("script", null), 30000); // transient: do not leave the status red
});

/* ---------- sound / banner / de-duplicated notifications ---------- */
const NOTIFIED_KEY = "wxmon.notified";
function firstTimeSeen(key) {
  let seen = {};
  try { const raw = JSON.parse(localStorage.getItem(NOTIFIED_KEY)); if (raw && typeof raw === "object" && !Array.isArray(raw)) seen = raw; } catch {}
  const now = Date.now();
  const fresh = Object.fromEntries(Object.entries(seen).filter(([, t]) => now - t < NOTIFIED_TTL_MS));
  const isNew = !(key in fresh);
  fresh[key] = now; // still-active alerts stay recorded, so they do not re-notify every 12h
  try { localStorage.setItem(NOTIFIED_KEY, JSON.stringify(fresh)); } catch {}
  return isNew;
}
let audioCtx = null;
function beep() {
  if (!state.sound) return;
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.25);
  } catch { /* audio blocked until a user gesture: stay silent */ }
}
function banner(msg) {
  const b = $("banner"); b.textContent = "⚠ " + msg; b.style.display = "block"; beep();
  if (window.wxmonBridge) window.wxmonBridge.notify(msg);
}
$("banner").onclick = () => { $("banner").style.display = "none"; };
$("snd").onclick = () => { state.sound = !state.sound; $("snd").textContent = "♪ sound " + (state.sound ? "on" : "off"); $("snd").className = state.sound ? "on" : ""; if (state.sound) beep(); };

/* ---------- location ---------- */
function clearWeather() {
  $("temp").textContent = "--°"; $("desc").textContent = "loading…";
  $("meters").replaceChildren(); $("hours").replaceChildren(); $("alerts").textContent = "–";
  $("alertTitle").textContent = "[3] WEATHER WARNINGS"; renderGraph();
}
function setLocation(lat, lon, name) {
  const loc = validLocation({ lat, lon, name });
  if (!loc) return setSource("location", "invalid coordinates");
  state.locSeq += 1;
  Object.assign(state, { ...loc, wx: null, wxAt: null, nws: [], nwsError: false, alertItems: [], quakes: [], eqAt: null, quakesReady: false, seenQuakes: null });
  try { localStorage.setItem("wxmon.loc", JSON.stringify(loc)); } catch { /* storage unavailable */ }
  $("loc").textContent = loc.name || "custom location";
  $("coords").textContent = loc.lat.toFixed(3) + ", " + loc.lon.toFixed(3);
  setSource("location", null);
  clearWeather(); updateMapLocation(); renderQuakes();
  if (!map.times.length) refreshRadar();
  refreshWeather(); refreshQuakes();
}
if (window.wxmonBridge) $("geo").hidden = true; // Electron has no geolocation service
$("geo").onclick = () => {
  if (!navigator.geolocation) return setSource("geo", "geolocation unavailable");
  navigator.geolocation.getCurrentPosition(
    p => { setSource("geo", null); setLocation(p.coords.latitude, p.coords.longitude, "current location"); },
    e => setSource("geo", e.message), { timeout: GEO_TIMEOUT_MS });
};
let searchSeq = 0;
$("search").onsubmit = async ev => {
  ev.preventDefault();
  const q = $("q").value.trim(); if (!q) return;
  const mine = ++searchSeq;
  try {
    const j = await getJSON("https://geocoding-api.open-meteo.com/v1/search?count=1&name=" + encodeURIComponent(q));
    if (mine !== searchSeq) return;
    const r = j && Array.isArray(j.results) && j.results[0];
    if (!r) return setSource("geo", "no match: " + q.slice(0, 40));
    setSource("geo", null);
    setLocation(r.latitude, r.longitude, [r.name, r.admin1, r.country_code].filter(s => typeof s === "string" && s).join(", "));
  } catch (e) { if (mine === searchSeq) setSource("geo", e.message); }
};

/* ---------- weather ---------- */
function meter(label, value, max, text) {
  const row = el("div", "meter");
  row.append(el("span", "lbl", label));
  const bar = el("div", "bar"), fill = el("i");
  const pct = finite(value) === null ? 0 : Math.max(0, Math.min(100, value / max * 100));
  fill.style.width = pct + "%"; fill.style.setProperty("--full", (10000 / Math.max(pct, 1)) + "%");
  bar.append(fill); row.append(bar, el("span", "val", text));
  return row;
}
function renderCurrent() {
  const c = state.wx.current || {}, uv = finite(state.wx.daily && state.wx.daily.uv_index_max && state.wx.daily.uv_index_max[0]);
  $("temp").textContent = fmt(c.temperature_2m, 0, "°C");
  $("desc").textContent = (WMO[c.weather_code] || (finite(c.weather_code) === null ? "no data" : "code " + c.weather_code)) + " · feels " + fmt(c.apparent_temperature, 0, "°");
  $("meters").replaceChildren(
    meter("HUMID", c.relative_humidity_2m, 100, fmt(c.relative_humidity_2m, 0, "%")),
    meter("CLOUD", c.cloud_cover, 100, fmt(c.cloud_cover, 0, "%")),
    meter("WIND", c.wind_speed_10m, 120, fmt(c.wind_speed_10m, 0, " km/h ") + compass(c.wind_direction_10m)),
    meter("GUST", c.wind_gusts_10m, 120, fmt(c.wind_gusts_10m, 0, " km/h")),
    meter("RAIN", c.precipitation, 10, fmt(c.precipitation, 1, " mm")),
    meter("PRESS", finite(c.pressure_msl) === null ? null : c.pressure_msl - 960, 80, fmt(c.pressure_msl, 0, " hPa")),
    meter("UV", uv, 11, "max " + fmt(uv, 1))
  );
}
const zoneName = () => (state.wx && (state.wx.timezone_abbreviation || state.wx.timezone)) || "";
function renderHours() {
  $("hoursTitle").textContent = "[6] HOURLY PROCESSES · local time " + zoneName();
  const body = $("hours"); body.replaceChildren();
  for (const h of hours(48)) {
    const tr = el("tr");
    tr.append(el("td", "dim", h.label), el("td", h.temp >= 35 || h.temp <= -10 ? "r" : "", fmt(h.temp, 1, "°")),
      el("td", h.precip >= 5 ? "o" : h.precip > 0 ? "c" : "dim", fmt(h.precip, 1, " mm")), el("td", "", fmt(h.pop, 0, "%")),
      el("td", h.gust >= 90 ? "r" : h.gust >= 60 ? "o" : "", fmt(h.gust, 0, " km/h")), el("td", "dim", WMO[h.code] || (h.code === null ? "–" : h.code)));
    body.append(tr);
  }
}

/* ---------- forecast graph ---------- */
const SERIES = [
  { k:"temp", label:"temp", color:"#f87171", unit:"°C", d:1, span:4, on:true },
  { k:"feels", label:"feels", color:"#fb923c", unit:"°C", d:1, span:4, on:true },
  { k:"gust", label:"gust", color:"#facc15", unit:" km/h", d:0, span:30, on:true },
  { k:"wind", label:"wind", color:"#4ade80", unit:" km/h", d:0, span:30 },
  { k:"pop", label:"rain %", color:"#22d3ee", unit:"%", d:0, fixed:[0, 100] },
  { k:"hum", label:"humidity", color:"#c084fc", unit:"%", d:0, fixed:[0, 100] },
  { k:"cloud", label:"cloud", color:"#8b9bb0", unit:"%", d:0, fixed:[0, 100] },
  { k:"press", label:"pressure", color:"#f0abfc", unit:" hPa", d:0, span:6 },
  { k:"precip", label:"precip", color:"#22d3ee", unit:" mm", d:1, bar:true, on:true }
];
const SERIES_KEY = "wxmon.series2";
try {
  const saved = JSON.parse(localStorage.getItem(SERIES_KEY));
  if (saved && typeof saved === "object") SERIES.forEach(s => { if (typeof saved[s.k] === "boolean") s.on = saved[s.k]; });
} catch { /* corrupt or missing: keep defaults */ }
let hoverIdx = null, graphQueued = false;
function scheduleGraph() {
  if (graphQueued) return;
  graphQueued = true;
  requestAnimationFrame(() => { graphQueued = false; renderGraph(); });
}
function buildLegend() {
  const box = $("legend"); box.replaceChildren();
  for (const s of SERIES) {
    const b = el("button", "", (s.bar ? "▮ " : "━ ") + s.label);
    const paint = () => { b.style.color = s.on ? s.color : "var(--dim)"; b.style.borderColor = s.on ? s.color : "var(--line)"; b.setAttribute("aria-pressed", String(!!s.on)); };
    paint();
    b.onclick = () => {
      s.on = !s.on; paint(); scheduleGraph();
      try { localStorage.setItem(SERIES_KEY, JSON.stringify(Object.fromEntries(SERIES.map(x => [x.k, !!x.on])))); } catch { /* storage unavailable */ }
    };
    box.append(b);
  }
}
const fmtVal = (s, v) => fmt(v, s.d, s.unit === "°C" ? "°" : s.unit);
function renderGraph() {
  const cv = $("graph"), dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const hrs = state.wx ? hours(48) : []; if (hrs.length < 2) return;
  const { LM, RM, TM, BM } = GRAPH, pw = W - LM - RM, ph = H - TM - BM, n = hrs.length;
  const x = i => LM + pw * i / (n - 1);
  g.font = "10px monospace"; g.lineWidth = 1; g.textAlign = "left";
  g.strokeStyle = "#1d2631"; g.fillStyle = "#5d6b7e";
  for (let k = 0; k <= 4; k++) { const y = TM + ph * k / 4; g.beginPath(); g.moveTo(LM, y); g.lineTo(W - RM, y); g.stroke(); }
  hrs.forEach((h, i) => {
    if (h.hour === 0) { g.strokeStyle = "#2a3441"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x(i), TM); g.lineTo(x(i), TM + ph); g.stroke(); g.setLineDash([]); g.fillStyle = "#8b9bb0"; g.fillText(h.date, x(i) + 3, 11); }
    if (h.hour % 6 === 0) { g.fillStyle = "#5d6b7e"; g.fillText(String(h.hour).padStart(2, "0") + "h", x(i) - 9, H - 6); }
  });
  if (SERIES.some(s => s.bar && s.on)) {
    const pMax = Math.max(5, ...hrs.map(h => h.precip ?? 0));
    g.fillStyle = "rgba(34,211,238,.45)";
    hrs.forEach((h, i) => { const bh = ph * 0.4 * (h.precip ?? 0) / pMax; g.fillRect(x(i) - 2, TM + ph - bh, 4, bh); });
  }
  const ranges = {}, lines = [];
  const yOf = (s, v) => { const [lo, hi] = ranges[s.k]; return TM + ph * (1 - (v - lo) / (hi - lo)); };
  for (const s of SERIES.filter(t => !t.bar && t.on)) {
    const v = hrs.map(h => h[s.k]), real = v.filter(val => val !== null);
    if (!real.length) continue;
    let lo = s.fixed ? s.fixed[0] : Math.min(...real), hi = s.fixed ? s.fixed[1] : Math.max(...real);
    if (!s.fixed && hi - lo < s.span) { const mid = (hi + lo) / 2; lo = mid - s.span / 2; hi = mid + s.span / 2; }
    ranges[s.k] = [lo, hi]; lines.push(s);
    g.strokeStyle = s.color; g.lineWidth = 1.5; g.beginPath();
    let pen = false;
    v.forEach((val, i) => { if (val === null) { pen = false; return; } pen ? g.lineTo(x(i), yOf(s, val)) : g.moveTo(x(i), yOf(s, val)); pen = true; });
    g.stroke();
  }
  const lab = lines[0];
  if (lab) {
    const v = hrs.map(h => h[lab.k]), real = v.filter(val => val !== null), iMax = v.indexOf(Math.max(...real)), iMin = v.indexOf(Math.min(...real));
    const marks = new Set([iMax, iMin]); hrs.forEach((h, i) => { if (h.hour % 6 === 0 && v[i] !== null) marks.add(i); });
    g.textAlign = "center";
    for (const i of marks) {
      const y = yOf(lab, v[i]), ext = i === iMax || i === iMin;
      g.fillStyle = lab.color; g.beginPath(); g.arc(x(i), y, ext ? 3 : 2, 0, 7); g.fill();
      g.font = (ext ? "bold " : "") + "10px monospace";
      const up = i !== iMin || iMin === iMax; g.fillText(fmtVal(lab, v[i]).replace(/\.0(?=\D|$)/, ""), x(i), up ? y - 6 : y + 14);
    }
    g.textAlign = "left"; g.font = "10px monospace"; g.fillStyle = lab.color;
    const [lo, hi] = ranges[lab.k]; g.fillText(Math.round(hi), 2, TM + 4); g.fillText(Math.round(lo), 2, TM + ph);
  }
  if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < n) {
    const h = hrs[hoverIdx], hx = x(hoverIdx);
    g.strokeStyle = "#8b9bb0"; g.beginPath(); g.moveTo(hx, TM); g.lineTo(hx, TM + ph); g.stroke();
    const rows = SERIES.filter(s => s.on).map(s => [s, h[s.k]]);
    const bw = 150, bh = 16 + rows.length * 13 + 14, bx = hx + 10 + bw > W ? hx - bw - 10 : hx + 10, by = TM + 4;
    g.fillStyle = "rgba(11,14,19,.92)"; g.fillRect(bx, by, bw, bh); g.strokeStyle = "#2a3441"; g.strokeRect(bx, by, bw, bh);
    g.fillStyle = "#c9d4e3"; g.fillText(h.label + "  " + (WMO[h.code] || ""), bx + 6, by + 12);
    rows.forEach(([s, v], r) => { g.fillStyle = s.color; g.fillText(s.label, bx + 6, by + 26 + r * 13); g.fillStyle = "#c9d4e3"; g.fillText(fmtVal(s, v), bx + 84, by + 26 + r * 13); });
  }
}
$("graph").addEventListener("mousemove", ev => {
  if (!state.wx) return;
  const r = ev.target.getBoundingClientRect(), n = hours(48).length;
  hoverIdx = Math.round((ev.clientX - r.left - GRAPH.LM) / (r.width - GRAPH.LM - GRAPH.RM) * (n - 1));
  scheduleGraph();
});
$("graph").addEventListener("mouseleave", () => { hoverIdx = null; scheduleGraph(); });
window.addEventListener("resize", scheduleGraph);
buildLegend();

/* ---------- warnings ---------- */
const SEV_RANK = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3 };
function renderAlerts() {
  const box = $("alerts"); box.replaceChildren();
  const hrs24 = hours(24);
  const items = [
    ...state.nws.map(f => { const p = (f && f.properties) || {}; return { sev: p.severity, title: String(p.event || "Alert"), detail: p.headline, body: p.description, src: "NWS", id: p.id || f.id }; }),
    ...derivedWarnings(state.wx.current, hrs24).map(w => ({ ...w, src: "derived" }))
  ].map(a => ({ ...a, sev: SEVERITIES.includes(a.sev) ? a.sev : "" }));
  items.sort((a, b) => (SEV_RANK[a.sev] ?? 4) - (SEV_RANK[b.sev] ?? 4));
  state.alertItems = items.map(a => ({ sev: a.sev, title: a.title }));
  $("alertTitle").textContent = "[3] WEATHER WARNINGS (" + items.length + ")";
  if (state.nwsError) box.append(el("div", "y", "⚠ NWS unavailable: showing last known alerts"));
  else if (!items.length) box.append(el("div", "g", "● no active warnings"));
  for (const a of items) {
    const d = el("details", "alert sev-" + a.sev);
    const s = el("summary"); s.append(el("b", a.sev === "Extreme" ? "r" : a.sev === "Severe" ? "o" : "y", (a.sev || "?").toUpperCase()), " " + a.title + " ", el("span", "dim", "[" + a.src + "]"));
    d.append(s, el("div", "dim", typeof a.detail === "string" ? a.detail : ""));
    if (typeof a.body === "string" && a.body) d.append(el("pre", "", a.body));
    box.append(d);
  }
  for (const a of items.filter(i => i.sev === "Extreme" || i.sev === "Severe")) {
    if (firstTimeSeen(alertKey(a))) banner("SEVERE: " + a.title + (typeof a.detail === "string" && a.detail ? " — " + a.detail : ""));
  }
}
function applyNws(result) {
  if (result.j) { state.nws = Array.isArray(result.j.features) ? result.j.features : []; state.nwsError = false; setSource("nws", null); }
  else if (result.e && (result.e.status === 404 || result.e.status === 400)) { state.nws = []; state.nwsError = false; setSource("nws", null); } // point outside NWS coverage
  else { state.nwsError = true; setSource("nws", result.e ? result.e.message : "failed"); }
}

function renderAll() {
  for (const [name, fn] of [["current", renderCurrent], ["graph", renderGraph], ["hours", renderHours], ["alerts", renderAlerts]]) {
    try { fn(); setSource("render " + name, null); } catch (e) { console.error(e); setSource("render " + name, e.message); }
  }
  $("fcTitle").textContent = "[2] 48H FORECAST · local time " + zoneName();
}

async function refreshWeather() {
  if (state.lat == null) return;
  const mine = state.locSeq, { lat, lon } = state;
  const nwsRequest = getJSON("https://api.weather.gov/alerts/active?point=" + lat.toFixed(4) + "," + lon.toFixed(4)).then(j => ({ j }), e => ({ e }));
  let wx;
  try {
    wx = await getJSON("https://api.open-meteo.com/v1/forecast?latitude=" + lat + "&longitude=" + lon +
      "&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m" +
      "&hourly=temperature_2m,apparent_temperature,relative_humidity_2m,cloud_cover,pressure_msl,wind_speed_10m,precipitation_probability,precipitation,wind_gusts_10m,weather_code&daily=uv_index_max&forecast_days=3&timezone=auto&timeformat=unixtime&wind_speed_unit=kmh");
  } catch (e) { if (mine === state.locSeq) setSource("weather", e.message); return; }
  if (mine !== state.locSeq) return;
  if (!wx || typeof wx !== "object" || !wx.current || !wx.hourly) return setSource("weather", "unexpected response");
  Object.assign(state, { wx, wxAt: Date.now() });
  setSource("weather", null);
  renderAll(); publishSnapshot();
  const nws = await nwsRequest;
  if (mine !== state.locSeq) return;
  applyNws(nws);
  try { renderAlerts(); } catch (e) { setSource("render alerts", e.message); }
  publishSnapshot();
}

/* ---------- earthquakes ---------- */
const visibleQuakes = () => (state.tab === "world" ? state.quakes.filter(q => q.mag >= 4.5) : state.quakes.filter(q => q.dist <= NEAR_RADIUS_KM && q.mag >= NEAR_MIN_MAG));
function renderQuakes() {
  const list = visibleQuakes().slice(0, 60), body = $("quakes"); body.replaceChildren();
  $("quakeSum").textContent = !state.quakesReady ? "loading…" : state.tab === "world" ? "global M4.5+ · last 24h · " + list.length + " events"
    : "within " + NEAR_RADIUS_KM + " km · M" + NEAR_MIN_MAG + "+ · last 24h · " + list.length + " events";
  updateQuakeMarkers(list);
  if (!list.length) { const tr = el("tr"), td = el("td", state.quakesReady ? "g" : "dim", state.quakesReady ? "● no events" : "…"); td.colSpan = 5; tr.append(td); body.append(tr); return; }
  for (const q of list) {
    const tr = el("tr", q.isNew ? "new" : "");
    tr.append(el("td", magClass(q.mag), "M" + q.mag.toFixed(1)), el("td", "", ago(q.time)), el("td", "dim", Math.round(q.dist) + " km"), el("td", "dim", fmt(q.depth, 0, " km")));
    const pl = el("td", "place");
    if (q.url) { const a = el("a", "", q.place); a.href = q.url; a.target = "_blank"; a.rel = "noopener"; a.style.color = "inherit"; pl.append(a); }
    else pl.textContent = q.place;
    tr.append(pl); body.append(tr);
  }
}
const magClass = m => m >= 6 ? "r" : m >= 4.5 ? "o" : m >= 3 ? "y" : "g";
function parseQuake(f) {
  const p = f && f.properties, c = f && f.geometry && f.geometry.coordinates;
  if (!p || !Array.isArray(c)) return null;
  const mag = finite(p.mag), lon = finite(c[0]), lat = finite(c[1]), t = finite(p.time);
  if (mag === null || lon === null || lat === null || t === null) return null;
  return { id: String(f.id), lat, lon, mag, time: t, depth: finite(c[2]), place: typeof p.place === "string" ? p.place : "unknown", url: usgsUrl(p.url), dist: km(state.lat, state.lon, lat, lon), isNew: false };
}
async function refreshQuakes() {
  if (state.lat == null) return;
  const mine = state.locSeq;
  let j;
  try { j = await getJSON("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson"); }
  catch (e) { if (mine === state.locSeq) setSource("usgs", e.message); return; }
  if (mine !== state.locSeq) return;
  const quakes = (Array.isArray(j && j.features) ? j.features : []).map(parseQuake).filter(Boolean).sort((a, b) => b.time - a.time);
  if (state.seenQuakes) {
    for (const q of quakes) {
      if (state.seenQuakes.has(q.id)) continue;
      q.isNew = true;
      if (q.mag >= ALARM_MAG || (q.dist <= NEAR_RADIUS_KM && q.mag >= NEAR_ALARM_MAG)) banner("QUAKE M" + q.mag.toFixed(1) + " — " + q.place + " (" + Math.round(q.dist) + " km away)");
    }
  }
  Object.assign(state, { seenQuakes: new Set(quakes.map(q => q.id)), quakes, quakesReady: true, eqAt: Date.now() });
  setSource("usgs", null);
  renderQuakes(); publishSnapshot();
}
$("tabNear").onclick = () => { state.tab = "near"; $("tabNear").className = "on"; $("tabWorld").className = ""; renderQuakes(); };
$("tabWorld").onclick = () => { state.tab = "world"; $("tabWorld").className = "on"; $("tabNear").className = ""; renderQuakes(); };

/* ---------- desktop bridge (only present inside the Electron app) ---------- */
function publishSnapshot() {
  if (!window.wxmonBridge || !state.wx) return;
  try { window.wxmonBridge.publish(buildSnapshot()); } catch (e) { setSource("widgets", e.message); }
}
function buildSnapshot() {
  const c = state.wx.current;
  return {
    name: state.name, temp: c.temperature_2m, feels: c.apparent_temperature, desc: WMO[c.weather_code] || "",
    gust: c.wind_gusts_10m, precip: c.precipitation, hum: c.relative_humidity_2m,
    spark: hours(24).map(h => ({ t: h.temp, p: h.precip })),
    alerts: state.alertItems,
    quakes: state.quakesReady ? state.quakes.filter(q => q.dist <= NEAR_RADIUS_KM && q.mag >= NEAR_MIN_MAG).slice(0, 3).map(q => ({ mag: q.mag, time: q.time, dist: q.dist })) : [],
    wxAt: state.wxAt, eqAt: state.eqAt
  };
}

/* ---------- map ---------- */
const map = { m: null, you: null, quakes: null, layers: [], times: [], idx: 0, timer: null, playing: true, show: true };
function initMap() {
  if (map.m || typeof L === "undefined" || state.lat == null) return;
  map.m = L.map("map").setView([state.lat, state.lon], 6);
  map.m.createPane("radar").style.zIndex = 250;
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 12, attribution: "© OpenStreetMap contributors" }).addTo(map.m);
  map.quakes = L.layerGroup().addTo(map.m);
  setTimeout(() => map.m.invalidateSize(), 200);
}
function updateMapLocation() {
  initMap(); if (!map.m) return;
  map.m.setView([state.lat, state.lon], map.m.getZoom());
  if (map.you) map.you.remove();
  map.you = L.circleMarker([state.lat, state.lon], { radius: 7, color: "#22d3ee", fillColor: "#22d3ee", fillOpacity: .8 }).addTo(map.m);
}
function updateQuakeMarkers(list) {
  if (!map.m) return;
  map.quakes.clearLayers();
  const col = { r: "#f87171", o: "#fb923c", y: "#facc15", g: "#4ade80" };
  for (const q of list) {
    const c = col[magClass(q.mag)];
    L.circleMarker([q.lat, q.lon], { radius: 3 + q.mag * 2, color: c, fillColor: c, fillOpacity: .35, weight: 1 })
      .bindTooltip(el("span", "", "M" + q.mag.toFixed(1) + " " + q.place + " · " + ago(q.time))).addTo(map.quakes);
  }
}
/* Only the visible frame and the next one are on the map, so hidden frames cost no tile traffic. */
function showRadarFrame(i) {
  const n = map.layers.length; if (!n || !map.m) return;
  map.idx = i;
  const next = (i + 1) % n;
  map.layers.forEach((l, k) => {
    const wanted = map.show && (k === i || k === next);
    if (wanted && !map.m.hasLayer(l)) l.addTo(map.m);
    if (!wanted && map.m.hasLayer(l)) l.remove();
    if (wanted) l.setOpacity(k === i ? 0.7 : 0);
  });
  const t = map.times[i];
  $("radarTime").textContent = map.show && t ? new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + (t * 1000 > Date.now() ? " (forecast)" : "") : "";
}
function syncRadarTimer() {
  clearInterval(map.timer); map.timer = null;
  if (map.playing && map.show && !document.hidden && map.layers.length > 1) map.timer = setInterval(() => showRadarFrame((map.idx + 1) % map.layers.length), RADAR_STEP_MS);
}
async function refreshRadar() {
  initMap(); if (!map.m) return;
  let j;
  try { j = await getJSON("https://api.rainviewer.com/public/weather-maps.json"); setSource("radar", null); }
  catch (e) { $("radarTime").textContent = "radar unavailable"; return setSource("radar", e.message); }
  if (!j || !isRainviewerHost(j.host) || !j.radar) { $("radarTime").textContent = "radar unavailable"; return setSource("radar", "unexpected response"); }
  const past = Array.isArray(j.radar.past) ? j.radar.past : [], nowcast = Array.isArray(j.radar.nowcast) ? j.radar.nowcast : [];
  const frames = [...past, ...nowcast].filter(f => f && finite(f.time) !== null && typeof f.path === "string" && RADAR_PATH.test(f.path));
  map.layers.forEach(l => l.remove());
  map.times = frames.map(f => f.time);
  map.layers = frames.map(f => L.tileLayer(j.host + f.path + "/256/{z}/{x}/{y}/2/1_1.png", { opacity: 0, pane: "radar", maxNativeZoom: RADAR_MAX_ZOOM, maxZoom: 12 }));
  if (!frames.length) { $("radarTime").textContent = "no radar frames"; return syncRadarTimer(); }
  showRadarFrame(Math.max(0, past.length - 1)); syncRadarTimer();
}
$("radarPlay").onclick = () => { map.playing = !map.playing; $("radarPlay").textContent = map.playing ? "❚❚" : "▶"; syncRadarTimer(); };
$("radarToggle").onclick = () => { map.show = !map.show; $("radarToggle").className = map.show ? "on" : ""; showRadarFrame(map.idx); syncRadarTimer(); };
document.addEventListener("visibilitychange", syncRadarTimer);

/* ---------- boot ---------- */
const every = (fn, seconds) => setInterval(() => fn().then(() => { if (state.errors["task " + fn.name]) setSource("task " + fn.name, null); }, e => setSource("task " + fn.name, e.message)), seconds * 1000);
setInterval(() => { try { renderHours(); } catch (e) { setSource("render hours", e.message); } }, 60000); // keep the first row at "now" during an outage
setInterval(() => {
  const tz = state.wx && state.wx.timezone;
  let t;
  try { t = new Date().toLocaleTimeString([], tz ? { timeZone: tz } : undefined); }
  catch { t = new Date().toLocaleTimeString(); }
  $("clock").textContent = tz ? t + " " + zoneName() : t;
}, 1000);
every(refreshWeather, REFRESH_WX_S);
every(refreshQuakes, REFRESH_EQ_S);
every(refreshRadar, REFRESH_RADAR_S);
(function boot() {
  let saved = null;
  try { saved = validLocation(JSON.parse(localStorage.getItem("wxmon.loc"))); } catch { /* corrupt entry: ignore */ }
  if (saved) return setLocation(saved.lat, saved.lon, saved.name);
  const fallback = () => setLocation(FALLBACK_LOCATION.lat, FALLBACK_LOCATION.lon, FALLBACK_LOCATION.name);
  if (!navigator.geolocation) return fallback();
  navigator.geolocation.getCurrentPosition(p => setLocation(p.coords.latitude, p.coords.longitude, "current location"), fallback, { timeout: GEO_TIMEOUT_MS });
})();

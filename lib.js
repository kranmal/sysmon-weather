/* Pure logic shared by the page, the widgets and the Electron main process.
   Loads as a plain script in the browser (window.WxLib) and as a CommonJS module in Node. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.WxLib = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SEVERITIES = ["Extreme", "Severe", "Moderate", "Minor"];
  const USGS_ORIGIN = "https://earthquake.usgs.gov";
  const RAINVIEWER_HOST = "https://tilecache.rainviewer.com";
  const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  const MAX_SPARK = 48, MAX_ALERTS = 10, MAX_QUAKES = 5;

  const finite = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const nums = values => values.map(finite).filter(v => v !== null);
  const maxOf = values => { const v = nums(values); return v.length ? Math.max(...v) : null; };
  const minOf = values => { const v = nums(values); return v.length ? Math.min(...v) : null; };
  const fmt = (v, digits = 0, unit = "") => (finite(v) === null ? "–" : v.toFixed(digits) + unit);

  function km(lat1, lon1, lat2, lon2) {
    const R = 6371, t = Math.PI / 180, dLat = (lat2 - lat1) * t, dLon = (lon2 - lon1) * t;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * t) * Math.cos(lat2 * t) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(Math.min(1, h)));
  }
  function ago(ms, now = Date.now()) {
    if (finite(ms) === null) return "–";
    const m = Math.max(0, Math.round((now - ms) / 60000));
    return m < 60 ? m + "m" : m < 1440 ? (m / 60).toFixed(1) + "h" : Math.round(m / 1440) + "d";
  }
  const compass = deg => (finite(deg) === null ? "" : COMPASS[((Math.round(deg / 22.5) % 16) + 16) % 16]);

  /* ---- forecast hours (epoch seconds from Open-Meteo timeformat=unixtime, formatted in the location's zone) ---- */
  const formatters = new Map();
  function zoneFormatter(tz) {
    if (!formatters.has(tz)) {
      let f;
      try { f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }); }
      catch { f = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }); }
      formatters.set(tz, f);
    }
    return formatters.get(tz);
  }
  function nextHours(wx, count, nowMs = Date.now()) {
    const h = wx && wx.hourly;
    if (!h || !Array.isArray(h.time)) return [];
    const f = zoneFormatter(wx.timezone || "UTC");
    const start = h.time.findIndex(t => finite(t) !== null && t * 1000 >= nowMs - 3600000);
    if (start < 0) return [];
    const at = (arr, i) => finite(Array.isArray(arr) ? arr[i] : null);
    const out = [];
    for (let i = start; i < h.time.length && out.length < count; i++) {
      if (finite(h.time[i]) === null) continue;
      const parts = Object.fromEntries(f.formatToParts(new Date(h.time[i] * 1000)).map(p => [p.type, p.value]));
      out.push({
        ts: h.time[i] * 1000, date: parts.month + "-" + parts.day, hour: +parts.hour, label: parts.month + "-" + parts.day + " " + parts.hour + ":00",
        temp: at(h.temperature_2m, i), feels: at(h.apparent_temperature, i), hum: at(h.relative_humidity_2m, i), cloud: at(h.cloud_cover, i),
        press: at(h.pressure_msl, i), wind: at(h.wind_speed_10m, i), pop: at(h.precipitation_probability, i), precip: at(h.precipitation, i),
        gust: at(h.wind_gusts_10m, i), code: at(h.weather_code, i)
      });
    }
    return out;
  }

  /* ---- warnings derived from the forecast ---- */
  function derivedWarnings(current, hours) {
    const c = current || {}, out = [];
    const add = (sev, title, detail) => out.push({ sev, title, detail });
    const maxGust = maxOf([c.wind_gusts_10m, ...hours.map(h => h.gust)]);
    if (maxGust !== null) {
      const d = "Gusts up to " + Math.round(maxGust) + " km/h in next 24h";
      if (maxGust >= 120) add("Extreme", "Hurricane-force gusts", d);
      else if (maxGust >= 90) add("Severe", "Damaging wind gusts", d);
      else if (maxGust >= 62) add("Moderate", "Strong wind", d);
    }
    const maxRain = maxOf([c.precipitation, ...hours.map(h => h.precip)]), rain24 = nums(hours.map(h => h.precip)).reduce((s, v) => s + v, 0);
    if (maxRain !== null) {
      const d = maxRain.toFixed(1) + " mm/h peak, " + rain24.toFixed(0) + " mm in 24h";
      if (maxRain >= 20 || rain24 >= 80) add("Severe", "Flash-flood risk rainfall", d);
      else if (maxRain >= 8 || rain24 >= 40) add("Moderate", "Heavy rain", d);
    }
    const temps = [c.temperature_2m, ...hours.map(h => h.temp)], maxT = maxOf(temps), minT = minOf(temps);
    if (maxT !== null) {
      if (maxT >= 40) add("Severe", "Extreme heat", "Up to " + maxT.toFixed(0) + "°C");
      else if (maxT >= 35) add("Moderate", "Heat", "Up to " + maxT.toFixed(0) + "°C");
    }
    if (minT !== null) {
      if (minT <= -20) add("Severe", "Extreme cold", "Down to " + minT.toFixed(0) + "°C");
      else if (minT <= -10) add("Moderate", "Severe cold", "Down to " + minT.toFixed(0) + "°C");
    }
    const codes = new Set([c.weather_code, ...hours.map(h => h.code)]);
    if ([96, 99].some(k => codes.has(k))) add("Severe", "Severe thunderstorm (hail)", "Thunderstorm with hail forecast within 24h");
    else if (codes.has(95)) add("Moderate", "Thunderstorm", "Thunderstorm forecast within 24h");
    if ([75, 86, 67].some(k => codes.has(k))) add("Severe", "Heavy snow / freezing rain", "Hazardous winter conditions forecast within 24h");
    return out;
  }
  const alertKey = a => [a.src, a.id || "", a.title].join("|");

  /* ---- validation of untrusted input ---- */
  function validLocation(o) {
    if (!o || typeof o !== "object") return null;
    const lat = finite(o.lat), lon = finite(o.lon);
    if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat, lon, name: typeof o.name === "string" ? o.name.slice(0, 100) : "" };
  }
  function usgsUrl(u) {
    try { const url = new URL(u); return url.origin === USGS_ORIGIN ? url.href : null; } catch { return null; }
  }
  const isRainviewerHost = h => h === RAINVIEWER_HOST;

  /* Snapshot sent from the main window to the widgets: coerce to a known shape. */
  function sanitizeSnapshot(s) {
    if (!s || typeof s !== "object" || Array.isArray(s)) return null;
    const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
    const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    return {
      name: str(s.name, 100), desc: str(s.desc, 40),
      temp: finite(s.temp), feels: finite(s.feels), gust: finite(s.gust), precip: finite(s.precip), hum: finite(s.hum),
      spark: list(s.spark, MAX_SPARK).map(p => ({ t: finite(p && p.t), p: finite(p && p.p) ?? 0 })),
      alerts: list(s.alerts, MAX_ALERTS).map(a => ({ sev: SEVERITIES.includes(a && a.sev) ? a.sev : "", title: str(a && a.title, 80) })),
      quakes: list(s.quakes, MAX_QUAKES).filter(q => q && finite(q.mag) !== null && finite(q.time) !== null).map(q => ({ mag: q.mag, time: q.time, dist: finite(q.dist) })),
      wxAt: finite(s.wxAt), eqAt: finite(s.eqAt)
    };
  }
  function sanitizeSettings(saved, defaults) {
    const s = saved && typeof saved === "object" ? saved : {};
    const widgets = {}, positions = {};
    for (const key of Object.keys(defaults.widgets)) {
      widgets[key] = typeof (s.widgets && s.widgets[key]) === "boolean" ? s.widgets[key] : defaults.widgets[key];
      const p = s.positions && s.positions[key];
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) positions[key] = { x: Math.round(p.x), y: Math.round(p.y) };
    }
    const bool = (k) => (typeof s[k] === "boolean" ? s[k] : defaults[k]);
    return { widgets, positions, onTop: bool("onTop"), notifications: bool("notifications"), closeToTray: bool("closeToTray") };
  }

  /* Exec line for a freedesktop .desktop file. Quotes per the Desktop Entry spec, then escapes backslashes for the string value. */
  function desktopExec(...args) {
    if (args.some(a => typeof a !== "string" || /[\u0000-\u001f]/.test(a))) throw new Error("path contains control characters");
    const q = a => '"' + a.replace(/[\\"`$]/g, "\\$&").replace(/%/g, "%%") + '"';
    return "Exec=" + args.map(q).join(" ").replace(/\\/g, "\\\\");
  }

  return { finite, fmt, km, ago, compass, nextHours, derivedWarnings, alertKey, validLocation, usgsUrl, isRainviewerHost, sanitizeSnapshot, sanitizeSettings, desktopExec, SEVERITIES };
});

"use strict";
const { fmt, ago } = WxLib;
const SIZES = ["medium", "small", "quake"];
const WX_STALE_MS = 30 * 60 * 1000, EQ_STALE_MS = 10 * 60 * 1000, RERENDER_MS = 60 * 1000;
const RANK = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3 };
const requested = new URLSearchParams(location.search).get("size");
const size = SIZES.includes(requested) ? requested : "medium";
document.body.classList.add(size);

const root = document.getElementById("root");
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const magCls = m => (m >= 4.5 ? "y" : "g");
const isStale = (at, limit) => at === null || Date.now() - at > limit;

function meter(label, value, max, text) {
  const row = el("div", "m"), bar = el("div", "bar"), fill = el("i");
  const pct = value === null ? 0 : Math.max(0, Math.min(100, value / max * 100));
  fill.style.width = pct + "%"; fill.style.backgroundSize = (10000 / Math.max(pct, 1)) + "% 100%";
  bar.append(fill); row.append(el("span", "dim", label), bar, el("span", "v", text));
  return row;
}
function sparkline(points) {
  const ns = "http://www.w3.org/2000/svg", W = 280, H = 40, svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("width", "100%"); svg.setAttribute("height", H);
  const temps = points.filter(p => p.t !== null);
  if (temps.length < 2) return svg;
  const t = temps.map(p => p.t), lo = Math.min(...t), hi = Math.max(...t, lo + 3), pMax = Math.max(3, ...points.map(p => p.p));
  const x = i => W * i / (points.length - 1);
  points.forEach((p, i) => {
    if (p.p <= 0) return;
    const r = document.createElementNS(ns, "rect"), h = (H - 4) * 0.7 * p.p / pMax;
    r.setAttribute("x", x(i) - 2); r.setAttribute("y", H - h); r.setAttribute("width", 4); r.setAttribute("height", h); r.setAttribute("fill", "rgba(34,211,238,.5)"); svg.append(r);
  });
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", points.map((p, i) => (p.t === null ? null : x(i).toFixed(1) + "," + (4 + (H - 8) * (1 - (p.t - lo) / (hi - lo))).toFixed(1))).filter(Boolean).join(" "));
  line.setAttribute("fill", "none"); line.setAttribute("stroke", "#f87171"); line.setAttribute("stroke-width", "1.6"); svg.append(line);
  return svg;
}
function alertRow(alerts) {
  if (!alerts.length) return el("div", "al g", "● no active warnings");
  const a = [...alerts].sort((x, y) => (RANK[x.sev] ?? 4) - (RANK[y.sev] ?? 4))[0];
  return el("div", "al " + a.sev, "⚠ " + (a.sev || "?").toUpperCase() + " " + a.title + (alerts.length > 1 ? " +" + (alerts.length - 1) : ""));
}
function quakeRow(q) {
  const d = el("div", "q");
  d.append(el("span", magCls(q.mag), "M" + q.mag.toFixed(1)), " " + ago(q.time) + " · " + fmt(q.dist, 0, " km"));
  return d;
}

function render(s) {
  const wxStale = isStale(s.wxAt, WX_STALE_MS), eqStale = isStale(s.eqAt, EQ_STALE_MS), nodes = [];
  if (size === "quake") {
    const h = el("h4"); h.append(el("span", "", "SEISMIC"), eqStale ? el("i", "stale", "stale") : el("i", "", "near · 500 km")); nodes.push(h);
    if (!s.quakes.length) nodes.push(el("div", "q g", "● no events"));
    s.quakes.forEach(q => nodes.push(quakeRow(q)));
  } else {
    if (size === "medium") {
      const h = el("h4"); h.append(el("span", "", "WXMON · " + s.name.toUpperCase()), wxStale ? el("i", "stale", "stale " + (s.wxAt ? ago(s.wxAt) : "")) : el("i", "", new Date(s.wxAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })));
      nodes.push(h);
    }
    const row = el("div", "row");
    row.append(el("span", "t", fmt(s.temp, 0, "°C")), el("span", "dim", s.desc + (size === "medium" ? " · feels " + fmt(s.feels, 0, "°") : "")));
    if (size === "small" && wxStale) row.append(el("span", "stale", "stale"));
    nodes.push(row);
    if (size === "medium") nodes.push(meter("GUST", s.gust, 120, fmt(s.gust, 0, " km/h")), meter("RAIN", s.precip, 10, fmt(s.precip, 1, " mm")), meter("HUMID", s.hum, 100, fmt(s.hum, 0, "%")), sparkline(s.spark));
    nodes.push(alertRow(s.alerts));
    if (size === "medium" && s.quakes[0]) nodes.push(quakeRow(s.quakes[0]));
    if (size === "small") nodes.push(el("div", "q dim", "gust " + fmt(s.gust, 0, " km/h") + " · rain " + fmt(s.precip, 1, " mm")));
  }
  root.className = ""; root.replaceChildren(...nodes);
}

let lastSnapshot = null;
function safeRender() {
  if (!lastSnapshot) return;
  try { render(lastSnapshot); } catch (e) { root.className = "dim"; root.textContent = "widget error: " + e.message; }
}
window.wxmonWidget.onSnapshot(snap => { lastSnapshot = snap; safeRender(); });
setInterval(safeRender, RERENDER_MS); // keeps ages and the stale marker current between snapshots

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../lib");

test("fmt returns a dash for null, NaN and non-numbers", () => {
  assert.equal(L.fmt(null, 1), "–");
  assert.equal(L.fmt(NaN), "–");
  assert.equal(L.fmt("4"), "–");
  assert.equal(L.fmt(4.26, 1, "°"), "4.3°");
});

test("km gives London to Paris within 2 km of 344", () => {
  const d = L.km(51.5072, -0.1276, 48.8566, 2.3522);
  assert.ok(Math.abs(d - 344) < 2, String(d));
});

test("compass handles null and wraps 360 to N", () => {
  assert.equal(L.compass(null), "");
  assert.equal(L.compass(360), "N");
  assert.equal(L.compass(245), "WSW");
});

test("nextHours labels hours in the location zone across a DST change", () => {
  const start = Date.UTC(2026, 2, 8, 5); // 00:00 EST in New York, clocks jump at 02:00
  const time = [0, 1, 2, 3].map(i => (start + i * 3600000) / 1000);
  const wx = { timezone: "America/New_York", hourly: { time, temperature_2m: [1, 2, 3, 4] } };
  const hrs = L.nextHours(wx, 4, start);
  assert.deepEqual(hrs.map(h => h.label), ["03-08 00:00", "03-08 01:00", "03-08 03:00", "03-08 04:00"]);
  assert.deepEqual(hrs.map(h => h.temp), [1, 2, 3, 4]);
  assert.equal(hrs[0].hour, 0);
});

test("nextHours returns an empty list when all data is in the past", () => {
  const wx = { timezone: "UTC", hourly: { time: [1000, 2000] } };
  assert.deepEqual(L.nextHours(wx, 5, Date.now()), []);
});

test("nextHours turns missing or null fields into null", () => {
  const now = Date.now(), wx = { timezone: "UTC", hourly: { time: [now / 1000], temperature_2m: [null] } };
  const [h] = L.nextHours(wx, 1, now);
  assert.equal(h.temp, null);
  assert.equal(h.gust, null);
});

test("derivedWarnings flags severe gusts and ignores missing data", () => {
  const hours = [{ gust: 95, precip: 0, temp: 10, code: 1 }];
  const w = L.derivedWarnings({ wind_gusts_10m: 40 }, hours);
  assert.equal(w[0].sev, "Severe");
  assert.equal(w[0].title, "Damaging wind gusts");
  assert.deepEqual(L.derivedWarnings({}, [{ gust: null, precip: null, temp: null, code: null }]), []);
});

test("derivedWarnings is not disabled by a null value among real ones", () => {
  const hours = [{ gust: null, precip: 25, temp: 5, code: 3 }, { gust: 130, precip: 0, temp: 5, code: 3 }];
  const titles = L.derivedWarnings({}, hours).map(w => w.title);
  assert.ok(titles.includes("Hurricane-force gusts"));
  assert.ok(titles.includes("Flash-flood risk rainfall"));
});

test("derivedWarnings raises thunderstorm and hail warnings", () => {
  assert.equal(L.derivedWarnings({}, [{ code: 95 }])[0].title, "Thunderstorm");
  assert.equal(L.derivedWarnings({}, [{ code: 99 }])[0].sev, "Severe");
});

test("alertKey ignores live numbers in the detail text", () => {
  const a = { src: "derived", title: "Strong wind", detail: "Gusts up to 70 km/h" };
  const b = { src: "derived", title: "Strong wind", detail: "Gusts up to 71 km/h" };
  assert.equal(L.alertKey(a), L.alertKey(b));
});

test("validLocation rejects out-of-range and non-numeric coordinates", () => {
  assert.equal(L.validLocation({ lat: 91, lon: 0 }), null);
  assert.equal(L.validLocation({ lat: 10, lon: "5" }), null);
  assert.equal(L.validLocation(null), null);
  assert.deepEqual(L.validLocation({ lat: 10, lon: 5, name: "x" }), { lat: 10, lon: 5, name: "x" });
});

test("usgsUrl accepts only https USGS links", () => {
  assert.ok(L.usgsUrl("https://earthquake.usgs.gov/earthquakes/eventpage/x"));
  assert.equal(L.usgsUrl("javascript:alert(1)"), null);
  assert.equal(L.usgsUrl("https://evil.example/x"), null);
  assert.equal(L.usgsUrl(null), null);
});

test("isRainviewerHost accepts only the tile cache origin", () => {
  assert.ok(L.isRainviewerHost("https://tilecache.rainviewer.com"));
  assert.equal(L.isRainviewerHost("https://evil.example"), false);
  assert.equal(L.isRainviewerHost(undefined), false);
});

test("sanitizeSnapshot rejects non-objects and coerces bad fields", () => {
  assert.equal(L.sanitizeSnapshot(null), null);
  assert.equal(L.sanitizeSnapshot([1]), null);
  const s = L.sanitizeSnapshot({ temp: "hot", desc: 5, alerts: [{ sev: "Bogus", title: "x".repeat(500) }], quakes: [{ mag: 3 }, { mag: 4, time: 1, dist: 2 }], spark: "no" });
  assert.equal(s.temp, null);
  assert.equal(s.desc, "");
  assert.equal(s.alerts[0].sev, "");
  assert.equal(s.alerts[0].title.length, 80);
  assert.equal(s.quakes.length, 1);
  assert.deepEqual(s.spark, []);
});

test("sanitizeSnapshot caps list sizes", () => {
  const s = L.sanitizeSnapshot({ alerts: Array(50).fill({ sev: "Severe", title: "a" }), spark: Array(500).fill({ t: 1, p: 0 }) });
  assert.equal(s.alerts.length, 10);
  assert.equal(s.spark.length, 48);
});

test("sanitizeSettings keeps good values and drops bad positions", () => {
  const defaults = { widgets: { medium: true, small: false }, onTop: true, notifications: true, closeToTray: true };
  const s = L.sanitizeSettings({ widgets: { small: true, medium: "yes" }, positions: { medium: { x: "a", y: 1 }, small: { x: 10.4, y: 20 } }, onTop: false, evil: 1 }, defaults);
  assert.deepEqual(s.widgets, { medium: true, small: true });
  assert.deepEqual(s.positions, { small: { x: 10, y: 20 } });
  assert.equal(s.onTop, false);
  assert.equal(s.notifications, true);
  assert.equal("evil" in s, false);
});

test("desktopExec quotes special characters and rejects control characters", () => {
  assert.equal(L.desktopExec("/opt/a b/electron", "/home/u/app"), 'Exec="/opt/a b/electron" "/home/u/app"');
  assert.equal(L.desktopExec("/x/$y", "/p%f"), 'Exec="/x/\\\\$y" "/p%%f"');
  assert.throws(() => L.desktopExec("/ok", "/bad\nExec=evil"));
});

test("nextHours skips null and non-numeric time entries instead of throwing", () => {
  const now = Date.UTC(2026, 5, 1, 12);
  const t = now / 1000;
  const wx = { timezone: "UTC", hourly: { time: [t, null, "x", t + 7200], temperature_2m: [1, 2, 3, 4] } };
  const hrs = L.nextHours(wx, 10, now);
  assert.deepEqual(hrs.map(h => h.temp), [1, 4]);
});

test("nextHours falls back to UTC for an invalid time zone", () => {
  const now = Date.UTC(2026, 5, 1, 12);
  const hrs = L.nextHours({ timezone: "Not/AZone", hourly: { time: [now / 1000] } }, 1, now);
  assert.equal(hrs[0].label, "06-01 12:00");
});

test("nextHours keeps both hours of a DST fall-back", () => {
  const start = Date.UTC(2026, 10, 1, 4); // US Eastern fall-back night
  const time = [0, 1, 2, 3].map(i => start / 1000 + i * 3600);
  const hrs = L.nextHours({ timezone: "America/New_York", hourly: { time } }, 4, start);
  assert.equal(hrs.length, 4);
  assert.equal(new Set(hrs.map(h => h.ts)).size, 4);
});

test("compass wraps negative and over-range degrees and ignores bad input", () => {
  assert.equal(L.compass(-90), L.compass(270));
  assert.equal(L.compass(360), "N");
  assert.equal(L.compass(NaN), "");
});

test("ago returns a dash for non-finite input and formats boundaries", () => {
  const now = 10_000_000_000;
  assert.equal(L.ago(NaN, now), "–");
  assert.equal(L.ago(now - 59 * 60000, now), "59m");
  assert.equal(L.ago(now - 120 * 60000, now), "2.0h");
  assert.equal(L.ago(now - 2 * 86400000, now), "2d");
});

test("km is finite for antipodal points and zero for the same point", () => {
  assert.ok(Number.isFinite(L.km(0, 0, 0, 180)));
  assert.ok(Number.isFinite(L.km(51.5, -0.1, -51.5, 179.9)));
  assert.equal(L.km(10, 10, 10, 10), 0);
});

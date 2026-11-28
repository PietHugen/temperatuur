"use strict";
// IJsweer Doorn — front-end shared by the server version (/api/data) and the GitHub Pages version (data/*.json).
const SRC_LABEL = { wow: "WOW-NL", sensorcommunity: "Sensor.Community", knmi: "KNMI" };
// Source weights: official KNMI > WOW stations > cheap Sensor.Community sensors
const SRC_WEIGHT = { knmi: 1.5, wow: 1, sensorcommunity: 0.5 };
const STALE_S = 45 * 60;          // latest reading counts as "now" if newer than this
// Quality control: spatial buddy check after CrowdQC+ (Fenner et al. 2021, level m5) and MET Norway's
// TITAN (Nipen et al. 2020). Each reading is compared with nearby stations at the same time step; warm
// deviations are judged stricter than cold ones, because almost every error in citizen thermometers
// (sun, walls, self-heating) reads too warm, while a cold spot on a clear night is usually real.
const BUDDY_KM = 3;               // buddies: stations within this distance ...
const BUDDY_MIN = 5;              // ... at least this many, else the nearest BUDDY_MIN within BUDDY_MAX_KM
const BUDDY_MAX_KM = 8;           // fewer buddies than that: station is isolated, not tested, keeps counting
const Z_WARM = 2, Z_COLD = 3;     // robust z-score limits (reading - buddy median) / spread
const SPREAD_MIN = 1.0;           // spread never below this (°C): reject at +2 / -3 °C when buddies agree
// Whole station out only if it fails most of the time (indoor, broken, heat source). CrowdQC uses 20 % per
// month; over our 24 h window sun alone fails a third of the day, and those readings are dropped anyway.
// No correlation test (CrowdQC m4): over a flat winter day it rejected good stations; indoor sensors
// fail the warm check here anyway.
const BAD_FRAC = 0.5;
const MIN_TESTED = 6;             // ... judged only once this many readings were tested
const IDW_MIN_KM = 1.5;           // inside this distance all stations weigh the same
const REFRESH_MS = 2 * 60 * 1000;
const DUP_KM = 0.5;               // official stations of different sources closer than this are the same station
const BROWSER = typeof document !== "undefined";
const STATIC = BROWSER && document.body.dataset.mode === "static";

let D = null, Q = null, chart = null, map = null, layer = null, avgCircle = null;
const picked = new Set();
const PICK_COLORS = ["#ffb35c", "#c792ea", "#4cd187", "#ff6b8b", "#f7e463", "#5ce1e6", "#ff9f40", "#a3be8c"];

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v, d = 1) => (v == null || isNaN(v) ? "–" : v.toFixed(d).replace(".", ",").replace(/^-0,0$/, "0,0"));
const sfmt = (v) => (v > 0 ? "+" : "") + fmt(v);
const tfmt = (ts) => new Date(ts * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
const enabledSources = () => new Set([...document.querySelectorAll("#srcs input:checked")].map((i) => i.value));
const avgRadius = () => +$("#avgr").value;
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Stull (2011) wet-bulb approximation, T in °C, RH in %
function wetBulb(T, RH) {
  if (T == null || RH == null) return null;
  return T * Math.atan(0.151977 * Math.sqrt(RH + 8.313659)) + Math.atan(T + RH) - Math.atan(RH - 1.676331)
    + 0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH) - 4.686035;
}

function tempColor(t) {
  const stops = [[-6, [40, 70, 200]], [-2, [63, 140, 245]], [0, [127, 211, 255]], [2, [220, 235, 240]], [5, [255, 200, 90]], [10, [255, 110, 70]]];
  if (t <= stops[0][0]) return `rgb(${stops[0][1]})`;
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
    const [t0, c0] = stops[i - 1], [t1, c1] = stops[i], f = (t - t0) / (t1 - t0);
    return `rgb(${c0.map((c, j) => Math.round(c + f * (c1[j] - c)))})`;
  }
  return `rgb(${stops[stops.length - 1][1]})`;
}

// ---------------------------------------------------------------- duplicates, nearest KNMI
function distKm(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// WOW-NL also carries the official KNMI stations, so with a KNMI key De Bilt arrives twice.
// Returns {duplicateKey: keptKey}; the copy from the source with the higher weight (KNMI) is kept.
function markDuplicates(stations) {
  const off = stations.filter((s) => s.official), dups = {};
  for (const a of off) for (const b of off) {
    if (a.source === b.source || distKm(a, b) > DUP_KM) continue;
    const wa = SRC_WEIGHT[a.source] ?? 1, wb = SRC_WEIGHT[b.source] ?? 1;
    if (wa < wb || (wa === wb && a.key > b.key)) dups[a.key] = b.key;
  }
  return dups;
}

// Closest official (KNMI) station, preferring one with a fresh reading.
function nearestOfficial(stations, dups, now) {
  const off = stations.filter((s) => s.official && !dups[s.key] && s.latest && s.latest.temp != null)
    .sort((a, b) => a.dist_km - b.dist_km);
  return off.find((s) => now - s.latest.ts < STALE_S) || off[0] || null;
}

// ---------------------------------------------------------------- quality control
const mad = (a, m) => median(a.map((v) => Math.abs(v - m))) * 1.4826;

// Returns {flags: {key: {bad, bias}}, drop: Set("key|bucket")}: bad = why the whole station is out,
// bias = its typical deviation from its buddies, drop = single readings that failed the buddy check.
function qualityControl(stations, series, dups, now) {
  const use = stations.filter((s) => !dups[s.key]);
  const val = new Map(use.map((s) => [s.key, new Map((series[s.key] || []).map((r) => [r[0], r[1]]))]));
  const flags = {}, drop = new Set();
  for (const s of stations) {
    const f = (flags[s.key] = { bias: null, bad: null });
    if (dups[s.key]) continue;
    const nbrs = use.filter((o) => o !== s).map((o) => [distKm(s, o), o.key])
      .filter(([d]) => d <= BUDDY_MAX_KM).sort((a, b) => a[0] - b[0]);
    const rows = series[s.key] || [], devs = [];
    let failed = 0;
    for (const [b, t] of rows) {
      const near = [], all = [];
      for (const [d, k] of nbrs) {
        const v = val.get(k).get(b);
        if (v == null) continue;
        all.push(v); if (d <= BUDDY_KM) near.push(v);
      }
      const buddies = near.length >= BUDDY_MIN ? near : all.slice(0, BUDDY_MIN);
      if (buddies.length < BUDDY_MIN) continue;             // isolated at this time step
      const m = median(buddies), z = (t - m) / Math.max(SPREAD_MIN, mad(buddies, m));
      devs.push(t - m);
      if (z > Z_WARM || z < -Z_COLD) { failed++; drop.add(`${s.key}|${b}`); }
    }
    f.bias = devs.length >= 6 ? median(devs) : null;
    const recent = rows.filter((r) => r[0] >= now - 6 * 3600).map((r) => r[1]);
    if (recent.length >= 24 && Math.max(...recent) - Math.min(...recent) < 0.05) f.bad = "vastgelopen";
    else if (devs.length >= MIN_TESTED && failed / devs.length > BAD_FRAC)
      f.bad = `vaak afwijkend (${Math.round((100 * failed) / devs.length)}%)`;
  }
  return { flags, drop };
}

function weightOf(s) {
  const d = s.dist_km;
  return (SRC_WEIGHT[s.source] ?? 1) * ($("#idw").checked ? 1 / Math.max(d, IDW_MIN_KM) ** 2 : 1);
}

// why a station does / does not count; null = it counts
function exclusion(s, src) {
  if (D.dups[s.key]) return "dubbel (KNMI)";
  if (Q.flags[s.key].bad) return Q.flags[s.key].bad;
  if (!src.has(s.source)) return "bron uit";
  if (s.dist_km > avgRadius()) return "buiten straal";
  return null;
}

function weightedStats(items) { // items: {t, rh, w}
  if (!items.length) return null;
  const W = items.reduce((a, x) => a + x.w, 0);
  const rh = items.filter((x) => x.rh != null);
  const Wr = rh.reduce((a, x) => a + x.w, 0);
  return {
    mean: items.reduce((a, x) => a + x.t * x.w, 0) / W, n: items.length,
    min: Math.min(...items.map((x) => x.t)), max: Math.max(...items.map((x) => x.t)),
    rh: Wr ? rh.reduce((a, x) => a + x.rh * x.w, 0) / Wr : null,
  };
}

function computeAverage() {
  const src = enabledSources(), per = new Map();
  for (const s of D.stations) {
    if (exclusion(s, src)) continue;
    const w = weightOf(s);
    for (const [b, t, rh] of D.series[s.key] || []) {
      if (Q.drop.has(`${s.key}|${b}`)) continue;          // failed the buddy check at this time step
      if (!per.has(b)) per.set(b, []);
      per.get(b).push({ t, rh, w });
    }
  }
  return [...per.keys()].sort((a, b) => a - b).map((b) => ({ b, ...weightedStats(per.get(b)) }));
}

function currentState() {
  const src = enabledSources(), items = [], status = {};
  const W = {};
  for (const s of D.stations) {
    let why = D.now - s.latest.ts >= STALE_S ? "verouderd" : exclusion(s, src);
    if (!why && Q.drop.has(`${s.key}|${s.latest.ts - (s.latest.ts % 600)}`)) why = "uitschieter";
    status[s.key] = why;
    if (!why) { W[s.key] = weightOf(s); items.push({ t: s.latest.temp, rh: s.latest.rh, w: W[s.key] }); }
  }
  const tot = Object.values(W).reduce((a, b) => a + b, 0);
  for (const k in W) W[k] /= tot;
  return { r: weightedStats(items), status, share: W };
}

// ---------------------------------------------------------------- rendering
// statuses that just mean "not counted", as opposed to rejected by quality control
const NEUTRAL = ["bron uit", "buiten straal", "verouderd", "dubbel (KNMI)"];

function renderKpis(avg, cur) {
  const { r } = cur, now = $("#k-now");
  now.textContent = r ? `${fmt(r.mean)}°` : "–";
  now.classList.toggle("frost", !!r && r.mean <= 0);
  const excluded = D.stations.filter((s) => s.dist_km <= avgRadius() && cur.status[s.key] && !NEUTRAL.includes(cur.status[s.key])).length;
  $("#k-n").textContent = r ? `${r.n} stations binnen ${avgRadius()} km${excluded ? ` · ${excluded} afgekeurd` : ""}` : "geen actuele data";
  const k = nearestOfficial(D.stations, D.dups, D.now), kv = $("#k-knmi");
  kv.textContent = k ? `${fmt(k.latest.temp)}°` : "–";
  kv.classList.toggle("frost", !!k && k.latest.temp <= 0);
  $("#k-knmi-note").textContent = k
    ? `${k.name.replace(/^KNMI /i, "")} · ${fmt(k.dist_km)} km · ${tfmt(k.latest.ts)}${D.now - k.latest.ts >= STALE_S ? " (verouderd)" : ""}`
    : "geen KNMI-station";
  const wb = r ? wetBulb(r.mean, r.rh) : null;
  $("#k-wb").textContent = wb != null ? `${fmt(wb)}°` : "–";
  const wbDiff = wb != null ? r.mean - wb : null;
  $("#k-wb-note").textContent = wb != null ? `${fmt(wbDiff)}° onder lucht · RV ${Math.round(r.rh)}%` : "met verdamping";
  $("#info-wb-live").textContent = wb != null
    ? `Nu: lucht ${fmt(r.mean)}° bij ${Math.round(r.rh)}% luchtvochtigheid, dus een nat oppervlak koelt af tot ongeveer ${fmt(wb)}°.${wb <= 0 && r.mean > 0 ? " Water kan dus bevriezen, al is de lucht boven nul." : ""}`
    : "Op dit moment is er geen luchtvochtigheid beschikbaar, dus geen natte bol.";
  $("#k-range").textContent = r ? `spreiding ${fmt(r.min)} … ${fmt(r.max)}°` : "";
  const last = avg[avg.length - 1], prev = last && avg.filter((a) => a.b <= last.b - 3600).pop();
  if (last && prev) {
    const d = last.mean - prev.mean;
    $("#k-trend").textContent = `${d > 0.05 ? "↑" : d < -0.05 ? "↓" : "→"} ${sfmt(d)}°`;
  } else $("#k-trend").textContent = "–";
  const end = new Date(); if (end.getHours() >= 10) end.setDate(end.getDate() + 1); end.setHours(10, 0, 0, 0);
  const fc = D.forecast.filter((f) => f.ts >= D.now - 1800 && f.ts <= end / 1000);
  if (fc.length) {
    const m = fc.reduce((a, b) => (b.temp < a.temp ? b : a));
    $("#k-fc").textContent = `min ${fmt(m.temp)}°`;
    $("#k-fcnote").textContent = `rond ${tfmt(m.ts)} · dauwpunt ${fmt(m.dewpoint)}° · wind ${fmt(m.wind)} m/s · bew. ${m.cloud == null ? "–" : Math.round(m.cloud)}%`;
  } else { $("#k-fc").textContent = "–"; $("#k-fcnote").textContent = "geen verwachting"; }
}

function renderChart(avg) {
  const pts = (f) => avg.map((a) => ({ x: a.b * 1000, y: f(a) }));
  const ds = [
    { label: "min", data: pts((a) => a.min), borderWidth: 0, pointRadius: 0, fill: false, order: 9 },
    { label: "spreiding", data: pts((a) => a.max), borderWidth: 0, pointRadius: 0, fill: "-1", backgroundColor: "rgba(127,211,255,.15)", order: 9 },
    { label: "Gemiddelde", data: pts((a) => a.mean), borderColor: "#7fd3ff", backgroundColor: "#7fd3ff", borderWidth: 3, pointRadius: 0, tension: 0.25, spanGaps: 1800 * 1000, order: 1 },
  ];
  const wbPts = avg.map((a) => ({ x: a.b * 1000, y: wetBulb(a.mean, a.rh) }));
  if (wbPts.some((p) => p.y != null)) ds.push({ label: "Natte bol", data: wbPts, borderColor: "#5c8cff", borderWidth: 1.5, borderDash: [2, 3], pointRadius: 0, tension: 0.25, hidden: true, order: 2 });
  if ($("#showfc").checked && D.forecast.length)
    ds.push({ label: "Verwachting (Harmonie)", data: D.forecast.map((f) => ({ x: f.ts * 1000, y: f.temp })), borderColor: "#9aa9b5", borderDash: [6, 5], borderWidth: 2, pointRadius: 0, tension: 0.3, order: 3 });
  let ci = 0;
  for (const key of picked) {
    const s = D.stations.find((x) => x.key === key); if (!s) continue;
    const c = PICK_COLORS[ci++ % PICK_COLORS.length]; s._color = c;
    ds.push({ label: s.name, data: (D.series[key] || []).map(([b, t]) => ({ x: b * 1000, y: t })), borderColor: c, borderWidth: 1.5, pointRadius: 0, tension: 0.2, spanGaps: 1800 * 1000, order: 4 });
  }
  const refLines = { id: "ref", afterDraw(c) {
    const y = c.scales.y, x = c.scales.x, ctx = c.ctx;
    for (const [v, col, lbl] of [[0, "rgba(255,255,255,.55)", "0°"], [-2, "rgba(127,211,255,.45)", "−2°"]]) {
      if (v < y.min || v > y.max) continue;
      const py = y.getPixelForValue(v);
      ctx.save(); ctx.strokeStyle = col; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(x.left, py); ctx.lineTo(x.right, py); ctx.stroke();
      ctx.fillStyle = col; ctx.font = "11px system-ui"; ctx.fillText(lbl, x.left + 4, py - 3); ctx.restore();
    }
    const nx = x.getPixelForValue(D.now * 1000);
    if (nx > x.left && nx < x.right) { ctx.save(); ctx.strokeStyle = "rgba(255,179,92,.6)"; ctx.beginPath(); ctx.moveTo(nx, y.top); ctx.lineTo(nx, y.bottom); ctx.stroke(); ctx.restore(); }
  } };
  const cfg = {
    type: "line", data: { datasets: ds }, plugins: [refLines],
    options: {
      maintainAspectRatio: false, animation: false, parsing: false, normalized: true,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      scales: {
        x: { type: "time", time: { tooltipFormat: "EEE HH:mm", displayFormats: { hour: "HH:mm", day: "EEE d" } }, grid: { color: "#1f3242" }, ticks: { color: "#8aa2b4" } },
        y: { suggestedMin: -3, suggestedMax: 3, grid: { color: "#1f3242" }, ticks: { color: "#8aa2b4", callback: (v) => `${v}°` } },
      },
      plugins: {
        legend: { labels: { color: "#e6eef4", filter: (i) => !["min", "spreiding"].includes(i.text), boxWidth: 14 } },
        tooltip: { filter: (i) => i.dataset.label !== "min", callbacks: { label: (c) => c.dataset.label === "spreiding" ? `max ${fmt(c.parsed.y)}°` : `${c.dataset.label}: ${fmt(c.parsed.y)}°` } },
      },
    },
  };
  if (chart) { chart.data = cfg.data; chart.update(); } else chart = new Chart($("#chart"), cfg);
}

function initMap() {
  map = L.map("map").setView([D.center.lat, D.center.lon], 11);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
  const circle = L.circle([D.center.lat, D.center.lon], { radius: D.radius_km * 1000, color: "#3fa9f5", weight: 1, fillOpacity: 0.03 }).addTo(map);
  avgCircle = L.circle([D.center.lat, D.center.lon], { radius: avgRadius() * 1000, color: "#7fd3ff", weight: 1.5, dashArray: "5 5", fill: false }).addTo(map);
  L.circleMarker([D.center.lat, D.center.lon], { radius: 6, color: "#fff", weight: 2, fillColor: "#3fa9f5", fillOpacity: 1 }).addTo(map).bindTooltip(D.center.name);
  map.fitBounds(circle.getBounds(), { padding: [4, 4] });
  layer = L.layerGroup().addTo(map);
}

function togglePick(key) { picked.has(key) ? picked.delete(key) : picked.add(key); render(); }
if (BROWSER) window.togglePick = togglePick;

function renderMapAndTable(cur) {
  avgCircle.setRadius(avgRadius() * 1000);
  layer.clearLayers();
  const rows = [];
  for (const s of [...D.stations].sort((a, b) => a.dist_km - b.dist_km)) {
    const why = cur.status[s.key], used = !why, stale = why === "verouderd";
    const bad = why && !NEUTRAL.includes(why);
    const share = cur.share[s.key];
    const m = L.circleMarker([s.lat, s.lon], {
      radius: s.source === "knmi" ? 9 : s.source === "wow" ? 7 : 5, weight: s.official ? 3 : bad ? 2 : 1,
      color: bad ? "#ffb35c" : "#0e1a24", fillColor: stale || bad ? "#666" : tempColor(s.latest.temp),
      fillOpacity: used ? 0.95 : 0.35, dashArray: s.source === "sensorcommunity" ? "2 2" : null,
    }).addTo(layer);
    if (used) m.bindTooltip(fmt(s.latest.temp), { permanent: true, direction: "right", className: "tlabel", offset: [6, 0] });
    const name = esc(s.name), key = esc(s.key);
    const st = used ? `telt mee (${fmt(share * 100, 0)}%)` : esc(why);
    m.bindPopup(`<b>${name}</b><br>${SRC_LABEL[s.source]}${s.official ? " (officieel)" : ""} · ${fmt(s.dist_km)} km van de baan<br>
      ${fmt(s.latest.temp)} °C${s.latest.rh != null ? ` · RV ${Math.round(s.latest.rh)}%` : ""} om ${tfmt(s.latest.ts)}<br>
      ${st}${Q.flags[s.key].bias != null ? ` · afwijking t.o.v. buren ${sfmt(Q.flags[s.key].bias)}°` : ""}<br>
      <button onclick="togglePick('${key}')">${picked.has(s.key) ? "Uit grafiek" : "In grafiek"}</button>`);
    const dot = picked.has(s.key) && s._color ? `<span class="dot" style="background:${s._color}"></span>` : "";
    rows.push(`<tr class="${used ? "" : "stale"} ${bad ? "out" : ""}"><td>${dot}${name}</td><td>${SRC_LABEL[s.source]}</td>
      <td>${fmt(s.dist_km)}</td><td>${fmt(s.latest.temp)}</td><td>${s.latest.rh != null ? Math.round(s.latest.rh) + "%" : "–"}</td>
      <td>${tfmt(s.latest.ts)}</td><td>${st}</td><td><button class="${picked.has(s.key) ? "on" : ""}" onclick="togglePick('${key}')">grafiek</button></td></tr>`);
  }
  $("#tbl tbody").innerHTML = rows.join("") || `<tr><td colspan="8">Nog geen stations — de eerste ophaalronde loopt mogelijk nog.</td></tr>`;
}

function renderStatus() {
  $("#status").innerHTML = D.status.map((s) => `<span class="${s.ok ? "ok" : "bad"}" title="${esc(s.message)}">${SRC_LABEL[s.source] || esc(s.source)}: ${esc(s.message || (s.ok ? "ok" : "fout"))} (${tfmt(s.at)})</span>`).join("");
  $("#updated").textContent = `Data van ${tfmt(D.updated || D.now)}`;
}

function render() {
  if (!D) return;
  const avg = computeAverage(), cur = currentState();
  renderChart(avg);
  renderKpis(avg, cur);
  renderMapAndTable(cur);
  renderStatus();
}

// ---------------------------------------------------------------- data loading
const dayOf = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
const getJSON = (p) => fetch(`data/${p}?v=${Math.floor(Date.now() / 60000)}`).then((r) => (r.ok ? r.json() : null));

async function loadStatic(hours) {
  const [meta, stations, forecast] = await Promise.all([getJSON("meta.json"), getJSON("stations.json"), getJSON("forecast.json")]);
  if (!meta) throw new Error("nog geen data — de eerste run van de workflow moet nog draaien");
  const now = Math.floor(Date.now() / 1000), since = now - hours * 3600;
  const obs = await Promise.all(meta.days.filter((d) => d >= dayOf(since)).map((d) => getJSON(`obs/${d}.json`)));
  const series = {};
  for (const o of obs) for (const [k, rows] of Object.entries(o || {}))
    for (const r of rows) if (r[0] >= since) (series[k] = series[k] || []).push(r);
  for (const k in series) series[k].sort((a, b) => a[0] - b[0]);
  const st = Object.entries(stations || {}).filter(([k]) => series[k]).map(([k, s]) => {
    const last = series[k][series[k].length - 1];
    return { ...s, key: k, latest: s.latest || { ts: last[0], temp: last[1], rh: last[2] } };
  });
  return { now, updated: meta.updated, center: meta.center, radius_km: meta.radius_km, stations: st, series,
           forecast: (forecast || []).filter((f) => f.ts >= since && f.ts <= now + 36 * 3600), status: meta.status || [] };
}

async function loadServer(hours) {
  const d = await (await fetch(`/api/data?hours=${hours}`)).json();
  return { ...d, now: Math.floor(Date.now() / 1000) };
}

async function load() {
  try {
    const hours = +$("#hours").value;
    D = await (STATIC ? loadStatic(hours) : loadServer(hours));
    D.dups = markDuplicates(D.stations);
    Q = qualityControl(D.stations, D.series, D.dups, D.now);
    $("#place").textContent = D.center.name; $("#radius").textContent = D.radius_km;
    if (!map) initMap();
    render();
  } catch (e) { $("#updated").textContent = "Laden mislukt: " + e.message; }
}

if (BROWSER) {
  $("#hours").addEventListener("change", load);
  for (const el of ["#showfc", "#avgr", "#idw"]) $(el).addEventListener("change", render);
  document.querySelectorAll("#srcs input").forEach((i) => i.addEventListener("change", render));
  load();
  setInterval(load, REFRESH_MS);
} else module.exports = { markDuplicates, nearestOfficial, distKm, qualityControl };

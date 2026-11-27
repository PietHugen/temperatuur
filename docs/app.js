"use strict";
const SRC_LABEL = { wow: "WOW-NL", sensorcommunity: "Sensor.Community", knmi: "KNMI" };
const OUTLIER_C = 2.5;          // drop readings further than this from the median
const STALE_S = 45 * 60;        // a station's latest reading counts as "now" if newer than this
const REFRESH_MS = 2 * 60 * 1000;

let D = null, chart = null, map = null, layer = null;
const picked = new Set();       // station keys shown individually in the chart
const PICK_COLORS = ["#ffb35c", "#c792ea", "#4cd187", "#ff6b8b", "#f7e463", "#5ce1e6", "#ff9f40", "#a3be8c"];

const $ = (s) => document.querySelector(s);
const fmt = (v, d = 1) => (v == null || isNaN(v) ? "–" : v.toFixed(d).replace(".", ",").replace(/^-0,0$/, "0,0"));
const tfmt = (ts) => new Date(ts * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
const enabledSources = () => new Set([...document.querySelectorAll("#srcs input:checked")].map((i) => i.value));

function median(a) { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// Robust mean: drop values > OUTLIER_C from the median when there are >= 3 values
function robust(vals) {
  if (!vals.length) return null;
  let keep = vals;
  if (vals.length >= 3) { const m = median(vals); keep = vals.filter((v) => Math.abs(v - m) <= OUTLIER_C); }
  const mean = keep.reduce((a, b) => a + b, 0) / keep.length;
  return { mean, median: median(vals), min: Math.min(...keep), max: Math.max(...keep), n: keep.length, dropped: vals.length - keep.length, med: median(vals) };
}

// Stull (2011) wet-bulb approximation, T in °C, RH in %
function wetBulb(T, RH) {
  if (T == null || RH == null) return null;
  return T * Math.atan(0.151977 * Math.sqrt(RH + 8.313659)) + Math.atan(T + RH) - Math.atan(RH - 1.676331)
    + 0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH) - 4.686035;
}

function tempColor(t) {
  const stops = [[-6, [40, 70, 200]], [-2, [63, 140, 245]], [0, [127, 211, 255]], [2, [220, 235, 240]], [5, [255, 200, 90]], [10, [255, 110, 70]]];
  if (t <= stops[0][0]) return `rgb(${stops[0][1]})`;
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1], [t1, c1] = stops[i], f = (t - t0) / (t1 - t0);
      return `rgb(${c0.map((c, j) => Math.round(c + f * (c1[j] - c)))})`;
    }
  }
  return `rgb(${stops[stops.length - 1][1]})`;
}

function computeAverage() {
  const src = enabledSources();
  const buckets = new Map();
  for (const s of D.stations) {
    if (!src.has(s.source)) continue;
    for (const [b, t, rh] of D.series[s.key] || []) {
      if (!buckets.has(b)) buckets.set(b, { t: [], rh: [] });
      const e = buckets.get(b); e.t.push(t); if (rh != null) e.rh.push(rh);
    }
  }
  return [...buckets.keys()].sort((a, b) => a - b).map((b) => {
    const e = buckets.get(b), r = robust(e.t);
    return { b, ...r, rh: e.rh.length ? median(e.rh) : null };
  });
}

function currentState() {
  const src = enabledSources();
  const cur = D.stations.filter((s) => src.has(s.source) && D.now - s.latest.ts < STALE_S);
  const r = robust(cur.map((s) => s.latest.temp));
  const rhs = cur.map((s) => s.latest.rh).filter((x) => x != null);
  return { r, rh: rhs.length ? median(rhs) : null, cur };
}

function renderKpis(avg) {
  const { r, rh, cur } = currentState();
  const now = $("#k-now");
  now.textContent = r ? `${fmt(r.mean)}°` : "–";
  now.classList.toggle("frost", r && r.mean <= 0);
  $("#k-n").textContent = r ? `${r.n} stations${r.dropped ? `, ${r.dropped} uitschieter(s) genegeerd` : ""}` : "geen actuele data";
  const wb = r ? wetBulb(r.mean, rh) : null;
  $("#k-wb").textContent = wb != null ? `${fmt(wb)}°` : "–";
  $("#k-range").textContent = r ? `spreiding ${fmt(r.min)} … ${fmt(r.max)}°` : "";
  // trend: compare average now with ~1h ago
  const last = avg.filter((a) => a.n >= 1).slice(-1)[0];
  const prev = last && avg.filter((a) => a.b <= last.b - 3600).slice(-1)[0];
  if (last && prev) {
    const d = last.mean - prev.mean;
    $("#k-trend").textContent = `${d > 0.05 ? "↑" : d < -0.05 ? "↓" : "→"} ${d > 0 ? "+" : ""}${fmt(d)}°`;
  } else $("#k-trend").textContent = "–";
  // forecast minimum until tomorrow 10:00 local
  const end = new Date(); if (end.getHours() >= 10) end.setDate(end.getDate() + 1); end.setHours(10, 0, 0, 0);
  const fc = D.forecast.filter((f) => f.ts >= D.now - 1800 && f.ts <= end / 1000);
  if (fc.length) {
    const m = fc.reduce((a, b) => (b.temp < a.temp ? b : a));
    $("#k-fc").textContent = `min ${fmt(m.temp)}°`;
    $("#k-fcnote").textContent = `rond ${tfmt(m.ts)} · dauwpunt ${fmt(m.dewpoint)}° · wind ${fmt(m.wind)} m/s · bew. ${m.cloud == null ? "–" : Math.round(m.cloud)}%`;
  } else { $("#k-fc").textContent = "–"; $("#k-fcnote").textContent = "geen verwachting"; }
  return { r, cur };
}

function renderChart(avg) {
  const ds = [];
  const pts = (f) => avg.map((a) => ({ x: a.b * 1000, y: f(a) }));
  ds.push({ label: "min", data: pts((a) => a.min), borderWidth: 0, pointRadius: 0, fill: false, order: 9 });
  ds.push({ label: "spreiding", data: pts((a) => a.max), borderWidth: 0, pointRadius: 0, fill: "-1", backgroundColor: "rgba(127,211,255,.15)", order: 9 });
  ds.push({ label: "Gemiddelde", data: pts((a) => a.mean), borderColor: "#7fd3ff", backgroundColor: "#7fd3ff", borderWidth: 3, pointRadius: 0, tension: 0.25, spanGaps: 1800 * 1000, order: 1 });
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
  const zeroLine = { id: "zero", afterDraw(c) {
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
    type: "line", data: { datasets: ds }, plugins: [zeroLine],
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
  map = L.map("map", { zoomControl: true }).setView([D.center.lat, D.center.lon], 11);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
  const circle = L.circle([D.center.lat, D.center.lon], { radius: D.radius_km * 1000, color: "#3fa9f5", weight: 1, fillOpacity: 0.04 }).addTo(map);
  map.fitBounds(circle.getBounds(), { padding: [4, 4] });
  L.circleMarker([D.center.lat, D.center.lon], { radius: 5, color: "#fff", weight: 2, fillColor: "#3fa9f5", fillOpacity: 1 }).addTo(map).bindTooltip(D.center.name);
  layer = L.layerGroup().addTo(map);
}

function togglePick(key) { picked.has(key) ? picked.delete(key) : picked.add(key); render(); }
window.togglePick = togglePick;

function renderMapAndTable(r) {
  const src = enabledSources();
  const med = r ? r.med : null;
  layer.clearLayers();
  const rows = [];
  const sorted = [...D.stations].sort((a, b) => a.dist_km - b.dist_km);
  for (const s of sorted) {
    const stale = D.now - s.latest.ts >= STALE_S;
    const used = src.has(s.source) && !stale;
    const out = used && med != null && r.n + r.dropped >= 3 && Math.abs(s.latest.temp - med) > OUTLIER_C;
    const shape = s.source === "knmi" ? 9 : s.source === "wow" ? 7 : 6;
    const m = L.circleMarker([s.lat, s.lon], {
      radius: shape, weight: s.official ? 3 : 1.5, color: stale ? "#555" : out ? "#ffb35c" : "#0e1a24",
      fillColor: stale ? "#666" : tempColor(s.latest.temp), fillOpacity: used ? 0.95 : 0.45,
      dashArray: s.source === "sensorcommunity" ? "2 2" : null,
    }).addTo(layer);
    if (!stale) m.bindTooltip(fmt(s.latest.temp), { permanent: true, direction: "right", className: "tlabel", offset: [6, 0] });
    m.bindPopup(`<b>${s.name}</b><br>${SRC_LABEL[s.source]}${s.official ? " (officieel)" : ""} · ${fmt(s.dist_km)} km<br>
      ${fmt(s.latest.temp)} °C${s.latest.rh != null ? ` · RV ${Math.round(s.latest.rh)}%` : ""}<br>
      om ${tfmt(s.latest.ts)}${stale ? " (verouderd)" : ""}${out ? "<br><i>uitschieter, niet meegeteld</i>" : ""}<br>
      <button onclick="togglePick('${s.key}')">${picked.has(s.key) ? "Uit grafiek" : "In grafiek"}</button>`);
    const dot = picked.has(s.key) && s._color ? `<span class="dot" style="background:${s._color}"></span>` : "";
    rows.push(`<tr class="${stale ? "stale" : ""} ${out ? "out" : ""}"><td>${dot}${s.name}</td><td>${SRC_LABEL[s.source]}</td>
      <td>${fmt(s.dist_km)}</td><td>${fmt(s.latest.temp)}</td><td>${s.latest.rh != null ? Math.round(s.latest.rh) + "%" : "–"}</td>
      <td>${tfmt(s.latest.ts)}</td><td><button class="${picked.has(s.key) ? "on" : ""}" onclick="togglePick('${s.key}')">grafiek</button></td></tr>`);
  }
  $("#tbl tbody").innerHTML = rows.join("") || `<tr><td colspan="7">Nog geen stations — de eerste ophaalronde loopt mogelijk nog.</td></tr>`;
}

function renderStatus() {
  $("#status").innerHTML = D.status.map((s) => `<span class="${s.ok ? "ok" : "bad"}" title="${(s.message || "").replace(/"/g, "&quot;")}">${SRC_LABEL[s.source] || s.source}: ${s.message || (s.ok ? "ok" : "fout")} (${tfmt(s.at)})</span>`).join("");
  $("#updated").textContent = `Data van ${tfmt(D.updated)}`;
}

function render() {
  if (!D) return;
  const avg = computeAverage();
  renderChart(avg); // first, so picked stations get their colors
  const { r } = renderKpis(avg);
  renderMapAndTable(r);
  renderStatus();
}

const dayOf = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
const getJSON = (p) => fetch(`data/${p}?v=${Math.floor(Date.now() / 60000)}`).then((r) => (r.ok ? r.json() : null));

async function load() {
  try {
    const hours = +$("#hours").value;
    const [meta, stations, forecast] = await Promise.all([getJSON("meta.json"), getJSON("stations.json"), getJSON("forecast.json")]);
    if (!meta) throw new Error("nog geen data — de eerste run van de workflow moet nog draaien");
    const now = Math.floor(Date.now() / 1000), since = now - hours * 3600;
    const days = meta.days.filter((d) => d >= dayOf(since));
    const obs = await Promise.all(days.map((d) => getJSON(`obs/${d}.json`)));
    const series = {};
    for (const o of obs) for (const [k, rows] of Object.entries(o || {}))
      for (const r of rows) if (r[0] >= since) (series[k] = series[k] || []).push(r);
    for (const k in series) series[k].sort((a, b) => a[0] - b[0]);
    const st = Object.entries(stations || {}).filter(([k]) => series[k]).map(([k, s]) => {
      const last = series[k][series[k].length - 1];
      return { ...s, key: k, latest: s.latest || { ts: last[0], temp: last[1], rh: last[2] } };
    });
    D = { now, updated: meta.updated, center: meta.center, radius_km: meta.radius_km, stations: st, series,
          forecast: (forecast || []).filter((f) => f.ts >= since && f.ts <= now + 36 * 3600), status: meta.status || [] };
    $("#place").textContent = D.center.name; $("#radius").textContent = D.radius_km;
    if (!map) initMap();
    render();
  } catch (e) { $("#updated").textContent = "Laden mislukt: " + e.message; }
}

$("#hours").addEventListener("change", load);
$("#showfc").addEventListener("change", render);
document.querySelectorAll("#srcs input").forEach((i) => i.addEventListener("change", render));
load();
setInterval(load, REFRESH_MS);

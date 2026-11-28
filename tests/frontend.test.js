// Front-end logic without a browser. Run: node --test tests/
const { test } = require("node:test");
const assert = require("node:assert");
const { markDuplicates, nearestOfficial } = require("../docs/app.js");

const NOW = 1_800_000_000;
const st = (key, source, lat, lon, dist_km, official, ts = NOW - 300, temp = -3.8) =>
  ({ key, source, name: key, lat, lon, dist_km, official, latest: { ts, temp, rh: 90 } });

const bilt_wow = st("wow:x", "wow", 52.0989, 5.1797, 14.2, 1);
const bilt_knmi = st("knmi:0-20000-0-06260", "knmi", 52.0989, 5.1797, 14.2, 1);
const hobby = st("wow:h", "wow", 52.0990, 5.1798, 14.2, 0, NOW - 300, -3.1);   // next door, not official
const soest = st("knmi:0-20000-0-06265", "knmi", 52.1289, 5.2731, 12.6, 1, NOW - 4 * 3600);

test("official station in WOW and KNMI counts once, KNMI copy kept", () => {
  const d = markDuplicates([bilt_wow, bilt_knmi, hobby]);
  assert.deepStrictEqual(d, { "wow:x": "knmi:0-20000-0-06260" });
});

test("no KNMI copy: WOW official station is not a duplicate", () => {
  assert.deepStrictEqual(markDuplicates([bilt_wow, hobby]), {});
});

test("nearest official prefers a fresh reading and skips duplicates", () => {
  const all = [bilt_wow, bilt_knmi, hobby, soest];
  const n = nearestOfficial(all, markDuplicates(all), NOW);
  assert.strictEqual(n.key, "knmi:0-20000-0-06260");   // Soesterberg is closer but stale
});

test("nearest official falls back to a stale one when nothing is fresh", () => {
  assert.strictEqual(nearestOfficial([soest, hobby], {}, NOW).key, soest.key);
  assert.strictEqual(nearestOfficial([hobby], {}, NOW), null);
});

// ---------------------------------------------------------------- quality control (buddy check)
const { qualityControl } = require("../docs/app.js");
const B0 = NOW - NOW % 600 - 39 * 600;
const buckets = Array.from({ length: 40 }, (_, i) => B0 + i * 600);
// a cluster of buddies within ~1 km of each other, cooling slowly with a little scatter
const ramp = (i) => -3.5 + 0.025 * i;
const cluster = Array.from({ length: 7 }, (_, j) =>
  st(`wow:c${j}`, "wow", 52.03 + 0.002 * j, 5.35 + 0.002 * j, 1 + 0.1 * j, 0));
const series = Object.fromEntries(cluster.map((s, j) =>
  [s.key, buckets.map((b, i) => [b, ramp(i) + [0, 0.1, -0.1, 0.05, -0.05, 0.15, -0.15][j], 90])]));
const add = (key, lat, lon, f) => {
  const s = st(key, "sensorcommunity", lat, lon, 1, 0);
  series[key] = buckets.map((b, i) => [b, f(i), 90]);
  return s;
};
const warm = add("sc:warm", 52.031, 5.351, (i) => ramp(i) + 2.5);      // sun / wall: rejected
const cold = add("sc:cold", 52.032, 5.352, (i) => ramp(i) - 2.5);      // real cold spot: kept
const frozen = add("sc:vcold", 52.033, 5.353, (i) => ramp(i) - 4);     // way too cold: rejected
const sunny = add("sc:sun", 52.034, 5.354, (i) => ramp(i) + (i % 10 < 4 ? 3 : 0));  // sun 40% of the time
const lonely = add("sc:lonely", 52.2, 5.6, (i) => 5 + 0.05 * i);                  // no buddies within 8 km
const all = [...cluster, warm, cold, frozen, sunny, lonely];
const q = qualityControl(all, series, {}, NOW);

test("QC: warm deviation beyond +2 rejects the station", () => {
  assert.match(q.flags["sc:warm"].bad, /vaak afwijkend/);
  assert.ok(q.drop.has(`sc:warm|${buckets[0]}`));
});

test("QC: cold spot 2.5° below its buddies keeps counting", () => {
  assert.strictEqual(q.flags["sc:cold"].bad, null);
  assert.ok(![...q.drop].some((x) => x.startsWith("sc:cold|")));
  assert.ok(Math.abs(q.flags["sc:cold"].bias + 2.5) < 0.2);
});

test("QC: more than 3 below its buddies is rejected", () => {
  assert.match(q.flags["sc:vcold"].bad, /vaak afwijkend/);
});

test("QC: sun on part of the day drops those readings, not the whole station", () => {
  assert.strictEqual(q.flags["sc:sun"].bad, null);
  assert.ok(q.drop.has(`sc:sun|${buckets[0]}`));        // sunny reading dropped
  assert.ok(!q.drop.has(`sc:sun|${buckets[5]}`));       // shaded reading kept
});

test("QC: isolated station is not tested and keeps counting", () => {
  assert.strictEqual(q.flags["sc:lonely"].bad, null);
  assert.ok(![...q.drop].some((x) => x.startsWith("sc:lonely|")));
});

test("QC: ordinary buddies are left alone", () => {
  for (const s of cluster) assert.strictEqual(q.flags[s.key].bad, null, s.key);
});

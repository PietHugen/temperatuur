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

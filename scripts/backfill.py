"""Fill gaps in docs/data after missed collect runs. Run by .github/workflows/backfill.yml (manual).

Usage: python scripts/backfill.py [HOURS]   (default 48; only stations already in stations.json)
  WOW-NL            /v1/site/{id}/graph?start&end   5-minute history per station
  Sensor.Community  archive.sensor.community daily CSV per sensor (a day appears there after midnight UTC)
  KNMI              EDR API with a time range (needs KNMI_EDR_API_KEY)
Readings land in the same 10-minute buckets as live ones; the source status in meta.json is kept.
"""
import asyncio
import csv
import io
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect  # noqa: E402  (Store, output files)
from collect import C, config  # noqa: E402

SC_ARCHIVE = "https://archive.sensor.community"
PARALLEL = 8
iso = lambda ts: datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


async def wow(s, c, key, start, end):
    sid = key.split(":", 1)[1]
    last = None
    for base in config.WOW_BASE_URLS:  # .../api/v2 -> the history endpoint lives under /api/v1
        url = base.rsplit("/v2", 1)[0] + f"/v1/site/{sid}/graph"
        try:
            # WOW rejects (422) timestamps without milliseconds, as JavaScript's toISOString() sends them
            ms = lambda ts: iso(ts)[:-1] + ".000Z"
            r = await c.get(url, params={"start": ms(start), "end": ms(end)}, headers={"Accept": "application/json"})
            r.raise_for_status()
            data = r.json()
            break
        except Exception as e:
            last = e
    else:
        raise RuntimeError(f"WOW history unreachable ({last})")
    n = 0
    for it in data if isinstance(data, list) else data.get("data", []):
        prim = it.get("primary", {}) or {}
        t, ts = C.fnum(prim.get("dt")), C.parse_ts(it.get("timestamp"))
        if C.plausible(t) and ts and start <= ts <= end:
            n += s.add(key, ts, t, C.fnum(prim.get("dh")))
    return n


async def sensor_community(s, c, key, start, end):
    sid, stype = key.split(":", 1)[1], str(s.stations[key].get("meta") or "").lower()
    n, day = 0, start - start % 86400
    while day <= end:
        d = datetime.fromtimestamp(day, timezone.utc).strftime("%Y-%m-%d")
        day += 86400
        r = await c.get(f"{SC_ARCHIVE}/{d}/{d}_{stype}_sensor_{sid}.csv")
        if r.status_code == 404:  # not archived (yet): today's file appears after midnight UTC
            continue
        r.raise_for_status()
        for row in csv.DictReader(io.StringIO(r.text), delimiter=";"):
            t, ts = C.fnum(row.get("temperature")), C.parse_ts(row.get("timestamp"))
            rh = C.fnum(row.get("humidity"))
            if C.plausible(t) and ts and start <= ts <= end:
                n += s.add(key, ts, t, rh if rh is not None and 0 < rh <= 100 else None)
    return n


async def knmi(s, c, key, start, end):
    if not config.KNMI_EDR_API_KEY:
        return 0
    base = f"{config.KNMI_EDR_BASE}/collections/{config.KNMI_EDR_COLLECTION}"
    hdr = {"Authorization": config.KNMI_EDR_API_KEY}
    n, t0 = 0, start
    while t0 < end:  # 48 h per request, as the live collector uses
        t1 = min(end, t0 + 48 * 3600)
        for ts, t, h in await C.fetch_edr_station(c, base, hdr, key.split(":", 1)[1], iso(t0), iso(t1)):
            if start <= ts <= end:
                n += s.add(key, ts, t, h)
        t0 = t1
    return n


SOURCES = {"wow": wow, "sensorcommunity": sensor_community, "knmi": knmi}


async def main(hours=48):
    end = collect.NOW
    start = end - int(hours * 3600)
    s = collect.Store()
    s.status = {x["source"]: {k: v for k, v in x.items() if k != "source"}
                for x in collect.load(collect.OUT / "meta.json", {}).get("status", [])}
    sem = asyncio.Semaphore(PARALLEL)
    counts, errors = {}, {}

    async def one(c, key):
        src = key.split(":", 1)[0]
        async with sem:
            try:
                n = await SOURCES[src](s, c, key, start, end)  # await first: += across an await loses counts
                counts[src] = counts.get(src, 0) + n
            except Exception as e:
                errors[src] = errors.get(src, 0) + 1
                print(f"{key}: {e}"[:300])

    async with C.client() as c:
        await asyncio.gather(*(one(c, k) for k in list(s.stations) if k.split(":", 1)[0] in SOURCES))
    s.save()
    for src in SOURCES:
        print(f"{src}: {counts.get(src, 0)} metingen bijgevuld, {errors.get(src, 0)} stations mislukt")


if __name__ == "__main__":
    asyncio.run(main(float(sys.argv[1]) if len(sys.argv) > 1 else 48))

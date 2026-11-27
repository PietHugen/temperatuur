"""Collect temperature readings around Doorn and write static JSON for GitHub Pages.

Run by .github/workflows/collect.yml every 10 minutes. Output (under docs/data):
  meta.json        center, radius, per-source status, last update
  stations.json    every station seen in the last 14 days, with its latest reading
  forecast.json    KNMI Harmonie hourly forecast (Open-Meteo), past 24 h + next 72 h
  obs/YYYY-MM-DD.json  {station_key: [[ts, temp, rh], ...]} one value per 10 min (UTC day)
"""
import asyncio
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import collectors as C  # noqa: E402  (parsers + HTTP helpers, no database used)
from app import config  # noqa: E402

OUT = Path(os.environ.get("OUT_DIR", Path(__file__).resolve().parents[1] / "docs" / "data"))
BUCKET = 600
KEEP_DAYS = int(os.environ.get("KEEP_DAYS", 30))
STATION_TTL = 14 * 86400
NOW = int(time.time())


def day_of(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%d")


def load(path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def dump(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False))


class Store:
    def __init__(self):
        self.stations = load(OUT / "stations.json", {})
        self.days = {}
        self.status = {}

    def day(self, d):
        if d not in self.days:
            self.days[d] = load(OUT / "obs" / f"{d}.json", {})
        return self.days[d]

    def has_history(self, key):
        """True if the station was already known before this run (so no backfill needed)."""
        st = self.stations.get(key)
        return bool(st and st.get("first_seen", NOW) < NOW)

    def station(self, source, sid, name, lat, lon, dist, official=False, meta=None):
        key = f"{source}:{sid}"
        st = self.stations.setdefault(key, {"first_seen": NOW})
        st.update(source=source, station_id=str(sid), name=name, lat=round(lat, 5), lon=round(lon, 5),
                  dist_km=round(dist, 2), official=int(bool(official)), last_seen=NOW)
        if meta:
            st["meta"] = meta
        return key

    def add(self, key, ts, temp, rh=None):
        if temp is None or ts is None or ts > NOW + 600:
            return 0
        b = ts - ts % BUCKET
        series = self.day(day_of(b)).setdefault(key, [])
        row = [b, round(temp, 2), None if rh is None else round(rh, 1)]
        # keep the latest reading per bucket
        for i, r in enumerate(series):
            if r[0] == b:
                series[i] = row
                break
        else:
            series.append(row)
        st = self.stations.get(key)
        if st and ts >= st.get("latest", {}).get("ts", 0):
            st["latest"] = {"ts": ts, "temp": round(temp, 2), "rh": row[2]}
        return 1

    def save(self):
        for d, data in self.days.items():
            for v in data.values():
                v.sort(key=lambda r: r[0])
            dump(OUT / "obs" / f"{d}.json", data)
        self.stations = {k: v for k, v in self.stations.items() if v.get("last_seen", 0) > NOW - STATION_TTL}
        dump(OUT / "stations.json", self.stations)
        cutoff = day_of(NOW - KEEP_DAYS * 86400)
        for f in (OUT / "obs").glob("*.json"):
            if f.stem < cutoff:
                f.unlink()
        days = sorted(f.stem for f in (OUT / "obs").glob("*.json"))
        dump(OUT / "meta.json", {
            "updated": NOW,
            "center": {"lat": config.CENTER_LAT, "lon": config.CENTER_LON, "name": config.CENTER_NAME},
            "radius_km": config.RADIUS_KM, "bucket": BUCKET, "days": days,
            "status": [{"source": k, **v} for k, v in self.status.items()],
        })


async def wow(s: Store, c):
    data = await C._wow_get(c, "/observation")
    obs = C.parse_wow_observation(data)
    n = 0
    for o in obs:
        key = s.station("wow", o["id"], o["name"], o["lat"], o["lon"], o["dist"], o["official"])
        n += s.add(key, o["ts"], o["temp"], o["rh"])
    for o in obs:
        key = f"wow:{o['id']}"
        if s.has_history(key):
            continue
        try:
            g = await C._wow_get(c, f"/site/{o['id']}/graph")
            for it in g if isinstance(g, list) else g.get("data", []):
                prim = it.get("primary", {}) or {}
                t = C.fnum(prim.get("dt"))
                if C.plausible(t):
                    n += s.add(key, C.parse_ts(it.get("timestamp")), t, C.fnum(prim.get("dh")))
        except Exception as e:
            print(f"wow backfill {o['id']}: {e}")
    return f"{len(obs)} stations binnen {config.RADIUS_KM:g} km"


async def sensor_community(s: Store, c):
    url = f"{config.SENSOR_COMMUNITY_URL}area={config.CENTER_LAT},{config.CENTER_LON},{config.RADIUS_KM:g}"
    r = await c.get(url)
    r.raise_for_status()
    obs = C.parse_sensor_community(r.json())
    ids = set()
    for o in obs:
        key = s.station("sensorcommunity", o["id"], o["name"], o["lat"], o["lon"], o["dist"], False, o["type"])
        s.add(key, o["ts"], o["temp"], o["rh"])
        ids.add(key)
    return f"{len(ids)} buitensensoren binnen {config.RADIUS_KM:g} km"


async def knmi(s: Store, c):
    if not config.KNMI_EDR_API_KEY:
        raise RuntimeError("geen KNMI_EDR_API_KEY secret ingesteld (overgeslagen)")
    hdr = {"Authorization": config.KNMI_EDR_API_KEY}
    base = f"{config.KNMI_EDR_BASE}/collections/{config.KNMI_EDR_COLLECTION}"
    r = await c.get(base + "/locations", headers=hdr)
    r.raise_for_status()
    locs = C.parse_edr_locations(r.json())
    now = datetime.now(timezone.utc)
    with_data = 0
    for sid, name, lat, lon, d in locs:
        hours = 2 if s.has_history(f"knmi:{sid}") else 48
        start = (now - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
        rows = await C.fetch_edr_station(c, base, hdr, sid, start, f"{now:%Y-%m-%dT%H:%M:%SZ}")
        if not rows:  # listed by KNMI, but no temperature data (e.g. Soesterberg)
            continue
        with_data += 1
        key = s.station("knmi", sid, f"KNMI {name}", lat, lon, d, True)
        for ts, t, h in rows:
            s.add(key, ts, t, h)
    return f"{with_data} KNMI-stations binnen {config.KNMI_RADIUS_KM:g} km"


async def forecast(s: Store, c):
    params = {
        "latitude": config.CENTER_LAT, "longitude": config.CENTER_LON,
        "hourly": "temperature_2m,dew_point_2m,relative_humidity_2m,wind_speed_10m,cloud_cover",
        "models": config.OPEN_METEO_MODEL, "timezone": "GMT", "past_days": 1, "forecast_days": 3,
        "wind_speed_unit": "ms",
    }
    r = await c.get(config.OPEN_METEO_URL, params=params)
    r.raise_for_status()
    rows = C.parse_open_meteo(r.json())
    keys = ["ts", "temp", "dewpoint", "rh", "wind", "cloud"]
    dump(OUT / "forecast.json", [dict(zip(keys, row)) for row in rows])
    return f"{len(rows)} uurwaarden ({config.OPEN_METEO_MODEL})"


JOBS = {"wow": wow, "sensorcommunity": sensor_community, "knmi": knmi, "forecast": forecast}


async def main():
    s = Store()
    prev = {x["source"]: x for x in load(OUT / "meta.json", {}).get("status", [])}
    async with C.client() as c:
        for name, fn in JOBS.items():
            if name not in config.ENABLED_SOURCES:
                continue
            try:
                msg = await fn(s, c)
                s.status[name] = {"ok": 1, "message": msg, "at": NOW}
            except Exception as e:
                s.status[name] = {"ok": 0, "message": str(e)[:300], "at": NOW}
                if name in prev and prev[name].get("ok"):  # remember when it last worked
                    s.status[name]["last_ok"] = prev[name]["at"]
            print(f"{name}: {s.status[name]['message']}")
    s.save()


if __name__ == "__main__":
    asyncio.run(main())

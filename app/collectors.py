"""Data collectors. Each returns the number of readings stored and records its status.

Sources
- wow: WOW-NL citizen + official stations (KNMI/KMI platform, API v2, no key)
- sensorcommunity: Sensor.Community (luftdaten) citizen sensors, outdoor only (no key)
- knmi: official KNMI 10-minute observations via EDR API (free key required)
- forecast: KNMI HARMONIE forecast for the center point via Open-Meteo (no key)
"""
import logging
import math
import time
from datetime import datetime, timedelta, timezone

import httpx

from . import config, db

log = logging.getLogger("ijsweer")


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def dist(lat, lon):
    return haversine_km(config.CENTER_LAT, config.CENTER_LON, lat, lon)


def fnum(v):
    if v is None or v == "":
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def parse_ts(v):
    """ISO string / 'YYYY-MM-DD HH:MM:SS' (UTC) / epoch -> epoch seconds."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return int(v / 1000 if v > 1e12 else v)
    s = str(v).strip().replace(" ", "T")
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        d = datetime.fromisoformat(s)
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return int(d.timestamp())


def plausible(t):
    return t is not None and -35 <= t <= 40


def client():
    return httpx.AsyncClient(
        timeout=30, headers={"User-Agent": config.USER_AGENT}, follow_redirects=True
    )


# ---------------------------------------------------------------- WOW-NL
_wow_base = None


async def _wow_get(c, path, **params):
    global _wow_base
    bases = [_wow_base] if _wow_base else config.WOW_BASE_URLS
    last = None
    for b in bases:
        try:
            r = await c.get(b + path, params=params or None, headers={"Accept": "application/json"})
            r.raise_for_status()
            data = r.json()
            _wow_base = b
            return data
        except Exception as e:  # try next base
            last = e
    if _wow_base:  # cached base failed; retry all next time
        _wow_base = None
    raise RuntimeError(f"WOW API unreachable ({last})")


def parse_wow_observation(data):
    """GeoJSON FeatureCollection from /observation -> list of dicts within radius."""
    out = []
    for f in (data or {}).get("features", []):
        try:
            lon, lat = f["geometry"]["coordinates"][:2]
            lat, lon = float(lat), float(lon)
        except Exception:
            continue
        d = dist(lat, lon)
        if d > config.RADIUS_KM:
            continue
        p = f.get("properties", {}) or {}
        prim = p.get("primary", {}) or {}
        t = fnum(prim.get("dt"))
        if not plausible(t):
            continue
        out.append(
            dict(
                id=str(p.get("site_id") or f.get("id")),
                name=p.get("name") or "WOW station",
                lat=lat, lon=lon, dist=d,
                official=bool(p.get("isOfficial")),
                ts=parse_ts(p.get("timestamp")) or int(time.time()),
                temp=t, rh=fnum(prim.get("dh")), dewpoint=fnum(prim.get("dpt")),
            )
        )
    return out


async def collect_wow():
    async with client() as c:
        data = await _wow_get(c, "/observation")
        obs = parse_wow_observation(data)
        for o in obs:
            db.upsert_station("wow", o["id"], o["name"], o["lat"], o["lon"], o["dist"], o["official"])
        n = db.insert_readings(("wow", o["id"], o["ts"], o["temp"], o["rh"], o["dewpoint"]) for o in obs)
        # Backfill history for stations we have not seen before (per-site graph endpoint)
        since = int(time.time()) - 12 * 3600
        for o in obs:
            if db.has_history("wow", o["id"], since):
                continue
            try:
                g = await _wow_get(c, f"/site/{o['id']}/graph")
                rows = []
                for it in g if isinstance(g, list) else g.get("data", []):
                    prim = it.get("primary", {}) or {}
                    t = fnum(prim.get("dt"))
                    ts = parse_ts(it.get("timestamp"))
                    if plausible(t) and ts:
                        rows.append(("wow", o["id"], ts, t, fnum(prim.get("dh")), None))
                n += db.insert_readings(rows)
            except Exception as e:
                log.info("WOW backfill failed for %s: %s", o["id"], e)
    return n, f"{len(obs)} stations within {config.RADIUS_KM:g} km"


# ---------------------------------------------------------------- Sensor.Community
TEMP_SENSOR_TYPES = "BME280,BMP280,DHT22,SHT31,SHT30,SHT35,SHT85,HTU21D,DS18B20,BMP180,SHT11,SHT15"


def parse_sensor_community(data):
    out = []
    for item in data or []:
        loc = item.get("location", {}) or {}
        if str(loc.get("indoor", 0)) not in ("0", "False", "false"):
            continue
        lat, lon = fnum(loc.get("latitude")), fnum(loc.get("longitude"))
        if lat is None or lon is None:
            continue
        d = dist(lat, lon)
        if d > config.RADIUS_KM:
            continue
        vals = {v.get("value_type"): fnum(v.get("value")) for v in item.get("sensordatavalues", [])}
        t = vals.get("temperature")
        if not plausible(t):
            continue
        sensor = item.get("sensor", {}) or {}
        stype = (sensor.get("sensor_type", {}) or {}).get("name", "")
        sid = str(sensor.get("id") or item.get("id"))
        rh = vals.get("humidity")
        out.append(
            dict(
                id=sid, name=f"Sensor.Community #{sid} ({stype})", lat=lat, lon=lon, dist=d,
                ts=parse_ts(item.get("timestamp")) or int(time.time()), temp=t,
                rh=rh if rh is not None and 0 < rh <= 100 else None, type=stype,
            )
        )
    # API returns several 5-min samples per sensor; keep them all (dedup by PK)
    return out


async def collect_sensor_community():
    url = f"{config.SENSOR_COMMUNITY_URL}area={config.CENTER_LAT},{config.CENTER_LON},{config.RADIUS_KM:g}"
    async with client() as c:
        r = await c.get(url)
        r.raise_for_status()
        obs = parse_sensor_community(r.json())
    seen = set()
    for o in obs:
        if o["id"] not in seen:
            db.upsert_station("sensorcommunity", o["id"], o["name"], o["lat"], o["lon"], o["dist"], False, o["type"])
            seen.add(o["id"])
    n = db.insert_readings(("sensorcommunity", o["id"], o["ts"], o["temp"], o["rh"], None) for o in obs)
    return n, f"{len(seen)} outdoor sensors within {config.RADIUS_KM:g} km"


# ---------------------------------------------------------------- KNMI EDR
_knmi_stations = None  # list of (id, name, lat, lon, dist)


def parse_edr_locations(data):
    out = []
    for f in (data or {}).get("features", []):
        try:
            lon, lat = f["geometry"]["coordinates"][:2]
        except Exception:
            continue
        d = dist(lat, lon)
        if d <= config.KNMI_RADIUS_KM:
            p = f.get("properties", {}) or {}
            out.append((str(f.get("id")), p.get("name") or str(f.get("id")), lat, lon, d))
    return out


def parse_covjson(data):
    """CoverageJSON (Coverage or CoverageCollection) -> list of (ts, ta, rh)."""
    covs = data.get("coverages") if data.get("type") == "CoverageCollection" else [data]
    rows = []
    for cov in covs or []:
        times = cov.get("domain", {}).get("axes", {}).get("t", {}).get("values", [])
        ranges = cov.get("ranges", {})
        ta = (ranges.get("ta") or {}).get("values") or []
        rh = (ranges.get("rh") or {}).get("values") or []
        for i, t in enumerate(times):
            temp = fnum(ta[i]) if i < len(ta) else None
            hum = fnum(rh[i]) if i < len(rh) else None
            if plausible(temp):
                rows.append((parse_ts(t), temp, hum))
    return rows


async def fetch_edr_station(c, base, hdr, sid, start, end):
    """Readings (ts, ta, rh) for one KNMI station, or [] when KNMI lists the station but has
    no ta/rh data for the window (it answers 404 then, e.g. Soesterberg 06265)."""
    r = await c.get(f"{base}/locations/{sid}", headers=hdr,
                    params={"datetime": f"{start}/{end}", "parameter-name": "ta,rh"})
    if r.status_code == 404:
        return []
    r.raise_for_status()
    return [row for row in parse_covjson(r.json()) if row[0]]


async def collect_knmi():
    global _knmi_stations
    if not config.KNMI_EDR_API_KEY:
        return None, "geen KNMI_EDR_API_KEY ingesteld (overgeslagen)"
    hdr = {"Authorization": config.KNMI_EDR_API_KEY}
    base = f"{config.KNMI_EDR_BASE}/collections/{config.KNMI_EDR_COLLECTION}"
    async with client() as c:
        if _knmi_stations is None:
            r = await c.get(base + "/locations", headers=hdr)
            r.raise_for_status()
            _knmi_stations = parse_edr_locations(r.json())
        now = datetime.now(timezone.utc)
        n = with_data = 0
        for sid, name, lat, lon, d in _knmi_stations:
            hours = 2 if db.has_history("knmi", sid, int(time.time()) - 6 * 3600) else 48
            start = (now - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")
            rows = await fetch_edr_station(c, base, hdr, sid, start, now.strftime("%Y-%m-%dT%H:%M:%SZ"))
            if not rows:
                continue
            with_data += 1
            db.upsert_station("knmi", sid, f"KNMI {name}", lat, lon, d, True)
            n += db.insert_readings(("knmi", sid, ts, t, h, None) for ts, t, h in rows)
    return n, f"{with_data} KNMI stations within {config.KNMI_RADIUS_KM:g} km"


# ---------------------------------------------------------------- Forecast
def parse_open_meteo(data):
    h = data.get("hourly", {})
    rows = []
    keys = ["temperature_2m", "dew_point_2m", "relative_humidity_2m", "wind_speed_10m", "cloud_cover"]
    for i, t in enumerate(h.get("time", [])):
        vals = [fnum((h.get(k) or [None] * (i + 1))[i]) for k in keys]
        rows.append((parse_ts(t if t.endswith("Z") else t + "Z"), *vals))
    return [r for r in rows if r[0] and r[1] is not None]


async def collect_forecast():
    params = {
        "latitude": config.CENTER_LAT, "longitude": config.CENTER_LON,
        "hourly": "temperature_2m,dew_point_2m,relative_humidity_2m,wind_speed_10m,cloud_cover",
        "models": config.OPEN_METEO_MODEL, "timezone": "GMT",
        "past_days": 1, "forecast_days": 3, "wind_speed_unit": "ms",
    }
    async with client() as c:
        r = await c.get(config.OPEN_METEO_URL, params=params)
        r.raise_for_status()
        rows = parse_open_meteo(r.json())
    db.replace_forecast(rows)
    return len(rows), f"{len(rows)} uurwaarden ({config.OPEN_METEO_MODEL})"


OBS_COLLECTORS = {
    "wow": collect_wow,
    "sensorcommunity": collect_sensor_community,
    "knmi": collect_knmi,
}


async def run(name, fn):
    try:
        n, msg = await fn()
        if n is None:
            db.set_status(name, False, msg)
        else:
            db.set_status(name, True, msg)
            log.info("%s: %s readings, %s", name, n, msg)
    except Exception as e:
        log.warning("%s failed: %s", name, e)
        db.set_status(name, False, str(e))

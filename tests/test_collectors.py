"""Offline test: mocks every upstream API with payloads shaped like their documented
schemas, runs all collectors, then checks /api/data. Run: python -m pytest tests -q
"""
import asyncio
import math
import os
import random
import time
from datetime import datetime, timezone

import httpx

os.environ["DB_PATH"] = os.environ.get("TEST_DB", "/tmp/ijsweer-test.db")
os.environ["KNMI_EDR_API_KEY"] = "test-key"
if os.path.exists(os.environ["DB_PATH"]):
    os.remove(os.environ["DB_PATH"])

from app import collectors, db  # noqa: E402

NOW = int(time.time())
iso = lambda ts: datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def curve(ts, offset=0.0):
    # nightly cooling curve around 0 °C
    h = ((ts % 86400) / 3600 + 1) % 24
    return round(1.5 + 2.5 * math.cos((h - 14) / 24 * 2 * math.pi) + offset + random.uniform(-0.2, 0.2), 1)


WOW_SITES = [  # id, name, lat, lon, offset, official
    ("a1", "Doorn-Centrum", 52.034, 5.345, 0.0, False),
    ("a2", "Driebergen Hoofdstraat", 52.052, 5.281, 0.3, False),
    ("a3", "Leersum", 52.011, 5.430, -0.4, False),
    ("a4", "Maarn", 52.064, 5.371, -0.2, False),
    ("a5", "Zeist (balkon, warm)", 52.090, 5.233, 4.0, False),  # outlier
    ("a6", "Amersfoort (te ver)", 52.200, 5.400, 0.0, False),   # outside 15 km
]


def handler(req: httpx.Request):
    u = str(req.url)
    if u.endswith("/api/v2/observation") and "wow.knmi.nl" in u:
        feats = [{"type": "Feature", "id": i, "geometry": {"type": "Point", "coordinates": [lon, lat]},
                  "properties": {"site_id": sid, "name": n, "isOfficial": off, "timestamp": iso(NOW - 120),
                                 "primary": {"dt": str(curve(NOW, o)), "dh": "92", "dpt": "-0.5"}}}
                 for i, (sid, n, lat, lon, o, off) in enumerate(WOW_SITES)]
        return httpx.Response(200, json={"type": "FeatureCollection", "features": feats})
    if "/api/v2/site/" in u and u.endswith("/graph"):
        sid = u.split("/site/")[1].split("/")[0]
        o = next(s[4] for s in WOW_SITES if s[0] == sid)
        return httpx.Response(200, json=[{"timestamp": iso(t), "primary": {"dt": curve(t, o), "dh": 90}}
                                         for t in range(NOW - 86400, NOW, 300)])
    if "sensor.community" in u:
        items = []
        for sid, lat, lon, o, indoor in [(111, 52.040, 5.360, 0.6, 0), (222, 52.020, 5.300, 0.2, 0), (333, 52.03, 5.35, 15, 1)]:
            for k in range(3):
                t = NOW - 60 - k * 150
                items.append({"id": sid * 10 + k, "timestamp": datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                              "location": {"latitude": str(lat), "longitude": str(lon), "indoor": indoor},
                              "sensor": {"id": sid, "sensor_type": {"name": "BME280"}},
                              "sensordatavalues": [{"value_type": "temperature", "value": str(curve(t, o))},
                                                   {"value_type": "humidity", "value": "88.0"},
                                                   {"value_type": "pressure", "value": "101500"}]})
        return httpx.Response(200, json=items)
    if u.startswith("https://api.dataplatform.knmi.nl/edr/v1/") and u.split("?")[0].endswith("/locations"):
        assert req.headers["Authorization"] == "test-key"
        return httpx.Response(200, json={"type": "FeatureCollection", "features": [
            # Soesterberg is listed, but has no ta/rh data: KNMI answers 404 for it (handler fallthrough)
            {"type": "Feature", "id": "0-20000-0-06265", "geometry": {"type": "Point", "coordinates": [5.276, 52.127]}, "properties": {"name": "Soesterberg"}},
            {"type": "Feature", "id": "0-20000-0-06260", "geometry": {"type": "Point", "coordinates": [5.18, 52.10]}, "properties": {"name": "De Bilt"}},
            {"type": "Feature", "id": "0-20000-0-06348", "geometry": {"type": "Point", "coordinates": [4.926, 51.97]}, "properties": {"name": "Cabauw"}}]})
    if "/locations/0-20000-0-06260" in u:
        ts = list(range(NOW - NOW % 600 - 48 * 3600, NOW, 600))
        return httpx.Response(200, json={"type": "Coverage", "domain": {"type": "Domain", "axes": {"t": {"values": [iso(t) for t in ts]}}},
                                         "ranges": {"ta": {"type": "NdArray", "values": [curve(t, -0.3) for t in ts]},
                                                    "rh": {"type": "NdArray", "values": [93] * len(ts)}}})
    if "open-meteo" in u:
        ts = list(range(NOW - NOW % 3600 - 24 * 3600, NOW + 72 * 3600, 3600))
        return httpx.Response(200, json={"hourly": {
            "time": [datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M") for t in ts],
            "temperature_2m": [curve(t, -0.8) for t in ts], "dew_point_2m": [-2.0] * len(ts),
            "relative_humidity_2m": [90] * len(ts), "wind_speed_10m": [1.5] * len(ts), "cloud_cover": [10] * len(ts)}})
    return httpx.Response(404)


collectors.client = lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_all():
    async def go():
        for name, fn in [*collectors.OBS_COLLECTORS.items(), ("forecast", collectors.collect_forecast)]:
            await collectors.run(name, fn)
    asyncio.run(go())
    st = {s["source"]: s for s in db.query("SELECT * FROM source_status")}
    assert all(s["ok"] for s in st.values()), st
    stations = db.query("SELECT source, station_id, dist_km FROM stations")
    ids = {(s["source"], s["station_id"]) for s in stations}
    assert ("wow", "a6") not in ids            # outside radius
    assert ("sensorcommunity", "333") not in ids  # indoor
    assert ("knmi", "0-20000-0-06260") in ids and ("knmi", "0-20000-0-06348") not in ids
    assert ("knmi", "0-20000-0-06265") not in ids  # listed, but no data (404)

    from fastapi.testclient import TestClient
    from app.main import app
    with TestClient(app) as c:
        d = c.get("/api/data?hours=24").json()
    assert len(d["stations"]) == 8, [s["key"] for s in d["stations"]]
    assert len(d["series"]["wow:a1"]) > 100      # backfilled history
    assert len(d["forecast"]) > 30
    print("OK", {s["source"]: s["message"] for s in st.values()})


def test_static_knmi_skips_station_without_data(tmp_path, monkeypatch):
    """scripts/collect.py (GitHub Actions): a 404 for one KNMI station must not abort the source."""
    import importlib.util
    monkeypatch.setenv("OUT_DIR", str(tmp_path))
    spec = importlib.util.spec_from_file_location(
        "collect_script", os.path.join(os.path.dirname(__file__), "..", "scripts", "collect.py"))
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)

    async def go():
        s = script.Store()
        async with collectors.client() as c:
            msg = await script.knmi(s, c)
        return s, msg
    s, msg = asyncio.run(go())
    assert "knmi:0-20000-0-06260" in s.stations
    assert "knmi:0-20000-0-06265" not in s.stations
    assert any("knmi:0-20000-0-06260" in day for day in s.days.values())
    assert msg.startswith("1 ")


if __name__ == "__main__":
    test_all()

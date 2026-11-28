"""Offline test of scripts/backfill.py: fills a gap from WOW history, the Sensor.Community archive and KNMI."""
import asyncio
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import httpx

out = Path(tempfile.mkdtemp()) / "data"
os.environ["OUT_DIR"] = str(out)
from tests.test_collectors import NOW, curve, handler, iso  # noqa: E402  (mocked upstream APIs)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import backfill  # noqa: E402
import collect  # noqa: E402

calls = []


def backfill_handler(req: httpx.Request):
    u = str(req.url)
    calls.append(u)
    if "/api/v1/site/" in u and "/graph" in u:
        start, end = (int(datetime.fromisoformat(req.url.params[k].replace("Z", "+00:00")).timestamp()) for k in ("start", "end"))
        return httpx.Response(200, json=[{"timestamp": iso(t), "primary": {"dt": curve(t), "dh": 91}}
                                         for t in range(start - start % 300, end, 300)])
    if u.startswith("https://archive.sensor.community/"):
        name = u.rsplit("/", 1)[1]                      # 2026-11-27_bme280_sensor_111.csv
        day, stype, _, sid = name[:-4].split("_")
        if sid not in ("111", "222") or stype != "bme280":
            return httpx.Response(404)
        d0 = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp())
        rows = ["sensor_id;sensor_type;location;lat;lon;timestamp;pressure;altitude;pressure_sealevel;temperature;humidity"]
        for t in range(d0, min(d0 + 86400, NOW), 150):
            ts = datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
            rows.append(f"{sid};BME280;1;52.04;5.36;{ts};101500;;;{curve(t, 0.6)};88.00")
        return httpx.Response(200, text="\n".join(rows))
    return handler(req)


def series(key):
    rows = []
    for f in (out / "obs").glob("*.json"):
        rows += json.loads(f.read_text()).get(key, [])
    return sorted(r[0] for r in rows)


def test_backfill_fills_gap(monkeypatch):
    # other test modules patch the same globals at import time, so set them here
    monkeypatch.setattr(collect, "OUT", out)
    monkeypatch.setattr(collect.C, "client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(backfill_handler)))
    asyncio.run(collect.main())
    status_before = json.loads((out / "meta.json").read_text())["status"]
    for f in (out / "obs").glob("*.json"):          # simulate missed runs: all readings gone
        f.write_text("{}")

    asyncio.run(backfill.main(hours=24))

    meta = json.loads((out / "meta.json").read_text())
    assert meta["status"] == status_before          # backfill does not touch the source status
    since = NOW - 24 * 3600
    for key in ("wow:a1", "sensorcommunity:111", "knmi:0-20000-0-06260"):
        b = series(key)
        assert len(b) > 100, (key, len(b))           # ~one value per 10 min over the gap
        assert min(b) >= since - 600 and len(b) == len(set(b)), key
    assert series("sensorcommunity:333") == []      # indoor sensor was never a station: not fetched
    assert not any("sensor_333" in u for u in calls)

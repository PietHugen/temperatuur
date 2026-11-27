import asyncio
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import collectors, config, db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("ijsweer")
STATIC = Path(__file__).parent / "static"
BUCKET = 600  # 10 minutes


async def obs_loop():
    while True:
        names = [n for n in collectors.OBS_COLLECTORS if n in config.ENABLED_SOURCES]
        await asyncio.gather(*(collectors.run(n, collectors.OBS_COLLECTORS[n]) for n in names))
        db.prune()
        await asyncio.sleep(config.POLL_SECONDS)


async def forecast_loop():
    while True:
        await collectors.run("forecast", collectors.collect_forecast)
        await asyncio.sleep(config.FORECAST_POLL_SECONDS)


@asynccontextmanager
async def lifespan(app):
    db.conn()
    tasks = [asyncio.create_task(obs_loop())]
    if "forecast" in config.ENABLED_SOURCES:
        tasks.append(asyncio.create_task(forecast_loop()))
    yield
    for t in tasks:
        t.cancel()


app = FastAPI(title="IJsweer Doorn", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/api/data")
def data(hours: float = Query(24, ge=1, le=24 * 14), forecast_hours: float = Query(36, ge=0, le=72)):
    now = int(time.time())
    since = now - int(hours * 3600)
    stations = db.query(
        "SELECT source,station_id,name,lat,lon,dist_km,official,meta FROM stations WHERE dist_km<=? OR source='knmi'",
        (max(config.RADIUS_KM, config.KNMI_RADIUS_KM),),
    )
    # One value per station per 10-minute bucket (the latest in that bucket)
    rows = db.query(
        f"""SELECT r.source, r.station_id, (r.ts/{BUCKET})*{BUCKET} AS b, r.temp, r.rh, r.dewpoint, r.ts
            FROM readings r
            JOIN (SELECT source, station_id, (ts/{BUCKET}) AS bk, MAX(ts) AS mts FROM readings
                  WHERE ts>=? GROUP BY source, station_id, bk) m
              ON r.source=m.source AND r.station_id=m.station_id AND r.ts=m.mts
            ORDER BY b""",
        (since,),
    )
    series = {}
    latest = {}
    for r in rows:
        key = f"{r['source']}:{r['station_id']}"
        series.setdefault(key, []).append([r["b"], r["temp"], r["rh"]])
        latest[key] = {"ts": r["ts"], "temp": r["temp"], "rh": r["rh"], "dewpoint": r["dewpoint"]}
    st_out = []
    for s in stations:
        key = f"{s['source']}:{s['station_id']}"
        if key not in series:
            continue
        st_out.append({**s, "key": key, "latest": latest[key]})
    fc = db.query(
        "SELECT ts,temp,dewpoint,rh,wind,cloud FROM forecast WHERE ts>=? AND ts<=? ORDER BY ts",
        (since, now + int(forecast_hours * 3600)),
    )
    return {
        "now": now,
        "center": {"lat": config.CENTER_LAT, "lon": config.CENTER_LON, "name": config.CENTER_NAME},
        "radius_km": config.RADIUS_KM,
        "bucket": BUCKET,
        "stations": st_out,
        "series": series,
        "forecast": fc,
        "status": db.query("SELECT source,ok,message,at FROM source_status"),
    }

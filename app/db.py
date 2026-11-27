import os
import sqlite3
import threading
import time

from . import config

_lock = threading.Lock()
_conn = None

SCHEMA = """
CREATE TABLE IF NOT EXISTS stations (
  source TEXT NOT NULL,
  station_id TEXT NOT NULL,
  name TEXT,
  lat REAL, lon REAL,
  dist_km REAL,
  official INTEGER DEFAULT 0,
  meta TEXT,
  last_seen INTEGER,
  PRIMARY KEY (source, station_id)
);
CREATE TABLE IF NOT EXISTS readings (
  source TEXT NOT NULL,
  station_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  temp REAL,
  rh REAL,
  dewpoint REAL,
  PRIMARY KEY (source, station_id, ts)
);
CREATE INDEX IF NOT EXISTS readings_ts ON readings(ts);
CREATE TABLE IF NOT EXISTS forecast (
  ts INTEGER PRIMARY KEY,
  temp REAL, dewpoint REAL, rh REAL, wind REAL, cloud REAL,
  fetched INTEGER
);
CREATE TABLE IF NOT EXISTS source_status (
  source TEXT PRIMARY KEY,
  ok INTEGER, message TEXT, at INTEGER
);
"""


def conn():
    global _conn
    if _conn is None:
        d = os.path.dirname(config.DB_PATH)
        if d:
            os.makedirs(d, exist_ok=True)
        _conn = sqlite3.connect(config.DB_PATH, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute("PRAGMA journal_mode=WAL")
        _conn.executescript(SCHEMA)
    return _conn


def upsert_station(source, station_id, name, lat, lon, dist_km, official=False, meta=None):
    with _lock:
        conn().execute(
            """INSERT INTO stations(source,station_id,name,lat,lon,dist_km,official,meta,last_seen)
               VALUES(?,?,?,?,?,?,?,?,?)
               ON CONFLICT(source,station_id) DO UPDATE SET
                 name=excluded.name, lat=excluded.lat, lon=excluded.lon,
                 dist_km=excluded.dist_km, official=excluded.official,
                 meta=COALESCE(excluded.meta, stations.meta),
                 last_seen=excluded.last_seen""",
            (source, str(station_id), name, lat, lon, dist_km, int(bool(official)), meta, int(time.time())),
        )
        conn().commit()


def insert_readings(rows):
    """rows: iterable of (source, station_id, ts, temp, rh, dewpoint)"""
    rows = [r for r in rows if r[3] is not None]
    if not rows:
        return 0
    with _lock:
        conn().executemany(
            "INSERT OR REPLACE INTO readings(source,station_id,ts,temp,rh,dewpoint) VALUES(?,?,?,?,?,?)",
            [(s, str(i), int(t), te, rh, dp) for s, i, t, te, rh, dp in rows],
        )
        conn().commit()
    return len(rows)


def replace_forecast(rows):
    now = int(time.time())
    with _lock:
        conn().executemany(
            "INSERT OR REPLACE INTO forecast(ts,temp,dewpoint,rh,wind,cloud,fetched) VALUES(?,?,?,?,?,?,?)",
            [(*r, now) for r in rows],
        )
        conn().commit()


def set_status(source, ok, message=""):
    with _lock:
        conn().execute(
            "INSERT OR REPLACE INTO source_status(source,ok,message,at) VALUES(?,?,?,?)",
            (source, int(ok), message[:500], int(time.time())),
        )
        conn().commit()


def has_history(source, station_id, since):
    r = conn().execute(
        "SELECT COUNT(*) FROM readings WHERE source=? AND station_id=? AND ts>=?",
        (source, str(station_id), since),
    ).fetchone()
    return r[0] > 3


def prune():
    cutoff = int(time.time()) - config.RETENTION_DAYS * 86400
    with _lock:
        conn().execute("DELETE FROM readings WHERE ts < ?", (cutoff,))
        conn().execute("DELETE FROM forecast WHERE ts < ?", (cutoff,))
        conn().commit()


def query(sql, args=()):
    return [dict(r) for r in conn().execute(sql, args).fetchall()]

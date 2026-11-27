import os


def _f(name, default):
    return float(os.environ.get(name, default))


# Center point: Doorn. Set to the exact location of the ijsbaan if you like.
CENTER_LAT = _f("CENTER_LAT", 52.0330)
CENTER_LON = _f("CENTER_LON", 5.3470)
CENTER_NAME = os.environ.get("CENTER_NAME", "Doorn")
RADIUS_KM = _f("RADIUS_KM", 15)

POLL_SECONDS = int(os.environ.get("POLL_SECONDS", 300))
FORECAST_POLL_SECONDS = int(os.environ.get("FORECAST_POLL_SECONDS", 3600))
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", 30))
DB_PATH = os.environ.get("DB_PATH", "data/ijsweer.db")

# WOW-NL (KNMI + KMI/RMI). The platform runs on the WOW-BE codebase (API v2).
# Tried in order until one answers.
WOW_BASE_URLS = [
    u.strip().rstrip("/")
    for u in os.environ.get(
        "WOW_BASE_URLS",
        "https://wow.knmi.nl/api/v2,https://wow-nl.meteo.be/api/v2,https://wow.meteo.be/api/v2",
    ).split(",")
    if u.strip()
]

# KNMI EDR API: free key after registering at developer.dataplatform.knmi.nl
KNMI_EDR_API_KEY = os.environ.get("KNMI_EDR_API_KEY", "").strip()
KNMI_EDR_BASE = os.environ.get("KNMI_EDR_BASE", "https://api.dataplatform.knmi.nl/edr/v1")
KNMI_EDR_COLLECTION = os.environ.get(
    "KNMI_EDR_COLLECTION", "10-minute-in-situ-meteorological-observations"
)
# KNMI stations are sparse; allow a larger radius just for official stations
# (De Bilt is ~13.5 km, Cabauw ~20 km).
KNMI_RADIUS_KM = _f("KNMI_RADIUS_KM", RADIUS_KM)

SENSOR_COMMUNITY_URL = os.environ.get(
    "SENSOR_COMMUNITY_URL", "https://data.sensor.community/airrohr/v1/filter/"
)

OPEN_METEO_URL = os.environ.get("OPEN_METEO_URL", "https://api.open-meteo.com/v1/forecast")
OPEN_METEO_MODEL = os.environ.get("OPEN_METEO_MODEL", "knmi_seamless")

ENABLED_SOURCES = {
    s.strip()
    for s in os.environ.get("SOURCES", "wow,sensorcommunity,knmi,forecast").split(",")
    if s.strip()
}

USER_AGENT = os.environ.get(
    "USER_AGENT", "ijsweer-doorn/1.0 (Doornsche IJsclub temperature dashboard)"
)

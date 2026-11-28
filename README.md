# Temperatuur Doorn — IJsweer voor de Doornsche IJsclub

Live dashboard met de luchttemperatuur rond Doorn (straal 15 km), bedoeld om te zien wanneer
je kunt spuiten op de ijsbaan.

## Hoe het draait (GitHub, geen server)

- `.github/workflows/collect.yml` draait elke 10 minuten `scripts/collect.py`. Die haalt alle bronnen
  op en commit JSON naar `docs/data/` (één bestand per dag, 30 dagen bewaard).
- `docs/` is een statische site (GitHub Pages) die die JSON leest.

### Eenmalig instellen
1. **Settings → Pages**: Source *Deploy from a branch*, branch `main`, map `/docs`.
2. **Settings → Actions → General → Workflow permissions**: *Read and write permissions*.
3. Optioneel **Settings → Secrets and variables → Actions**:
   - secret `KNMI_EDR_API_KEY` (gratis via developer.dataplatform.knmi.nl, EDR API) voor KNMI De Bilt;
   - variables `CENTER_LAT`, `CENTER_LON`, `CENTER_NAME`, `RADIUS_KM` als je het middelpunt wilt verplaatsen
     (standaard: Doornsche IJsclub, IJsbaanlaantje 1, 52.02568 N / 5.35019 O).
4. **Actions → Temperatuur ophalen → Run workflow** voor de eerste run (vult meteen ~24 uur WOW-historie en 48 uur KNMI).

### Elke 10 minuten starten: cron-job.org
GitHub's eigen `schedule` is best-effort en ging in november 2026 voor deze repo helemaal niet af. Daarom
start [cron-job.org](https://cron-job.org) de workflow elke 10 minuten via de API (het schema in de workflow
blijft als reserve staan; dubbele runs wachten op elkaar en zijn onschuldig):
- fine-grained token met alleen deze repo en **Actions: Read and write**;
- `POST https://api.github.com/repos/PietHugen/temperatuur/actions/workflows/collect.yml/dispatches`
  met headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
  `Content-Type: application/json` en body `{"ref":"main"}` (antwoord: 204).

### Gemiste data bijvullen
`scripts/backfill.py` vult gaten na gemiste runs: WOW-historie per station, het dagarchief van
Sensor.Community en KNMI over een tijdsbereik. Dat gebeurt vanzelf bij de eerste run tussen 06:00 en
06:10 UTC (laatste 30 uur; het Sensor.Community-archief van gisteren staat dan online, rond 04:30 UTC).
Handmatig: **Actions → Temperatuur ophalen → Run workflow** met `backfill_hours`, bijvoorbeeld `48`.

## Zelf hosten (alternatief)
De map `app/` is dezelfde app als FastAPI-server met SQLite (`Dockerfile`, `docker-compose.yml`,
`k8s/ijsweer.yaml`). Zie hieronder.

Tests (offline, nagebootste API's): `python -m tests.test_collectors` en `python -m tests.test_static`.

---
## De app

Kleine webapp voor de Doornsche IJsclub: haalt elke 5 minuten temperatuurmetingen op van
weerstations binnen 15 km van Doorn, slaat ze op in SQLite en toont:

- een **robuust gemiddelde** (mediaan-filter: metingen > 2,5 °C van de mediaan tellen niet mee)
  met min–max-band, als tijdlijn per 10 minuten;
- de **natte-boltemperatuur** (Stull-formule, uit gemiddelde T + mediaan RV): dit is ongeveer de
  temperatuur waar een nat, verdampend laagje naartoe koelt. Bij droge lucht kan het bij +0,5 °C al
  aanvriezen; bij 95 % RV zit hij vrijwel op de luchttemperatuur;
- de **KNMI Harmonie-verwachting** (via Open-Meteo) als stippellijn, plus het verwachte minimum
  tot morgen 10:00 met dauwpunt, wind en bewolking (heldere, windstille nacht = extra uitstraling);
- een **kaart** met alle stations, gekleurd op temperatuur, en een tabel. Klik op een station om
  zijn eigen lijn in de grafiek te zien. Per bron aan/uit te zetten voor het gemiddelde.

## Bronnen

| Bron | Wat | Sleutel |
|---|---|---|
| WOW-NL (KNMI + KMI, API v2) | burger- én officiële stations, ~elke 10 min | geen |
| Sensor.Community | hobby-sensoren (BME280/DHT22/SHT3x), alleen *outdoor* | geen |
| KNMI EDR API | officiële 10-minutendata (De Bilt ligt op ~13,5 km) | gratis, registreren op developer.dataplatform.knmi.nl |
| Open-Meteo `knmi_seamless` | Harmonie-verwachting voor het middelpunt | geen |

Bij de eerste keer dat een WOW-station gezien wordt haalt de app zijn recente historie op
(`/site/{id}/graph`); KNMI krijgt 48 uur backfill. Sensor.Community levert alleen de laatste
minuten, die tijdlijn bouwt zich vanzelf op.

## Draaien

```bash
docker compose up -d --build     # http://localhost:8000
# of zonder docker:
pip install -r requirements.txt
uvicorn app.main:app --port 8000
```

Kubernetes: `k8s/ijsweer.yaml` (1 replica + PVC; zet je image en eventueel de KNMI-key).

## Instellingen (env)

| Variabele | Standaard |
|---|---|
| `CENTER_LAT` / `CENTER_LON` / `CENTER_NAME` | 52.0330 / 5.3470 / Doorn — zet op de ijsbaan |
| `RADIUS_KM` | 15 |
| `KNMI_RADIUS_KM` | = RADIUS_KM (zet op 21 om ook Cabauw mee te nemen) |
| `KNMI_EDR_API_KEY` | leeg = KNMI-bron overgeslagen |
| `POLL_SECONDS` | 300 |
| `RETENTION_DAYS` | 30 |
| `SOURCES` | `wow,sensorcommunity,knmi,forecast` |
| `WOW_BASE_URLS` | `https://wow.knmi.nl/api/v2,https://wow-nl.meteo.be/api/v2,https://wow.meteo.be/api/v2` |

API: `GET /api/data?hours=24` geeft stations, reeksen (per 10 min), verwachting en bronstatus.

## Test

`python -m tests.test_collectors` draait alle collectors tegen nagebootste API-antwoorden
en controleert de API (geen netwerk nodig).

## Kwaliteitscontrole en weging

- Bij het ophalen: binnensensoren en onmogelijke waarden (< −35 of > 40 °C) gaan eruit.
- Buurcontrole per 10 minuten (naar CrowdQC+ en MET Norway/TITAN): elke meting wordt vergeleken met de
  mediaan van de buren binnen 3 km (minstens 5; anders de 5 dichtstbijzijnde binnen 8 km).
  Robuuste z-score = afwijking / max(1 °C; robuuste spreiding van de buren). Afgekeurd bij z > +2 (te warm)
  of z < −3 (te koud). Te koud mag meer, omdat bijna alle fouten van burgerstations te warm meten
  (zon, muur, eigen opwarming), terwijl een koude plek in een heldere nacht meestal echt is.
- Stations zonder 5 buren binnen 8 km worden niet getest en tellen gewoon mee.
- Per station afgekeurd bij: > 50 % van de metingen afgekeurd (binnen, kapot of warmtebron), of 6 uur lang
  dezelfde waarde (vastgelopen sensor). Zon op een deel van de dag kost alleen die metingen, niet het station.
- Officiële stations die zowel via WOW als via KNMI binnenkomen tellen één keer (de KNMI-versie).
- Gemiddelde: alleen stations binnen de gekozen straal rond de ijsbaan (standaard 8 km), gewogen naar bron
  (KNMI 1,5 · WOW 1 · Sensor.Community 0,5) en naar afstand (1/afstand², binnen 1,5 km gelijk).
  De statuskolom toont per station of en hoe zwaar het meetelt.

## Kanttekeningen

- Burgerstations zijn niet gekalibreerd en vaak slecht afgeschermd (muur, zon, dak). Overdag
  meten ze vaak te warm; ‘s nachts meestal redelijk. De buurcontrole vangt de grootste uitschieters.
- Een ijsbaan in een open veld koelt ‘s nachts sterker af dan een station in de bebouwde kom.
  Voor de beste waarde: een eigen station op de baan zetten en aanmelden bij WOW-NL — dan
  verschijnt het hier automatisch.

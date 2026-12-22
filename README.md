# Skitourenplaner Südtirol & Stubaier Alpen

Offline-fähige Web-App (PWA) mit MapLibre GL JS, PMTiles, LiDAR-Hangneigung/Exposition, CAAMLv6-Lawinenbericht-Filter (`lawinen.report`), Sonnenstands-Simulation, Wildruhezonen-Warnung und GPX-Tourenplanung.

## Schnellstart
1. Pipeline testen:
   `source .venv/bin/activate && pytest -v pipeline/tests/`
2. Echte LiDAR-DTMs prüfen & packen:
   `python pipeline/inspect_dem.py data/raw/*.tif`
   `python pipeline/build_region_pack.py --name "stubai-brenner" --inputs data/raw/*.tif --bbox W S E N --res 2.5 --sync-web`
3. Echten Lawinenbericht laden (Endpoints aus aktueller Open-Data-Doku von lawinen.report):
   `python pipeline/update_avalanche.py --caaml-url "<URL>" --regions-url "<URL>" --sync-web`
4. Web-App bauen & lokal testen:
   `cd web && npm install && npm run build && npm run preview`

## Hosting für Freunde (Checkliste)
- HTTPS ist Pflicht für Service Worker, Offline-Speicher und GPS.
- Statischer Host muss HTTP Range Requests unterstützen (für `.pmtiles`).
- Dateien > 100 MB nicht ins Git-Repo legen, sondern auf Object Storage hosten oder in kleinere Tal-Pakete teilen.
- Bei jedem Einsatz Quellenangaben prüfen: Autonome Provinz Bozen (Open Data), Land Tirol (data.gv.at / tiris), OpenStreetMap (ODbL), Euregio (`lawinen.report`).

## Sicherheitshinweis
Die App ersetzt niemals das Lesen des vollständigen Originalberichts auf lawinen.report, lokale Einschätzung im Gelände oder amtliche Sperrgebiets-/Wildruhezonenkarten. Die Sonnenstands-Simulation prüft die Eigen-Exposition des Hangs, noch ohne Fernhorizont-Verschattung durch Nachbargipfel.

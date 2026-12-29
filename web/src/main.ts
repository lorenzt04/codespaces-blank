import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { PMTiles } from "pmtiles";
import "./styles.css";
import {
  matchPointToBulletin,
  validateCaamlAndRegions,
  type CaamlData,
  type MicroRegionsGeoJson,
  type SyncMeta,
  type TimePeriod
} from "./avalancheMatcher";
import {
  analyzeTrack,
  fetchOsmOverlay,
  parseGpx,
  renderProfileSvg,
  type OsmOverlayBundle
} from "./gpxAndOverpass";
import {
  BlobPMTilesSource,
  clearOfflineStore,
  deleteOfflineItem,
  estimateStorage,
  getOfflineItem,
  listOfflineRecords,
  putOfflineItem,
  requestPersistentStorage
} from "./offlineStore";
import {
  buildGpxXml,
  computeSolarPosition,
  computeSunWindow,
  estimateAscentMinutes,
  evaluateSlopeSolar,
  findZonesAlongRoute,
  findZonesAtPoint,
  formatMinutesHHMM,
  type ZoneFeatureCollection
} from "./solarAndRoute";
import { ASPECT_LABELS_DE, slopeClassBadge, TerrainSampler } from "./terrainSampler";
import { setupOverviewController } from "./avalancheOverview";
import { SKI_PISTE_LAYER_IDS, setupSkipistenLayer } from "./pisteLayer";
import { setupNordicMode } from "./nordicMode";
import { setupIdeasMode } from "./ideasMode";
import { setupWeatherPanel } from "./weatherPanel";
import { setupWebcamLayer } from "./webcamLayer";
import { setupToursMode } from "./toursMode";

const EMPTY_PNG_BYTES = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0)
);

const LS_CAAML_URL = "skitour.caamlUrl";
const LS_REGIONS_URL = "skitour.regionsUrl";
const LS_TREELINE = "skitour.treelineM";
const LS_ACTIVE_REGION = "skitour.activeRegion";
const LS_REGION_MANIFEST = "skitour.regionManifest";

interface RegionPack {
  slug: string;
  name: string;
  subtitle: string;
  bbox_wgs84: [number, number, number, number];
  terrain_url: string;
  slope_url: string;
  terrain_mb: number;
  slope_mb: number;
  tiles: number;
  quant_m: number;
  min_zoom: number;
  max_zoom: number;
  elev_min_m: number;
  elev_max_m: number;
}

interface RegionManifest {
  attribution: string;
  generated_at: string;
  default_region: string;
  regions: RegionPack[];
}

function buildRegionOutlinesFc(manifest: RegionManifest): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: manifest.regions.map((r) => {
      const [w, so, e, n] = r.bbox_wgs84;
      return {
        type: "Feature",
        properties: { slug: r.slug, name: r.name },
        geometry: { type: "Polygon", coordinates: [[[w, so], [e, so], [e, n], [w, n], [w, so]]] }
      };
    })
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showError(msg: string): void {
  const el = document.getElementById("error-banner");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
}

function formatIsoLocal(iso: string | null): string {
  if (!iso) return "unbekannt";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}

function todayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m} min`;
}

function compassSvg(aspectDeg: number | null): string {
  if (aspectDeg === null) {
    return `<svg width="24" height="24" viewBox="0 0 48 48" aria-hidden="true">
      <circle cx="24" cy="24" r="18" fill="none" stroke="#64748b" stroke-width="3"/>
      <circle cx="24" cy="24" r="4" fill="#94a3b8"/>
    </svg>`;
  }
  return `<svg width="24" height="24" viewBox="0 0 48 48" aria-hidden="true">
    <circle cx="24" cy="24" r="19" fill="none" stroke="#475569" stroke-width="2.5"/>
    <g transform="rotate(${aspectDeg.toFixed(1)} 24 24)">
      <path d="M24 7 L31 28 L24 24 L17 28 Z" fill="#38bdf8"/>
      <path d="M24 41 L28 29 L24 25 L20 29 Z" fill="#64748b"/>
    </g>
  </svg>`;
}

function updateBadge(meta: SyncMeta, caaml: CaamlData): void {
  const badge = document.getElementById("data-badge");
  if (!badge) return;

  let latestEndMs = NaN;
  for (const b of caaml.bulletins ?? []) {
    const end = b.validTime?.endTime;
    if (!end) continue;
    const ms = Date.parse(end);
    if (Number.isFinite(ms) && (!Number.isFinite(latestEndMs) || ms > latestEndMs)) {
      latestEndMs = ms;
    }
  }
  const expired = Number.isFinite(latestEndMs) && Date.now() > latestEndMs;

  badge.className = "demo-pill";
  if (expired) {
    badge.classList.add("expired");
    badge.textContent = "BERICHT ABGELAUFEN";
  } else if (meta.source === "live" && !meta.is_demo) {
    badge.classList.add("live");
    badge.textContent = "LIVE-DATEN";
  } else if (meta.source === "file" && !meta.is_demo) {
    badge.classList.add("file");
    badge.textContent = "DATEI-IMPORT";
  } else {
    badge.textContent = "DEMO-DATEN";
  }
}

async function refreshOfflineStatusText(): Promise<void> {
  const el = document.getElementById("offline-status");
  if (!el) return;
  try {
    const [recs, est] = await Promise.all([listOfflineRecords(), estimateStorage()]);
    const totalMb = recs.reduce((s, r) => s + r.sizeBytes, 0) / (1024 * 1024);
    const pText = est.persisted ? "geschützt" : "standard";
    const regionCount = recs.filter((r) => r.key.startsWith("terrain:")).length;
    const hasOv = recs.some((r) => r.key === "overview_terrain");
    if (recs.length === 0) {
      el.textContent = `Noch nichts offline gesichert (Browser-Quote: ${est.quotaMb.toFixed(0)} MB, ${pText}).`;
    } else {
      const rLabel = regionCount === 1 ? "1 Region" : `${regionCount} Regionen`;
      const ovText = hasOv ? ", inkl. Übersicht" : "";
      el.textContent = `Offline: ${rLabel}${ovText} (${totalMb.toFixed(1)} MB, Quote ${est.quotaMb.toFixed(0)} MB, ${pText}).`;
    }
  } catch {
    el.textContent = "Offline-Speicherstatus nicht verfügbar.";
  }
}

async function openPmtilesUrl(url: string, fallbackKey: string): Promise<PMTiles> {
  const rangeArchive = new PMTiles(url);
  try {
    await rangeArchive.getHeader();
    return rangeArchive;
  } catch (rangeErr) {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`${fallbackKey}.pmtiles konnte nicht geladen werden (HTTP ${resp.status}).`);
    }
    const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/html")) {
      throw new Error(
        `${fallbackKey}.pmtiles wurde als HTML ausgeliefert – Datei fehlt vermutlich in web/public/data/.`
      );
    }
    const blob = await resp.blob();
    const blobArchive = new PMTiles(new BlobPMTilesSource(blob, `${fallbackKey}-http-blob`));
    try {
      await blobArchive.getHeader();
    } catch {
      const msg = rangeErr instanceof Error ? rangeErr.message : String(rangeErr);
      throw new Error(`${fallbackKey}.pmtiles ungültig oder kein Byte-Serving (${msg}).`);
    }
    return blobArchive;
  }
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 4000): Promise<T> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const sep = url.includes("?") ? "&" : "?";
    const resp = await fetch(`${url}${sep}_=${Date.now()}`, {
      cache: "no-store",
      signal: ctrl.signal
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

async function bootstrap(): Promise<void> {
  const manifestUrl = new URL("./data/regions/manifest.json", window.location.href).href;
  const overviewTerrainUrl = new URL("./data/regions/overview_terrain.pmtiles", window.location.href).href;
  const overviewSlopeUrl = new URL("./data/regions/overview_slope.pmtiles", window.location.href).href;
  const caamlUrl = new URL("./data/caaml_v6.json", window.location.href).href;
  const regionsUrl = new URL("./data/micro_regions.geojson", window.location.href).href;
  const metaUrl = new URL("./data/sync_meta.json", window.location.href).href;

  let regionManifest: RegionManifest | null = null;
  try {
    regionManifest = await fetchJsonWithTimeout<RegionManifest>(manifestUrl, 5000);
    localStorage.setItem(LS_REGION_MANIFEST, JSON.stringify(regionManifest));
  } catch {
    const cachedManifest = localStorage.getItem(LS_REGION_MANIFEST);
    if (cachedManifest) {
      try {
        regionManifest = JSON.parse(cachedManifest) as RegionManifest;
      } catch {
        regionManifest = null;
      }
    }
  }
  if (!regionManifest || !Array.isArray(regionManifest.regions) || regionManifest.regions.length === 0) {
    throw new Error("Regionen-Manifest (data/regions/manifest.json) konnte nicht geladen werden.");
  }

  const [offCaaml, offRegions, offMeta, offOsm, offZones, offOvTerrain, offOvSlope, allOffRecs] = await Promise.all([
    getOfflineItem("caaml").catch(() => null),
    getOfflineItem("regions").catch(() => null),
    getOfflineItem("meta").catch(() => null),
    getOfflineItem("osm").catch(() => null),
    getOfflineItem("zones").catch(() => null),
    getOfflineItem("overview_terrain").catch(() => null),
    getOfflineItem("overview_slope").catch(() => null),
    listOfflineRecords().catch(() => [])
  ]);

  const cachedSlugs = new Set(
    allOffRecs.filter((r) => r.key.startsWith("terrain:")).map((r) => r.key.slice("terrain:".length))
  );
  const savedSlug = localStorage.getItem(LS_ACTIVE_REGION);
  let activeRegion: RegionPack =
    regionManifest.regions.find((r) => r.slug === savedSlug) ??
    regionManifest.regions.find((r) => r.slug === regionManifest.default_region) ??
    regionManifest.regions[0];
  if (!navigator.onLine && !cachedSlugs.has(activeRegion.slug)) {
    const offlineFallback = regionManifest.regions.find((r) => cachedSlugs.has(r.slug));
    if (offlineFallback) activeRegion = offlineFallback;
  }
  localStorage.setItem(LS_ACTIVE_REGION, activeRegion.slug);

  let terrainUrl = new URL(activeRegion.terrain_url, window.location.href).href;
  let slopeUrl = new URL(activeRegion.slope_url, window.location.href).href;
  const [offTerrain, offSlope] = await Promise.all([
    getOfflineItem(`terrain:${activeRegion.slug}`).catch(() => null),
    getOfflineItem(`slope:${activeRegion.slug}`).catch(() => null)
  ]);
  let currentTerrainBlob: Blob | undefined = offTerrain?.blob;
  let currentSlopeBlob: Blob | undefined = offSlope?.blob;
  let currentOvTerrainBlob: Blob | undefined = offOvTerrain?.blob;
  let currentOvSlopeBlob: Blob | undefined = offOvSlope?.blob;

  let [terrainArchive, slopeArchive, overviewTerrainArchive, overviewSlopeArchive] = await Promise.all([
    currentTerrainBlob
      ? Promise.resolve(new PMTiles(new BlobPMTilesSource(currentTerrainBlob, `terrain-off-${activeRegion.slug}`)))
      : openPmtilesUrl(terrainUrl, `terrain-${activeRegion.slug}`),
    currentSlopeBlob
      ? Promise.resolve(new PMTiles(new BlobPMTilesSource(currentSlopeBlob, `slope-off-${activeRegion.slug}`)))
      : openPmtilesUrl(slopeUrl, `slope-${activeRegion.slug}`),
    currentOvTerrainBlob
      ? Promise.resolve(new PMTiles(new BlobPMTilesSource(currentOvTerrainBlob, "ov-terrain-off")))
      : openPmtilesUrl(overviewTerrainUrl, "ov-terrain").catch(() => null),
    currentOvSlopeBlob
      ? Promise.resolve(new PMTiles(new BlobPMTilesSource(currentOvSlopeBlob, "ov-slope-off")))
      : openPmtilesUrl(overviewSlopeUrl, "ov-slope").catch(() => null)
  ]);

  const overviewBounds: [[number, number], [number, number]] = [
    [
      Math.min(...regionManifest.regions.map((r) => r.bbox_wgs84[0])),
      Math.min(...regionManifest.regions.map((r) => r.bbox_wgs84[1]))
    ],
    [
      Math.max(...regionManifest.regions.map((r) => r.bbox_wgs84[2])),
      Math.max(...regionManifest.regions.map((r) => r.bbox_wgs84[3]))
    ]
  ];

  const fallbackMeta: SyncMeta = {
    source: "demo",
    is_demo: true,
    fetched_at: new Date().toISOString()
  };

  const safeParse = <T>(raw: string | undefined): T | null => {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  };

  let loadedCaaml = safeParse<CaamlData>(offCaaml?.text);
  let loadedRegions = safeParse<MicroRegionsGeoJson>(offRegions?.text);
  let loadedMeta = safeParse<SyncMeta>(offMeta?.text);
  let autoUpdatedNote = "";

  if (navigator.onLine) {
    try {
      const remoteMeta = await fetchJsonWithTimeout<SyncMeta>(metaUrl, 4000);
      const localMs = loadedMeta?.fetched_at ? Date.parse(loadedMeta.fetched_at) : NaN;
      const remoteMs = remoteMeta.fetched_at ? Date.parse(remoteMeta.fetched_at) : NaN;
      const upgradingFromDemo = Boolean(loadedMeta?.is_demo) && !remoteMeta.is_demo;
      const remoteIsNewer =
        Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs > localMs);
      const shouldUpdateMeta =
        !loadedMeta || (!remoteMeta.is_demo && (upgradingFromDemo || remoteIsNewer));

      if (!loadedCaaml || shouldUpdateMeta) {
        const freshCaaml = await fetchJsonWithTimeout<CaamlData>(caamlUrl, 8000);
        if (Array.isArray(freshCaaml.bulletins) && freshCaaml.bulletins.length > 0) {
          loadedCaaml = freshCaaml;
          loadedMeta = remoteMeta;
          const now = new Date().toISOString();
          const cStr = JSON.stringify(loadedCaaml);
          const mStr = JSON.stringify(loadedMeta);
          const saves: Array<Promise<unknown>> = [
            putOfflineItem({ key: "caaml", text: cStr, label: "CAAMLv6 (auto)", sizeBytes: cStr.length, updatedAt: now }),
            putOfflineItem({ key: "meta", text: mStr, label: "Sync-Meta", sizeBytes: mStr.length, updatedAt: now })
          ];
          if (!loadedRegions || upgradingFromDemo) {
            try {
              const freshRegions = await fetchJsonWithTimeout<MicroRegionsGeoJson>(regionsUrl, 8000);
              if (freshRegions.type === "FeatureCollection" && Array.isArray(freshRegions.features)) {
                loadedRegions = freshRegions;
                const rStr = JSON.stringify(loadedRegions);
                saves.push(
                  putOfflineItem({ key: "regions", text: rStr, label: "Mikroregionen", sizeBytes: rStr.length, updatedAt: now })
                );
              }
            } catch {
              // Bestehende Regionen behalten
            }
          }
          await Promise.all(saves).catch(() => undefined);
          if (shouldUpdateMeta && offCaaml?.text) {
            autoUpdatedNote = `Lawinenbericht automatisch aktualisiert (${formatIsoLocal(remoteMeta.fetched_at)}).`;
          }
        }
      }
    } catch {
      // Offline oder Timeout -> nahtlos auf IndexedDB zurückfallen
    }
  }

  if (!loadedCaaml) {
    loadedCaaml = await fetch(caamlUrl).then((r) => {
      if (!r.ok) throw new Error(`Lawinenbericht nicht gefunden (${r.status})`);
      return r.json() as Promise<CaamlData>;
    });
  }
  if (!loadedRegions) {
    loadedRegions = await fetch(regionsUrl).then((r) => {
      if (!r.ok) throw new Error(`Mikroregionen nicht gefunden (${r.status})`);
      return r.json() as Promise<MicroRegionsGeoJson>;
    });
  }
  if (!loadedMeta) {
    loadedMeta = await fetch(metaUrl)
      .then((r) => (r.ok ? (r.json() as Promise<SyncMeta>) : fallbackMeta))
      .catch(() => fallbackMeta);
  }

  if (!loadedCaaml) throw new Error("Lawinenbericht konnte nicht geladen werden.");
  if (!loadedRegions) throw new Error("Mikroregionen konnten nicht geladen werden.");
  let caaml: CaamlData = loadedCaaml;
  let regions: MicroRegionsGeoJson = loadedRegions;
  let syncMeta: SyncMeta = loadedMeta;
  let syncOverviewData: () => void = () => {};

  let cachedOsm: OsmOverlayBundle | null = null;
  if (offOsm?.text) {
    try {
      cachedOsm = JSON.parse(offOsm.text) as OsmOverlayBundle;
    } catch {
      cachedOsm = null;
    }
  }

  let zones: ZoneFeatureCollection = { type: "FeatureCollection", features: [] };
  if (offZones?.text) {
    try {
      const parsed = JSON.parse(offZones.text) as ZoneFeatureCollection;
      if (parsed.type === "FeatureCollection" && Array.isArray(parsed.features)) {
        zones = parsed;
      }
    } catch {
      zones = { type: "FeatureCollection", features: [] };
    }
  }

  let useCustomTerrain = false;
  let useCustomSlope = false;
  const regionPool = new Map<string, Promise<PMTiles>>();
  regionPool.set(`terrain:${activeRegion.slug}`, Promise.resolve(terrainArchive));
  regionPool.set(`slope:${activeRegion.slug}`, Promise.resolve(slopeArchive));

  function regionMargin(r: RegionPack, lon: number, lat: number): number {
    const [w, so, e, n] = r.bbox_wgs84;
    return Math.min(lon - w, e - lon, lat - so, n - lat);
  }

  function tileBoundsWgs84(z: number, x: number, y: number): [number, number, number, number] {
    const n = 2 ** z;
    const w = (x / n) * 360 - 180;
    const e = ((x + 1) / n) * 360 - 180;
    const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
    const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
    return [w, south, e, north];
  }

  function pickBestRegion(lon: number, lat: number, curSlug?: string): RegionPack | null {
    const cur = curSlug ? regionManifest!.regions.find((r) => r.slug === curSlug) : undefined;
    const curM = cur ? regionMargin(cur, lon, lat) : -Infinity;
    let best: RegionPack | null = null;
    let bestM = -Infinity;
    for (const r of regionManifest!.regions) {
      const m = regionMargin(r, lon, lat);
      if (m > bestM) { bestM = m; best = r; }
    }
    if (!best || bestM < 0) return null;
    if (cur && curM >= 0 && best.slug !== cur.slug && bestM - curM < 0.02) return cur;
    return best;
  }

  function getTileCandidates(z: number, x: number, y: number): RegionPack[] {
    const [tw, ts, te, tn] = tileBoundsWgs84(z, x, y);
    const clon = (tw + te) * 0.5;
    const clat = (ts + tn) * 0.5;
    const off = !navigator.onLine;
    return regionManifest!.regions
      .filter((r) => {
        const [rw, rs, re, rn] = r.bbox_wgs84;
        return re > tw && rw < te && rn > ts && rs < tn;
      })
      .map((r) => ({
        r,
        score:
          regionMargin(r, clon, clat) +
          (off && cachedSlugs.has(r.slug) ? 10 : 0) +
          (r.slug === activeRegion.slug ? 0.005 : 0)
      }))
      .sort((a, b) => b.score - a.score)
      .map((h) => h.r);
  }

  function getPooledArchive(reg: RegionPack, kind: "terrain" | "slope"): Promise<PMTiles> {
    const key = `${kind}:${reg.slug}` as `terrain:${string}` | `slope:${string}`;
    const hit = regionPool.get(key);
    if (hit) return hit;
    const pr = (async () => {
      const rec = await getOfflineItem(key).catch(() => null);
      if (rec?.blob) return new PMTiles(new BlobPMTilesSource(rec.blob, `${key}-off`));
      const url = new URL(kind === "terrain" ? reg.terrain_url : reg.slope_url, window.location.href).href;
      const arch = await openPmtilesUrl(url, key);
      await arch.getHeader();
      return arch;
    })();
    regionPool.set(key, pr);
    pr.catch(() => regionPool.delete(key));
    return pr;
  }

  const archives = new Map<string, PMTiles>();
  archives.set("terrain", terrainArchive);
  archives.set("slope", slopeArchive);
  if (overviewTerrainArchive) archives.set("overview-terrain", overviewTerrainArchive);
  if (overviewSlopeArchive) archives.set("overview-slope", overviewSlopeArchive);

  function computeEdgeSmearMask(data: Uint8ClampedArray, size = 256, minRun = 6): Uint8Array {
    const px = new Int32Array(size * size);
    for (let i = 0; i < size * size; i++) {
      const o = i * 4;
      px[i] = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
    }
    const mask = new Uint8Array(size * size);
    for (let cx = 0; cx < size; cx++) {
      const tv = px[cx];
      let rt = 1;
      while (rt < size && px[rt * size + cx] === tv) rt++;
      if (rt >= minRun) for (let ry = 0; ry < rt; ry++) mask[ry * size + cx] = 1;
      const bv = px[(size - 1) * size + cx];
      let rb = 1;
      while (rb < size && px[(size - 1 - rb) * size + cx] === bv) rb++;
      if (rb >= minRun) for (let ry = size - rb; ry < size; ry++) mask[ry * size + cx] = 1;
    }
    for (let ry = 0; ry < size; ry++) {
      const row = ry * size;
      const lv = px[row];
      let rl = 1;
      while (rl < size && px[row + rl] === lv) rl++;
      if (rl >= minRun) for (let cx = 0; cx < rl; cx++) mask[row + cx] = 1;
      const rv = px[row + size - 1];
      let rr = 1;
      while (rr < size && px[row + size - 1 - rr] === rv) rr++;
      if (rr >= minRun) for (let cx = size - rr; cx < size; cx++) mask[row + cx] = 1;
    }
    return mask;
  }

  function tileFullyInside(r: RegionPack, z: number, x: number, y: number, padDeg = 0.015): boolean {
    const [tw, ts, te, tn] = tileBoundsWgs84(z, x, y);
    const [rw, rs, re, rn] = r.bbox_wgs84;
    return tw >= rw + padDeg && te <= re - padDeg && ts >= rs + padDeg && tn <= rn - padDeg;
  }

  async function decodeTileBitmap(bytes: ArrayBuffer): Promise<ImageBitmap> {
    const blob = new Blob([bytes], { type: "image/png" });
    try {
      return await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    } catch {
      return await createImageBitmap(blob);
    }
  }

  async function mergeSeamTerrain(z: number, x: number, y: number, items: { reg: RegionPack; data: ArrayBuffer }[]): Promise<ArrayBuffer> {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const parts: { reg: RegionPack; data: Uint8ClampedArray; mask: Uint8Array }[] = [];
    for (const it of items) {
      const bmp = await decodeTileBitmap(it.data);
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bmp, 0, 0, size, size);
      bmp.close();
      const d = new Uint8ClampedArray(ctx.getImageData(0, 0, size, size).data);
      parts.push({ reg: it.reg, data: d, mask: computeEdgeSmearMask(d, size, 6) });
    }
    const [tw, ts, te, tn] = tileBoundsWgs84(z, x, y);
    const out = ctx.createImageData(size, size);
    const dst = out.data;
    for (let py = 0; py < size; py++) {
      const lat = tn - ((py + 0.5) / size) * (tn - ts);
      for (let px = 0; px < size; px++) {
        const lon = tw + ((px + 0.5) / size) * (te - tw);
        const i = py * size + px;
        let p1 = -1, m1 = -1e9, p2 = -1, m2 = -1e9;
        for (let k = 0; k < parts.length; k++) {
          const m = regionMargin(parts[k].reg, lon, lat);
          if (parts[k].mask[i] === 0 && m > -0.002 && m > m1) { m1 = m; p1 = k; }
          if (m > m2) { m2 = m; p2 = k; }
        }
        const win = p1 >= 0 ? p1 : p2;
        const o = i * 4;
        const sd = parts[win].data;
        dst[o] = sd[o];
        dst[o + 1] = sd[o + 1];
        dst[o + 2] = sd[o + 2];
        dst[o + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
    const blob = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error("PNG-Merge fehlgeschlagen"))), "image/png")
    );
    return await blob.arrayBuffer();
  }

  async function mergeSeamSlope(items: { reg: RegionPack; data: ArrayBuffer }[]): Promise<ArrayBuffer> {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, size, size);
    for (let k = items.length - 1; k >= 0; k--) {
      const bmp = await decodeTileBitmap(items[k].data);
      ctx.drawImage(bmp, 0, 0, size, size);
      bmp.close();
    }
    const blob = await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error("Slope-Merge fehlgeschlagen"))), "image/png")
    );
    return await blob.arrayBuffer();
  }

  maplibregl.addProtocol("localpm", async (params) => {
    const clean = params.url.replace("localpm://", "").split("?")[0];
    const [name, zStr, xStr, yStr] = clean.split("/");
    const z = Number(zStr), x = Number(xStr), y = Number(yStr);
    if ((name === "terrain" && !useCustomTerrain) || (name === "slope" && !useCustomSlope)) {
      if (z < 13) {
        const ov = archives.get(name === "terrain" ? "overview-terrain" : "overview-slope");
        const t = ov ? await ov.getZxy(z, x, y) : undefined;
        if (t) return { data: t.data.slice(0) };
        if (name === "slope") return { data: EMPTY_PNG_BYTES.slice().buffer };
        throw new Error(`Kachel außerhalb des Gebiets: ${z}/${x}/${y}`);
      }
      const cands = getTileCandidates(z, x, y);
      const interior = cands.find((r) => tileFullyInside(r, z, x, y));
      if (interior) {
        try {
          const arch = await getPooledArchive(interior, name as "terrain" | "slope");
          const t = await arch.getZxy(z, x, y);
          if (t) return { data: t.data.slice(0) };
        } catch {
          // Weiter mit Mehrfach-Suche
        }
      }
      const fetched: { reg: RegionPack; data: ArrayBuffer }[] = [];
      for (const reg of cands) {
        try {
          const arch = await getPooledArchive(reg, name as "terrain" | "slope");
          const t = await arch.getZxy(z, x, y);
          if (t) fetched.push({ reg, data: t.data.slice(0) });
        } catch {
          // Nächste Region versuchen
        }
      }
      if (fetched.length === 1) return { data: fetched[0].data };
      if (fetched.length > 1) {
        return {
          data: name === "terrain"
            ? await mergeSeamTerrain(z, x, y, fetched)
            : await mergeSeamSlope(fetched)
        };
      }
      if (name === "slope") return { data: EMPTY_PNG_BYTES.slice().buffer };
      throw new Error(`Kachel außerhalb des Gebiets: ${z}/${x}/${y}`);
    }
    const archive = archives.get(name);
    if (!archive) throw new Error(`Unbekanntes PMTiles-Archiv: ${name}`);
    const tile = await archive.getZxy(z, x, y);
    if (!tile) {
      if (name === "slope" || name === "overview-slope") return { data: EMPTY_PNG_BYTES.slice().buffer };
      throw new Error(`Kachel außerhalb des Gebiets: ${z}/${x}/${y}`);
    }
    return { data: tile.data.slice(0) };
  });

  let sampler = new TerrainSampler(terrainArchive);
  let [terrainHeader, slopeHeader] = await Promise.all([sampler.init(), slopeArchive.getHeader()]);

  let bounds: [[number, number], [number, number]] = [
    [terrainHeader.minLon, terrainHeader.minLat],
    [terrainHeader.maxLon, terrainHeader.maxLat]
  ];
  const emptyFc = { type: "FeatureCollection" as const, features: [] };

  let archiveVersion = 1;
  const makeTerrainSource = (v: number): maplibregl.RasterDEMSourceSpecification => ({
    type: "raster-dem",
    tiles: [`localpm://terrain/{z}/{x}/{y}?v=${v}`],
    encoding: "terrarium",
    tileSize: 256,
    minzoom: terrainHeader.minZoom,
    maxzoom: terrainHeader.maxZoom,
    bounds: useCustomTerrain ? [terrainHeader.minLon, terrainHeader.minLat, terrainHeader.maxLon, terrainHeader.maxLat] : [overviewBounds[0][0], overviewBounds[0][1], overviewBounds[1][0], overviewBounds[1][1]],
    attribution: "DGM 2,5 m Südtirol · Autonome Provinz Bozen – Amt für Landesplanung und Kartografie (CC0 1.0)"
  });

  const makeSlopeSource = (v: number): maplibregl.RasterSourceSpecification => ({
    type: "raster",
    tiles: [`localpm://slope/{z}/{x}/{y}?v=${v}`],
    tileSize: 256,
    minzoom: slopeHeader.minZoom,
    maxzoom: slopeHeader.maxZoom,
    bounds: useCustomSlope ? [slopeHeader.minLon, slopeHeader.minLat, slopeHeader.maxLon, slopeHeader.maxLat] : [overviewBounds[0][0], overviewBounds[0][1], overviewBounds[1][0], overviewBounds[1][1]]
  });

  const map = new maplibregl.Map({
    container: "map",
    center: [terrainHeader.centerLon, terrainHeader.centerLat],
    zoom: Math.max(12, terrainHeader.centerZoom),
    maxPitch: 75,
    style: {
      version: 8,
      sources: {
        osm: {
          type: "raster",
          tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
          tileSize: 256,
          maxzoom: 19,
          attribution: "© OpenStreetMap-Mitwirkende"
        },
        "terrain-dem-hillshade": makeTerrainSource(archiveVersion),
        "terrain-dem-3d": makeTerrainSource(archiveVersion),
        slope: makeSlopeSource(archiveVersion),
        regions: { type: "geojson", data: regions as unknown as GeoJSON.FeatureCollection },
        zones: { type: "geojson", data: zones as unknown as GeoJSON.FeatureCollection },
        pistes: { type: "geojson", data: (cachedOsm?.pistes ?? emptyFc) as unknown as GeoJSON.FeatureCollection },
        skitours: { type: "geojson", data: (cachedOsm?.skitours ?? emptyFc) as unknown as GeoJSON.FeatureCollection },
        trails: { type: "geojson", data: (cachedOsm?.trails ?? emptyFc) as unknown as GeoJSON.FeatureCollection },
        gpx: { type: "geojson", data: emptyFc },
        "route-line": { type: "geojson", data: emptyFc },
        "route-points": { type: "geojson", data: emptyFc }
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#1e293b" } },
        { id: "osm-layer", type: "raster", source: "osm", paint: { "raster-opacity": 0.9 } },
        {
          id: "hillshade-layer",
          type: "hillshade",
          source: "terrain-dem-hillshade",
          paint: {
            "hillshade-exaggeration": 0.55,
            "hillshade-shadow-color": "#0f172a",
            "hillshade-highlight-color": "#f8fafc"
          }
        },
        {
          id: "slope-layer",
          type: "raster",
          source: "slope",
          paint: { "raster-opacity": 0.72, "raster-resampling": "nearest" }
        },
        {
          id: "regions-outline",
          type: "line",
          source: "regions",
          paint: { "line-color": "#38bdf8", "line-width": 2, "line-dasharray": [4, 3], "line-opacity": 0.85 }
        },
        {
          id: "zones-fill",
          type: "fill",
          source: "zones",
          paint: { "fill-color": "#ef4444", "fill-opacity": 0.24 }
        },
        {
          id: "zones-outline",
          type: "line",
          source: "zones",
          paint: { "line-color": "#f87171", "line-width": 2, "line-dasharray": [3, 2] }
        },
        {
          id: "trails-layer",
          type: "line",
          source: "trails",
          paint: { "line-color": "#fb7185", "line-width": 2, "line-dasharray": [2, 2] }
        },
        { id: "pistes-layer", type: "line", source: "pistes", paint: { "line-color": "#38bdf8", "line-width": 3 } },
        { id: "skitours-layer", type: "line", source: "skitours", paint: { "line-color": "#a855f7", "line-width": 3.5 } },
        { id: "gpx-casing", type: "line", source: "gpx", paint: { "line-color": "#0f172a", "line-width": 7, "line-opacity": 0.85 } },
        { id: "gpx-line", type: "line", source: "gpx", paint: { "line-color": "#22d3ee", "line-width": 4 } },
        { id: "route-casing", type: "line", source: "route-line", paint: { "line-color": "#0f172a", "line-width": 7, "line-opacity": 0.9 } },
        { id: "route-line-layer", type: "line", source: "route-line", paint: { "line-color": "#fbbf24", "line-width": 4 } },
        {
          id: "route-points-layer",
          type: "circle",
          source: "route-points",
          paint: {
            "circle-radius": 6,
            "circle-color": ["match", ["get", "kind"], "start", "#22c55e", "end", "#ef4444", "#fbbf24"],
            "circle-stroke-width": 2,
            "circle-stroke-color": "#0f172a"
          }
        }
      ]
    }
  });

  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(
    new maplibregl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true },
      trackUserLocation: true
    }),
    "top-right"
  );
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: "metric" }), "bottom-right");

  let activePeriod: TimePeriod = "all_day";
  let is3d = false;
  let planningMode = false;
  let plannedCoords: number[][] = [];
  let lastPoint: { lon: number; lat: number } | null = null;
  let marker: maplibregl.Marker | null = null;
  let treelineM = Number(localStorage.getItem(LS_TREELINE) || "1900");
  if (!Number.isFinite(treelineM) || treelineM < 1000) treelineM = 1900;

  const dateInput = document.getElementById("inp-sun-date") as HTMLInputElement;
  const timeSlider = document.getElementById("rng-sun-time") as HTMLInputElement;
  const lblSunTime = document.getElementById("lbl-sun-time")!;
  const chkSunHill = document.getElementById("chk-sun-hillshade") as HTMLInputElement;
  const sunStatusEl = document.getElementById("sun-status")!;
  dateInput.value = todayLocalIso();

  function getSelectedDate(): Date {
    const [y, m, d] = (dateInput.value || todayLocalIso()).split("-").map(Number);
    const min = Number(timeSlider.value);
    return new Date(y, m - 1, d, Math.floor(min / 60), min % 60, 0);
  }

  function applySunToHillshade(): void {
    const dt = getSelectedDate();
    lblSunTime.textContent = formatMinutesHHMM(Number(timeSlider.value));
    const sun = computeSolarPosition(terrainHeader.centerLat, terrainHeader.centerLon, dt);

    if (sun.elevationDeg <= 0) {
      sunStatusEl.textContent = `Sonne unter Horizont (${sun.elevationDeg.toFixed(1)}°)`;
    } else {
      sunStatusEl.textContent = `Azimut ${Math.round(sun.azimuthDeg)}° · Höhe ${sun.elevationDeg.toFixed(1)}°`;
    }

    if (!map.getLayer("hillshade-layer")) return;
    if (chkSunHill.checked) {
      map.setPaintProperty("hillshade-layer", "hillshade-illumination-anchor", "map");
      map.setPaintProperty("hillshade-layer", "hillshade-illumination-direction", Math.round(sun.azimuthDeg));
      map.setPaintProperty("hillshade-layer", "hillshade-exaggeration", sun.elevationDeg <= 0 ? 0.25 : 0.6);
    } else {
      map.setPaintProperty("hillshade-layer", "hillshade-illumination-anchor", "viewport");
      map.setPaintProperty("hillshade-layer", "hillshade-illumination-direction", 335);
      map.setPaintProperty("hillshade-layer", "hillshade-exaggeration", 0.55);
    }
  }

  const selRegion = document.getElementById("sel-region") as HTMLSelectElement;
  const regionStatusEl = document.getElementById("region-status")!;
  const updateRegionUi = async (): Promise<void> => {
    const recs = await listOfflineRecords().catch(() => []);
    const saved = new Set(
      recs.filter((r) => r.key.startsWith("terrain:")).map((r) => r.key.slice("terrain:".length))
    );
    selRegion.innerHTML = "";
    for (const r of regionManifest!.regions) {
      const opt = document.createElement("option");
      opt.value = r.slug;
      const tag = saved.has(r.slug) ? " [offline]" : "";
      opt.textContent = `${r.name} (${(r.terrain_mb + r.slope_mb).toFixed(1)} MiB)${tag}`;
      if (r.slug === activeRegion.slug) opt.selected = true;
      selRegion.appendChild(opt);
    }
    const offTag = saved.has(activeRegion.slug) ? " · offline verfügbar" : " · online-Streaming";
    regionStatusEl.textContent = `${activeRegion.subtitle} · ${activeRegion.elev_min_m}–${activeRegion.elev_max_m} m${offTag}`;
  };
  void updateRegionUi();

  map.on("load", async () => {
    if (map.getLayer("hillshade-layer")) map.setLayerZoomRange("hillshade-layer", useCustomTerrain ? terrainHeader.minZoom : 13, 24);
    if (map.getLayer("slope-layer")) map.setLayerZoomRange("slope-layer", useCustomSlope ? slopeHeader.minZoom : 13, 24);
    const chkHillEl = document.getElementById("chk-hillshade") as HTMLInputElement;
    const chkSlopeEl = document.getElementById("chk-slope") as HTMLInputElement;
    const rngOpEl = document.getElementById("rng-slope-opacity") as HTMLInputElement;

    if (overviewTerrainArchive) {
      const oh = await overviewTerrainArchive.getHeader();
      map.addSource("overview-terrain", {
        type: "raster-dem",
        tiles: ["localpm://overview-terrain/{z}/{x}/{y}"],
        encoding: "terrarium",
        tileSize: 256,
        minzoom: oh.minZoom,
        maxzoom: oh.maxZoom,
        bounds: [oh.minLon, oh.minLat, oh.maxLon, oh.maxLat]
      });
      const beforeH = map.getLayer("hillshade-layer") ? "hillshade-layer" : "regions-outline";
      map.addLayer(
        {
          id: "overview-hillshade-layer",
          type: "hillshade",
          source: "overview-terrain",
          minzoom: oh.minZoom,
          maxzoom: 13,
          layout: { visibility: chkHillEl.checked ? "visible" : "none" },
          paint: {
            "hillshade-exaggeration": 0.5,
            "hillshade-illumination-anchor": "viewport",
            "hillshade-illumination-direction": 335,
            "hillshade-shadow-color": "#0f172a",
            "hillshade-highlight-color": "#f8fafc"
          }
        },
        beforeH
      );
    }
    if (overviewSlopeArchive) {
      const osh = await overviewSlopeArchive.getHeader();
      map.addSource("overview-slope", {
        type: "raster",
        tiles: ["localpm://overview-slope/{z}/{x}/{y}"],
        tileSize: 256,
        minzoom: osh.minZoom,
        maxzoom: osh.maxZoom,
        bounds: [osh.minLon, osh.minLat, osh.maxLon, osh.maxLat]
      });
      const beforeS = map.getLayer("slope-layer") ? "slope-layer" : "regions-outline";
      map.addLayer(
        {
          id: "overview-slope-layer",
          type: "raster",
          source: "overview-slope",
          minzoom: osh.minZoom,
          maxzoom: 13,
          layout: { visibility: chkSlopeEl.checked ? "visible" : "none" },
          paint: { "raster-opacity": Number(rngOpEl.value), "raster-resampling": "nearest" }
        },
        beforeS
      );
    }

    map.addSource("region-packs", { type: "geojson", data: buildRegionOutlinesFc(regionManifest!) });
    map.addLayer({
      id: "region-packs-line",
      type: "line",
      source: "region-packs",
      paint: { "line-color": "#38bdf8", "line-width": 1.1, "line-dasharray": [2, 2], "line-opacity": 0.6 }
    });
    map.addLayer({
      id: "region-packs-active",
      type: "line",
      source: "region-packs",
      filter: ["==", ["get", "slug"], activeRegion.slug],
      paint: { "line-color": "#0284c7", "line-width": 2.4, "line-opacity": 0.95 }
    });

    chkHillEl.addEventListener("change", () => {
      if (map.getLayer("overview-hillshade-layer")) {
        map.setLayoutProperty("overview-hillshade-layer", "visibility", chkHillEl.checked ? "visible" : "none");
      }
    });
    chkSlopeEl.addEventListener("change", () => {
      if (map.getLayer("overview-slope-layer")) {
        map.setLayoutProperty("overview-slope-layer", "visibility", chkSlopeEl.checked ? "visible" : "none");
      }
    });
    rngOpEl.addEventListener("input", () => {
      if (map.getLayer("overview-slope-layer")) {
        map.setPaintProperty("overview-slope-layer", "raster-opacity", Number(rngOpEl.value));
      }
    });

    setupNordicMode(map);
    setupWeatherPanel(map);
    setupWebcamLayer(map);
    setupToursMode(map);
    setupSkipistenLayer(map);
    const overviewCtrl = setupOverviewController({
      map,
      getData: () => ({ caaml, regions, treelineM }),
      regionsCheckboxId: 'chk-regions',
      onEnterPlanner: () => {
        if (is3d && map.getSource("terrain-dem-3d")) {
          map.setTerrain({ source: "terrain-dem-3d", exaggeration: 1.15 });
        }
      },
      onOpenRegionInPlanner: (_regionId, regBbox) => {
        if (!regBbox) return;
        const cLon = (regBbox[0][0] + regBbox[1][0]) * 0.5;
        const cLat = (regBbox[0][1] + regBbox[1][1]) * 0.5;
        const best = pickBestRegion(cLon, cLat, activeRegion.slug);
        if (best && best.slug !== activeRegion.slug) void syncActiveRegion(best, false);
        map.fitBounds(regBbox, { padding: 48, duration: 500 });
      }
    });
    const ideasCtrl = setupIdeasMode({
      getData: () => ({ caaml, regions, treelineM }),
      onOpenInPlanner: (lon, lat, zoom) => {
        overviewCtrl.applyMode("planner", false);
        if (lon !== null && lat !== null) {
          const best = pickBestRegion(lon, lat, activeRegion.slug);
          if (best && best.slug !== activeRegion.slug) void syncActiveRegion(best, false);
          map.flyTo({ center: [lon, lat], zoom: zoom ?? 12.5, duration: 550 });
        }
      },
      onOpenInNordic: (lon, lat, zoom) => {
        overviewCtrl.applyMode("nordic", false);
        if (lon !== null && lat !== null) {
          map.flyTo({ center: [lon, lat], zoom: zoom ?? 12, duration: 550 });
        } else {
          map.fitBounds([[10.35, 46.2], [12.26, 47.12]], { padding: { top: 68, bottom: 32, left: 32, right: 32 }, duration: 450 });
        }
      }
    });
    syncOverviewData = () => {
      overviewCtrl.refresh();
      ideasCtrl.refresh();
    };
    overviewCtrl.applyMode("overview", true);
    applySunToHillshade();
  });

  document.getElementById("btn-fit-all")!.addEventListener("click", () => {
    map.fitBounds(overviewBounds, { padding: 30, duration: 500 });
  });

  let switchSeq = 0;
  async function syncActiveRegion(nextReg: RegionPack, fly: boolean): Promise<void> {
    const seq = ++switchSeq;
    if (fly) {
      selRegion.disabled = true;
      regionStatusEl.textContent = `Lade ${nextReg.name} …`;
    }
    try {
      const [nextTArch, nextSArch, ntOff, nsOff] = await Promise.all([
        getPooledArchive(nextReg, "terrain"),
        getPooledArchive(nextReg, "slope"),
        getOfflineItem(`terrain:${nextReg.slug}`).catch(() => null),
        getOfflineItem(`slope:${nextReg.slug}`).catch(() => null)
      ]);
      if (seq !== switchSeq) return;
      const [th, sh] = await Promise.all([nextTArch.getHeader(), nextSArch.getHeader()]);
      if (seq !== switchSeq) return;
      activeRegion = nextReg;
      useCustomTerrain = false;
      useCustomSlope = false;
      terrainUrl = new URL(nextReg.terrain_url, window.location.href).href;
      slopeUrl = new URL(nextReg.slope_url, window.location.href).href;
      currentTerrainBlob = ntOff?.blob;
      currentSlopeBlob = nsOff?.blob;
      terrainArchive = nextTArch;
      slopeArchive = nextSArch;
      terrainHeader = th;
      slopeHeader = sh;
      bounds = [[th.minLon, th.minLat], [th.maxLon, th.maxLat]];
      archives.set("terrain", terrainArchive);
      archives.set("slope", slopeArchive);
      sampler = new TerrainSampler(terrainArchive);
      localStorage.setItem(LS_ACTIVE_REGION, activeRegion.slug);
      if (map.getLayer("region-packs-active")) {
        map.setFilter("region-packs-active", ["==", ["get", "slug"], activeRegion.slug]);
      }
      await updateRegionUi();
      if (fly) map.fitBounds(bounds, { padding: 40, duration: 500 });
    } catch (err) {
      if (seq === switchSeq && fly) {
        selRegion.value = activeRegion.slug;
        regionStatusEl.textContent = err instanceof Error ? `Wechsel fehlgeschlagen: ${err.message}` : "Region nicht verfügbar.";
      }
    } finally {
      if (fly) selRegion.disabled = false;
    }
  }

  selRegion.addEventListener("change", async () => {
    const nextReg = regionManifest!.regions.find((r) => r.slug === selRegion.value);
    if (!nextReg || nextReg.slug === activeRegion.slug) return;
    await syncActiveRegion(nextReg, true);
  });

  map.on("moveend", () => {
    if (document.body.classList.contains("mode-overview") || document.body.classList.contains("mode-nordic") || document.body.classList.contains("mode-ideas") || document.body.classList.contains("mode-tours") || useCustomTerrain || map.getZoom() < 10.5) return;
    const c = map.getCenter();
    const best = pickBestRegion(c.lng, c.lat, activeRegion.slug);
    if (best && best.slug !== activeRegion.slug) void syncActiveRegion(best, false);
  });

  updateBadge(syncMeta, caaml); syncOverviewData();
  void refreshOfflineStatusText();

  const inpTreeline = document.getElementById("inp-treeline") as HTMLInputElement;
  const inpCaamlUrl = document.getElementById("inp-caaml-url") as HTMLInputElement;
  const inpRegionsUrl = document.getElementById("inp-regions-url") as HTMLInputElement;
  inpTreeline.value = String(treelineM);
  inpCaamlUrl.value = localStorage.getItem(LS_CAAML_URL) || "";
  inpRegionsUrl.value = localStorage.getItem(LS_REGIONS_URL) || "";

  const slopeCard = document.getElementById("slope-card")!;
  const cardRegion = document.getElementById("card-region")!;
  const cardBody = document.getElementById("card-body")!;
  const hintPill = document.getElementById("hint-pill")!;
  const routeBar = document.getElementById("route-bar")!;
  const routeStatsEl = document.getElementById("route-stats")!;
  const btnRouteExport = document.getElementById("btn-route-export") as HTMLButtonElement;
  const btnPlan = document.getElementById("btn-plan")!;

  async function reloadRasterLayers(fitNewBounds: boolean): Promise<void> {
    archiveVersion++;
    [terrainHeader, slopeHeader] = await Promise.all([sampler.init(), slopeArchive.getHeader()]);
    bounds = [
      [terrainHeader.minLon, terrainHeader.minLat],
      [terrainHeader.maxLon, terrainHeader.maxLat]
    ];

    const chkSlope = (document.getElementById("chk-slope") as HTMLInputElement).checked;
    const chkHill = (document.getElementById("chk-hillshade") as HTMLInputElement).checked;
    const slopeOpacity = Number((document.getElementById("rng-slope-opacity") as HTMLInputElement).value);

    map.setTerrain(null);
    if (map.getLayer("hillshade-layer")) map.removeLayer("hillshade-layer");
    if (map.getLayer("slope-layer")) map.removeLayer("slope-layer");
    if (map.getSource("terrain-dem-hillshade")) map.removeSource("terrain-dem-hillshade");
    if (map.getSource("terrain-dem-3d")) map.removeSource("terrain-dem-3d");
    if (map.getSource("slope")) map.removeSource("slope");

    map.addSource("terrain-dem-hillshade", makeTerrainSource(archiveVersion));
    map.addSource("terrain-dem-3d", makeTerrainSource(archiveVersion));
    map.addSource("slope", makeSlopeSource(archiveVersion));

    map.addLayer(
      {
        id: "hillshade-layer",
        type: "hillshade",
        source: "terrain-dem-hillshade",
        minzoom: useCustomTerrain ? terrainHeader.minZoom : 13,
        layout: { visibility: chkHill ? "visible" : "none" },
        paint: {
          "hillshade-exaggeration": 0.55,
          "hillshade-shadow-color": "#0f172a",
          "hillshade-highlight-color": "#f8fafc"
        }
      },
      "regions-outline"
    );
    map.addLayer(
      {
        id: "slope-layer",
        type: "raster",
        source: "slope",
        minzoom: useCustomSlope ? slopeHeader.minZoom : 13,
        layout: { visibility: chkSlope ? "visible" : "none" },
        paint: { "raster-opacity": slopeOpacity, "raster-resampling": "nearest" }
      },
      "regions-outline"
    );
    applySunToHillshade();
    if (is3d) {
      map.setTerrain({ source: "terrain-dem-3d", exaggeration: 1.15 });
    }
    if (fitNewBounds) {
      map.fitBounds(bounds, { padding: 50, duration: 500 });
    }
  }

  async function refreshPlannedRoute(): Promise<void> {
    const lineFc =
      plannedCoords.length >= 2
        ? {
            type: "FeatureCollection" as const,
            features: [
              {
                type: "Feature" as const,
                properties: {},
                geometry: { type: "LineString" as const, coordinates: plannedCoords }
              }
            ]
          }
        : { type: "FeatureCollection" as const, features: [] };

    const ptsFc = {
      type: "FeatureCollection" as const,
      features: plannedCoords.map((c, idx) => ({
        type: "Feature" as const,
        properties: {
          idx: idx + 1,
          kind: idx === 0 ? "start" : idx === plannedCoords.length - 1 ? "end" : "mid"
        },
        geometry: { type: "Point" as const, coordinates: [c[0], c[1]] }
      }))
    };

    (map.getSource("route-line") as maplibregl.GeoJSONSource | undefined)?.setData(
      lineFc as unknown as GeoJSON.FeatureCollection
    );
    (map.getSource("route-points") as maplibregl.GeoJSONSource | undefined)?.setData(
      ptsFc as unknown as GeoJSON.FeatureCollection
    );

    btnRouteExport.disabled = plannedCoords.length < 2;
    if (plannedCoords.length === 0) {
      routeStatsEl.textContent = "Noch keine Wegpunkte gesetzt.";
      return;
    }
    if (plannedCoords.length === 1) {
      routeStatsEl.textContent = "Startpunkt gesetzt – tippe weitere Punkte entlang der Route.";
      return;
    }

    const stats = await analyzeTrack("Geplante Skitour", plannedCoords, sampler);
    const ascentMin = estimateAscentMinutes(stats.distanceKm, stats.ascentM);
    const maxStr = stats.maxSlopeDeg !== null ? `${stats.maxSlopeDeg.toFixed(1)}°` : "außerhalb DTM";
    const zoneHits = findZonesAlongRoute(plannedCoords, zones);
    const zoneWarn = zoneHits.length
      ? `<div class="warn-box critical" style="margin-top:6px">Schutzzone berührt: ${escapeHtml(zoneHits.join(", "))}</div>`
      : "";

    routeStatsEl.innerHTML = `
      <strong>${plannedCoords.length} Wegpunkte</strong> · ${stats.distanceKm.toFixed(2)} km<br/>
      ↑ ${stats.ascentM} m / ↓ ${stats.descentM} m · Richtwert Aufstieg: <strong>${formatDuration(ascentMin)}</strong><br/>
      Max. Neigung: <strong>${maxStr}</strong> · ≥30°: ${stats.pctOver30}% · ≥35°: ${stats.pctOver35}%
      ${zoneWarn}
      ${renderProfileSvg(stats.profile)}
    `;
  }

  async function inspectPoint(lon: number, lat: number): Promise<void> {
    lastPoint = { lon, lat };
    hintPill.classList.add("hidden");

    if (!marker) {
      const pinEl = document.createElement("div");
      pinEl.className = "tap-pin";
      marker = new maplibregl.Marker({ element: pinEl }).setLngLat([lon, lat]).addTo(map);
    } else {
      marker.setLngLat([lon, lat]);
    }

    slopeCard.classList.remove("hidden");
    const sample = await sampler.sample(lon, lat);
    if (!sample) {
      cardRegion.textContent = "Außerhalb des Geländemodells";
      cardBody.innerHTML = `<div class="warn-box critical">Für diese Koordinate sind keine lokalen Höhendaten in <code>terrain.pmtiles</code> vorhanden.</div>
        <div class="coords-line">${lat.toFixed(5)}° N, ${lon.toFixed(5)}° E</div>`;
      return;
    }

    const badge = slopeClassBadge(sample.slopeSmoothDeg);
    const av = matchPointToBulletin(
      lon,
      lat,
      sample.elevM,
      sample.aspectDeg,
      caaml,
      regions,
      activePeriod,
      treelineM
    );
    const zoneHits = findZonesAtPoint(lon, lat, zones);

    const selDate = getSelectedDate();
    const solar = evaluateSlopeSolar(lat, lon, sample.slopeSmoothDeg, sample.aspectDeg, selDate);
    const win = computeSunWindow(
      lat,
      lon,
      sample.slopeSmoothDeg,
      sample.aspectDeg,
      dateInput.value || todayLocalIso()
    );
    const winText =
      win.firstLitTime && win.lastLitTime
        ? `Tagesfenster: ${win.firstLitTime} – ${win.lastLitTime} Uhr (Peak ${win.peakTime ?? "—"}, ${win.peakPct}%)`
        : "Kein direkter Sonneneinfall an diesem Datum (Eigen-Exposition)";

    const solarHtml = `<div class="solar-box ${solar.isSunlit ? "" : "shade"}">
      <strong>Sonne ${escapeHtml(formatMinutesHHMM(Number(timeSlider.value)))} (${escapeHtml(dateInput.value)}):</strong> ${escapeHtml(solar.statusLabel)}<br/>
      <span style="font-size:11px;opacity:0.9">${escapeHtml(winText)}</span>
    </div>`;

    const zoneHtml = zoneHits
      .map(
        (z) =>
          `<div class="warn-box critical">SCHUTZ-/WILDRUHEZONE: <strong>${escapeHtml(z.name)}</strong>${z.info ? ` – ${escapeHtml(z.info)}` : ""}</div>`
      )
      .join("");

    cardRegion.textContent = av.regionName ?? "Keine Mikroregion";
    const sectorText = sample.aspectSector
      ? `${sample.aspectSector} · ${ASPECT_LABELS_DE[sample.aspectSector]}`
      : "Flach";
    const degText = sample.aspectDeg !== null ? `${Math.round(sample.aspectDeg)}°` : "—";

    const dangerHtml =
      av.maxDangerLevel !== null
        ? `<div class="danger-bar" style="background:${av.dangerBg};color:${av.dangerFg}">
            <span>Stufe ${av.maxDangerLevel} – ${escapeHtml(av.maxDangerLabel ?? "")}</span>
            <span style="font-size:11px;opacity:0.9">${activePeriod === "all_day" ? "Ganztägig" : activePeriod === "earlier" ? "Vormittag" : "Nachmittag"}</span>
          </div>`
        : `<div class="danger-bar" style="background:#334155;color:#f8fafc">Keine passende Gefahrenstufe</div>`;

    const warningsHtml = av.warnings
      .map(
        (w) =>
          `<div class="warn-box ${w.includes("ACHTUNG") || w.includes("außerhalb") ? "critical" : ""}">${escapeHtml(w)}</div>`
      )
      .join("");

    const problemsHtml =
      av.matchingProblems.length > 0
        ? `<div class="prob-list">${av.matchingProblems
            .map(
              (p) =>
                `<span class="prob-chip">${escapeHtml(p.label)} (${escapeHtml(p.elevationText)})</span>`
            )
            .join("")}</div>`
        : `<div class="status-text">Kein spezifisches Lawinenproblem für genau diese Höhe/Exposition aktiv.</div>`;

    const bulletinTextHtml =
      av.highlights || av.comment || av.snowpackComment
        ? `<div class="bulletin-text">
            ${av.highlights ? `<strong>${escapeHtml(av.highlights)}</strong><br/>` : ""}
            ${av.comment ? `<span>${escapeHtml(av.comment)}</span>` : ""}
            ${av.snowpackComment ? `<div style="margin-top:6px;color:#cbd5e1"><em>Schneedecke:</em> ${escapeHtml(av.snowpackComment)}</div>` : ""}
          </div>`
        : "";

    const srcNote = offTerrain?.blob ? "IndexedDB offline" : "Lokal / Host";

    cardBody.innerHTML = `
      <div class="metrics-grid">
        <div class="metric-box" style="background:${badge.bg};color:${badge.fg};border-color:transparent">
          <div class="metric-label" style="color:${badge.fg};opacity:0.8">Steilheit</div>
          <div class="metric-value">${sample.slopeSmoothDeg.toFixed(1)}°</div>
          <div class="metric-sub" style="color:${badge.fg};opacity:0.85">lokal ${sample.slopeRawDeg.toFixed(1)}°</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">Höhe</div>
          <div class="metric-value">${Math.round(sample.elevM)} m</div>
          <div class="metric-sub">z${sample.zoom} (${sample.mPerPx.toFixed(1)} m/px)</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">Exposition</div>
          <div class="aspect-wrap">${compassSvg(sample.aspectDeg)}<strong>${degText}</strong></div>
          <div class="metric-sub">${sectorText}</div>
        </div>
      </div>
      ${zoneHtml}
      ${solarHtml}
      ${dangerHtml}
      ${warningsHtml}
      ${problemsHtml}
      ${bulletinTextHtml}
      <div class="bulletin-meta">
        <span>Gültig bis: ${escapeHtml(formatIsoLocal(av.validUntil))}</span>
        <a href="https://lawinen.report" target="_blank" rel="noopener">lawinen.report ↗</a>
      </div>
      <div class="coords-line">${lat.toFixed(5)}° N, ${lon.toFixed(5)}° E · Quelle: ${srcNote}</div>
    `;
  }

  map.on("click", (e) => {
    if (document.body.classList.contains("mode-overview") || document.body.classList.contains("mode-nordic") || document.body.classList.contains("mode-ideas") || document.body.classList.contains("mode-tours")) return;
    if (planningMode) {
      plannedCoords.push([e.lngLat.lng, e.lngLat.lat]);
      void refreshPlannedRoute();
      return;
    }
    void inspectPoint(e.lngLat.lng, e.lngLat.lat);
  });

  // UI-Steuerung
  const layerPanel = document.getElementById("layer-panel")!;
  document.getElementById("btn-layers")!.addEventListener("click", () => layerPanel.classList.toggle("hidden"));
  document.getElementById("btn-close-layers")!.addEventListener("click", () => layerPanel.classList.add("hidden"));
  document.getElementById("btn-close-card")!.addEventListener("click", () => slopeCard.classList.add("hidden"));
  document.getElementById("btn-fit")!.addEventListener("click", () => map.fitBounds(bounds, { padding: 50, duration: 500 }));

  const setPlanningMode = (active: boolean) => {
    planningMode = active;
    btnPlan.classList.toggle("active", active);
    routeBar.classList.toggle("hidden", !active);
    if (active) {
      slopeCard.classList.add("hidden");
      hintPill.classList.add("hidden");
    }
  };
  btnPlan.addEventListener("click", () => setPlanningMode(!planningMode));
  document.getElementById("btn-close-plan")!.addEventListener("click", () => setPlanningMode(false));

  document.getElementById("btn-route-undo")!.addEventListener("click", () => {
    plannedCoords.pop();
    void refreshPlannedRoute();
  });
  document.getElementById("btn-route-clear")!.addEventListener("click", () => {
    plannedCoords = [];
    void refreshPlannedRoute();
  });
  btnRouteExport.addEventListener("click", async () => {
    if (plannedCoords.length < 2) return;
    const pts: Array<{ lon: number; lat: number; ele: number | null }> = [];
    for (const [lon, lat] of plannedCoords) {
      const s = await sampler.sample(lon, lat);
      pts.push({ lon, lat, ele: s ? s.elevM : null });
    }
    const gpxName = `Skitour ${dateInput.value || todayLocalIso()}`;
    const xml = buildGpxXml(gpxName, pts);
    const blob = new Blob([xml], { type: "application/gpx+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `skitour-${dateInput.value || todayLocalIso()}.gpx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const btn3d = document.getElementById("btn-3d")!;
  btn3d.addEventListener("click", () => {
    is3d = !is3d;
    btn3d.classList.toggle("active", is3d);
    if (is3d) {
      map.setTerrain({ source: "terrain-dem-3d", exaggeration: 1.15 });
      map.easeTo({ pitch: 60, duration: 600 });
    } else {
      map.setTerrain(null);
      map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
    }
  });

  const onSunChange = () => {
    applySunToHillshade();
    if (lastPoint && !slopeCard.classList.contains("hidden")) {
      void inspectPoint(lastPoint.lon, lastPoint.lat);
    }
  };
  dateInput.addEventListener("change", onSunChange);
  timeSlider.addEventListener("input", onSunChange);
  chkSunHill.addEventListener("change", onSunChange);

  document.querySelectorAll<HTMLButtonElement>("[data-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-period]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activePeriod = (btn.dataset.period as TimePeriod) || "all_day";
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
    });
  });

  inpTreeline.addEventListener("change", () => {
    const val = Math.round(Number(inpTreeline.value));
    if (Number.isFinite(val) && val >= 1000 && val <= 3000) {
      treelineM = val;
      localStorage.setItem(LS_TREELINE, String(val));
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
    }
  });

  const setVisibility = (layerIds: string[], visible: boolean) => {
    const val = visible ? "visible" : "none";
    for (const id of layerIds) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", val);
    }
  };
  (document.getElementById("chk-slope") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["slope-layer"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-hillshade") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["hillshade-layer"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-osm") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["osm-layer"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-regions") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["regions-outline"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-zones") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["zones-fill", "zones-outline"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-pistes") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["pistes-layer", ...SKI_PISTE_LAYER_IDS], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-skitours") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["skitours-layer"], (e.target as HTMLInputElement).checked);
  });
  (document.getElementById("chk-trails") as HTMLInputElement).addEventListener("change", (e) => {
    setVisibility(["trails-layer"], (e.target as HTMLInputElement).checked);
  });

  const lblOpacity = document.getElementById("lbl-opacity")!;
  (document.getElementById("rng-slope-opacity") as HTMLInputElement).addEventListener("input", (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    lblOpacity.textContent = `${Math.round(v * 100)}%`;
    if (map.getLayer("slope-layer")) map.setPaintProperty("slope-layer", "raster-opacity", v);
  });

  // Offline-Paket sichern / löschen
  const offlineStatus = document.getElementById("offline-status")!;
  const btnSaveOffline = document.getElementById("btn-save-offline") as HTMLButtonElement;
  btnSaveOffline.addEventListener("click", async () => {
    btnSaveOffline.disabled = true;
    offlineStatus.textContent = `Sichere ${activeRegion.name} in IndexedDB …`;
    try {
      const now = new Date().toISOString();
      const [tBlob, sBlob, ovTBlob, ovSBlob] = await Promise.all([
        currentTerrainBlob
          ? Promise.resolve(currentTerrainBlob)
          : fetch(terrainUrl).then((r) => {
              if (!r.ok) throw new Error(`terrain.pmtiles HTTP ${r.status}`);
              return r.blob();
            }),
        currentSlopeBlob
          ? Promise.resolve(currentSlopeBlob)
          : fetch(slopeUrl).then((r) => {
              if (!r.ok) throw new Error(`slope.pmtiles HTTP ${r.status}`);
              return r.blob();
            }),
        currentOvTerrainBlob
          ? Promise.resolve(currentOvTerrainBlob)
          : fetch(overviewTerrainUrl).then((r) => (r.ok ? r.blob() : undefined)).catch(() => undefined),
        currentOvSlopeBlob
          ? Promise.resolve(currentOvSlopeBlob)
          : fetch(overviewSlopeUrl).then((r) => (r.ok ? r.blob() : undefined)).catch(() => undefined)
      ]);
      const caamlText = JSON.stringify(caaml);
      const regText = JSON.stringify(regions);
      const metaText = JSON.stringify(syncMeta);

      const tasks = [
        putOfflineItem({ key: `terrain:${activeRegion.slug}`, blob: tBlob, label: `terrain: ${activeRegion.name}`, sizeBytes: tBlob.size, updatedAt: now }),
        putOfflineItem({ key: `slope:${activeRegion.slug}`, blob: sBlob, label: `slope: ${activeRegion.name}`, sizeBytes: sBlob.size, updatedAt: now }),
        putOfflineItem({ key: "caaml", text: caamlText, label: "CAAMLv6", sizeBytes: caamlText.length, updatedAt: now }),
        putOfflineItem({ key: "regions", text: regText, label: "Mikroregionen", sizeBytes: regText.length, updatedAt: now }),
        putOfflineItem({ key: "meta", text: metaText, label: "Sync-Meta", sizeBytes: metaText.length, updatedAt: now })
      ];
      if (ovTBlob && !currentOvTerrainBlob) {
        tasks.push(putOfflineItem({ key: "overview_terrain", blob: ovTBlob, label: "Übersicht Gelände", sizeBytes: ovTBlob.size, updatedAt: now }));
      }
      if (ovSBlob && !currentOvSlopeBlob) {
        tasks.push(putOfflineItem({ key: "overview_slope", blob: ovSBlob, label: "Übersicht Hangneigung", sizeBytes: ovSBlob.size, updatedAt: now }));
      }
      if (zones.features.length > 0) {
        const zText = JSON.stringify(zones);
        tasks.push(putOfflineItem({ key: "zones", text: zText, label: "Schutzzonen", sizeBytes: zText.length, updatedAt: now }));
      }
      await Promise.all(tasks);
      currentTerrainBlob = tBlob;
      currentSlopeBlob = sBlob;
      cachedSlugs.add(activeRegion.slug);
      regionPool.set(`terrain:${activeRegion.slug}`, Promise.resolve(new PMTiles(new BlobPMTilesSource(tBlob, `terrain-off-${activeRegion.slug}`))));
      regionPool.set(`slope:${activeRegion.slug}`, Promise.resolve(new PMTiles(new BlobPMTilesSource(sBlob, `slope-off-${activeRegion.slug}`))));
      if (ovTBlob) currentOvTerrainBlob = ovTBlob;
      if (ovSBlob) currentOvSlopeBlob = ovSBlob;
      await requestPersistentStorage();
      await refreshOfflineStatusText();
      await updateRegionUi();
    } catch (err) {
      offlineStatus.textContent = err instanceof Error ? err.message : "Offline-Speicherung fehlgeschlagen.";
    } finally {
      btnSaveOffline.disabled = false;
    }
  });

  document.getElementById("btn-del-region-offline")!.addEventListener("click", async () => {
    await Promise.all([
      deleteOfflineItem(`terrain:${activeRegion.slug}`),
      deleteOfflineItem(`slope:${activeRegion.slug}`)
    ]);
    currentTerrainBlob = undefined;
    currentSlopeBlob = undefined;
    cachedSlugs.delete(activeRegion.slug);
    regionPool.delete(`terrain:${activeRegion.slug}`);
    regionPool.delete(`slope:${activeRegion.slug}`);
    await refreshOfflineStatusText();
    await updateRegionUi();
  });

  document.getElementById("btn-clear-offline")!.addEventListener("click", async () => {
    await clearOfflineStore();
    window.location.reload();
  });

  // Live Lawinenbericht abrufen
  const avSyncStatus = document.getElementById("av-sync-status")!;
  if (autoUpdatedNote) avSyncStatus.textContent = autoUpdatedNote;
  const btnSyncAv = document.getElementById("btn-sync-avalanche") as HTMLButtonElement;
  btnSyncAv.addEventListener("click", async () => {
    const cUrl = inpCaamlUrl.value.trim();
    const rUrl = inpRegionsUrl.value.trim();
    if (!cUrl || !rUrl) {
      avSyncStatus.textContent = "Bitte beide URLs eintragen (aus der Open-Data-Doku von lawinen.report).";
      return;
    }
    localStorage.setItem(LS_CAAML_URL, cUrl);
    localStorage.setItem(LS_REGIONS_URL, rUrl);
    btnSyncAv.disabled = true;
    avSyncStatus.textContent = "Rufe Live-Daten ab …";
    try {
      const [cJson, rJson] = await Promise.all([
        fetch(cUrl).then((r) => {
          if (!r.ok) throw new Error(`CAAMLv6 HTTP ${r.status}`);
          return r.json() as Promise<CaamlData>;
        }),
        fetch(rUrl).then((r) => {
          if (!r.ok) throw new Error(`Mikroregionen HTTP ${r.status}`);
          return r.json() as Promise<MicroRegionsGeoJson>;
        })
      ]);
      const check = validateCaamlAndRegions(cJson, rJson);
      if (!check.valid) throw new Error(check.error || "Ungültige Lawinendaten.");

      const now = new Date().toISOString();
      caaml = cJson;
      regions = rJson;
      syncMeta = {
        source: "live",
        is_demo: false,
        fetched_at: now,
        bulletin_count: check.bulletinCount,
        matched_count: check.matchedCount,
        latest_valid_until: check.latestValidUntil
      };

      const cStr = JSON.stringify(caaml);
      const rStr = JSON.stringify(regions);
      await Promise.all([
        putOfflineItem({ key: "caaml", text: cStr, label: "CAAMLv6 (live)", sizeBytes: cStr.length, updatedAt: now }),
        putOfflineItem({ key: "regions", text: rStr, label: "Regionen (live)", sizeBytes: rStr.length, updatedAt: now }),
        putOfflineItem({ key: "meta", text: JSON.stringify(syncMeta), label: "Sync-Meta", sizeBytes: JSON.stringify(syncMeta).length, updatedAt: now })
      ]);

      (map.getSource("regions") as maplibregl.GeoJSONSource | undefined)?.setData(
        regions as unknown as GeoJSON.FeatureCollection
      );
      syncOverviewData();
      updateBadge(syncMeta, caaml); syncOverviewData();
      void refreshOfflineStatusText();
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
      avSyncStatus.textContent = `OK: ${check.bulletinCount} Bulletins, ${check.matchedCount} Regionen verknüpft & offline gesichert.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Abruf fehlgeschlagen.";
      avSyncStatus.textContent = `${msg} (Tipp: Falls CORS blockiert, nutze pipeline/update_avalanche.py --sync-web.)`;
    } finally {
      btnSyncAv.disabled = false;
    }
  });

  // Lokale Datei-Importe
  const importStatus = document.getElementById("import-status")!;
  (document.getElementById("imp-terrain") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    importStatus.textContent = `Lade ${file.name} …`;
    try {
      const newArchive = new PMTiles(new BlobPMTilesSource(file, `terrain-file-${Date.now()}`));
      await newArchive.getHeader();
      useCustomTerrain = true;
      terrainArchive = newArchive;
      archives.set("terrain", newArchive);
      sampler = new TerrainSampler(newArchive);
      await putOfflineItem({ key: "terrain", blob: file, label: file.name, sizeBytes: file.size, updatedAt: new Date().toISOString() });
      await reloadRasterLayers(true);
      void refreshOfflineStatusText();
      importStatus.textContent = `Gelände geladen & offline gespeichert: ${file.name}.`;
    } catch (err) {
      importStatus.textContent = err instanceof Error ? err.message : "Ungültige PMTiles-Datei.";
    }
  });

  (document.getElementById("imp-slope") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    importStatus.textContent = `Lade ${file.name} …`;
    try {
      const newArchive = new PMTiles(new BlobPMTilesSource(file, `slope-file-${Date.now()}`));
      await newArchive.getHeader();
      useCustomSlope = true;
      slopeArchive = newArchive;
      archives.set("slope", newArchive);
      await putOfflineItem({ key: "slope", blob: file, label: file.name, sizeBytes: file.size, updatedAt: new Date().toISOString() });
      await reloadRasterLayers(false);
      void refreshOfflineStatusText();
      importStatus.textContent = `Hangneigung geladen & offline gespeichert: ${file.name}.`;
    } catch (err) {
      importStatus.textContent = err instanceof Error ? err.message : "Ungültige PMTiles-Datei.";
    }
  });

  (document.getElementById("imp-caaml") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as CaamlData;
      if (!Array.isArray(parsed.bulletins)) throw new Error("Kein CAAMLv6 'bulletins'-Array gefunden.");
      caaml = parsed;
      const now = new Date().toISOString();
      syncMeta = { source: "file", is_demo: false, fetched_at: now, bulletin_count: parsed.bulletins.length };
      await Promise.all([
        putOfflineItem({ key: "caaml", text, label: file.name, sizeBytes: text.length, updatedAt: now }),
        putOfflineItem({ key: "meta", text: JSON.stringify(syncMeta), label: "Sync-Meta", sizeBytes: JSON.stringify(syncMeta).length, updatedAt: now })
      ]);
      updateBadge(syncMeta, caaml); syncOverviewData();
      void refreshOfflineStatusText();
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
      importStatus.textContent = `CAAMLv6 importiert (${parsed.bulletins.length} Bulletins).`;
    } catch (err) {
      importStatus.textContent = err instanceof Error ? err.message : "Ungültige CAAMLv6-Datei.";
    }
  });

  (document.getElementById("imp-regions") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as MicroRegionsGeoJson;
      if (parsed.type !== "FeatureCollection" || !Array.isArray(parsed.features)) {
        throw new Error("Keine gültige GeoJSON-FeatureCollection.");
      }
      regions = parsed;
      await putOfflineItem({ key: "regions", text, label: file.name, sizeBytes: text.length, updatedAt: new Date().toISOString() });
      (map.getSource("regions") as maplibregl.GeoJSONSource | undefined)?.setData(
        regions as unknown as GeoJSON.FeatureCollection
      );
      syncOverviewData();
      void refreshOfflineStatusText();
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
      importStatus.textContent = `Mikroregionen importiert (${parsed.features.length} Polygone).`;
    } catch (err) {
      importStatus.textContent = err instanceof Error ? err.message : "Ungültiges GeoJSON.";
    }
  });

  (document.getElementById("imp-zones") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as ZoneFeatureCollection;
      if (parsed.type !== "FeatureCollection" || !Array.isArray(parsed.features)) {
        throw new Error("Keine gültige GeoJSON-FeatureCollection.");
      }
      zones = parsed;
      await putOfflineItem({ key: "zones", text, label: file.name, sizeBytes: text.length, updatedAt: new Date().toISOString() });
      (map.getSource("zones") as maplibregl.GeoJSONSource | undefined)?.setData(
        zones as unknown as GeoJSON.FeatureCollection
      );
      void refreshOfflineStatusText();
      if (lastPoint) void inspectPoint(lastPoint.lon, lastPoint.lat);
      if (plannedCoords.length >= 2) void refreshPlannedRoute();
      importStatus.textContent = `Wildruhe-/Schutzzonen importiert (${parsed.features.length} Zonen).`;
    } catch (err) {
      importStatus.textContent = err instanceof Error ? err.message : "Ungültiges GeoJSON.";
    }
  });

  // OSM Overpass API
  const btnOsm = document.getElementById("btn-load-osm") as HTMLButtonElement;
  const osmStatus = document.getElementById("osm-status")!;
  if (cachedOsm) {
    osmStatus.textContent = `Offline wiederhergestellt: ${cachedOsm.pistes.features.length} Pisten, ${cachedOsm.skitours.features.length} Skitouren, ${cachedOsm.trails.features.length} Wege.`;
  }
  btnOsm.addEventListener("click", async () => {
    btnOsm.disabled = true;
    osmStatus.textContent = "Lade OSM-Wege von Overpass …";
    try {
      const b = map.getBounds();
      const data = await fetchOsmOverlay({
        south: b.getSouth(),
        west: b.getWest(),
        north: b.getNorth(),
        east: b.getEast()
      });
      (map.getSource("pistes") as maplibregl.GeoJSONSource | undefined)?.setData(
        data.pistes as unknown as GeoJSON.FeatureCollection
      );
      (map.getSource("skitours") as maplibregl.GeoJSONSource | undefined)?.setData(
        data.skitours as unknown as GeoJSON.FeatureCollection
      );
      (map.getSource("trails") as maplibregl.GeoJSONSource | undefined)?.setData(
        data.trails as unknown as GeoJSON.FeatureCollection
      );
      const osmText = JSON.stringify(data);
      await putOfflineItem({
        key: "osm",
        text: osmText,
        label: "OSM-Wege",
        sizeBytes: osmText.length,
        updatedAt: new Date().toISOString()
      });
      void refreshOfflineStatusText();
      osmStatus.textContent = `Gesichert: ${data.pistes.features.length} Pisten/Lifte, ${data.skitours.features.length} Skitouren, ${data.trails.features.length} Wege.`;
    } catch (err) {
      osmStatus.textContent = err instanceof Error ? err.message : "Fehler beim Laden.";
    } finally {
      btnOsm.disabled = false;
    }
  });

  // GPX Import + Neigungsstatistik + Schutzzonen-Check
  const gpxStatsEl = document.getElementById("gpx-stats")!;
  (document.getElementById("gpx-input") as HTMLInputElement).addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    gpxStatsEl.classList.remove("hidden");
    gpxStatsEl.textContent = "Analysiere GPX …";
    try {
      const parsed = parseGpx(await file.text());
      (map.getSource("gpx") as maplibregl.GeoJSONSource | undefined)?.setData(
        parsed.collection as unknown as GeoJSON.FeatureCollection
      );
      const stats = await analyzeTrack(parsed.name, parsed.coords, sampler);
      const maxStr = stats.maxSlopeDeg !== null ? `${stats.maxSlopeDeg.toFixed(1)}°` : "außerhalb DTM";
      const zoneHits = findZonesAlongRoute(parsed.coords, zones);
      const zHtml = zoneHits.length
        ? `<div class="warn-box critical" style="margin-top:6px">Schutzzone berührt: ${escapeHtml(zoneHits.join(", "))}</div>`
        : "";
      gpxStatsEl.innerHTML = `<strong>${escapeHtml(stats.name)}</strong><br/>
        Strecke: ${stats.distanceKm.toFixed(2)} km · ↑ ${stats.ascentM} m / ↓ ${stats.descentM} m<br/>
        Max. Neigung: <strong>${maxStr}</strong><br/>
        Anteil ≥30°: ${stats.pctOver30}% · ≥35°: ${stats.pctOver35}%
        ${zHtml}
        ${renderProfileSvg(stats.profile)}`;

      const lons = parsed.coords.map((c) => c[0]);
      const lats = parsed.coords.map((c) => c[1]);
      map.fitBounds(
        [
          [Math.min(...lons), Math.min(...lats)],
          [Math.max(...lons), Math.max(...lats)]
        ],
        { padding: 50, duration: 500 }
      );
    } catch (err) {
      gpxStatsEl.textContent = err instanceof Error ? err.message : "GPX-Fehler.";
    }
  });

  // Service Worker nur im Produktions-Build
  const swStatus = document.getElementById("sw-status")!;
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    navigator.serviceWorker
      .register("./sw.js")
      .then(() => {
        swStatus.textContent = "App-Shell: Offline-fähig (Service Worker aktiv (Auto-Update)).";
      })
      .catch(() => {
        swStatus.textContent = "Service Worker konnte nicht registriert werden.";
      });
  } else {
    swStatus.textContent = "Dev-Modus: Für echten SW-Offline-Test 'npm run preview' nutzen.";
  }
}

bootstrap().catch((err) => {
  console.error(err);
  showError(`Startfehler: ${err instanceof Error ? err.message : String(err)}`);
});

if("serviceWorker"in navigator){let _rl=false;const _hc=!!navigator.serviceWorker.controller;navigator.serviceWorker.addEventListener("controllerchange",()=>{if(_hc&&!_rl){_rl=true;location.reload();}});}

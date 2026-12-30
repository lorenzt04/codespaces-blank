import maplibregl from "maplibre-gl";
import "./tours.css";

interface TourSegment {
  coords: [number, number][];
  level?: number;
  slopeDeg?: number;
  aspect?: string;
  elevM?: number;
}
interface TourItem {
  id: string; source: "ODH" | "OSM" | "GPX"; kind: "skitour" | "pistentour";
  name: string; area: string; mun: string; lon: number; lat: number;
  minElevM: number | null; maxElevM: number | null; gainM: number | null; lossM: number | null;
  distKm: number | null; durationMin: number | null; diff: string;
  aspects: string[]; desc: string; img: string | null; url: string | null;
  lines: [number, number][][]; microRegionId: string; microRegionName: string;
  segments?: TourSegment[];
}
interface DangerRating { mainValue?: string | number; validTimePeriod?: string; elevation?: { lowerBound?: string | number; upperBound?: string | number }; aspects?: string[]; }
interface AvProblem { problemType?: string; validTimePeriod?: string; elevation?: { lowerBound?: string | number; upperBound?: string | number }; aspects?: string[]; }
interface Bulletin { regions?: { regionID?: string }[]; dangerRatings?: DangerRating[]; avalancheProblems?: AvProblem[]; }
interface CaamlDoc { bulletins?: Bulletin[]; }
interface MrFeature { id: string; name: string; geometry: GeoJSON.Geometry; }
type Period = "tag" | "vm" | "nm";

const TOURS_LAYERS = ["tours-lines-casing", "tours-lines", "tours-lines-hit", "tours-points-halo", "tours-points"] as const;
const ACTIVE_LAYERS = ["tours-active-casing", "tours-active-line", "tours-active-dash", "tours-active-pt"] as const;
const ASP_TO_EN: Record<string, string> = { N: "N", NO: "NE", O: "E", SO: "SE", S: "S", SW: "SW", W: "W", NW: "NW" };
const SUN_SET: Record<Period, string[]> = { tag: [], vm: ["O", "SO", "S"], nm: ["S", "SW", "W"] };
const HINT: Record<Period, string> = {
  tag: "Ganztags · Gesamtüberblick über alle Expositionen (Winter-Sonnenstand).",
  vm: "Vormittag · Wintersonne auf O / SO / S; Nord- & Nordosthänge bleiben kalt.",
  nm: "Nachmittag · Wintersonne auf S / SW / W (Erwärmung / Firn & Nassschnee beachten).",
};
const LV_COLOR: Record<number, [string, string]> = {
  0: ["#64748b", "#ffffff"], 1: ["#ccff66", "#0f172a"], 2: ["#ffff00", "#0f172a"],
  3: ["#ff9900", "#0f172a"], 4: ["#ff0000", "#ffffff"], 5: ["#800000", "#ffffff"],
};
const LV_LABEL: Record<number, string> = { 0: "?", 1: "1", 2: "2", 3: "3", 4: "4", 5: "5" };

const GPX_DB = "skitour-user-gpx-v1";
const GPX_STORE = "tracks";

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const safeUrl = (u?: string | null) => { try { return u && /^https?:\/\//i.test(u) ? new URL(u).href : null; } catch { return null; } };
const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
const haversineKm = (a: [number, number], b: [number, number]): number => {
  const r = Math.PI / 180;
  const p = Math.sin(((b[1] - a[1]) * r) / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(((b[0] - a[0]) * r) / 2) ** 2;
  return 12742 * Math.atan2(Math.sqrt(p), Math.sqrt(Math.max(0, 1 - p)));
};
const routeBearing = (t: TourItem): number => {
  const first = t.lines[0]?.[0];
  if (!first) return 0;
  let far: [number, number] = first, maxD = 0;
  for (const seg of t.lines) {
    for (const pt of seg) {
      const d = haversineKm(first, pt);
      if (d > maxD) { maxD = d; far = pt; }
    }
  }
  if (maxD < 0.2) return 0;
  const r = Math.PI / 180;
  const dx = (far[0] - first[0]) * Math.cos(((first[1] + far[1]) / 2) * r);
  const dy = far[1] - first[1];
  return Math.round(((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360);
};
const simplifyPts = (pts: [number, number][], maxPts = 75): [number, number][] => {
  if (pts.length <= maxPts) return pts.map((p) => [r5(p[0]), r5(p[1])]);
  const step = (pts.length - 1) / (maxPts - 1);
  return Array.from({ length: maxPts }, (_, i) => {
    const p = pts[Math.round(i * step)];
    return [r5(p[0]), r5(p[1])] as [number, number];
  });
};
const dnum = (v: unknown): number => {
  if (typeof v === "number") return v >= 1 && v <= 5 ? Math.round(v) : 0;
  const s = String(v || "").toLowerCase();
  return ({ low: 1, moderate: 2, considerable: 3, high: 4, very_high: 5, no_rating: 0 } as Record<string, number>)[s] ?? 0;
};
const elevHit = (elev: { lowerBound?: string | number; upperBound?: string | number } | undefined, minE: number | null, maxE: number | null): boolean => {
  if (!elev || (elev.lowerBound == null && elev.upperBound == null)) return true;
  if (minE == null && maxE == null) return true;
  const lo = elev.lowerBound != null && /^\d+$/.test(String(elev.lowerBound)) ? Number(elev.lowerBound) : -Infinity;
  const hi = elev.upperBound != null && /^\d+$/.test(String(elev.upperBound)) ? Number(elev.upperBound) : Infinity;
  const tLo = minE ?? maxE ?? 0, tHi = maxE ?? minE ?? 9999;
  return tHi >= lo && tLo <= hi;
};
const periodMatch = (vp: string | undefined, p: Period): boolean => {
  if (!vp || vp === "all_day" || p === "tag") return true;
  return p === "vm" ? vp === "earlier" : vp === "later";
};

function evalRisk(t: TourItem, bulMap: Map<string, Bulletin>, p: Period): { level: number; aspHit: boolean; note: string } {
  const b = t.microRegionId ? bulMap.get(t.microRegionId) : undefined;
  if (!b) return { level: 0, aspHit: false, note: "Kein Bulletin für Region" };
  let lv = 0, aspHit = false;
  const tAspEn = new Set(t.aspects.map((a) => ASP_TO_EN[a] || a));
  for (const r of b.dangerRatings ?? []) {
    if (!periodMatch(r.validTimePeriod, p) || !elevHit(r.elevation, t.minElevM, t.maxElevM)) continue;
    const rl = dnum(r.mainValue);
    if (rl > lv) lv = rl;
    if (tAspEn.size && r.aspects?.some((a) => tAspEn.has(a))) aspHit = true;
  }
  for (const pr of b.avalancheProblems ?? []) {
    if (!periodMatch(pr.validTimePeriod, p) || !elevHit(pr.elevation, t.minElevM, t.maxElevM)) continue;
    if (tAspEn.size && pr.aspects?.some((a) => tAspEn.has(a))) aspHit = true;
  }
  const tag = lv === 0 ? "Keine Stufe" : lv <= 2 ? (aspHit ? "Problem-Expo beachten" : "Eher günstig") : lv === 3 ? (aspHit ? "Kritisch (Expo+Stufe 3)" : "Vorsicht (Stufe 3)") : "Sehr kritisch";
  const suffix = t.maxElevM == null && lv > 0 ? " · Höhe offen" : t.aspects.length === 0 && lv > 0 ? " · Expo offen" : "";
  return { level: lv, aspHit, note: tag + suffix };
}

async function fetchCached<T>(rel: string, cacheName: string): Promise<T | null> {
  const url = new URL(rel, window.location.href).href;
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const cl = r.clone();
    try { if ("caches" in window) await (await caches.open(cacheName)).put(url, cl); } catch {}
    return (await r.json()) as T;
  } catch {
    try { const h = "caches" in window ? await (await caches.open(cacheName)).match(url) : null; return h ? (await h.json()) as T : null; } catch { return null; }
  }
}

const openGpxDb = (): Promise<IDBDatabase> => new Promise((res, rej) => {
  const rq = indexedDB.open(GPX_DB, 1);
  rq.onupgradeneeded = () => { if (!rq.result.objectStoreNames.contains(GPX_STORE)) rq.result.createObjectStore(GPX_STORE, { keyPath: "id" }); };
  rq.onsuccess = () => res(rq.result);
  rq.onerror = () => rej(rq.error);
});
const idbAll = async (): Promise<TourItem[]> => {
  try {
    const db = await openGpxDb();
    return await new Promise((res, rej) => {
      const rq = db.transaction(GPX_STORE, "readonly").objectStore(GPX_STORE).getAll();
      rq.onsuccess = () => { db.close(); res((rq.result as TourItem[]) ?? []); };
      rq.onerror = () => { db.close(); rej(rq.error); };
    });
  } catch { return []; }
};
const idbPut = async (items: TourItem[]): Promise<void> => {
  const db = await openGpxDb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(GPX_STORE, "readwrite");
    const st = tx.objectStore(GPX_STORE);
    for (const it of items) st.put(it);
    tx.oncomplete = () => { db.close(); res(); };
    tx.onerror = () => { db.close(); rej(tx.error); };
  });
};
const idbDel = async (id: string): Promise<void> => {
  const db = await openGpxDb();
  await new Promise<void>((res, rej) => {
    const tx = db.transaction(GPX_STORE, "readwrite");
    tx.objectStore(GPX_STORE).delete(id);
    tx.oncomplete = () => { db.close(); res(); };
    tx.onerror = () => { db.close(); rej(tx.error); };
  });
};

const ringContains = (ring: number[][], x: number, y: number): boolean => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const polyContains = (rings: number[][][], lon: number, lat: number): boolean => {
  if (!rings.length || !ringContains(rings[0], lon, lat)) return false;
  for (let h = 1; h < rings.length; h++) if (ringContains(rings[h], lon, lat)) return false;
  return true;
};
const geomContains = (g: GeoJSON.Geometry, lon: number, lat: number): boolean =>
  g.type === "Polygon" ? polyContains(g.coordinates, lon, lat) : g.type === "MultiPolygon" ? g.coordinates.some((c) => polyContains(c, lon, lat)) : false;

const childTxt = (el: Element | null, tag: string): string =>
  el ? (Array.from(el.children).find((c) => c.localName === tag)?.textContent?.trim() ?? "") : "";

function parseGpxDoc(rawXml: string, fileName: string, regs: MrFeature[]): TourItem {
  const doc = new DOMParser().parseFromString(rawXml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("ungültiges XML/GPX");
  const root = doc.documentElement;
  const rawSegs: Element[][] = [];
  for (const seg of Array.from(doc.getElementsByTagNameNS("*", "trkseg"))) {
    const pts = Array.from(seg.getElementsByTagNameNS("*", "trkpt"));
    if (pts.length >= 2) rawSegs.push(pts);
  }
  if (!rawSegs.length) {
    for (const rte of Array.from(doc.getElementsByTagNameNS("*", "rte"))) {
      const pts = Array.from(rte.getElementsByTagNameNS("*", "rtept"));
      if (pts.length >= 2) rawSegs.push(pts);
    }
  }
  if (!rawSegs.length) {
    const flat = Array.from(doc.getElementsByTagNameNS("*", "trkpt"));
    if (flat.length >= 2) rawSegs.push(flat);
  }
  if (!rawSegs.length) throw new Error("keine Track-/Routenpunkte gefunden");

  const lines: [number, number][][] = [];
  let dist = 0, totalPts = 0, minE: number | null = null, maxE: number | null = null, gain = 0, loss = 0;
  for (const seg of rawSegs) {
    const pts: [number, number][] = [];
    let anchorE: number | null = null;
    for (const p of seg) {
      const lat = Number(p.getAttribute("lat")), lon = Number(p.getAttribute("lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      pts.push([lon, lat]);
      const es = childTxt(p, "ele");
      const ele = es ? Number(es) : NaN;
      if (Number.isFinite(ele) && ele > -500 && ele < 9000) {
        if (minE === null || ele < minE) minE = ele;
        if (maxE === null || ele > maxE) maxE = ele;
        if (anchorE === null) anchorE = ele;
        else {
          const d = ele - anchorE;
          if (d >= 4) { gain += d; anchorE = ele; }
          else if (d <= -4) { loss += -d; anchorE = ele; }
        }
      }
    }
    if (pts.length < 2) continue;
    totalPts += pts.length;
    for (let i = 0; i < pts.length - 1; i++) dist += haversineKm(pts[i], pts[i + 1]);
    lines.push(simplifyPts(pts, 75));
  }
  if (!lines.length) throw new Error("keine gültigen Koordinaten");

  const trk = doc.getElementsByTagNameNS("*", "trk")[0] ?? null;
  const rte = doc.getElementsByTagNameNS("*", "rte")[0] ?? null;
  const meta = doc.getElementsByTagNameNS("*", "metadata")[0] ?? null;
  const fallbackName = fileName.replace(/\.gpx$/i, "").replace(/[_-]+/g, " ").trim() || "GPX-Tour";
  const name = childTxt(trk, "name") || childTxt(rte, "name") || childTxt(meta, "name") || childTxt(root, "name") || fallbackName;
  const desc = (childTxt(trk, "desc") || childTxt(meta, "desc") || "").slice(0, 220);
  const [lon, lat] = lines[0][0];
  const mr = regs.find((r) => geomContains(r.geometry, lon, lat));
  const idSlug = fileName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return {
    id: `gpx:${idSlug}:${totalPts}:${lon}_${lat}`,
    source: "GPX",
    kind: "skitour",
    name,
    area: "Eigene GPX",
    mun: "",
    lon,
    lat,
    minElevM: minE !== null ? Math.round(minE) : null,
    maxElevM: maxE !== null ? Math.round(maxE) : null,
    gainM: gain > 0 ? Math.round(gain) : null,
    lossM: loss > 0 ? Math.round(loss) : null,
    distKm: dist >= 0.1 ? Math.round(dist * 10) / 10 : null,
    durationMin: null,
    diff: "",
    aspects: [],
    desc,
    img: null,
    url: null,
    lines: lines.slice(0, 12),
    microRegionId: mr?.id ?? "",
    microRegionName: mr?.name ?? "",
  };
}

export function setupToursMode(map: maplibregl.Map): void {
  if (document.getElementById("tours-panel")) return;
  const panel = document.createElement("aside");
  panel.id = "tours-panel";
  panel.innerHTML = `<div class="tours-head"><div><h3 class="tours-title">Tourenplanung</h3><div class="tours-sub">ODH + OSM + GPX · 2D &amp; 3D-Routen</div></div>`
    + `<div class="tours-view-btns"><button type="button" id="tours-view-2d" class="tours-3d-btn sec" title="2D-Draufsicht">2D</button><button type="button" id="tours-open-3d" class="tours-3d-btn" title="3D-Ansicht aktivieren">3D ↗</button></div></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Eigene GPX-Dateien (nur dieser Browser)</div>`
    + `<div id="tours-gpx-drop" class="tours-drop">`
    + `<input id="tours-gpx-input" type="file" accept=".gpx,application/gpx+xml,text/xml" multiple hidden />`
    + `<button type="button" id="tours-gpx-btn" class="tours-drop-btn">+ GPX auswählen</button>`
    + `<span>oder .gpx hierher ziehen (IndexedDB)</span></div>`
    + `<div id="tours-gpx-msg" class="tours-gpx-msg"></div></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Tageszeit &amp; Wintersonne</div><div id="tours-period-slot"></div><div id="tours-sun-hint" class="tours-note">${HINT.tag}</div></div>`
    + `<div class="tours-sec"><label class="toggle-row" style="margin:0"><span>Sonneneinstrahlung (3D-Schatten)</span><input type="checkbox" id="chk-tours-sun" checked /></label>`
    + `<label class="toggle-row" style="margin:5px 0 0"><span>Hangneigung anzeigen</span><input type="checkbox" id="chk-tours-slope" checked /></label>`
    + `<label class="toggle-row" style="margin:5px 0 0"><span>Nur passende Sonnen-Expo</span><input type="checkbox" id="chk-tours-sun-only" /></label></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Südtiroler Touren</div><div class="tours-controls">`
    + `<input id="tours-q" class="tours-input" type="search" placeholder="Tour, Tal oder Ort suchen…" />`
    + `<div class="tours-row"><select id="tours-kind" class="tours-sel"><option value="all">Alle Typen</option><option value="skitour">Skitouren</option><option value="pistentour">Pistentouren</option></select>`
    + `<select id="tours-src" class="tours-sel"><option value="all">Alle Quellen</option><option value="GPX">GPX</option><option value="ODH">Nur ODH</option><option value="OSM">Nur OSM</option></select></div>`
    + `<select id="tours-sort" class="tours-sel"><option value="smart">Sortierung: Sonne / Warnstufe</option><option value="name">Name (A–Z)</option><option value="gain">Höhenmeter ↓</option><option value="risk">Warnstufe ↑</option></select></div>`
    + `<div id="tours-stats" class="tours-stats">Lade Tourendaten…</div>`
    + `<div id="tours-list" class="tours-scroll"></div>`
    + `<div class="tours-disc">Orientierungshilfe aus offenen Daten, GPX &amp; CAAML-Regionen. Ersetzt nicht den vollständigen Lawinenbericht.</div></div>`;
  document.body.appendChild(panel);

  const activeBar = document.createElement("div");
  activeBar.id = "tours-active-bar";
  document.body.appendChild(activeBar);

  const lp = document.getElementById("layer-panel");
  if (lp && !document.getElementById("chk-tours-planner")) {
    const lbl = document.createElement("label");
    lbl.className = "toggle-row";
    lbl.innerHTML = `<span>Tourenrouten (2D/3D, klickbar)</span><input type="checkbox" id="chk-tours-planner" checked />`;
    lp.appendChild(lbl);
    lbl.querySelector("input")?.addEventListener("change", () => syncLayerVis());
  }

  let period: Period = "tag";
  let baseTours: TourItem[] = [];
  let userTours: TourItem[] = [];
  let tours: TourItem[] = [];
  let mrCache: MrFeature[] | null = null;
  const bulMap = new Map<string, Bulletin>();
  let selectedId = "";
  let popup: maplibregl.Popup | null = null;
  let flyTimer: number | null = null;
  let lastClickEv: Event | null = null;

  const isRouteMode = () =>
    document.body.classList.contains("mode-tours") || document.body.classList.contains("mode-planner");
  const getActiveTour = (): TourItem | null => selectedId ? (tours.find((t) => t.id === selectedId) ?? null) : null;

  const enable3dTerrain = (force = false) => {
    if (!map.getSource("terrain-dem-3d")) return;
    const chk = document.getElementById("chk-3d") as HTMLInputElement | null;
    if (force && chk && !chk.checked) {
      chk.checked = true;
      chk.dispatchEvent(new Event("change"));
    }
    if (!force && chk && !chk.checked) return;
    const exEl = document.getElementById("terrain-exaggeration") as HTMLInputElement | null;
    const rawEx = exEl ? Number(exEl.value) : NaN;
    const ex = Number.isFinite(rawEx) && rawEx > 0 && rawEx <= 5 ? rawEx : 1.25;
    try { if (!map.getTerrain()) map.setTerrain({ source: "terrain-dem-3d", exaggeration: ex }); } catch {}
  };

  const syncMerged = () => {
    const mapById = new Map<string, TourItem>();
    for (const t of userTours) mapById.set(t.id, t);
    for (const t of baseTours) if (!mapById.has(t.id)) mapById.set(t.id, t);
    tours = Array.from(mapById.values());
  };

  const loadMr = async (): Promise<MrFeature[]> => {
    if (mrCache) return mrCache;
    const fc = await fetchCached<GeoJSON.FeatureCollection>("./data/micro_regions.geojson", "skitour-mr-v1");
    const out: MrFeature[] = [];
    for (const f of fc?.features ?? []) {
      if (!f.geometry) continue;
      const p = (f.properties ?? {}) as Record<string, unknown>;
      let rid = "";
      for (const v of Object.values(p)) if (typeof v === "string" && /^IT-32-BZ-/.test(v)) { rid = v; break; }
      if (!rid) for (const k of ["id", "ID", "code", "Code", "region_id", "regionID"]) if (p[k]) { rid = String(p[k]); break; }
      if (rid) out.push({ id: rid, name: String(p.name_de || p.name || p.Name || p.title || rid), geometry: f.geometry });
    }
    mrCache = out;
    return out;
  };

  const bringToursToTop = () => {
    for (const id of [...TOURS_LAYERS, ...ACTIVE_LAYERS]) {
      if (map.getLayer(id)) { try { map.moveLayer(id); } catch {} }
    }
  };

  const buildGeo = (items: TourItem[]): GeoJSON.FeatureCollection => {
    const feats: GeoJSON.Feature[] = [];
    for (const t of items) {
      const r = evalRisk(t, bulMap, period);
      const col = (LV_COLOR[r.level] || LV_COLOR[0])[0];
      const props = { id: t.id, name: t.name, lv: r.level, col, kind: t.kind, source: t.source };
      if (t.segments?.length) {
        for (const s of t.segments) {
          if (s.coords.length >= 2) {
            const scol = (LV_COLOR[s.level ?? r.level] || LV_COLOR[0])[0];
            feats.push({ type: "Feature", properties: { ...props, col: scol }, geometry: { type: "LineString", coordinates: s.coords } });
          }
        }
      } else if (t.lines.length) {
        feats.push({ type: "Feature", properties: props, geometry: { type: "MultiLineString", coordinates: t.lines } });
      }
      feats.push({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: [t.lon, t.lat] } });
    }
    return { type: "FeatureCollection", features: feats };
  };

  const buildActiveGeo = (t: TourItem | null): GeoJSON.FeatureCollection => {
    if (!t) return { type: "FeatureCollection", features: [] };
    const feats: GeoJSON.Feature[] = [];
    if (t.segments?.length) {
      for (const s of t.segments) {
        if (s.coords.length >= 2) {
          const scol = (LV_COLOR[s.level ?? 0] || LV_COLOR[0])[0];
          feats.push({ type: "Feature", properties: { col: scol, role: "seg", slopeDeg: s.slopeDeg ?? null, aspect: s.aspect ?? "", elevM: s.elevM ?? null }, geometry: { type: "LineString", coordinates: s.coords } });
        }
      }
    } else if (t.lines.length) {
      feats.push({ type: "Feature", properties: { col: "#38bdf8", role: "route" }, geometry: { type: "MultiLineString", coordinates: t.lines } });
    }
    feats.push({ type: "Feature", properties: { col: "#22c55e", role: "start" }, geometry: { type: "Point", coordinates: [t.lon, t.lat] } });
    const lastSeg = t.lines[t.lines.length - 1];
    const endPt = lastSeg?.[lastSeg.length - 1];
    if (endPt && haversineKm([t.lon, t.lat], endPt) > 0.08) {
      feats.push({ type: "Feature", properties: { col: "#ef4444", role: "end" }, geometry: { type: "Point", coordinates: endPt } });
    }
    return { type: "FeatureCollection", features: feats };
  };

  const fitRoute = (t: TourItem, is3d: boolean) => {
    if (is3d) enable3dTerrain(true);
    const inToursPanel = document.body.classList.contains("mode-tours") && window.innerWidth > 760;
    const pad = window.innerWidth > 760
      ? (is3d ? { left: inToursPanel ? 375 : 90, top: 120, right: 90, bottom: 90 } : { left: inToursPanel ? 375 : 90, top: 80, right: 60, bottom: 70 })
      : (is3d ? { left: 32, top: 120, right: 32, bottom: 110 } : { left: 30, top: 70, right: 30, bottom: 270 });
    const pitch = is3d ? 56 : 0;
    const bearing = is3d ? routeBearing(t) : 0;
    if (t.lines.length) {
      const b = new maplibregl.LngLatBounds([t.lon, t.lat], [t.lon, t.lat]);
      for (const s of t.lines) for (const pt of s) b.extend(pt);
      map.fitBounds(b, { padding: pad, maxZoom: is3d ? 14.3 : 13.8, pitch, bearing, duration: 750 });
    } else {
      map.flyTo({ center: [t.lon, t.lat], zoom: is3d ? 13.3 : 12.6, pitch, bearing, padding: pad, duration: 750 });
    }
  };

  const updateActiveBar = (modeOverride?: string) => {
    const t = getActiveTour();
    const mode = modeOverride || (document.body.classList.contains("mode-planner") ? "planner" : document.body.classList.contains("mode-tours") ? "tours" : "other");
    if (!t || mode !== "planner") { activeBar.classList.remove("has-tour"); return; }
    const r = evalRisk(t, bulMap, period);
    const [bg, fg] = LV_COLOR[r.level] || LV_COLOR[0];
    const sub = [t.gainM ? `↑ ${t.gainM} Hm` : "", t.distKm ? `${t.distKm} km` : "", t.maxElevM ? `${t.maxElevM} m` : ""].filter(Boolean).join(" · ");
    activeBar.classList.add("has-tour");
    activeBar.innerHTML = `<span class="tours-badge" style="background:${bg};color:${fg}">${LV_LABEL[r.level]}</span>`
      + `<div class="tab-info"><div class="tab-name">${esc(t.name)}</div>${sub ? `<div class="tab-sub">${esc(sub)}</div>` : ""}</div>`
      + `<div class="tab-btns">`
      + `<button type="button" class="tab-btn" data-ab="2d" title="2D-Draufsicht">2D</button>`
      + `<button type="button" class="tab-btn pri" data-ab="3d" title="3D-Ansicht">3D</button>`
      + `<button type="button" class="tab-btn" data-ab="back" title="Zurück zu Touren">← Touren</button>`
      + `<button type="button" class="tab-btn cls" data-ab="clear" aria-label="Route ausblenden">×</button>`
      + `</div>`;
    activeBar.querySelector('[data-ab="2d"]')?.addEventListener("click", () => fitRoute(t, false));
    activeBar.querySelector('[data-ab="3d"]')?.addEventListener("click", () => fitRoute(t, true));
    activeBar.querySelector('[data-ab="back"]')?.addEventListener("click", () => (document.getElementById("tab-tours") as HTMLButtonElement | null)?.click());
    activeBar.querySelector('[data-ab="clear"]')?.addEventListener("click", () => {
      selectedId = "";
      popup?.remove();
      (map.getSource("tours-active-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildActiveGeo(null));
      activeBar.classList.remove("has-tour");
      document.querySelectorAll(".tours-card").forEach((c) => c.classList.remove("selected"));
    });
  };

  const syncLayerVis = (modeOverride?: string) => {
    const m = modeOverride || (
      document.body.classList.contains("mode-tours") ? "tours"
      : document.body.classList.contains("mode-planner") ? "planner"
      : "other"
    );
    const plannerAllOn = (document.getElementById("chk-tours-planner") as HTMLInputElement | null)?.checked ?? true;
    const showAll = m === "tours" || (m === "planner" && plannerAllOn);
    const showActive = m === "tours" || m === "planner";
    for (const id of TOURS_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", showAll ? "visible" : "none");
    for (const id of ACTIVE_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", showActive ? "visible" : "none");
    if (showAll || showActive) {
      enable3dTerrain(false);
      bringToursToTop();
    }
    updateActiveBar(m);
  };

  const handleTourFeatureClick = (e: maplibregl.MapLayerMouseEvent, fromActive = false) => {
    if (!isRouteMode()) return;
    if (e.originalEvent && e.originalEvent === lastClickEv) return;
    lastClickEv = e.originalEvent ?? null;
    const t = fromActive
      ? getActiveTour()
      : tours.find((x) => x.id === String(e.features?.[0]?.properties?.id || ""));
    if (!t) return;
    const keepCamera = document.body.classList.contains("mode-planner") || map.getPitch() > 20;
    openTour(t, e.lngLat, keepCamera);
  };

  const ensureLayers = () => {
    if (!map.getSource("tours-src")) {
      map.addSource("tours-src", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "tours-lines-casing", type: "line", source: "tours-src", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#0f172a", "line-width": 4.8, "line-opacity": 0.68 } });
      map.addLayer({ id: "tours-lines", type: "line", source: "tours-src", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": ["get", "col"], "line-width": 3.1, "line-opacity": 0.9 } });
      map.addLayer({ id: "tours-lines-hit", type: "line", source: "tours-src", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#000000", "line-width": 16, "line-opacity": 0.01 } });
      map.addLayer({ id: "tours-points-halo", type: "circle", source: "tours-src", filter: ["==", ["geometry-type"], "Point"], layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 5, 13, 8.2], "circle-color": "#0f172a", "circle-opacity": 0.84 } });
      map.addLayer({ id: "tours-points", type: "circle", source: "tours-src", filter: ["==", ["geometry-type"], "Point"], layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3.8, 13, 6.8], "circle-color": ["get", "col"], "circle-stroke-width": 1.2, "circle-stroke-color": "#ffffff" } });
      for (const lid of ["tours-points", "tours-lines", "tours-lines-hit"] as const) {
        map.on("mouseenter", lid, () => { if (isRouteMode()) map.getCanvas().style.cursor = "pointer"; });
        map.on("mouseleave", lid, () => { map.getCanvas().style.cursor = ""; });
        map.on("click", lid, (e) => handleTourFeatureClick(e, false));
      }
    }
    if (!map.getSource("tours-active-src")) {
      map.addSource("tours-active-src", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({ id: "tours-active-casing", type: "line", source: "tours-active-src", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#020617", "line-width": ["interpolate", ["linear"], ["zoom"], 9, 6, 14, 9], "line-opacity": 0.85 } });
      map.addLayer({ id: "tours-active-line", type: "line", source: "tours-active-src", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": ["coalesce", ["get", "col"], "#38bdf8"], "line-width": ["interpolate", ["linear"], ["zoom"], 9, 3.4, 14, 5.4], "line-opacity": 1 } });
      map.addLayer({ id: "tours-active-dash", type: "line", source: "tours-active-src", filter: ["==", ["get", "role"], "route"], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#f0f9ff", "line-width": 1.6, "line-dasharray": [2, 2.5], "line-opacity": 0.85 } });
      map.addLayer({ id: "tours-active-pt", type: "circle", source: "tours-active-src", filter: ["==", ["geometry-type"], "Point"], layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 5, 14, 7.5], "circle-color": ["get", "col"], "circle-stroke-width": 2, "circle-stroke-color": "#ffffff" } });
      for (const lid of ["tours-active-line", "tours-active-pt"] as const) {
        map.on("mouseenter", lid, () => { if (isRouteMode()) map.getCanvas().style.cursor = "pointer"; });
        map.on("mouseleave", lid, () => { map.getCanvas().style.cursor = ""; });
        map.on("click", lid, (e) => handleTourFeatureClick(e, true));
      }
    }
    syncLayerVis();
  };

  const openTourIn3D = (t: TourItem) => {
    selectedId = t.id;
    ensureLayers();
    enable3dTerrain(true);
    (map.getSource("tours-active-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildActiveGeo(t));
    document.querySelectorAll(".tours-card").forEach((c) => c.classList.toggle("selected", (c as HTMLElement).dataset.id === t.id));
    popup?.remove();
    if (flyTimer !== null) clearTimeout(flyTimer);
    const tab = document.getElementById("tab-planner") as HTMLButtonElement | null;
    if (!document.body.classList.contains("mode-planner") && tab) {
      tab.click();
      flyTimer = window.setTimeout(() => {
        enable3dTerrain(true);
        bringToursToTop();
        updateActiveBar("planner");
        fitRoute(t, true);
      }, 220);
    } else {
      enable3dTerrain(true);
      bringToursToTop();
      updateActiveBar("planner");
      fitRoute(t, true);
    }
  };

  const removeGpxTour = async (id: string) => {
    await idbDel(id).catch(() => {});
    userTours = userTours.filter((t) => t.id !== id);
    if (selectedId === id) {
      selectedId = "";
      popup?.remove();
      (map.getSource("tours-active-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildActiveGeo(null));
      updateActiveBar();
    }
    syncMerged();
    render();
  };

  const openTour = (t: TourItem, anchor?: maplibregl.LngLatLike, keepCamera = false) => {
    selectedId = t.id;
    ensureLayers();
    (map.getSource("tours-active-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildActiveGeo(t));
    bringToursToTop();
    updateActiveBar();
    if (!keepCamera) fitRoute(t, map.getPitch() > 20);
    const r = evalRisk(t, bulMap, period);
    const [bg, fg] = LV_COLOR[r.level] || LV_COLOR[0];
    const meta = [
      t.gainM ? `↑ ${t.gainM} Hm` : "",
      t.lossM ? `↓ ${t.lossM} Hm` : "",
      t.maxElevM ? `Max ${t.maxElevM} m` : "",
      t.distKm ? `${t.distKm} km` : "",
      t.durationMin ? `${Math.floor(t.durationMin / 60)}:${String(t.durationMin % 60).padStart(2, "0")} h` : "",
      t.diff || "",
      t.aspects.length ? `Expo: ${t.aspects.join("/")}` : "Expo: offen",
    ].filter(Boolean).join(" · ");
    const sgUrl = `https://www.skitourenguru.ch/index.php/de/search?q=${encodeURIComponent(t.name)}`;
    const ext = safeUrl(t.url), img = safeUrl(t.img);
    const inPlanner = document.body.classList.contains("mode-planner");
    const html = `<div class="tours-pop">`
      + `<div style="display:flex;justify-content:space-between;gap:6px;align-items:flex-start"><strong>${esc(t.name)}</strong><span class="tours-badge" style="background:${bg};color:${fg}">${LV_LABEL[r.level]}</span></div>`
      + (t.area ? `<div style="color:#475569;font-size:10.5px">${esc(t.area)}${t.microRegionName ? ` · ${esc(t.microRegionName)}` : ""}</div>` : "")
      + `<div style="margin-top:4px;font-size:11px">${esc(meta)}</div>`
      + `<div style="margin-top:3px;font-size:10.5px;color:#334155"><strong>Check:</strong> ${esc(r.note)}</div>`
      + (img ? `<img src="${esc(img)}" alt="" loading="lazy" style="width:100%;max-height:95px;object-fit:cover;border-radius:6px;margin-top:5px" />` : "")
      + (t.desc ? `<div style="margin-top:4px;font-size:10.5px;color:#475569">${esc(t.desc)}</div>` : "")
      + `<div class="tours-pop-btns"><button type="button" class="tours-pop-btn" data-fly3d="1">${inPlanner ? "3D-Fokus" : "Route in 3D ↗"}</button>`
      + (inPlanner ? `<button type="button" class="tours-pop-btn sec" data-fly2d="1">2D</button>` : "")
      + `<a class="tours-pop-btn sec" href="${esc(sgUrl)}" target="_blank" rel="noopener noreferrer">Skitourenguru ↗</a>`
      + (ext ? `<a class="tours-pop-btn sec" href="${esc(ext)}" target="_blank" rel="noopener noreferrer">${t.source === "OSM" ? "OSM" : "Info"} ↗</a>` : "")
      + (t.source === "GPX" && !t.id.startsWith("gpx-repo:") ? `<button type="button" class="tours-pop-btn del" data-del-pop="1">Entfernen</button>` : "")
      + `</div></div>`;
    popup?.remove();
    popup = new maplibregl.Popup({ closeButton: true, maxWidth: "275px" }).setLngLat(anchor ?? [t.lon, t.lat]).setHTML(html).addTo(map);
    popup.getElement()?.querySelector("[data-fly3d]")?.addEventListener("click", () => openTourIn3D(t));
    popup.getElement()?.querySelector("[data-fly2d]")?.addEventListener("click", () => { popup?.remove(); fitRoute(t, false); });
    popup.getElement()?.querySelector("[data-del-pop]")?.addEventListener("click", () => { void removeGpxTour(t.id); });
    document.querySelectorAll(".tours-card").forEach((c) => c.classList.toggle("selected", (c as HTMLElement).dataset.id === t.id));
  };

  const render = () => {
    const q = (document.getElementById("tours-q") as HTMLInputElement).value.trim().toLowerCase();
    const kf = (document.getElementById("tours-kind") as HTMLSelectElement).value;
    const sf = (document.getElementById("tours-src") as HTMLSelectElement).value;
    const srt = (document.getElementById("tours-sort") as HTMLSelectElement).value;
    const sunOnly = (document.getElementById("chk-tours-sun-only") as HTMLInputElement).checked;
    const sunSet = SUN_SET[period];

    const enriched = tours
      .filter((t) => (kf === "all" || t.kind === kf) && (sf === "all" || t.source === sf))
      .filter((t) => !q || `${t.name} ${t.area} ${t.mun} ${t.microRegionName}`.toLowerCase().includes(q))
      .map((t) => {
        const risk = evalRisk(t, bulMap, period);
        const hasExpo = t.aspects.length > 0;
        const sunMatch = period === "tag" || (hasExpo && t.aspects.some((a) => sunSet.includes(a)));
        return { t, risk, sunMatch, hasExpo };
      })
      .filter((x) => !sunOnly || period === "tag" || x.sunMatch);

    enriched.sort((a, b) => {
      if (srt === "name") return a.t.name.localeCompare(b.t.name, "de");
      if (srt === "gain") return (b.t.gainM ?? -1) - (a.t.gainM ?? -1);
      if (srt === "risk") return (a.risk.level || 9) - (b.risk.level || 9) || a.t.name.localeCompare(b.t.name, "de");
      if (a.t.source !== b.t.source && (a.t.source === "GPX" || b.t.source === "GPX")) return a.t.source === "GPX" ? -1 : 1;
      if (period !== "tag" && a.sunMatch !== b.sunMatch) return a.sunMatch ? -1 : 1;
      return (a.risk.level || 9) - (b.risk.level || 9) || (b.t.lines.length - a.t.lines.length) || a.t.name.localeCompare(b.t.name, "de");
    });

    ensureLayers();
    (map.getSource("tours-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildGeo(enriched.map((x) => x.t)));
    (map.getSource("tours-active-src") as maplibregl.GeoJSONSource | undefined)?.setData(buildActiveGeo(getActiveTour()));
    updateActiveBar();

    const stats = document.getElementById("tours-stats")!;
    const gpxCount = tours.filter((t) => t.source === "GPX").length;
    stats.textContent = `${enriched.length} von ${tours.length} Touren (${gpxCount} GPX)` + (period !== "tag" ? ` · ${enriched.filter((x) => x.sunMatch).length} im Sonnenfenster` : "");

    const listEl = document.getElementById("tours-list")!;
    listEl.innerHTML = enriched.slice(0, 140).map(({ t, risk, sunMatch, hasExpo }) => {
      const [bg, fg] = LV_COLOR[risk.level] || LV_COLOR[0];
      const sunChip = period !== "tag" && hasExpo ? (sunMatch ? `<span class="tours-chip sun">☀ Sonne ${period.toUpperCase()}</span>` : `<span class="tours-chip shade">Schatten</span>`) : "";
      const srcChip = `<span class="tours-chip${t.source === "GPX" ? " gpx" : ""}">${t.source}</span>`;
      return `<div class="tours-item-row"><button type="button" class="tours-card${t.id === selectedId ? " selected" : ""}${period !== "tag" && hasExpo && !sunMatch ? " sun-dim" : ""}" data-id="${esc(t.id)}">`
        + `<div class="tours-ctop"><div class="tours-cname">${esc(t.name)}</div><span class="tours-badge" style="background:${bg};color:${fg}">${LV_LABEL[risk.level]}</span></div>`
        + `<div class="tours-meta">`
        + (t.gainM ? `<span>↑ ${t.gainM} Hm</span>` : "")
        + (t.maxElevM ? `<span>${t.maxElevM} m</span>` : "")
        + (t.distKm ? `<span>${t.distKm} km</span>` : "")
        + (t.aspects.length ? `<span>${esc(t.aspects.join("/"))}</span>` : "")
        + (t.kind === "pistentour" ? `<span class="tours-chip">Piste</span>` : "")
        + `${srcChip}${sunChip}</div></button>`
        + (t.source === "GPX" && !t.id.startsWith("gpx-repo:") ? `<button type="button" class="tours-del" data-del="${esc(t.id)}" title="GPX entfernen" aria-label="GPX entfernen">×</button>` : "")
        + `</div>`;
    }).join("") || `<div class="tours-note">Keine Treffer — wähle oben eine .gpx-Datei aus oder passe die Filter an.</div>`;

    listEl.querySelectorAll(".tours-card").forEach((el) => el.addEventListener("click", () => {
      const t = tours.find((x) => x.id === (el as HTMLElement).dataset.id);
      if (t) openTour(t);
    }));
    listEl.querySelectorAll(".tours-del").forEach((el) => el.addEventListener("click", () => {
      const id = (el as HTMLElement).dataset.del;
      if (id) void removeGpxTour(id);
    }));
  };

  const parsePeriod = (raw: string): Period => {
    const t = raw.toLowerCase();
    return t.includes("vm") || t.includes("am") || t.includes("vor") ? "vm" : t.includes("nm") || t.includes("pm") || t.includes("nach") ? "nm" : "tag";
  };
  const slot = document.getElementById("tours-period-slot")!;
  const hintEl = document.getElementById("tours-sun-hint")!;
  const ps = document.querySelector(".period-switch");
  if (ps) {
    slot.appendChild(ps);
    ps.addEventListener("click", (ev) => {
      const btn = (ev.target as HTMLElement).closest("button");
      if (btn) { period = parsePeriod((btn.dataset.period || "") + " " + (btn.textContent || "")); hintEl.textContent = HINT[period]; render(); }
    });
  } else {
    slot.innerHTML = `<div class="tours-fallback-ps"><button data-p="tag" class="active">Tag</button><button data-p="vm">Vm</button><button data-p="nm">Nm</button></div>`;
    slot.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      slot.querySelectorAll("button").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      period = (b.dataset.p as Period) || "tag";
      hintEl.textContent = HINT[period];
      render();
    }));
  }

  document.getElementById("tours-view-2d")?.addEventListener("click", () => {
    const t = getActiveTour();
    if (t) fitRoute(t, false);
    else map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
  });
  document.getElementById("tours-open-3d")?.addEventListener("click", () => {
    const t = getActiveTour();
    if (t) { openTourIn3D(t); return; }
    enable3dTerrain(true);
    map.easeTo({ pitch: 56, duration: 700 });
  });

  const sunMaster = document.getElementById("chk-sun-hillshade") as HTMLInputElement | null;
  const sunLocal = document.getElementById("chk-tours-sun") as HTMLInputElement | null;
  if (sunMaster && sunLocal) {
    sunLocal.checked = sunMaster.checked;
    sunLocal.addEventListener("change", () => { sunMaster.checked = sunLocal.checked; sunMaster.dispatchEvent(new Event("change")); });
    sunMaster.addEventListener("change", () => { sunLocal.checked = sunMaster.checked; });
  }
  const slopeMaster = document.getElementById("chk-slope") as HTMLInputElement | null;
  const slopeLocal = document.getElementById("chk-tours-slope") as HTMLInputElement | null;
  if (slopeMaster && slopeLocal) {
    slopeLocal.checked = slopeMaster.checked;
    slopeLocal.addEventListener("change", () => { slopeMaster.checked = slopeLocal.checked; slopeMaster.dispatchEvent(new Event("change")); });
  }

  const gpxMsg = document.getElementById("tours-gpx-msg")!;
  const importFiles = async (fileList: FileList | null) => {
    if (!fileList || !fileList.length) return;
    const files = Array.from(fileList).filter((f) => /\.gpx$/i.test(f.name) || /gpx|xml/i.test(f.type));
    if (!files.length) { gpxMsg.className = "tours-gpx-msg err"; gpxMsg.textContent = "Bitte nur .gpx-Dateien auswählen."; return; }
    gpxMsg.className = "tours-gpx-msg"; gpxMsg.textContent = `Lese ${files.length} GPX-Datei(en)…`;
    const regs = await loadMr();
    const added: TourItem[] = [], errs: string[] = [];
    for (const f of files) {
      try { added.push(parseGpxDoc(await f.text(), f.name, regs)); }
      catch (e) { errs.push(`${f.name}: ${e instanceof Error ? e.message : "Lesefehler"}`); }
    }
    if (added.length) {
      await idbPut(added).catch(() => {});
      const byId = new Map(userTours.map((t) => [t.id, t]));
      for (const a of added) byId.set(a.id, a);
      userTours = Array.from(byId.values());
      syncMerged();
      render();
      openTour(added[0]);
    }
    const withMr = added.filter((t) => t.microRegionId).length;
    gpxMsg.className = errs.length && !added.length ? "tours-gpx-msg err" : "tours-gpx-msg";
    gpxMsg.textContent = (added.length ? `${added.length} GPX lokal gespeichert (${withMr} mit Warnregion).` : "") + (errs.length ? ` Fehler: ${errs[0]}` : "");
  };

  const dropEl = document.getElementById("tours-gpx-drop")!;
  const fileIn = document.getElementById("tours-gpx-input") as HTMLInputElement;
  document.getElementById("tours-gpx-btn")?.addEventListener("click", () => fileIn.click());
  fileIn.addEventListener("change", () => { void importFiles(fileIn.files).finally(() => { fileIn.value = ""; }); });
  ["dragenter", "dragover"].forEach((ev) => dropEl.addEventListener(ev, (e) => { e.preventDefault(); dropEl.classList.add("drag"); }));
  ["dragleave", "drop"].forEach((ev) => dropEl.addEventListener(ev, (e) => { e.preventDefault(); dropEl.classList.remove("drag"); }));
  dropEl.addEventListener("drop", (e) => { void importFiles((e as DragEvent).dataTransfer?.files ?? null); });

  ["tours-q", "tours-kind", "tours-src", "tours-sort", "chk-tours-sun-only"].forEach((id) => {
    document.getElementById(id)?.addEventListener(id === "tours-q" ? "input" : "change", render);
  });

  window.addEventListener("app-mode-change", (ev) => {
    const mode = (ev as CustomEvent<string>).detail;
    syncLayerVis(mode);
    if (!isRouteMode()) popup?.remove();
    if (mode === "overview" && ps) {
      const dayBtn = Array.from(ps.querySelectorAll("button")).find((b) => /tag|all|day/i.test((b.dataset.period || "") + " " + (b.textContent || "")));
      if (dayBtn && !dayBtn.classList.contains("active")) dayBtn.click();
    }
    if (mode === "tours" && map.getLayer("slope-layer") && slopeLocal) {
      map.setLayoutProperty("slope-layer", "visibility", slopeLocal.checked ? "visible" : "none");
    }
  });

  Promise.all([
    fetchCached<{ items?: TourItem[] }>("./data/tours.json", "skitour-tours-v1"),
    fetchCached<CaamlDoc>("./data/caaml_v6.json", "skitour-caaml-v1"),
    idbAll(),
  ]).then(([tDoc, cDoc, stored]) => {
    baseTours = Array.isArray(tDoc?.items) ? tDoc!.items : [];
    userTours = stored;
    for (const b of cDoc?.bulletins ?? []) {
      for (const r of b.regions ?? []) if (r.regionID) bulMap.set(r.regionID, b);
    }
    syncMerged();
    render();
  });
}

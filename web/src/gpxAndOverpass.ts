import type { TerrainSampler } from "./terrainSampler";

export interface SimpleLineFeature {
  type: "Feature";
  properties: Record<string, string>;
  geometry: {
    type: "LineString";
    coordinates: number[][];
  };
}

export interface SimpleLineCollection {
  type: "FeatureCollection";
  features: SimpleLineFeature[];
}

export interface OsmOverlayBundle {
  pistes: SimpleLineCollection;
  skitours: SimpleLineCollection;
  trails: SimpleLineCollection;
}

export interface TrackProfilePoint {
  distKm: number;
  elevM: number;
  slopeDeg: number | null;
}

export interface TrackStats {
  name: string;
  distanceKm: number;
  ascentM: number;
  descentM: number;
  maxSlopeDeg: number | null;
  pctOver30: number;
  pctOver35: number;
  sampledCount: number;
  profile: TrackProfilePoint[];
}

function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function parseGpx(xmlText: string): { collection: SimpleLineCollection; name: string; coords: number[][] } {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("GPX-Datei konnte nicht gelesen werden (ungültiges XML).");
  }

  const name = doc.querySelector("trk > name, metadata > name")?.textContent?.trim() || "Importierte Route";
  let pts = Array.from(doc.querySelectorAll("trkpt"));
  if (pts.length < 2) pts = Array.from(doc.querySelectorAll("rtept"));

  const coords: number[][] = [];
  for (const pt of pts) {
    const lat = Number(pt.getAttribute("lat"));
    const lon = Number(pt.getAttribute("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleText = pt.querySelector("ele")?.textContent;
    const ele = eleText ? Number(eleText) : NaN;
    coords.push(Number.isFinite(ele) ? [lon, lat, ele] : [lon, lat]);
  }
  if (coords.length < 2) {
    throw new Error("GPX enthält weniger als 2 gültige Wegpunkte.");
  }

  return {
    name,
    coords,
    collection: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name },
          geometry: { type: "LineString", coordinates: coords.map((c) => [c[0], c[1]]) }
        }
      ]
    }
  };
}

export async function analyzeTrack(
  name: string,
  coords: number[][],
  sampler: TerrainSampler
): Promise<TrackStats> {
  const cumDistM: number[] = [0];
  let distanceM = 0;
  for (let i = 1; i < coords.length; i++) {
    distanceM += haversineM(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    cumDistM.push(distanceM);
  }

  const step = Math.max(1, Math.ceil(coords.length / 220));
  let prevEle: number | null = null;
  let ascentM = 0;
  let descentM = 0;
  let maxSlope: number | null = null;
  let over30 = 0;
  let over35 = 0;
  let sampledCount = 0;
  const profile: TrackProfilePoint[] = [];

  for (let i = 0; i < coords.length; i += step) {
    const [lon, lat, gpxEle] = coords[i];
    const sample = await sampler.sample(lon, lat);
    const ele = sample ? sample.elevM : Number.isFinite(gpxEle) ? gpxEle : null;
    if (ele !== null) {
      profile.push({
        distKm: cumDistM[i] / 1000,
        elevM: ele,
        slopeDeg: sample ? sample.slopeSmoothDeg : null
      });
      if (prevEle !== null) {
        const diff = ele - prevEle;
        if (Math.abs(diff) >= 2.0) {
          if (diff > 0) ascentM += diff;
          else descentM += -diff;
          prevEle = ele;
        }
      } else {
        prevEle = ele;
      }
    }
    if (sample) {
      sampledCount++;
      if (maxSlope === null || sample.slopeSmoothDeg > maxSlope) {
        maxSlope = sample.slopeSmoothDeg;
      }
      if (sample.slopeSmoothDeg >= 30) over30++;
      if (sample.slopeSmoothDeg >= 35) over35++;
    }
  }

  return {
    name,
    distanceKm: distanceM / 1000,
    ascentM: Math.round(ascentM),
    descentM: Math.round(descentM),
    maxSlopeDeg: maxSlope,
    pctOver30: sampledCount > 0 ? Math.round((over30 / sampledCount) * 100) : 0,
    pctOver35: sampledCount > 0 ? Math.round((over35 / sampledCount) * 100) : 0,
    sampledCount,
    profile
  };
}

function slopeColor(deg: number | null): string {
  if (deg === null) return "#94a3b8";
  if (deg >= 45) return "#a855f7";
  if (deg >= 40) return "#ef4444";
  if (deg >= 35) return "#f97316";
  if (deg >= 30) return "#eab308";
  if (deg >= 27) return "#fef08a";
  return "#38bdf8";
}

export function renderProfileSvg(profile: TrackProfilePoint[]): string {
  if (profile.length < 2) return "";
  const w = 260;
  const h = 84;
  const padX = 6;
  const padY = 10;

  const maxD = Math.max(profile[profile.length - 1].distKm, 0.01);
  let minE = Infinity;
  let maxE = -Infinity;
  for (const p of profile) {
    if (p.elevM < minE) minE = p.elevM;
    if (p.elevM > maxE) maxE = p.elevM;
  }
  const spanE = Math.max(maxE - minE, 20);

  const sx = (d: number) => padX + (d / maxD) * (w - 2 * padX);
  const sy = (e: number) => h - padY - ((e - minE) / spanE) * (h - 2 * padY);

  const segments: string[] = [];
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1];
    const b = profile[i];
    const col = slopeColor(b.slopeDeg);
    segments.push(
      `<line x1="${sx(a.distKm).toFixed(1)}" y1="${sy(a.elevM).toFixed(1)}" x2="${sx(b.distKm).toFixed(1)}" y2="${sy(b.elevM).toFixed(1)}" stroke="${col}" stroke-width="2.6" stroke-linecap="round"/>`
    );
  }

  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="margin-top:6px;background:rgba(15,23,42,0.65);border-radius:8px;">
    ${segments.join("")}
    <text x="${padX}" y="11" fill="#94a3b8" font-size="9">${Math.round(maxE)} m</text>
    <text x="${padX}" y="${h - 2}" fill="#94a3b8" font-size="9">${Math.round(minE)} m</text>
    <text x="${w - padX}" y="${h - 2}" fill="#94a3b8" font-size="9" text-anchor="end">${maxD.toFixed(1)} km</text>
  </svg>`;
}

interface OverpassElement {
  type: string;
  tags?: Record<string, string>;
  geometry?: Array<{ lat: number; lon: number }>;
}

export async function fetchOsmOverlay(bbox: {
  south: number;
  west: number;
  north: number;
  east: number;
}): Promise<OsmOverlayBundle> {
  const spanLat = bbox.north - bbox.south;
  const spanLon = bbox.east - bbox.west;
  if (spanLat > 0.35 || spanLon > 0.45) {
    throw new Error("Ausschnitt zu groß – bitte näher hineinzoomen.");
  }

  const boxStr = `${bbox.south.toFixed(5)},${bbox.west.toFixed(5)},${bbox.north.toFixed(5)},${bbox.east.toFixed(5)}`;
  const query = `[out:json][timeout:18];(
    way["piste:type"="downhill"](${boxStr});
    way["aerialway"](${boxStr});
    way["piste:type"="skitour"](${boxStr});
    way["route"="ski"](${boxStr});
    way["highway"~"^(path|track|footway)$"](${boxStr});
  );out geom;`;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 22000);
  try {
    const resp = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: `data=${encodeURIComponent(query)}`,
      signal: controller.signal
    });
    if (!resp.ok) {
      throw new Error(`Overpass antwortete mit HTTP ${resp.status}. Bitte gleich erneut versuchen.`);
    }
    const json = (await resp.json()) as { elements?: OverpassElement[] };
    const pistes: SimpleLineFeature[] = [];
    const skitours: SimpleLineFeature[] = [];
    const trails: SimpleLineFeature[] = [];

    for (const el of json.elements ?? []) {
      if (el.type !== "way" || !el.geometry || el.geometry.length < 2) continue;
      const tags = el.tags ?? {};
      const coords = el.geometry.map((p) => [p.lon, p.lat]);
      const feat: SimpleLineFeature = {
        type: "Feature",
        properties: {
          name: tags.name ?? "",
          sac_scale: tags.sac_scale ?? "",
          kind: tags["piste:type"] ?? tags.aerialway ?? tags.highway ?? ""
        },
        geometry: { type: "LineString", coordinates: coords }
      };

      if (tags["piste:type"] === "skitour" || tags.route === "ski") {
        skitours.push(feat);
      } else if (tags["piste:type"] === "downhill" || tags.aerialway) {
        pistes.push(feat);
      } else if (tags.highway) {
        trails.push(feat);
      }
    }

    return {
      pistes: { type: "FeatureCollection", features: pistes },
      skitours: { type: "FeatureCollection", features: skitours },
      trails: { type: "FeatureCollection", features: trails }
    };
  } finally {
    window.clearTimeout(timer);
  }
}

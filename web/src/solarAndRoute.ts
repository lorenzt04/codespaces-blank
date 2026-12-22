export interface SolarPosition {
  azimuthDeg: number;   // 0=N, 90=E, 180=S, 270=W
  elevationDeg: number; // <0 unter Horizont
  east: number;
  north: number;
  up: number;
}

export interface SlopeSolarInfo {
  sun: SolarPosition;
  isSunlit: boolean;
  cosIncidence: number;
  incidenceAngleDeg: number;
  relIntensityPct: number;
  statusLabel: string;
}

export interface SunWindow {
  firstLitTime: string | null;
  lastLitTime: string | null;
  peakTime: string | null;
  peakPct: number;
  litMinutes: number;
}

export interface ZoneFeature {
  type: "Feature";
  properties?: Record<string, unknown>;
  geometry?: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  };
}

export interface ZoneFeatureCollection {
  type: "FeatureCollection";
  features: ZoneFeature[];
}

export interface ZoneHit {
  name: string;
  info: string;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function formatMinutesHHMM(totalMinutes: number): string {
  const m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

/**
 * Berechnet den Sonnenstand (Azimut/Höhe + ENU-Einheitsvektor) nach NOAA/Meeus.
 * Genauigkeit für Mitteleuropa / Alpen: ca. ±0,1°.
 */
export function computeSolarPosition(latDeg: number, lonDeg: number, date: Date): SolarPosition {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const t = (jd - 2451545.0) / 36525.0;

  const l0 = ((280.46646 + t * (36000.76983 + t * 0.0003032)) % 360 + 360) % 360;
  const m = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);

  const mRad = m * DEG2RAD;
  const c =
    Math.sin(mRad) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * mRad) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * mRad) * 0.000289;

  const trueLong = l0 + c;
  const omega = 125.04 - 1934.136 * t;
  const lambdaRad = (trueLong - 0.00569 - 0.00478 * Math.sin(omega * DEG2RAD)) * DEG2RAD;

  const seconds = 21.448 - t * (46.815 + t * (0.00059 - t * 0.001813));
  const obliq0 = 23 + (26 + seconds / 60) / 60;
  const obliqRad = (obliq0 + 0.00256 * Math.cos(omega * DEG2RAD)) * DEG2RAD;

  const declRad = Math.asin(clamp(Math.sin(obliqRad) * Math.sin(lambdaRad), -1, 1));
  const y = Math.pow(Math.tan(obliqRad / 2), 2);
  const l0Rad = l0 * DEG2RAD;
  const eqTimeMin =
    4 *
    RAD2DEG *
    (y * Math.sin(2 * l0Rad) -
      2 * e * Math.sin(mRad) +
      4 * e * y * Math.sin(mRad) * Math.cos(2 * l0Rad) -
      0.5 * y * y * Math.sin(4 * l0Rad) -
      1.25 * e * e * Math.sin(2 * mRad));

  const utcMinutes =
    date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
  const trueSolarMin = ((utcMinutes + eqTimeMin + 4 * lonDeg) % 1440 + 1440) % 1440;
  const haRad = (trueSolarMin / 4 - 180) * DEG2RAD;
  const latRad = latDeg * DEG2RAD;

  // Direktes ENU-System (vermeidet Quadranten-Fehler bei atan2)
  const east = -Math.cos(declRad) * Math.sin(haRad);
  const north =
    Math.sin(declRad) * Math.cos(latRad) -
    Math.cos(declRad) * Math.sin(latRad) * Math.cos(haRad);
  const up =
    Math.sin(declRad) * Math.sin(latRad) +
    Math.cos(declRad) * Math.cos(latRad) * Math.cos(haRad);

  const azimuthDeg = ((Math.atan2(east, north) * RAD2DEG) + 360) % 360;
  const elevationDeg = Math.asin(clamp(up, -1, 1)) * RAD2DEG;
  return { azimuthDeg, elevationDeg, east, north, up };
}

/**
 * Prüft Eigen-Besonnung eines Hangs aus Hangneigung + Exposition.
 * Hinweis: Berücksichtigt noch keinen Fernhorizont-Schattenwurf durch Nachbargipfel.
 */
export function evaluateSlopeSolar(
  latDeg: number,
  lonDeg: number,
  slopeDeg: number,
  aspectDeg: number | null,
  date: Date
): SlopeSolarInfo {
  const sun = computeSolarPosition(latDeg, lonDeg, date);
  const sRad = slopeDeg * DEG2RAD;
  const aRad = (aspectDeg ?? 0) * DEG2RAD;

  const nEast = aspectDeg === null ? 0 : Math.sin(sRad) * Math.sin(aRad);
  const nNorth = aspectDeg === null ? 0 : Math.sin(sRad) * Math.cos(aRad);
  const nUp = aspectDeg === null ? 1 : Math.cos(sRad);

  const dot = nEast * sun.east + nNorth * sun.north + nUp * sun.up;
  if (sun.elevationDeg <= 0) {
    return {
      sun,
      isSunlit: false,
      cosIncidence: 0,
      incidenceAngleDeg: 0,
      relIntensityPct: 0,
      statusLabel: "Nacht (Sonne unter Horizont)"
    };
  }
  if (dot <= 0) {
    return {
      sun,
      isSunlit: false,
      cosIncidence: 0,
      incidenceAngleDeg: 0,
      relIntensityPct: 0,
      statusLabel: "Eigenschatten (Hang abgewandt)"
    };
  }
  const cosInc = clamp(dot, 0, 1);
  const pct = Math.round(cosInc * 100);
  const angleDeg = Math.round(90 - Math.acos(cosInc) * RAD2DEG);
  return {
    sun,
    isSunlit: true,
    cosIncidence: cosInc,
    incidenceAngleDeg: angleDeg,
    relIntensityPct: pct,
    statusLabel: `Besonnt (${pct}% · Winkel ${angleDeg}°)`
  };
}

export function computeSunWindow(
  latDeg: number,
  lonDeg: number,
  slopeDeg: number,
  aspectDeg: number | null,
  dateStr: string
): SunWindow {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return { firstLitTime: null, lastLitTime: null, peakTime: null, peakPct: 0, litMinutes: 0 };
  }

  let firstMin: number | null = null;
  let lastMin: number | null = null;
  let peakMin: number | null = null;
  let peakPct = 0;
  let litMinutes = 0;

  for (let min = 270; min <= 1320; min += 15) {
    const dt = new Date(y, m - 1, d, Math.floor(min / 60), min % 60, 0);
    const ev = evaluateSlopeSolar(latDeg, lonDeg, slopeDeg, aspectDeg, dt);
    if (ev.isSunlit) {
      if (firstMin === null) firstMin = min;
      lastMin = min;
      litMinutes += 15;
      if (ev.relIntensityPct > peakPct) {
        peakPct = ev.relIntensityPct;
        peakMin = min;
      }
    }
  }

  return {
    firstLitTime: firstMin !== null ? formatMinutesHHMM(firstMin) : null,
    lastLitTime: lastMin !== null ? formatMinutesHHMM(lastMin) : null,
    peakTime: peakMin !== null ? formatMinutesHHMM(peakMin) : null,
    peakPct,
    litMinutes
  };
}

/**
 * Richtwert-Aufstiegszeit nach klassischer Touren-Faustformel (350 hm/h | 4 km/h).
 */
export function estimateAscentMinutes(distanceKm: number, ascentM: number): number {
  const hVert = Math.max(0, ascentM) / 350;
  const hHoriz = Math.max(0, distanceKm) / 4;
  return Math.round((Math.max(hVert, hHoriz) + Math.min(hVert, hHoriz) * 0.5) * 60);
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildGpxXml(
  name: string,
  points: Array<{ lon: number; lat: number; ele?: number | null }>
): string {
  const nowIso = new Date().toISOString();
  const trkpts = points
    .map((p) => {
      const eleTag =
        p.ele !== undefined && p.ele !== null && Number.isFinite(p.ele)
          ? `<ele>${p.ele.toFixed(1)}</ele>`
          : "";
      return `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${eleTag}</trkpt>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Skitour Euregio Planner" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(name)}</name>
    <time>${nowIso}</time>
  </metadata>
  <trk>
    <name>${escapeXml(name)}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

function pointOnSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): boolean {
  const cross = (py - ay) * (bx - ax) - (px - ax) * (by - ay);
  if (Math.abs(cross) > 1e-10) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -1e-10) return false;
  const lenSq = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  return dot <= lenSq + 1e-10;
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (pointOnSegment(lon, lat, xj, yj, xi, yi)) return true;
    const intersects = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygonRings(lon: number, lat: number, rings: number[][][]): boolean {
  if (rings.length === 0 || !pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

export function findZonesAtPoint(lon: number, lat: number, zones: ZoneFeatureCollection): ZoneHit[] {
  const hits: ZoneHit[] = [];
  for (const feat of zones.features) {
    const g = feat.geometry;
    if (!g) continue;
    let inside = false;
    if (g.type === "Polygon") {
      inside = pointInPolygonRings(lon, lat, g.coordinates as number[][][]);
    } else if (g.type === "MultiPolygon") {
      inside = (g.coordinates as number[][][][]).some((poly) =>
        pointInPolygonRings(lon, lat, poly)
      );
    }
    if (inside) {
      const p = feat.properties ?? {};
      const name = String(p.name ?? p.NAME ?? p.bezeichnung ?? p.title ?? p.id ?? "Wildruhe-/Schutzzone");
      const info = String(p.description ?? p.hinweis ?? p.zeitraum ?? p.note ?? "");
      hits.push({ name, info });
    }
  }
  return hits;
}

export function findZonesAlongRoute(coords: number[][], zones: ZoneFeatureCollection): string[] {
  if (zones.features.length === 0 || coords.length === 0) return [];
  const names = new Set<string>();
  const step = Math.max(1, Math.floor(coords.length / 180));
  for (let i = 0; i < coords.length; i += step) {
    const hits = findZonesAtPoint(coords[i][0], coords[i][1], zones);
    for (const h of hits) names.add(h.name);
  }
  const last = coords[coords.length - 1];
  for (const h of findZonesAtPoint(last[0], last[1], zones)) names.add(h.name);
  return Array.from(names);
}

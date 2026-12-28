import { aspectToSector, type AspectSector } from "./terrainSampler";

export type TimePeriod = "all_day" | "earlier" | "later";

export interface ElevationBounds {
  lowerBound?: string | number | null;
  upperBound?: string | number | null;
}

export interface CaamlBulletin {
  bulletinID?: string;
  publicationTime?: string;
  validTime?: { startTime?: string; endTime?: string };
  regions?: Array<{ regionID?: string; name?: string }>;
  dangerRatings?: Array<{
    mainValue?: string;
    elevation?: ElevationBounds;
    validTimePeriod?: string;
  }>;
  avalancheProblems?: Array<{
    problemType?: string;
    aspects?: string[];
    elevation?: ElevationBounds;
    validTimePeriod?: string;
    snowpackStability?: string;
    frequency?: string;
    avalancheSize?: number;
    dangerRatingValue?: string;
  }>;
  tendency?: Array<{ highlights?: string; tendencyType?: string }>;
  avalancheActivity?: { highlights?: string; comment?: string };
  snowpackStructure?: { comment?: string };
}

export interface CaamlData {
  bulletins?: CaamlBulletin[];
}

export interface GeoJsonGeometry {
  type: "Polygon" | "MultiPolygon";
  coordinates: number[][][] | number[][][][];
}

export interface MicroRegionFeature {
  type: "Feature";
  properties?: Record<string, unknown>;
  geometry?: GeoJsonGeometry;
}

export interface MicroRegionsGeoJson {
  type: "FeatureCollection";
  features: MicroRegionFeature[];
}

export interface SyncMeta {
  source: "demo" | "live" | "file";
  is_demo: boolean;
  fetched_at: string;
  bulletin_count?: number;
  matched_count?: number;
  latest_valid_until?: string | null;
}

export interface MatchedProblem {
  problemType: string;
  label: string;
  aspects: string[];
  elevationText: string;
  validTimePeriod: string;
}

export interface AvalancheMatchResult {
  regionId: string | null;
  regionName: string | null;
  bulletinId: string | null;
  publicationTime: string | null;
  validUntil: string | null;
  isExpired: boolean;
  maxDangerLevel: number | null;
  maxDangerLabel: string | null;
  dangerBg: string;
  dangerFg: string;
  matchingProblems: MatchedProblem[];
  highlights: string;
  comment: string;
  snowpackComment: string;
  warnings: string[];
}

export const DANGER_MAP: Record<string, { level: number; label: string; bg: string; fg: string }> = {
  low: { level: 1, label: "Gering", bg: "#ccff66", fg: "#1a2e05" },
  moderate: { level: 2, label: "Mäßig", bg: "#ffff00", fg: "#2b2b00" },
  considerable: { level: 3, label: "Erheblich", bg: "#ff9900", fg: "#2c1400" },
  high: { level: 4, label: "Groß", bg: "#ff0000", fg: "#ffffff" },
  very_high: { level: 5, label: "Sehr groß", bg: "#171717", fg: "#ff4d4d" }
};

export const PROBLEM_LABELS_DE: Record<string, string> = {
  new_snow: "Neuschnee",
  wind_slab: "Triebschnee",
  persistent_weak_layers: "Altschneeproblem",
  wet_snow: "Nassschnee",
  gliding_snow: "Gleitschnee",
  favourable_situation: "Günstige Lawinensituation",
  cornices: "Wächten"
};

export function extractRegionId(props: Record<string, unknown>): string | null {
  const raw = props.id ?? props.regionID ?? props.id_ext ?? props.code;
  return raw ? String(raw) : null;
}

export function lookupBulletinRegionName(regionId: string, caaml: CaamlData): string | null {
  for (const b of caaml.bulletins ?? []) {
    for (const r of b.regions ?? []) {
      if (r.regionID && String(r.regionID) === regionId && r.name) {
        return String(r.name);
      }
    }
  }
  return null;
}

export function validateCaamlAndRegions(
  caaml: CaamlData,
  regions: MicroRegionsGeoJson
): { valid: boolean; matchedCount: number; bulletinCount: number; latestValidUntil: string | null; error?: string } {
  const bulletins = Array.isArray(caaml.bulletins) ? caaml.bulletins : null;
  if (!bulletins) {
    return { valid: false, matchedCount: 0, bulletinCount: 0, latestValidUntil: null, error: "CAAMLv6-JSON hat kein Feld 'bulletins'." };
  }
  if (regions.type !== "FeatureCollection" || !Array.isArray(regions.features)) {
    return { valid: false, matchedCount: 0, bulletinCount: bulletins.length, latestValidUntil: null, error: "Mikroregionen sind keine GeoJSON-FeatureCollection." };
  }

  const geoIds = new Set<string>();
  for (const f of regions.features) {
    const rid = extractRegionId(f.properties ?? {});
    if (rid) geoIds.add(rid);
  }

  const bulIds = new Set<string>();
  let latestValidUntil: string | null = null;
  for (const b of bulletins) {
    for (const r of b.regions ?? []) {
      if (r.regionID) bulIds.add(String(r.regionID));
    }
    const end = b.validTime?.endTime;
    if (end && (!latestValidUntil || end > latestValidUntil)) {
      latestValidUntil = end;
    }
  }

  let matchedCount = 0;
  for (const id of bulIds) {
    if (geoIds.has(id)) matchedCount++;
  }

  if (bulletins.length > 0 && matchedCount === 0) {
    return {
      valid: false,
      matchedCount: 0,
      bulletinCount: bulletins.length,
      latestValidUntil,
      error: "Keine regionID im Bulletin passt zu den IDs der geladenen Mikroregionen."
    };
  }

  return { valid: true, matchedCount, bulletinCount: bulletins.length, latestValidUntil };
}

function pointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): boolean {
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

export function findMicroRegion(
  lon: number,
  lat: number,
  geojson: MicroRegionsGeoJson
): { id: string; name: string } | null {
  for (const feat of geojson.features) {
    const g = feat.geometry;
    if (!g) continue;
    let hit = false;
    if (g.type === "Polygon") {
      hit = pointInPolygonRings(lon, lat, g.coordinates as number[][][]);
    } else if (g.type === "MultiPolygon") {
      hit = (g.coordinates as number[][][][]).some((poly) => pointInPolygonRings(lon, lat, poly));
    }
    if (hit) {
      const p = feat.properties ?? {};
      const id = extractRegionId(p);
      if (!id) continue;
      const name = p.name ? String(p.name) : id;
      return { id, name };
    }
  }
  return null;
}

function parseBoundM(raw: string | number | null | undefined, treelineM: number): { m: number | null; isTreeline: boolean } {
  if (raw === null || raw === undefined || raw === "") return { m: null, isTreeline: false };
  if (String(raw).trim().toLowerCase() === "treeline") return { m: treelineM, isTreeline: true };
  const parsed = Math.round(Number(raw));
  return { m: Number.isFinite(parsed) ? parsed : null, isTreeline: false };
}

export function formatElevationRange(elev: ElevationBounds | undefined, treelineM: number): string {
  if (!elev) return "alle Höhen";
  const lo = parseBoundM(elev.lowerBound, treelineM);
  const hi = parseBoundM(elev.upperBound, treelineM);
  const loStr = lo.isTreeline ? `Waldgrenze (~${treelineM} m)` : lo.m !== null ? `${lo.m} m` : "";
  const hiStr = hi.isTreeline ? `Waldgrenze (~${treelineM} m)` : hi.m !== null ? `${hi.m} m` : "";
  if (loStr && hiStr) return `${loStr} – ${hiStr}`;
  if (loStr) return `über ${loStr}`;
  if (hiStr) return `unter ${hiStr}`;
  return "alle Höhen";
}

function elevationMatches(
  elev: ElevationBounds | undefined,
  elevM: number,
  treelineM: number,
  warnM: number
): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  if (!elev) return { ok: true, warnings };

  const lo = parseBoundM(elev.lowerBound, treelineM);
  const hi = parseBoundM(elev.upperBound, treelineM);
  if (lo.isTreeline || hi.isTreeline) {
    warnings.push(`Höhengrenze "Waldgrenze" (Näherung ${treelineM} m – anpassbar unter Ebenen!).`);
  }
  if (lo.m !== null && Math.abs(elevM - lo.m) <= warnM) {
    warnings.push(`Grenzbereich nahe Untergrenze ${lo.m} m (±${warnM} m).`);
  }
  if (hi.m !== null && Math.abs(elevM - hi.m) <= warnM) {
    warnings.push(`Grenzbereich nahe Obergrenze ${hi.m} m (±${warnM} m).`);
  }

  if (lo.m !== null && elevM < lo.m) return { ok: false, warnings };
  if (hi.m !== null && elevM > hi.m) return { ok: false, warnings };
  return { ok: true, warnings };
}

export function matchPointToBulletin(
  lon: number,
  lat: number,
  elevM: number,
  aspectDeg: number | null,
  caaml: CaamlData,
  regions: MicroRegionsGeoJson,
  period: TimePeriod,
  treelineM = 1900,
  warnM = 100
): AvalancheMatchResult {
  const sector: AspectSector | null = aspectToSector(aspectDeg);
  const region = findMicroRegion(lon, lat, regions);
  if (!region) {
    return {
      regionId: null,
      regionName: null,
      bulletinId: null,
      publicationTime: null,
      validUntil: null,
      isExpired: true,
      maxDangerLevel: null,
      maxDangerLabel: null,
      dangerBg: "#475569",
      dangerFg: "#f8fafc",
      matchingProblems: [],
      highlights: "",
      comment: "",
      snowpackComment: "",
      warnings: ["Punkt liegt außerhalb der geladenen Lawinen-Mikroregionen."]
    };
  }

  const resolvedName = lookupBulletinRegionName(region.id, caaml) ?? region.name;
  const bulletin = (caaml.bulletins ?? []).find((b) =>
    (b.regions ?? []).some((r) => String(r.regionID) === region.id)
  );
  if (!bulletin) {
    return {
      regionId: region.id,
      regionName: resolvedName,
      bulletinId: null,
      publicationTime: null,
      validUntil: null,
      isExpired: true,
      maxDangerLevel: null,
      maxDangerLabel: null,
      dangerBg: "#475569",
      dangerFg: "#f8fafc",
      matchingProblems: [],
      highlights: "",
      comment: "",
      snowpackComment: "",
      warnings: [`Kein Bulletin für Region ${region.id} vorhanden.`]
    };
  }

  const validUntil = bulletin.validTime?.endTime ?? null;
  const endMs = validUntil ? Date.parse(validUntil) : NaN;
  const isExpired = !Number.isFinite(endMs) || Date.now() > endMs;
  const warnings: string[] = [];
  if (isExpired) {
    warnings.push("ACHTUNG: Lawinenbericht abgelaufen oder ohne gültigen Zeitstempel!");
  }

  const periodOk = (objPeriod?: string): boolean => {
    if (!objPeriod || objPeriod === "all_day" || period === "all_day") return true;
    return objPeriod === period;
  };

  let maxLevel: number | null = null;
  let maxLabel: string | null = null;
  let dangerBg = "#475569";
  let dangerFg = "#f8fafc";

  for (const dr of bulletin.dangerRatings ?? []) {
    if (!periodOk(dr.validTimePeriod)) continue;
    const match = elevationMatches(dr.elevation, elevM, treelineM, warnM);
    if (!match.ok) continue;
    warnings.push(...match.warnings);
    const key = String(dr.mainValue ?? "").toLowerCase();
    const mapped = DANGER_MAP[key];
    if (mapped && (maxLevel === null || mapped.level > maxLevel)) {
      maxLevel = mapped.level;
      maxLabel = mapped.label;
      dangerBg = mapped.bg;
      dangerFg = mapped.fg;
    }
  }

  const matchingProblems: MatchedProblem[] = [];
  for (const prob of bulletin.avalancheProblems ?? []) {
    if (!periodOk(prob.validTimePeriod)) continue;
    const match = elevationMatches(prob.elevation, elevM, treelineM, warnM);
    if (!match.ok) continue;
    const aspects = (prob.aspects ?? []).map((a) => String(a).toUpperCase());
    const aspectOk = sector === null || aspects.length === 0 || aspects.includes(sector);
    if (!aspectOk) continue;

    warnings.push(...match.warnings);
    const pType = String(prob.problemType ?? "unknown");
    matchingProblems.push({
      problemType: pType,
      label: PROBLEM_LABELS_DE[pType] ?? pType,
      aspects,
      elevationText: formatElevationRange(prob.elevation, treelineM),
      validTimePeriod: prob.validTimePeriod ?? "all_day"
    });
  }

  if (aspectDeg !== null) {
    const shifted = (((aspectDeg - 22.5) % 45) + 45) % 45;
    if (Math.min(shifted, 45 - shifted) <= 5) {
      warnings.push(`Exposition ${aspectDeg.toFixed(0)}° nahe einer Sektorgrenze – Nachbarsektor mitprüfen.`);
    }
  }

  return {
    regionId: region.id,
    regionName: resolvedName,
    bulletinId: bulletin.bulletinID ?? null,
    publicationTime: bulletin.publicationTime ?? null,
    validUntil,
    isExpired,
    maxDangerLevel: maxLevel,
    maxDangerLabel: maxLabel,
    dangerBg,
    dangerFg,
    matchingProblems,
    highlights: bulletin.avalancheActivity?.highlights ?? "",
    comment: bulletin.avalancheActivity?.comment ?? "",
    snowpackComment: bulletin.snowpackStructure?.comment ?? "",
    warnings: Array.from(new Set(warnings))
  };
}

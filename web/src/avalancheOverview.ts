import type maplibregl from "maplibre-gl";
import {
  DANGER_MAP,
  PROBLEM_LABELS_DE,
  extractRegionId,
  formatElevationRange,
  lookupBulletinRegionName,
  type CaamlData,
  type ElevationBounds,
  type GeoJsonGeometry,
  type MicroRegionsGeoJson,
  type TimePeriod
} from "./avalancheMatcher";
import { SKI_NORDIC_LAYER_IDS, SKI_PISTE_LAYER_IDS } from "./pisteLayer";
import { WEBCAM_LAYER_IDS } from "./webcamLayer";
import "./overview.css";

export type AppMode = "overview" | "planner" | "tours" | "nordic" | "ideas";

interface OverviewProblem {
  problemType: string;
  label: string;
  aspects: string[];
  elevation?: ElevationBounds;
  elevationText: string;
  stability?: string;
  frequency?: string;
  size?: number;
  dangerColor: string;
}

interface RegionOverviewInfo {
  id: string;
  name: string;
  isSouthTyrol: boolean;
  bulletinId: string | null;
  publicationTime: string | null;
  validUntil: string | null;
  isExpired: boolean;
  maxLevel: number | null;
  maxLabel: string;
  dangerBg: string;
  dangerFg: string;
  upperLevel: number | null;
  upperBg: string;
  upperFg: string;
  lowerLevel: number | null;
  lowerBg: string;
  lowerFg: string;
  isSplit: boolean;
  splitBoundText: string;
  problems: OverviewProblem[];
  highlights: string;
  comment: string;
  snowpackComment: string;
  tendencyText: string;
  bbox: [[number, number], [number, number]] | null;
}

const STABILITY_DE: Record<string, string> = {
  very_poor: "sehr schwach",
  poor: "schwach",
  fair: "mittel",
  good: "gut"
};

const FREQUENCY_DE: Record<string, string> = {
  many: "viele",
  some: "einige",
  few: "wenige",
  none: "keine"
};

const TENDENCY_DE: Record<string, string> = {
  decreasing: "Gefahr abnehmend",
  steady: "Gefahr gleichbleibend",
  increasing: "Gefahr zunehmend"
};

const SECTOR_ORDER = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function periodMatches(itemPeriod: string | undefined, active: TimePeriod): boolean {
  if (!itemPeriod || itemPeriod === "all_day" || active === "all_day") return true;
  return itemPeriod === active;
}

function formatBoundShort(raw: string | number | null | undefined, treelineM: number): string {
  if (raw === null || raw === undefined || raw === "") return "";
  if (String(raw).trim().toLowerCase() === "treeline") return `WG (~${treelineM}m)`;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? `${n} m` : String(raw);
}

function formatPeriodDe(period: TimePeriod): string {
  if (period === "earlier") return "Vormittag";
  if (period === "later") return "Nachmittag";
  return "Ganztägig";
}

function computeGeomBbox(geom?: GeoJsonGeometry): [[number, number], [number, number]] | null {
  if (!geom) return null;
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  const walkRing = (ring: number[][]): void => {
    for (const pt of ring) {
      if (pt[0] < minLon) minLon = pt[0];
      if (pt[0] > maxLon) maxLon = pt[0];
      if (pt[1] < minLat) minLat = pt[1];
      if (pt[1] > maxLat) maxLat = pt[1];
    }
  };
  if (geom.type === "Polygon") {
    for (const ring of geom.coordinates as number[][][]) walkRing(ring);
  } else if (geom.type === "MultiPolygon") {
    for (const poly of geom.coordinates as number[][][][]) {
      for (const ring of poly) walkRing(ring);
    }
  }
  return Number.isFinite(minLon) ? [[minLon, minLat], [maxLon, maxLat]] : null;
}

function unionBounds(
  list: Array<[[number, number], [number, number]] | null>
): [[number, number], [number, number]] | null {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const b of list) {
    if (!b) continue;
    if (b[0][0] < minLon) minLon = b[0][0];
    if (b[0][1] < minLat) minLat = b[0][1];
    if (b[1][0] > maxLon) maxLon = b[1][0];
    if (b[1][1] > maxLat) maxLat = b[1][1];
  }
  return Number.isFinite(minLon) ? [[minLon, minLat], [maxLon, maxLat]] : null;
}

function formatDateDe(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString("de-AT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function buildRegionOverviewMap(
  caaml: CaamlData,
  regions: MicroRegionsGeoJson,
  period: TimePeriod,
  treelineM: number
): Map<string, RegionOverviewInfo> {
  const byId = new Map<string, RegionOverviewInfo>();
  const bulletinByRegion = new Map<string, NonNullable<CaamlData["bulletins"]>[number]>();
  for (const b of caaml.bulletins ?? []) {
    for (const r of b.regions ?? []) {
      if (r.regionID && !bulletinByRegion.has(String(r.regionID))) {
        bulletinByRegion.set(String(r.regionID), b);
      }
    }
  }

  for (const feat of regions.features) {
    const props = feat.properties ?? {};
    const id = extractRegionId(props);
    if (!id) continue;
    const isSouthTyrol = id.startsWith("IT-32-BZ");
    const name = lookupBulletinRegionName(id, caaml) ?? (props.name ? String(props.name) : id);
    const bbox = computeGeomBbox(feat.geometry);
    const b = bulletinByRegion.get(id);

    if (!b) {
      byId.set(id, {
        id, name, isSouthTyrol, bulletinId: null, publicationTime: null, validUntil: null,
        isExpired: true, maxLevel: null, maxLabel: "Keine Daten",
        dangerBg: "#64748b", dangerFg: "#f8fafc",
        upperLevel: null, upperBg: "#64748b", upperFg: "#f8fafc",
        lowerLevel: null, lowerBg: "#64748b", lowerFg: "#f8fafc",
        isSplit: false, splitBoundText: "", problems: [],
        highlights: "", comment: "", snowpackComment: "", tendencyText: "", bbox
      });
      continue;
    }

    const validUntil = b.validTime?.endTime ?? null;
    const endMs = validUntil ? Date.parse(validUntil) : NaN;
    const isExpired = !Number.isFinite(endMs) || Date.now() > endMs;

    let maxInfo = { level: 0, label: "–", bg: "#64748b", fg: "#f8fafc" };
    let upper = { level: 0, bg: "#64748b", fg: "#f8fafc" };
    let lower = { level: 0, bg: "#64748b", fg: "#f8fafc" };
    let splitBoundText = "";
    let hasUpperOnly = false;
    let hasLowerOnly = false;

    const ratings = (b.dangerRatings ?? []).filter((dr) => periodMatches(dr.validTimePeriod, period));
    for (const dr of ratings) {
      const m = DANGER_MAP[String(dr.mainValue ?? "").toLowerCase()];
      if (!m) continue;
      if (m.level > maxInfo.level) maxInfo = m;
      const lo = dr.elevation?.lowerBound;
      const hi = dr.elevation?.upperBound;
      if (lo && !hi) {
        hasUpperOnly = true;
        if (m.level >= upper.level) upper = { level: m.level, bg: m.bg, fg: m.fg };
        if (!splitBoundText) splitBoundText = formatBoundShort(lo, treelineM);
      } else if (hi && !lo) {
        hasLowerOnly = true;
        if (m.level >= lower.level) lower = { level: m.level, bg: m.bg, fg: m.fg };
        if (!splitBoundText) splitBoundText = formatBoundShort(hi, treelineM);
      } else {
        if (m.level >= upper.level) upper = { level: m.level, bg: m.bg, fg: m.fg };
        if (m.level >= lower.level) lower = { level: m.level, bg: m.bg, fg: m.fg };
      }
    }

    const isSplit = hasUpperOnly && hasLowerOnly && upper.level > 0 && lower.level > 0 && upper.level !== lower.level;
    const problems: OverviewProblem[] = [];
    for (const ap of b.avalancheProblems ?? []) {
      if (!periodMatches(ap.validTimePeriod, period)) continue;
      const pt = String(ap.problemType ?? "unknown");
      const dMap = ap.dangerRatingValue ? DANGER_MAP[ap.dangerRatingValue.toLowerCase()] : undefined;
      problems.push({
        problemType: pt,
        label: PROBLEM_LABELS_DE[pt] ?? pt,
        aspects: (ap.aspects ?? []).map((a) => String(a).toUpperCase()),
        elevation: ap.elevation,
        elevationText: formatElevationRange(ap.elevation, treelineM),
        stability: ap.snowpackStability ? (STABILITY_DE[ap.snowpackStability] ?? ap.snowpackStability) : undefined,
        frequency: ap.frequency ? (FREQUENCY_DE[ap.frequency] ?? ap.frequency) : undefined,
        size: typeof ap.avalancheSize === "number" ? ap.avalancheSize : undefined,
        dangerColor: dMap ? dMap.bg : "#f97316"
      });
    }

    const tend = b.tendency?.[0];
    const tendPrefix = tend?.tendencyType ? (TENDENCY_DE[tend.tendencyType] ?? "") : "";
    const tendBody = tend?.highlights ?? "";
    const tendencyText = [tendPrefix, tendBody].filter(Boolean).join(": ");

    const mapBg = maxInfo.level === 5 ? "#262626" : maxInfo.bg;
    byId.set(id, {
      id, name, isSouthTyrol,
      bulletinId: b.bulletinID ?? null,
      publicationTime: b.publicationTime ?? null,
      validUntil, isExpired,
      maxLevel: maxInfo.level > 0 ? maxInfo.level : null,
      maxLabel: maxInfo.level > 0 ? maxInfo.label : "Keine Angabe",
      dangerBg: mapBg, dangerFg: maxInfo.fg,
      upperLevel: upper.level > 0 ? upper.level : null,
      upperBg: upper.level === 5 ? "#262626" : upper.bg,
      upperFg: upper.fg,
      lowerLevel: lower.level > 0 ? lower.level : null,
      lowerBg: lower.level === 5 ? "#262626" : lower.bg,
      lowerFg: lower.fg,
      isSplit, splitBoundText,
      problems,
      highlights: b.avalancheActivity?.highlights ?? "",
      comment: b.avalancheActivity?.comment ?? "",
      snowpackComment: b.snowpackStructure?.comment ?? "",
      tendencyText,
      bbox
    });
  }
  return byId;
}

function buildOverviewGeoJson(
  regions: MicroRegionsGeoJson,
  infoMap: Map<string, RegionOverviewInfo>
): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: regions.features.map((f) => {
      const id = extractRegionId(f.properties ?? {}) ?? "";
      const info = infoMap.get(id);
      return {
        type: "Feature",
        properties: {
          id,
          name: info?.name ?? id,
          fillColor: info?.dangerBg ?? "#64748b",
          isBz: info?.isSouthTyrol ? 1 : 0,
          level: info?.maxLevel ?? 0
        },
        geometry: f.geometry as unknown as GeoJSON.Geometry
      };
    })
  };
}

function renderDangerElevationSvg(info: RegionOverviewInfo): string {
  if (info.isSplit && info.upperLevel !== null && info.lowerLevel !== null) {
    return (
      `<svg width="56" height="44" viewBox="0 0 56 44" aria-hidden="true">` +
      `<polygon points="28,4 40,22 16,22" fill="${info.upperBg}" stroke="#0f172a" stroke-width="1.4" stroke-linejoin="round"/>` +
      `<polygon points="16,22 40,22 52,40 4,40" fill="${info.lowerBg}" stroke="#0f172a" stroke-width="1.4" stroke-linejoin="round"/>` +
      `<text x="28" y="19" text-anchor="middle" font-size="10" font-weight="800" fill="${info.upperFg}">${info.upperLevel}</text>` +
      `<text x="28" y="36" text-anchor="middle" font-size="11" font-weight="800" fill="${info.lowerFg}">${info.lowerLevel}</text>` +
      `</svg>`
    );
  }
  const lvl = info.maxLevel !== null ? String(info.maxLevel) : "–";
  return (
    `<svg width="56" height="44" viewBox="0 0 56 44" aria-hidden="true">` +
    `<polygon points="28,4 52,40 4,40" fill="${info.dangerBg}" stroke="#0f172a" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<text x="28" y="34" text-anchor="middle" font-size="15" font-weight="800" fill="${info.dangerFg}">${lvl}</text>` +
    `</svg>`
  );
}

export function renderProblemIconSvg(problemType: string, size = 26): string {
  let inner = "";
  switch (problemType) {
    case "new_snow":
      inner =
        `<path d="M14 5v18M6.2 9.5l15.6 9M21.8 9.5l-15.6 9" stroke="#38bdf8" stroke-width="2" stroke-linecap="round"/>` +
        `<circle cx="14" cy="14" r="2.2" fill="#e0f2fe"/>`;
      break;
    case "wind_slab":
      inner =
        `<path d="M3 10h12a2.5 2.5 0 1 0-2.5-2.5M4 14.5h16a2.5 2.5 0 1 1-2.5 2.5" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round"/>` +
        `<path d="M6 22l7-5 9 5Z" fill="#e2e8f0" stroke="#475569" stroke-width="1"/>`;
      break;
    case "persistent_weak_layers":
      inner =
        `<path d="M4 22L14 6l10 16Z" fill="#cbd5e1" stroke="#334155" stroke-width="1.2"/>` +
        `<line x1="7" y1="16" x2="21" y2="16" stroke="#ef4444" stroke-width="2" stroke-dasharray="2.4 1.8"/>` +
        `<path d="M11 16l2.5-3.5 1.8 2 1.7-2.5" fill="none" stroke="#0f172a" stroke-width="1.3" stroke-linecap="round"/>`;
      break;
    case "gliding_snow":
      inner =
        `<path d="M4 22L22 8v14Z" fill="#475569"/>` +
        `<path d="M9 14l7-5.5 2.5 3-7 5.5Z" fill="#f8fafc" stroke="#0f172a" stroke-width="1"/>` +
        `<path d="M6 19l4-3m-4 3l0.4-3m-0.4 3l3-0.3" fill="none" stroke="#fb923c" stroke-width="1.8" stroke-linecap="round"/>`;
      break;
    case "wet_snow":
      inner =
        `<path d="M14 4C11 9 8 12.2 8 15.6a6 6 0 0 0 12 0C20 12.2 17 9 14 4Z" fill="#38bdf8" stroke="#0284c7" stroke-width="1.2"/>` +
        `<circle cx="11.5" cy="15.5" r="1.4" fill="#e0f2fe"/>`;
      break;
    case "cornices":
      inner =
        `<path d="M4 22l6-12c4-2 10-2 13 3-3-.4-5.5.4-7 2l-2 7Z" fill="#e2e8f0" stroke="#334155" stroke-width="1.2"/>` +
        `<path d="M17 16v5" stroke="#ef4444" stroke-width="1.8" stroke-dasharray="1.8 1.6" stroke-linecap="round"/>`;
      break;
    case "favourable_situation":
      inner =
        `<circle cx="14" cy="14" r="9.5" fill="#14532d" stroke="#4ade80" stroke-width="1.5"/>` +
        `<path d="M9.5 14.3l3.1 3.1 6-6.2" fill="none" stroke="#4ade80" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`;
      break;
    default:
      inner = `<path d="M14 5l10 17H4Z" fill="#f59e0b" stroke="#0f172a" stroke-width="1.2"/><path d="M14 11v5M14 18.5v.6" stroke="#0f172a" stroke-width="2" stroke-linecap="round"/>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="6" fill="#0f172a" stroke="#334155" stroke-width="1"/>${inner}</svg>`;
}

function renderProblemElevSvg(elev: ElevationBounds | undefined, treelineM: number): string {
  const hasLo = elev?.lowerBound !== undefined && elev?.lowerBound !== null && elev.lowerBound !== "";
  const hasHi = elev?.upperBound !== undefined && elev?.upperBound !== null && elev.upperBound !== "";
  const loShort = hasLo ? (String(elev?.lowerBound).toLowerCase() === "treeline" ? "WG" : String(Math.round(Number(elev?.lowerBound)))) : "";
  const hiShort = hasHi ? (String(elev?.upperBound).toLowerCase() === "treeline" ? "WG" : String(Math.round(Number(elev?.upperBound)))) : "";

  let shapes = "";
  let lbl = "alle";
  if (hasLo && !hasHi) {
    shapes =
      `<polygon points="10.5,14 25.5,14 33,24 3,24" fill="#334155"/>` +
      `<polygon points="18,3 25.5,14 10.5,14" fill="#f97316"/>`;
    lbl = `>${loShort || treelineM}`;
  } else if (hasHi && !hasLo) {
    shapes =
      `<polygon points="18,3 25.5,14 10.5,14" fill="#334155"/>` +
      `<polygon points="10.5,14 25.5,14 33,24 3,24" fill="#f97316"/>`;
    lbl = `<${hiShort || treelineM}`;
  } else if (hasLo && hasHi) {
    shapes =
      `<polygon points="18,3 33,24 3,24" fill="#334155"/>` +
      `<polygon points="13,10 23,10 28,17 8,17" fill="#f97316"/>`;
    lbl = `${loShort}–${hiShort}`;
  } else {
    shapes = `<polygon points="18,3 33,24 3,24" fill="#f97316"/>`;
    lbl = "alle";
  }
  return (
    `<svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">` +
    shapes +
    `<polygon points="18,3 33,24 3,24" fill="none" stroke="#94a3b8" stroke-width="0.9" stroke-linejoin="round"/>` +
    `<text x="18" y="34" text-anchor="middle" font-size="8.2" font-weight="700" fill="#cbd5e1">${esc(lbl)}</text>` +
    `</svg>`
  );
}

function renderAspectRoseSvg(aspects: string[], activeColor = "#f97316"): string {
  const cx = 20, cy = 23, R = 14.5, r = 4;
  const activeSet = new Set(aspects.map((a) => a.toUpperCase()));
  const allActive = activeSet.size === 0;
  let paths = "";
  SECTOR_ORDER.forEach((sec, idx) => {
    const a1 = ((-112.5 + idx * 45) * Math.PI) / 180;
    const a2 = ((-67.5 + idx * 45) * Math.PI) / 180;
    const x1o = (cx + R * Math.cos(a1)).toFixed(2);
    const y1o = (cy + R * Math.sin(a1)).toFixed(2);
    const x2o = (cx + R * Math.cos(a2)).toFixed(2);
    const y2o = (cy + R * Math.sin(a2)).toFixed(2);
    const x2i = (cx + r * Math.cos(a2)).toFixed(2);
    const y2i = (cy + r * Math.sin(a2)).toFixed(2);
    const x1i = (cx + r * Math.cos(a1)).toFixed(2);
    const y1i = (cy + r * Math.sin(a1)).toFixed(2);
    const fill = allActive || activeSet.has(sec) ? activeColor : "#334155";
    paths += `<path d="M${x1i},${y1i} L${x1o},${y1o} A${R},${R} 0 0 1 ${x2o},${y2o} L${x2i},${y2i} A${r},${r} 0 0 0 ${x1i},${y1i} Z" fill="${fill}" stroke="#0f172a" stroke-width="0.9"/>`;
  });
  return (
    `<svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">` +
    `<text x="20" y="6.8" text-anchor="middle" font-size="6.8" font-weight="800" fill="#cbd5e1">N</text>` +
    paths +
    `</svg>`
  );
}

function renderProblemsHtml(problems: OverviewProblem[], treelineM: number): string {
  if (problems.length === 0) {
    return `<div class="av-prob-item">${renderProblemIconSvg("favourable_situation", 24)}<div class="av-prob-info"><div class="av-prob-name">Kein ausgeprägtes Lawinenproblem</div></div></div>`;
  }
  return problems
    .map((p) => {
      const chips: string[] = [];
      if (p.elevationText) chips.push(p.elevationText);
      if (p.size) chips.push(`Gr. ${p.size}`);
      if (p.frequency) chips.push(p.frequency);
      if (p.stability) chips.push(p.stability);
      const chipHtml = chips.map((c) => `<span class="av-chip">${esc(c)}</span>`).join("");
      return (
        `<div class="av-prob-item">` +
        renderProblemIconSvg(p.problemType, 26) +
        `<div class="av-prob-info"><div class="av-prob-name">${esc(p.label)}</div><div class="av-prob-tags">${chipHtml}</div></div>` +
        `<div class="av-prob-viz">${renderProblemElevSvg(p.elevation, treelineM)}${renderAspectRoseSvg(p.aspects, p.dangerColor)}</div>` +
        `</div>`
      );
    })
    .join("");
}

function renderHoverHtml(info: RegionOverviewInfo, period: TimePeriod, treelineM: number): string {
  const pillText = info.isSplit
    ? `${info.lowerLevel}–${info.upperLevel}`
    : info.maxLevel !== null
      ? `${info.maxLevel} · ${info.maxLabel}`
      : info.maxLabel;
  const elevLine = info.isSplit
    ? `Grenze: <strong>${esc(info.splitBoundText)}</strong> (oben ${info.upperLevel}, unten ${info.lowerLevel})`
    : `Stufe ${info.maxLevel ?? "–"} · ${esc(formatPeriodDe(period))}`;
  const expLine = info.isExpired
    ? `<span class="av-expired-tag">⚠ Bericht abgelaufen${info.validUntil ? ` (${esc(formatDateDe(info.validUntil))})` : ""}</span>`
    : info.validUntil
      ? `<span>Gültig bis ${esc(formatDateDe(info.validUntil))}</span>`
      : "";

  return (
    `<div class="av-tip-head">` +
    `<div><div class="av-tip-title">${esc(info.name)}</div><div class="av-tip-code">${esc(info.id)}</div></div>` +
    `<span class="av-level-pill" style="background:${info.dangerBg};color:${info.dangerFg}">${esc(pillText)}</span>` +
    `</div>` +
    `<div class="av-danger-row">${renderDangerElevationSvg(info)}<div class="av-danger-meta"><span>${elevLine}</span>${expLine}</div></div>` +
    `<div class="av-prob-list">${renderProblemsHtml(info.problems, treelineM)}</div>` +
    `<div class="av-tip-foot">Klicken für Details &amp; Tourenplaner</div>`
  );
}

function renderDetailHtml(info: RegionOverviewInfo, period: TimePeriod, treelineM: number): string {
  const pillText = info.isSplit
    ? `Stufe ${info.lowerLevel} / ${info.upperLevel}`
    : info.maxLevel !== null
      ? `Stufe ${info.maxLevel} · ${info.maxLabel}`
      : info.maxLabel;
  const metaBits = [formatPeriodDe(period)];
  if (info.validUntil) metaBits.push(`bis ${formatDateDe(info.validUntil)}`);
  const expHtml = info.isExpired
    ? `<div class="av-expired-tag">⚠ Bericht abgelaufen oder ohne gültigen Zeitstempel</div>`
    : "";
  const actHtml =
    info.highlights || info.comment
      ? `<div class="av-detail-section"><h4>Lawinenaktivität &amp; Gefahrenstellen</h4>` +
        (info.highlights ? `<p class="av-detail-highlight">${esc(info.highlights)}</p>` : "") +
        (info.comment ? `<p class="av-detail-text">${esc(info.comment)}</p>` : "") +
        `</div>`
      : "";
  const snowHtml = info.snowpackComment
    ? `<div class="av-detail-section"><h4>Schneedeckenaufbau</h4><p class="av-detail-text">${esc(info.snowpackComment)}</p></div>`
    : "";
  const tendHtml = info.tendencyText
    ? `<div class="av-detail-section"><h4>Tendenz</h4><p class="av-detail-text">${esc(info.tendencyText)}</p></div>`
    : "";

  return (
    `<div class="av-detail-head">` +
    `<div><h3 class="av-detail-title">${esc(info.name)}</h3><div class="av-tip-code">${esc(info.id)} · ${esc(metaBits.join(" · "))}</div></div>` +
    `<button id="av-detail-close" class="icon-btn" aria-label="Schließen">×</button>` +
    `</div>` +
    `<div class="av-danger-row">${renderDangerElevationSvg(info)}<div class="av-danger-meta">` +
    `<span class="av-level-pill" style="display:inline-block;width:fit-content;background:${info.dangerBg};color:${info.dangerFg}">${esc(pillText)}</span>` +
    (info.isSplit ? `<span>Höhengrenze: <strong>${esc(info.splitBoundText)}</strong></span>` : "") +
    expHtml +
    `</div></div>` +
    `<div class="av-detail-section"><h4>Lawinenprobleme</h4><div class="av-prob-list">${renderProblemsHtml(info.problems, treelineM)}</div></div>` +
    actHtml +
    snowHtml +
    tendHtml +
    `<button id="av-open-planner" class="av-open-btn">Im Tourenplaner öffnen</button>`
  );
}

export interface OverviewControllerOptions {
  map: maplibregl.Map;
  getData: () => { caaml: CaamlData; regions: MicroRegionsGeoJson; treelineM: number };
  regionsCheckboxId: string | null;
  onEnterPlanner: () => void;
  onOpenRegionInPlanner: (regionId: string, bbox: [[number, number], [number, number]] | null) => void;
}

export interface OverviewController {
  applyMode: (mode: AppMode, fit?: boolean) => void;
  refresh: () => void;
  getMode: () => AppMode;
}

export function setupOverviewController(opts: OverviewControllerOptions): OverviewController {
  const { map } = opts;
  let currentMode: AppMode = "overview";
  let scope: "bz" | "all" = "bz";
  let period: TimePeriod = "all_day";
  let selectedId: string | null = null;
  let lastHoveredId: string | null = null;
  let infoMap = new Map<string, RegionOverviewInfo>();
  let bzBounds: [[number, number], [number, number]] = [[10.35, 46.2], [12.26, 47.12]];
  let euregioBounds: [[number, number], [number, number]] = [[9.5, 45.6], [13.0, 47.8]];

  // UI-Elemente erzeugen (DOM)
  let hoverEl = document.getElementById("av-hover-tip");
  if (!hoverEl) {
    hoverEl = document.createElement("div");
    hoverEl.id = "av-hover-tip";
    hoverEl.className = "hidden";
    document.body.appendChild(hoverEl);
  }
  let detailEl = document.getElementById("av-detail-panel");
  if (!detailEl) {
    detailEl = document.createElement("aside");
    detailEl.id = "av-detail-panel";
    detailEl.className = "hidden";
    document.body.appendChild(detailEl);
  }
  let legendEl = document.getElementById("av-legend");
  if (!legendEl) {
    legendEl = document.createElement("div");
    legendEl.id = "av-legend";
    legendEl.innerHTML =
      `<div class="av-leg-levels">` +
      `<span class="av-leg-swatch" style="background:#ccff66;color:#1a2e05">1</span>` +
      `<span class="av-leg-swatch" style="background:#ffff00;color:#2b2b00">2</span>` +
      `<span class="av-leg-swatch" style="background:#ff9900;color:#2c1400">3</span>` +
      `<span class="av-leg-swatch" style="background:#ff0000;color:#fff">4</span>` +
      `<span class="av-leg-swatch" style="background:#262626;color:#ff4d4d">5</span>` +
      `</div>` +
      `<div class="av-leg-probs">` +
      `<span class="av-leg-prob">${renderProblemIconSvg("new_snow", 18)}Neu</span>` +
      `<span class="av-leg-prob">${renderProblemIconSvg("wind_slab", 18)}Trieb</span>` +
      `<span class="av-leg-prob">${renderProblemIconSvg("persistent_weak_layers", 18)}Alt</span>` +
      `<span class="av-leg-prob">${renderProblemIconSvg("gliding_snow", 18)}Gleit</span>` +
      `<span class="av-leg-prob">${renderProblemIconSvg("wet_snow", 18)}Nass</span>` +
      `</div>` +
      `<div class="av-leg-scope">` +
      `<button id="av-scope-bz" class="av-scope-btn active">Südtirol</button>` +
      `<button id="av-scope-all" class="av-scope-btn">Euregio</button>` +
      `</div>`;
    document.body.appendChild(legendEl);
  }

  // Aktiven Zeitraum aus Topbar lesen & mitlauschen
  const periodBtns = Array.from(document.querySelectorAll<HTMLButtonElement>(".period-switch .chip-btn"));
  const initialActive = periodBtns.find((b) => b.classList.contains("active"))?.dataset.period;
  if (initialActive === "earlier" || initialActive === "later" || initialActive === "all_day") {
    period = initialActive;
  }

  const refreshData = (): void => {
    const { caaml, regions, treelineM } = opts.getData();
    infoMap = buildRegionOverviewMap(caaml, regions, period, treelineM);
    const fc = buildOverviewGeoJson(regions, infoMap);
    const src = map.getSource("av-overview") as maplibregl.GeoJSONSource | undefined;
    if (src) src.setData(fc);

    const bzList: Array<[[number, number], [number, number]] | null> = [];
    const allList: Array<[[number, number], [number, number]] | null> = [];
    for (const info of infoMap.values()) {
      allList.push(info.bbox);
      if (info.isSouthTyrol) bzList.push(info.bbox);
    }
    bzBounds = unionBounds(bzList) ?? bzBounds;
    euregioBounds = unionBounds(allList) ?? euregioBounds;

    lastHoveredId = null;
    if (selectedId && !detailEl!.classList.contains("hidden")) {
      const sel = infoMap.get(selectedId);
      if (sel) openDetail(sel);
    }
  };

  const setLayerVis = (ids: string[], visible: boolean): void => {
    const v = visible ? "visible" : "none";
    for (const id of ids) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", v);
    }
  };

  const closeDetail = (): void => {
    selectedId = null;
    detailEl!.classList.add("hidden");
    if (map.getLayer("av-overview-hover") && !lastHoveredId) {
      map.setFilter("av-overview-hover", ["==", ["get", "id"], ""]);
    }
  };

  const openDetail = (info: RegionOverviewInfo): void => {
    selectedId = info.id;
    hoverEl!.classList.add("hidden");
    const { treelineM } = opts.getData();
    detailEl!.innerHTML = renderDetailHtml(info, period, treelineM);
    detailEl!.classList.remove("hidden");
    if (map.getLayer("av-overview-hover")) {
      map.setFilter("av-overview-hover", ["==", ["get", "id"], info.id]);
    }
    detailEl!.querySelector("#av-detail-close")?.addEventListener("click", closeDetail);
    detailEl!.querySelector("#av-open-planner")?.addEventListener("click", () => {
      const targetId = info.id;
      const targetBbox = info.bbox;
      applyMode("planner", false);
      opts.onOpenRegionInPlanner(targetId, targetBbox);
    });
  };

  const fitOverviewScope = (dur = 450): void => {
    const target = scope === "bz" ? bzBounds : euregioBounds;
    map.fitBounds(target, { padding: { top: 68, bottom: 96, left: 26, right: 26 }, duration: dur });
  };

  // Initiale GeoJSON-Quelle + Layer über der OSM-Basiskarte einhängen
  const { caaml: initCaaml, regions: initRegions, treelineM: initTl } = opts.getData();
  infoMap = buildRegionOverviewMap(initCaaml, initRegions, period, initTl);
  map.addSource("av-overview", {
    type: "geojson",
    data: buildOverviewGeoJson(initRegions, infoMap)
  });
  map.addLayer({
    id: "av-overview-fill",
    type: "fill",
    source: "av-overview",
    paint: {
      "fill-color": ["coalesce", ["get", "fillColor"], "#64748b"],
      "fill-opacity": ["case", ["==", ["get", "isBz"], 1], 0.72, 0.44]
    }
  });
  map.addLayer({
    id: "av-overview-outline",
    type: "line",
    source: "av-overview",
    paint: {
      "line-color": "#1e293b",
      "line-width": 0.85,
      "line-opacity": 0.75
    }
  });
  map.addLayer({
    id: "av-overview-bz-outline",
    type: "line",
    source: "av-overview",
    filter: ["==", ["get", "isBz"], 1],
    paint: {
      "line-color": "#0f172a",
      "line-width": 1.65,
      "line-opacity": 0.9
    }
  });
  map.addLayer({
    id: "av-overview-hover",
    type: "line",
    source: "av-overview",
    filter: ["==", ["get", "id"], ""],
    paint: {
      "line-color": "#f8fafc",
      "line-width": 2.8,
      "line-opacity": 0.98
    }
  });

  // Hover & Klick
  map.on("mousemove", "av-overview-fill", (e) => {
    if (currentMode !== "overview") return;
    const rawId = e.features?.[0]?.properties?.id;
    const id = rawId ? String(rawId) : null;
    if (!id) return;
    const info = infoMap.get(id);
    if (!info) return;
    map.getCanvas().style.cursor = "pointer";
    if (lastHoveredId !== id) {
      lastHoveredId = id;
      const { treelineM } = opts.getData();
      hoverEl!.innerHTML = renderHoverHtml(info, period, treelineM);
      if (map.getLayer("av-overview-hover")) {
        map.setFilter("av-overview-hover", ["==", ["get", "id"], id]);
      }
    }
    hoverEl!.classList.remove("hidden");
    const tw = hoverEl!.offsetWidth || 288;
    const th = hoverEl!.offsetHeight || 200;
    const x = Math.min(e.originalEvent.clientX + 16, window.innerWidth - tw - 12);
    const y = Math.min(e.originalEvent.clientY + 16, window.innerHeight - th - 12);
    hoverEl!.style.left = `${Math.max(10, x)}px`;
    hoverEl!.style.top = `${Math.max(60, y)}px`;
  });

  map.on("mouseleave", "av-overview-fill", () => {
    if (currentMode !== "overview") return;
    lastHoveredId = null;
    hoverEl!.classList.add("hidden");
    map.getCanvas().style.cursor = "";
    if (map.getLayer("av-overview-hover")) {
      map.setFilter("av-overview-hover", ["==", ["get", "id"], selectedId ?? ""]);
    }
  });

  map.on("click", "av-overview-fill", (e) => {
    if (currentMode !== "overview") return;
    const rawId = e.features?.[0]?.properties?.id;
    const info = rawId ? infoMap.get(String(rawId)) : undefined;
    if (info) openDetail(info);
  });

  const applyMode = (mode: AppMode, fit = false): void => {
    currentMode = mode;
    document.body.classList.toggle("mode-overview", mode === "overview");
    document.body.classList.toggle("mode-planner", mode === "planner");
    document.body.classList.toggle("mode-nordic", mode === "nordic");
    document.body.classList.toggle("mode-ideas", mode === "ideas");
    document.body.classList.toggle("mode-tours", mode === "tours");
    document.getElementById("tab-overview")?.classList.toggle("active", mode === "overview");
    document.getElementById("tab-planner")?.classList.toggle("active", mode === "planner");
    document.getElementById("tab-nordic")?.classList.toggle("active", mode === "nordic");
    document.getElementById("tab-ideas")?.classList.toggle("active", mode === "ideas");
    document.getElementById("tab-overview")?.setAttribute("aria-selected", String(mode === "overview"));
    document.getElementById("tab-planner")?.setAttribute("aria-selected", String(mode === "planner"));
    document.getElementById("tab-nordic")?.setAttribute("aria-selected", String(mode === "nordic"));
    document.getElementById("tab-ideas")?.setAttribute("aria-selected", String(mode === "ideas"));
    document.getElementById("tab-tours")?.classList.toggle("active", mode === "tours");
    document.getElementById("tab-tours")?.setAttribute("aria-selected", String(mode === "tours"));

    if (mode === "overview") {
      /*90deg*/ map.stop(); map.setTerrain(null); map.jumpTo({ pitch: 0, bearing: 0 });
      refreshData();
      setLayerVis(["av-overview-fill", "av-overview-outline", "av-overview-bz-outline", "av-overview-hover"], true);
      setLayerVis(
        ["hillshade-layer", "overview-hillshade-layer", "slope-layer", "overview-slope-layer", "region-packs-line", "region-packs-active", "regions-outline", ...SKI_PISTE_LAYER_IDS, ...SKI_NORDIC_LAYER_IDS, ...WEBCAM_LAYER_IDS],
        false
      );
      map.setTerrain(null);
      if (map.getPitch() > 0 || Math.abs(map.getBearing()) > 0.1) {
        map.easeTo({ pitch: 0, bearing: 0, duration: 300 });
      }
      if (fit) fitOverviewScope(350);
    } else if (mode === "planner") {
      hoverEl!.classList.add("hidden");
      closeDetail();
      map.getCanvas().style.cursor = "";
      setLayerVis(["av-overview-fill", "av-overview-outline", "av-overview-bz-outline", "av-overview-hover"], false);
      const slopeOn = (document.getElementById("chk-slope") as HTMLInputElement | null)?.checked ?? true;
      const hillOn = (document.getElementById("chk-hillshade") as HTMLInputElement | null)?.checked ?? true;
      const regOn = opts.regionsCheckboxId
        ? ((document.getElementById(opts.regionsCheckboxId) as HTMLInputElement | null)?.checked ?? true)
        : true;
      setLayerVis(["slope-layer", "overview-slope-layer"], slopeOn);
      setLayerVis(["hillshade-layer", "overview-hillshade-layer"], hillOn);
      setLayerVis(["regions-outline"], regOn);
      setLayerVis(["region-packs-line", "region-packs-active"], true);
      const osmOn = (document.getElementById("chk-osm") as HTMLInputElement | null)?.checked ?? true;
      const pistesOn = (document.getElementById("chk-pistes") as HTMLInputElement | null)?.checked ?? true;
      setLayerVis(["osm-layer"], osmOn);
      setLayerVis([...SKI_PISTE_LAYER_IDS, "pistes-layer"], pistesOn);
      setLayerVis([...WEBCAM_LAYER_IDS], (document.getElementById("chk-webcams") as HTMLInputElement | null)?.checked ?? true);
      setLayerVis(["skitours-layer"], (document.getElementById("chk-skitours") as HTMLInputElement | null)?.checked ?? true);
      setLayerVis(["trails-layer"], (document.getElementById("chk-trails") as HTMLInputElement | null)?.checked ?? true);
      setLayerVis(["zones-fill", "zones-outline"], (document.getElementById("chk-zones") as HTMLInputElement | null)?.checked ?? true);
      setLayerVis(["skipisten-nordic-casing", "skipisten-nordic-line"], false);
      opts.onEnterPlanner();
    } else if (mode === "nordic") {
      hoverEl!.classList.add("hidden");
      closeDetail();
      map.getCanvas().style.cursor = "";
      setLayerVis(
        ["av-overview-fill", "av-overview-outline", "av-overview-bz-outline", "av-overview-hover",
         "slope-layer", "overview-slope-layer", "region-packs-line", "region-packs-active", "regions-outline",
         "zones-fill", "zones-outline", "pistes-layer", "skitours-layer",
         ...SKI_PISTE_LAYER_IDS, ...WEBCAM_LAYER_IDS],
        false
      );
      setLayerVis(["osm-layer", "skipisten-nordic-casing", "skipisten-nordic-line"], true);
      const nordicHill = (document.getElementById("chk-nordic-hillshade") as HTMLInputElement | null)?.checked ?? false;
      setLayerVis(["hillshade-layer", "overview-hillshade-layer"], nordicHill);
      map.setTerrain(null);
      if (map.getPitch() > 0 || Math.abs(map.getBearing()) > 0.1) {
        map.easeTo({ pitch: 0, bearing: 0, duration: 300 });
      }
      if (fit) fitOverviewScope(350);
    } else if (mode === "tours") { hoverEl!.classList.add("hidden"); closeDetail(); map.getCanvas().style.cursor=""; setLayerVis(["av-overview-fill","av-overview-outline","av-overview-bz-outline","av-overview-hover","region-packs-line","region-packs-active","regions-outline","zones-fill","zones-outline","pistes-layer","skitours-layer",...SKI_PISTE_LAYER_IDS,...SKI_NORDIC_LAYER_IDS],false); setLayerVis(["osm-layer","hillshade-layer","overview-hillshade-layer","slope-layer","overview-slope-layer"],true); setLayerVis([...WEBCAM_LAYER_IDS],(document.getElementById("chk-webcams") as HTMLInputElement|null)?.checked??true); } else if (mode === "ideas") {
      hoverEl!.classList.add("hidden");
      closeDetail();
      map.getCanvas().style.cursor = "";
      setLayerVis(
        ["av-overview-fill", "av-overview-outline", "av-overview-bz-outline", "av-overview-hover",
         "hillshade-layer", "overview-hillshade-layer", "slope-layer", "overview-slope-layer",
         "region-packs-line", "region-packs-active", "regions-outline",
         "zones-fill", "zones-outline", "pistes-layer", "skitours-layer",
         ...SKI_PISTE_LAYER_IDS, ...SKI_NORDIC_LAYER_IDS, ...WEBCAM_LAYER_IDS],
        false
      );
      map.setTerrain(null);
    }
    window.dispatchEvent(new CustomEvent("app-mode-change", { detail: mode }));
  };

  // Tabs & Controls verbinden
  document.getElementById("tab-overview")?.addEventListener("click", () => {
    if (currentMode !== "overview") applyMode("overview", true);
  });
  document.getElementById("tab-planner")?.addEventListener("click", () => {
    if (currentMode !== "planner") applyMode("planner", false);
  });
  document.getElementById("tab-nordic")?.addEventListener("click", () => {
    if (currentMode !== "nordic") applyMode("nordic", true);
  });
  document.getElementById("tab-tours")?.addEventListener("click",()=>{if(currentMode!=="tours")applyMode("tours",false);});
  document.getElementById("tab-ideas")?.addEventListener("click", () => {
    if (currentMode !== "ideas") applyMode("ideas", false);
  });

  const btnBz = document.getElementById("av-scope-bz");
  const btnAll = document.getElementById("av-scope-all");
  btnBz?.addEventListener("click", () => {
    scope = "bz";
    btnBz.classList.add("active");
    btnAll?.classList.remove("active");
    fitOverviewScope(450);
  });
  btnAll?.addEventListener("click", () => {
    scope = "all";
    btnAll.classList.add("active");
    btnBz?.classList.remove("active");
    fitOverviewScope(450);
  });

  for (const btn of periodBtns) {
    btn.addEventListener("click", () => {
      const p = btn.dataset.period;
      if (p === "all_day" || p === "earlier" || p === "later") {
        period = p;
        refreshData();
      }
    });
  }
  document.getElementById("inp-treeline")?.addEventListener("change", refreshData);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && currentMode === "overview") closeDetail();
  });

  refreshData();
  return { applyMode, refresh: refreshData, getMode: () => currentMode };
}

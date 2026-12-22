"""Parst CAAMLv6-Lawinenberichte + Mikroregionen (GeoJSON) und liefert
für einen getippten Hangpunkt (lon, lat, elev_m, aspect_deg) die exakt zutreffenden Passagen.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests
import yaml
from shapely.geometry import Point, shape

DANGER_LEVEL_MAP = {
    "low": (1, "Gering"),
    "moderate": (2, "Mäßig"),
    "considerable": (3, "Erheblich"),
    "high": (4, "Groß"),
    "very_high": (5, "Sehr groß"),
}

PROBLEM_LABELS_DE = {
    "new_snow": "Neuschnee",
    "wind_slab": "Triebschnee",
    "persistent_weak_layers": "Altschneeproblem",
    "wet_snow": "Nassschnee",
    "gliding_snow": "Gleitschnee",
    "favourable_situation": "Günstige Lawinensituation",
    "cornices": "Wächten",
}

ASPECT_SECTORS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]


def aspect_to_sector(aspect_deg: float | None) -> str | None:
    if aspect_deg is None:
        return None
    idx = int(((aspect_deg % 360.0) + 22.5) // 45.0) % 8
    return ASPECT_SECTORS[idx]


def parse_iso_utc(value: str | None) -> datetime | None:
    if not value:
        return None
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _parse_bound_m(raw: Any, treeline_fallback_m: int) -> tuple[int | None, bool]:
    """Konvertiert Höhenangaben wie '2200' oder 'treeline' in Meter."""
    if raw is None or raw == "":
        return None, False
    if str(raw).strip().lower() == "treeline":
        return treeline_fallback_m, True
    return int(round(float(raw))), False


def elevation_matches(
    elevation_obj: dict[str, Any] | None,
    elev_m: float,
    treeline_fallback_m: int,
    boundary_warn_m: int = 100,
) -> tuple[bool, list[str]]:
    warnings: list[str] = []
    if not elevation_obj:
        return True, warnings

    low, low_is_tl = _parse_bound_m(elevation_obj.get("lowerBound"), treeline_fallback_m)
    high, high_is_tl = _parse_bound_m(elevation_obj.get("upperBound"), treeline_fallback_m)

    if low_is_tl or high_is_tl:
        warnings.append(
            f"Höhengrenze 'Waldgrenze' (Näherung {treeline_fallback_m} m verwendet – Originalbericht prüfen!)."
        )

    if low is not None and abs(elev_m - low) <= boundary_warn_m:
        warnings.append(f"Grenzbereich nahe Untergrenze {low} m (±{boundary_warn_m} m).")
    if high is not None and abs(elev_m - high) <= boundary_warn_m:
        warnings.append(f"Grenzbereich nahe Obergrenze {high} m (±{boundary_warn_m} m).")

    if low is not None and elev_m < low:
        return False, warnings
    if high is not None and elev_m > high:
        return False, warnings
    return True, warnings


def _extract_region_id(feature: dict[str, Any]) -> str | None:
    props = feature.get("properties") or {}
    for key in ("id", "regionID", "id_ext", "code"):
        val = props.get(key)
        if val:
            return str(val)
    return None


def find_micro_region(
    lon: float,
    lat: float,
    micro_regions_geojson: dict[str, Any],
) -> tuple[str | None, str | None]:
    pt = Point(lon, lat)
    for feat in micro_regions_geojson.get("features", []):
        geom = feat.get("geometry")
        if not geom:
            continue
        if shape(geom).covers(pt):
            rid = _extract_region_id(feat)
            name = (feat.get("properties") or {}).get("name")
            return rid, str(name) if name else rid
    return None, None


@dataclass
class PointAvalancheMatch:
    region_id: str | None
    region_name: str | None
    bulletin_id: str | None
    publication_time: str | None
    valid_until: str | None
    is_expired: bool
    elev_m: float
    aspect_deg: float | None
    aspect_sector: str | None
    max_danger_level: int | None
    max_danger_label: str | None
    matching_danger_ratings: list[dict[str, Any]] = field(default_factory=list)
    matching_problems: list[dict[str, Any]] = field(default_factory=list)
    avalanche_activity_highlights: str = ""
    avalanche_activity_comment: str = ""
    snowpack_comment: str = ""
    warnings: list[str] = field(default_factory=list)


def match_point_to_bulletin(
    lon: float,
    lat: float,
    elev_m: float,
    aspect_deg: float | None,
    caaml: dict[str, Any],
    micro_regions_geojson: dict[str, Any],
    treeline_fallback_m: int = 1900,
    boundary_warn_m: int = 100,
    time_period: str = "all_day",
    now_utc: datetime | None = None,
) -> PointAvalancheMatch:
    """Filtert alle für (lon, lat, elev_m, aspect_deg) relevanten CAAMLv6-Passagen."""
    now = now_utc or datetime.now(timezone.utc)
    sector = aspect_to_sector(aspect_deg)
    region_id, region_name = find_micro_region(lon, lat, micro_regions_geojson)

    if not region_id:
        return PointAvalancheMatch(
            region_id=None,
            region_name=None,
            bulletin_id=None,
            publication_time=None,
            valid_until=None,
            is_expired=True,
            elev_m=elev_m,
            aspect_deg=aspect_deg,
            aspect_sector=sector,
            max_danger_level=None,
            max_danger_label=None,
            warnings=["Punkt liegt in keiner bekannten Mikroregion!"],
        )

    bulletin = None
    for b in caaml.get("bulletins", []):
        rids = {str(r.get("regionID")) for r in b.get("regions", []) if r.get("regionID")}
        if region_id in rids:
            bulletin = b
            break

    if bulletin is None:
        return PointAvalancheMatch(
            region_id=region_id,
            region_name=region_name,
            bulletin_id=None,
            publication_time=None,
            valid_until=None,
            is_expired=True,
            elev_m=elev_m,
            aspect_deg=aspect_deg,
            aspect_sector=sector,
            max_danger_level=None,
            max_danger_label=None,
            warnings=[f"Kein aktuelles Bulletin für Region {region_id} gefunden."],
        )

    valid_end_raw = (bulletin.get("validTime") or {}).get("endTime")
    valid_end_dt = parse_iso_utc(valid_end_raw)
    is_expired = (valid_end_dt is None) or (now > valid_end_dt)

    warnings: list[str] = []
    if is_expired:
        warnings.append(f"ACHTUNG: Bulletin abgelaufen oder ohne Gültigkeitsende ({valid_end_raw})!")

    def period_matches(obj_period: str | None) -> bool:
        if not obj_period or obj_period == "all_day" or time_period == "all_day":
            return True
        return obj_period == time_period

    matching_ratings: list[dict[str, Any]] = []
    max_level: int | None = None
    max_label: str | None = None

    for dr in bulletin.get("dangerRatings", []):
        if not period_matches(dr.get("validTimePeriod")):
            continue
        ok, w_list = elevation_matches(dr.get("elevation"), elev_m, treeline_fallback_m, boundary_warn_m)
        if ok:
            raw_val = str(dr.get("mainValue", "")).lower()
            lvl, lbl = DANGER_LEVEL_MAP.get(raw_val, (0, raw_val or "Unbekannt"))
            matching_ratings.append(
                {
                    "level": lvl,
                    "label": lbl,
                    "elevation": dr.get("elevation") or {},
                    "validTimePeriod": dr.get("validTimePeriod", "all_day"),
                }
            )
            warnings.extend(w_list)
            if max_level is None or lvl > max_level:
                max_level, max_label = lvl, lbl

    matching_problems: list[dict[str, Any]] = []
    for prob in bulletin.get("avalancheProblems", []):
        if not period_matches(prob.get("validTimePeriod")):
            continue
        elev_ok, w_list = elevation_matches(prob.get("elevation"), elev_m, treeline_fallback_m, boundary_warn_m)
        if not elev_ok:
            continue

        aspects = [str(a).upper() for a in prob.get("aspects", [])]
        aspect_ok = (sector is None) or (not aspects) or (sector in aspects)
        if aspect_ok:
            ptype = str(prob.get("problemType", "unknown"))
            matching_problems.append(
                {
                    "problemType": ptype,
                    "label": PROBLEM_LABELS_DE.get(ptype, ptype),
                    "aspects": aspects,
                    "elevation": prob.get("elevation") or {},
                    "validTimePeriod": prob.get("validTimePeriod", "all_day"),
                }
            )
            warnings.extend(w_list)

    # Nähe zu Sektorgrenzen prüfen (22.5° / 67.5° / ...)
    if aspect_deg is not None:
        dist_to_border = min(((aspect_deg - 22.5) % 45.0), 45.0 - ((aspect_deg - 22.5) % 45.0))
        if dist_to_border <= 5.0:
            warnings.append(
                f"Exposition {aspect_deg:.1f}° liegt nah an einer Sektorgrenze – Nachbarsektor mitprüfen."
            )

    # Doppelte Warnungen bereinigen (Reihenfolge behalten)
    unique_warnings = list(dict.fromkeys(warnings))
    activity = bulletin.get("avalancheActivity") or {}
    snowpack = bulletin.get("snowpackStructure") or {}

    return PointAvalancheMatch(
        region_id=region_id,
        region_name=region_name,
        bulletin_id=bulletin.get("bulletinID"),
        publication_time=bulletin.get("publicationTime"),
        valid_until=valid_end_raw,
        is_expired=is_expired,
        elev_m=round(elev_m, 1),
        aspect_deg=None if aspect_deg is None else round(aspect_deg, 1),
        aspect_sector=sector,
        max_danger_level=max_level,
        max_danger_label=max_label,
        matching_danger_ratings=matching_ratings,
        matching_problems=matching_problems,
        avalanche_activity_highlights=activity.get("highlights", ""),
        avalanche_activity_comment=activity.get("comment", ""),
        snowpack_comment=snowpack.get("comment", ""),
        warnings=unique_warnings,
    )


def fetch_json(url: str, timeout_s: int = 20) -> dict[str, Any]:
    resp = requests.get(url, timeout=timeout_s)
    resp.raise_for_status()
    return resp.json()


def main() -> None:
    parser = argparse.ArgumentParser(description="CAAMLv6-Synchronisation & Punkt-Abfrage")
    parser.add_argument("--config", type=Path, default=Path("config/regions.yaml"))
    parser.add_argument("--caaml-file", type=Path, required=True)
    parser.add_argument("--regions-file", type=Path, required=True)
    parser.add_argument("--lon", type=float, required=True)
    parser.add_argument("--lat", type=float, required=True)
    parser.add_argument("--elev", type=float, required=True)
    parser.add_argument("--aspect", type=float, default=None, help="Exposition 0–360° (weglassen für flach)")
    parser.add_argument("--period", choices=["all_day", "earlier", "later"], default="all_day")
    args = parser.parse_args()

    cfg = yaml.safe_load(args.config.read_text(encoding="utf-8"))
    av_cfg = cfg["avalanche"]

    caaml = json.loads(args.caaml_file.read_text(encoding="utf-8"))
    regions = json.loads(args.regions_file.read_text(encoding="utf-8"))

    res = match_point_to_bulletin(
        lon=args.lon,
        lat=args.lat,
        elev_m=args.elev,
        aspect_deg=args.aspect,
        caaml=caaml,
        micro_regions_geojson=regions,
        treeline_fallback_m=int(av_cfg["treeline_fallback_m"]),
        boundary_warn_m=int(av_cfg["elevation_boundary_warn_m"]),
        time_period=args.period,
    )
    print(json.dumps(res.__dict__, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

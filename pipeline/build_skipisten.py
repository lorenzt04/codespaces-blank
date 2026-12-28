"""Lädt Südtiroler Skipisten (Flächen & Linien inkl. Breite), Lifte (aerialway)
und Loipen aus OpenStreetMap (Overpass) nach web/public/data/skipisten.geojson."""
from __future__ import annotations

import json, math, os, re, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path

OUT = Path("web/public/data/skipisten.geojson")
OVERPASS_URL = os.environ.get("OVERPASS_URL", "https://overpass-api.de/api/interpreter")
BBOX = "46.20,10.35,47.12,12.26"  # Südtirol gesamt

QUERY = f"""[out:json][timeout:150];
(
  way["piste:type"="downhill"]({BBOX});
  relation["piste:type"="downhill"]["type"="multipolygon"]({BBOX});
  way["piste:type"="nordic"]({BBOX});
  way["aerialway"~"^(gondola|cable_car|chair_lift|drag_lift|t-bar|j-bar|platter|rope_tow|magic_carpet|mixed_lift|funicular)$"]({BBOX});
);
out tags geom;
"""

DIFF_NORM = {
    "novice": "novice",
    "easy": "easy",
    "intermediate": "intermediate",
    "advanced": "advanced",
    "expert": "expert",
    "freeride": "freeride",
}


def fetch_overpass(query: str) -> dict:
    data = urllib.parse.urlencode({"data": query}).encode("utf-8")
    req = urllib.request.Request(
        OVERPASS_URL,
        data=data,
        headers={"User-Agent": "SkitourEuregio-Pipeline/1.1 (local static GeoJSON build)"},
    )
    delays = [0, 6, 14]
    last_err: Exception | None = None
    for attempt, wait_s in enumerate(delays, 1):
        if wait_s:
            print(f"Warte {wait_s}s vor Versuch {attempt} ...")
            time.sleep(wait_s)
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as err:
            last_err = err
            code = getattr(err, "code", None)
            print(f"Versuch {attempt} fehlgeschlagen ({err})")
            if code is not None and code not in (429, 500, 502, 503, 504):
                break
    raise RuntimeError(f"Overpass-Abruf fehlgeschlagen: {last_err}")


def parse_width_m(tags: dict) -> float | None:
    raw = tags.get("piste:width") or tags.get("width")
    if not raw:
        return None
    s = str(raw).strip().lower().replace(",", ".")
    nums = re.findall(r"\d+(?:\.\d+)?", s)
    if not nums:
        return None
    vals = [float(x) * (0.3048 if "ft" in s else 1.0) for x in nums[:2]]
    val = sum(vals) / len(vals)
    if val < 4.0 or val > 200.0:
        return None
    return round(val, 1)


def dedup_coords(geom: list[dict]) -> list[list[float]]:
    out: list[list[float]] = []
    for p in geom:
        pt = [round(p["lon"], 5), round(p["lat"], 5)]
        if not out or out[-1] != pt:
            out.append(pt)
    return out


def stitch_rings(ways: list[list[list[float]]]) -> list[list[list[float]]]:
    rings: list[list[list[float]]] = []
    open_ways: list[list[list[float]]] = []
    for w in ways:
        if len(w) < 2:
            continue
        if len(w) >= 4 and w[0] == w[-1]:
            rings.append(w)
        else:
            open_ways.append(list(w))

    while open_ways:
        cur = open_ways.pop(0)
        changed = True
        while changed and cur[0] != cur[-1]:
            changed = False
            for i, w in enumerate(open_ways):
                if w[0] == cur[-1]:
                    cur.extend(w[1:])
                elif w[-1] == cur[-1]:
                    cur.extend(reversed(w[:-1]))
                elif w[-1] == cur[0]:
                    cur = w[:-1] + cur
                elif w[0] == cur[0]:
                    cur = list(reversed(w[1:])) + cur
                else:
                    continue
                open_ways.pop(i)
                changed = True
                break
        if len(cur) >= 4 and cur[0] == cur[-1]:
            rings.append(cur)
    return rings


def ring_bbox(ring: list[list[float]]) -> tuple[float, float, float, float]:
    lons = [p[0] for p in ring]
    lats = [p[1] for p in ring]
    return (min(lons), min(lats), max(lons), max(lats))


def ring_area_abs(ring: list[list[float]]) -> float:
    acc = 0.0
    for i in range(len(ring) - 1):
        x1, y1 = ring[i]
        x2, y2 = ring[i + 1]
        acc += x1 * y2 - x2 * y1
    return abs(acc) * 0.5


def point_in_ring(lon: float, lat: float, ring: list[list[float]]) -> bool:
    inside = False
    for i in range(len(ring) - 1):
        x1, y1 = ring[i]
        x2, y2 = ring[i + 1]
        if (y1 > lat) != (y2 > lat):
            if lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1:
                inside = not inside
    return inside


def point_in_poly(lon: float, lat: float, rings: list[list[list[float]]]) -> bool:
    if not rings or not point_in_ring(lon, lat, rings[0]):
        return False
    for hole in rings[1:]:
        if point_in_ring(lon, lat, hole):
            return False
    return True


def sample_line_points(coords: list[list[float]], fracs: tuple[float, ...]) -> list[list[float]]:
    if len(coords) < 2:
        return coords
    seglens = [
        math.hypot(coords[i + 1][0] - coords[i][0], coords[i + 1][1] - coords[i][1])
        for i in range(len(coords) - 1)
    ]
    total = sum(seglens)
    if total == 0:
        return [coords[0]]
    pts: list[list[float]] = []
    for f in fracs:
        target = total * f
        acc = 0.0
        for i, sl in enumerate(seglens):
            if acc + sl >= target or i == len(seglens) - 1:
                t = (target - acc) / sl if sl > 0 else 0.0
                lon = coords[i][0] + t * (coords[i + 1][0] - coords[i][0])
                lat = coords[i][1] + t * (coords[i + 1][1] - coords[i][1])
                pts.append([lon, lat])
                break
            acc += sl
    return pts


def make_piste_props(tags: dict, kind: str) -> dict:
    props: dict = {
        "kind": kind,
        "diff": DIFF_NORM.get(str(tags.get("piste:difficulty", "")).lower(), "unknown"),
    }
    name = tags.get("name") or tags.get("piste:name")
    if name:
        props["name"] = str(name)
    ref = tags.get("piste:ref") or tags.get("ref")
    if ref:
        props["ref"] = str(ref)
    if kind == "piste":
        w = parse_width_m(tags)
        if w is not None:
            props["width_m"] = w
    return props


def main() -> None:
    print(f"Lade Pisten (Flächen & Linien), Lifte & Loipen ({BBOX}) von {OVERPASS_URL} ...")
    raw = fetch_overpass(QUERY)
    elements = raw.get("elements", [])

    features: list[dict] = []
    area_index: list[tuple[tuple[float, float, float, float], list[list[list[float]]], int]] = []
    rel_member_ways: set[int] = set()
    counts = {"piste_area": 0, "piste": 0, "piste_in_area": 0, "piste_with_width": 0, "lift": 0, "nordic": 0}

    # 1. Multipolygon-Relationen für echte Pistenflächen
    for el in elements:
        if el.get("type") != "relation":
            continue
        tags = el.get("tags") or {}
        if tags.get("piste:type") != "downhill":
            continue
        outer_ways: list[list[list[float]]] = []
        inner_ways: list[list[list[float]]] = []
        member_ids: list[int] = []
        for m in el.get("members") or []:
            if m.get("type") != "way" or not m.get("geometry"):
                continue
            coords = dedup_coords(m["geometry"])
            if len(coords) < 2:
                continue
            if "ref" in m:
                member_ids.append(int(m["ref"]))
            if m.get("role") == "inner":
                inner_ways.append(coords)
            else:
                outer_ways.append(coords)

        outers = stitch_rings(outer_ways)
        if not outers:
            continue
        inners = stitch_rings(inner_ways)

        outer_meta = sorted(
            [(ring_area_abs(r), r, ring_bbox(r)) for r in outers],
            key=lambda x: x[0],
        )
        poly_groups: list[list[list[list[float]]]] = [[r] for _, r, _ in outer_meta]
        for ir in inners:
            pt = ir[0]
            for gi, (_, _, obb) in enumerate(outer_meta):
                if obb[0] <= pt[0] <= obb[2] and obb[1] <= pt[1] <= obb[3]:
                    if point_in_ring(pt[0], pt[1], outer_meta[gi][1]):
                        poly_groups[gi].append(ir)
                        break

        if len(poly_groups) == 1:
            geom_out = {"type": "Polygon", "coordinates": poly_groups[0]}
        else:
            geom_out = {"type": "MultiPolygon", "coordinates": poly_groups}

        f_idx = len(features)
        features.append({"type": "Feature", "properties": make_piste_props(tags, "piste_area"), "geometry": geom_out})
        for pg in poly_groups:
            area_index.append((ring_bbox(pg[0]), pg, f_idx))
        rel_member_ways.update(member_ids)
        counts["piste_area"] += 1

    # 2. Ways: geschlossene Pisten als Flächen, offene als Linien (inkl. width_m)
    line_indices: list[int] = []
    for el in elements:
        if el.get("type") != "way":
            continue
        wid = int(el.get("id", -1))
        if wid in rel_member_ways:
            continue
        coords = dedup_coords(el.get("geometry") or [])
        if len(coords) < 2:
            continue
        tags = el.get("tags") or {}
        pt = tags.get("piste:type")
        aw = tags.get("aerialway")

        if pt == "downhill":
            is_closed = len(coords) >= 4 and coords[0] == coords[-1]
            if is_closed and str(tags.get("area", "")).lower() != "no":
                f_idx = len(features)
                features.append({
                    "type": "Feature",
                    "properties": make_piste_props(tags, "piste_area"),
                    "geometry": {"type": "Polygon", "coordinates": [coords]},
                })
                area_index.append((ring_bbox(coords), [coords], f_idx))
                counts["piste_area"] += 1
            else:
                props = make_piste_props(tags, "piste")
                if "width_m" in props:
                    counts["piste_with_width"] += 1
                line_indices.append(len(features))
                features.append({
                    "type": "Feature",
                    "properties": props,
                    "geometry": {"type": "LineString", "coordinates": coords},
                })
                counts["piste"] += 1
        elif pt == "nordic":
            props = make_piste_props(tags, "nordic")
            features.append({"type": "Feature", "properties": props, "geometry": {"type": "LineString", "coordinates": coords}})
            counts["nordic"] += 1
        elif aw:
            props = {"kind": "lift", "aw": str(aw)}
            name = tags.get("name")
            if name:
                props["name"] = str(name)
            ref = tags.get("ref")
            if ref:
                props["ref"] = str(ref)
            features.append({"type": "Feature", "properties": props, "geometry": {"type": "LineString", "coordinates": coords}})
            counts["lift"] += 1

    # 3. Prüfen, welche Mittellinien bereits innerhalb einer OSM-Pistenfläche liegen
    fracs = (0.1, 0.3, 0.5, 0.7, 0.9)
    for idx in line_indices:
        ft = features[idx]
        props = ft["properties"]
        if props.get("diff") == "freeride":
            continue
        samples = sample_line_points(ft["geometry"]["coordinates"], fracs)
        hits = 0
        matched_area_idx: int | None = None
        for lon, lat in samples:
            for (w, s, e, n), rings, af_idx in area_index:
                if w <= lon <= e and s <= lat <= n and point_in_poly(lon, lat, rings):
                    hits += 1
                    if matched_area_idx is None:
                        matched_area_idx = af_idx
                    break
        if hits >= 3:
            props["in_area"] = True
            counts["piste_in_area"] += 1
            if matched_area_idx is not None:
                ap = features[matched_area_idx]["properties"]
                if not ap.get("name") and props.get("name"):
                    ap["name"] = props["name"]
                if not ap.get("ref") and props.get("ref"):
                    ap["ref"] = props["ref"]

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {"type": "FeatureCollection", "features": features}
    OUT.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    mb = OUT.stat().st_size / (1024 * 1024)
    print(
        f"FERTIG: {OUT} ({mb:.2f} MiB) | "
        f"piste_area={counts['piste_area']}, piste={counts['piste']} "
        f"(davon in_area={counts['piste_in_area']}, width_m={counts['piste_with_width']}), "
        f"lift={counts['lift']}, nordic={counts['nordic']}"
    )
    assert mb < 25.0, f"STOPP: {OUT} ist >= 25 MiB (Cloudflare-Limit)!"


if __name__ == "__main__":
    main()

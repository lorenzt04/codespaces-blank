import hashlib, json, math, re, xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

GPX_DIR = Path("data/gpx")
OUT = Path("web/public/data/tours.json")
MR_PATH = Path("web/public/data/micro_regions.geojson")

def local(tag):
    return tag.split("}", 1)[-1].lower() if isinstance(tag, str) else ""

def child_txt(el, name):
    if el is None:
        return ""
    for c in el:
        if local(c.tag) == name and c.text and c.text.strip():
            return c.text.strip()
    return ""

def num(v):
    if v is None or isinstance(v, bool):
        return None
    try:
        x = float(str(v).strip().replace(",", "."))
        return x if math.isfinite(x) else None
    except Exception:
        return None

def clean_txt(v, limit=240):
    s = re.sub(r"<[^>]+>", " ", str(v or ""))
    s = re.sub(r"\s+", " ", s).strip()
    return (s[:limit].rstrip() + "…") if len(s) > limit else s

def haversine_km(a, b):
    r = math.pi / 180
    p = math.sin(((b[1] - a[1]) * r) / 2) ** 2 + math.cos(a[1] * r) * math.cos(b[1] * r) * math.sin(((b[0] - a[0]) * r) / 2) ** 2
    return 12742 * math.atan2(math.sqrt(p), math.sqrt(max(0.0, 1.0 - p)))

def simplify_pts(pts, max_pts=60):
    if len(pts) <= max_pts:
        return [[round(p[0], 5), round(p[1], 5)] for p in pts]
    step = (len(pts) - 1) / (max_pts - 1)
    return [[round(pts[round(i * step)][0], 5), round(pts[round(i * step)][1], 5)] for i in range(max_pts)]

def ring_contains(ring, x, y):
    inside, j = False, len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi:
            inside = not inside
        j = i
    return inside

def poly_contains(rings, x, y):
    if not rings or not ring_contains(rings[0], x, y):
        return False
    return not any(ring_contains(h, x, y) for h in rings[1:])

def bbox_of(geom):
    coords = geom.get("coordinates") or []
    polys = [coords] if geom.get("type") == "Polygon" else (coords if geom.get("type") == "MultiPolygon" else [])
    xs, ys = [], []
    for poly in polys:
        if poly and poly[0]:
            for pt in poly[0]:
                xs.append(pt[0]); ys.append(pt[1])
    return (min(xs), min(ys), max(xs), max(ys)) if xs else None

def load_regions():
    regs = []
    if not MR_PATH.exists():
        return regs
    fc = json.loads(MR_PATH.read_text("utf-8"))
    for f in fc.get("features") or []:
        g = f.get("geometry")
        if not g or g.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        p = f.get("properties") or {}
        rid = next((v for v in p.values() if isinstance(v, str) and v.startswith("IT-32-BZ-")), "")
        if not rid:
            rid = next((str(p[k]) for k in ("id", "ID", "code", "Code", "region_id", "regionID") if p.get(k)), "")
        bb = bbox_of(g)
        if rid and bb:
            regs.append((rid, str(p.get("name_de") or p.get("name") or p.get("Name") or p.get("title") or rid), g, bb))
    return regs

def find_region(lon, lat, regs):
    for rid, rname, g, bb in regs:
        if not (bb[0] <= lon <= bb[2] and bb[1] <= lat <= bb[3]):
            continue
        if g["type"] == "Polygon" and poly_contains(g["coordinates"], lon, lat):
            return rid, rname
        if g["type"] == "MultiPolygon" and any(poly_contains(c, lon, lat) for c in g["coordinates"]):
            return rid, rname
    return "", ""

def parse_gpx(path, regs):
    try:
        raw = path.read_text("utf-8-sig")
    except UnicodeDecodeError:
        raw = path.read_text("latin-1", errors="replace")
    root = ET.fromstring(raw)

    raw_segs = []
    for el in root.iter():
        if local(el.tag) == "trkseg":
            pts = [c for c in el.iter() if local(c.tag) == "trkpt"]
            if len(pts) >= 2:
                raw_segs.append(pts)
    if not raw_segs:
        for el in root.iter():
            if local(el.tag) == "rte":
                pts = [c for c in el.iter() if local(c.tag) == "rtept"]
                if len(pts) >= 2:
                    raw_segs.append(pts)
    if not raw_segs:
        flat = [el for el in root.iter() if local(el.tag) == "trkpt"]
        if len(flat) >= 2:
            raw_segs.append(flat)
    if not raw_segs:
        raise ValueError("keine Track-/Routenpunkte")

    lines, dist, min_e, max_e, gain, loss = [], 0.0, None, None, 0.0, 0.0
    for seg in raw_segs[:10]:
        pts, anchor_e = [], None
        for p in seg:
            lat, lon = num(p.attrib.get("lat")), num(p.attrib.get("lon"))
            if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
                continue
            pts.append((lon, lat))
            ele = num(child_txt(p, "ele"))
            if ele is not None and -500 < ele < 9000:
                min_e = ele if min_e is None else min(min_e, ele)
                max_e = ele if max_e is None else max(max_e, ele)
                if anchor_e is None:
                    anchor_e = ele
                else:
                    d = ele - anchor_e
                    if d >= 4:
                        gain += d; anchor_e = ele
                    elif d <= -4:
                        loss += -d; anchor_e = ele
        if len(pts) < 2:
            continue
        dist += sum(haversine_km(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
        lines.append(simplify_pts(pts, 60))
    if not lines:
        raise ValueError("keine gültigen Koordinaten")

    trk = next((e for e in root.iter() if local(e.tag) == "trk"), None)
    rte = next((e for e in root.iter() if local(e.tag) == "rte"), None)
    meta = next((e for e in root.iter() if local(e.tag) == "metadata"), None)
    rel = path.relative_to(GPX_DIR)
    fallback = re.sub(r"[_-]+", " ", path.stem).strip() or "GPX-Tour"
    name = child_txt(trk, "name") or child_txt(rte, "name") or child_txt(meta, "name") or child_txt(root, "name") or fallback
    desc = clean_txt(child_txt(trk, "desc") or child_txt(meta, "desc") or "")
    area = rel.parts[0] if len(rel.parts) > 1 else "GPX-Archiv"
    slug = re.sub(r"[^a-z0-9]+", "-", str(rel.with_suffix("")).lower()).strip("-")[:48]
    h = hashlib.sha1(str(rel).encode("utf-8")).hexdigest()[:6]
    lon, lat = lines[0][0]
    rid, rname = find_region(lon, lat, regs)
    kind = "pistentour" if "pistentour" in f"{name} {rel}".lower() else "skitour"
    return {
        "id": f"gpx-repo:{slug}-{h}",
        "source": "GPX",
        "kind": kind,
        "name": name,
        "area": area,
        "mun": "",
        "lon": lon,
        "lat": lat,
        "minElevM": round(min_e) if min_e is not None else None,
        "maxElevM": round(max_e) if max_e is not None else None,
        "gainM": round(gain) if gain > 0 else None,
        "lossM": round(loss) if loss > 0 else None,
        "distKm": round(dist, 1) if dist >= 0.1 else None,
        "durationMin": None,
        "diff": "",
        "aspects": [],
        "desc": desc,
        "img": None,
        "url": None,
        "lines": lines,
        "microRegionId": rid,
        "microRegionName": rname,
    }

regs = load_regions()
files = sorted(p for p in GPX_DIR.rglob("*") if p.is_file() and p.suffix.lower() == ".gpx")
imported, errs = [], []
for f in files:
    try:
        imported.append(parse_gpx(f, regs))
    except Exception as e:
        errs.append(f"{f.name}: {e}")

base_items, src_label = [], "GPX-Archiv"
if OUT.exists():
    doc = json.loads(OUT.read_text("utf-8"))
    base_items = [it for it in (doc.get("items") or []) if not str(it.get("id", "")).startswith("gpx-repo:")]
    old_src = str(doc.get("source") or "").strip()
    if old_src and base_items:
        src_label = old_src if "GPX" in old_src else f"{old_src} + GPX-Archiv"

all_items = base_items + imported
all_items.sort(key=lambda x: (0 if x.get("source") == "GPX" else 1, x.get("name", "").lower()))
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({
    "source": src_label,
    "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "items": all_items,
}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

size_kb = OUT.stat().st_size / 1024
print(f"GPX={len(imported)}/{len(files)} | region={sum(bool(t['microRegionId']) for t in imported)} | elev={sum(t['maxElevM'] is not None for t in imported)} | total_tours={len(all_items)} | {size_kb:.1f} KiB")
for er in errs[:5]:
    print("WARN:", er)

import json, math, re, urllib.parse as up, urllib.request as ur
from datetime import datetime, timezone
from pathlib import Path
from shapely.geometry import Point, shape
from shapely.prepared import prep

API = "https://tourism.api.opendatahub.com/v1"
BBOX = (46.10, 10.25, 47.20, 12.40)
OBBOX = "46.20,10.35,47.12,12.26"
OUT = Path("web/public/data/tours.json")
MR_PATH = Path("web/public/data/micro_regions.geojson")

ASP_MAP = {
    "n": "N", "nord": "N", "north": "N", "norte": "N",
    "ne": "NO", "no": "NO", "nordost": "NO", "northeast": "NO", "nordest": "NO",
    "e": "O", "o": "O", "ost": "O", "east": "O", "est": "O",
    "se": "SO", "so": "SO", "südost": "SO", "suedost": "SO", "southeast": "SO", "sudest": "SO",
    "s": "S", "süd": "S", "sued": "S", "south": "S", "sud": "S",
    "sw": "SW", "südwest": "SW", "suedwest": "SW", "southwest": "SW", "sudovest": "SW",
    "w": "W", "west": "W", "ovest": "W",
    "nw": "NW", "nordwest": "NW", "northwest": "NW", "nordovest": "NW",
}
ASP_ORDER = ["N", "NO", "O", "SO", "S", "SW", "W", "NW"]
DIFF_MAP = {"1": "leicht", "2": "leicht", "3": "mittel", "4": "schwer", "5": "sehr schwer", "easy": "leicht", "medium": "mittel", "moderate": "mittel", "difficult": "schwer", "hard": "schwer"}

def get_json(url: str, data=None, timeout=30):
    req = ur.Request(url, data=data, headers={"User-Agent": "SkitourApp/1.0"})
    with ur.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))

def num(v):
    if isinstance(v, bool) or v is None: return None
    try:
        x = float(str(v).strip().replace(",", "."))
        return x if math.isfinite(x) else None
    except Exception:
        return None

def in_st(lon, lat):
    return lon is not None and lat is not None and BBOX[0] <= lat <= BBOX[2] and BBOX[1] <= lon <= BBOX[3]

def norm_name(s):
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())

def clean_txt(v, limit=260):
    s = re.sub(r"<[^>]+>", " ", str(v or ""))
    s = re.sub(r"\s+", " ", s).strip()
    return s[:limit].rstrip() + ("…" if len(s) > limit else "")

def norm_aspects(val):
    if not val: return []
    raw = val if isinstance(val, list) else re.split(r"[,;/|\s]+", str(val))
    found = set()
    for x in raw:
        k = str(x.get("Name") or x.get("de") or "" if isinstance(x, dict) else x).strip().lower().replace(".", "")
        if k in ASP_MAP: found.add(ASP_MAP[k])
        elif len(k) == 1 and k.upper() in ASP_ORDER: found.add(k.upper())
        elif k in ("ne", "se", "sw", "nw"): found.add(ASP_MAP[k])
    return [a for a in ASP_ORDER if a in found]

def norm_diff(v):
    if isinstance(v, dict): v = v.get("de") or v.get("Name") or ""
    s = str(v or "").strip()
    return DIFF_MAP.get(s.lower(), s if s else "")

def simplify(pts, max_pts=70):
    if len(pts) <= max_pts:
        return [[round(p[0], 5), round(p[1], 5)] for p in pts]
    step = (len(pts) - 1) / (max_pts - 1)
    idx = [round(i * step) for i in range(max_pts)]
    return [[round(pts[i][0], 5), round(pts[i][1], 5)] for i in idx]

def haversine_km(a, b):
    r = math.pi / 180
    p = math.sin(((b[1]-a[1])*r)/2)**2 + math.cos(a[1]*r)*math.cos(b[1]*r)*math.sin(((b[0]-a[0])*r)/2)**2
    return 12742 * math.atan2(math.sqrt(p), math.sqrt(max(0.0, 1 - p)))

def load_micro_regions():
    regs = []
    if not MR_PATH.exists(): return regs
    fc = json.loads(MR_PATH.read_text("utf-8"))
    for f in fc.get("features") or []:
        g = f.get("geometry")
        if not g: continue
        p = f.get("properties") or {}
        rid = ""
        for v in p.values():
            if isinstance(v, str) and re.match(r"^IT-32-BZ-", v):
                rid = v; break
        if not rid:
            for k in ("id", "ID", "code", "Code", "region_id", "regionID"):
                if p.get(k): rid = str(p[k]); break
        rname = str(p.get("name_de") or p.get("name") or p.get("Name") or p.get("title") or rid)
        if rid:
            regs.append((rid, rname, prep(shape(g))))
    return regs

def find_region(lon, lat, regs):
    pt = Point(lon, lat)
    for rid, rname, geom in regs:
        if geom.contains(pt): return rid, rname
    return "", ""

def fetch_odh(endpoint):
    items, pg = [], 1
    while pg <= 10:
        url = f"{API}/{endpoint}?language=de&searchfilter=Skitour&pagesize=200&pagenumber={pg}"
        raw = get_json(url)
        arr = raw if isinstance(raw, list) else (raw.get("Items") or [])
        items.extend(arr)
        tp = int(raw.get("TotalPages") or 1) if isinstance(raw, dict) else 1
        if isinstance(raw, list) or pg >= tp or not arr: break
        pg += 1
    return items

def parse_odh_point(it):
    pts = []
    gp = it.get("GpsPoints")
    if isinstance(gp, dict):
        for k in ("position", "start", "end"):
            v = gp.get(k)
            if isinstance(v, dict):
                la, lo, el = num(v.get("Latitude")), num(v.get("Longitude")), num(v.get("Altitude"))
                if in_st(lo, la): pts.append((lo, la, el))
    gi = it.get("GpsInfo")
    if isinstance(gi, list):
        for v in gi:
            if isinstance(v, dict):
                la, lo, el = num(v.get("Latitude")), num(v.get("Longitude")), num(v.get("Altitude"))
                if in_st(lo, la): pts.append((lo, la, el))
    return pts[0] if pts else (None, None, None)

def parse_odh_item(it, seen_gpx):
    gt = it.get("GpsTrack")
    if gt:
        if isinstance(gt, dict) and any(k.lower().endswith("url") for k in gt): seen_gpx[0] += 1
        elif isinstance(gt, list) and gt: seen_gpx[0] += 1
    lo, la, el = parse_odh_point(it)
    if lo is None: return None
    det = (it.get("Detail") or {}).get("de") or {}
    name = str(det.get("Title") or it.get("Shortname") or "").strip()
    if not name: return None
    tags = [str(x).lower() for x in (it.get("SmgTags") or [])]
    blob = " ".join(tags + [str(it.get("SubType") or "").lower(), name.lower()])
    if any(w in blob for w in ("langlauf", "nordic", "loipe", "rodel")) and "skitour" not in blob:
        return None
    is_piste = any(w in blob for w in ("skirundtouren", "pisten", "piste", "rundkurs", "gebirgsjäger", "sellaronda"))
    kind = "pistentour" if is_piste else "skitour"
    h_lo, h_hi = num(it.get("AltitudeLowestPoint")), num(it.get("AltitudeHighestPoint"))
    gain = num(it.get("AltitudeSumUp")) or num(it.get("AltitudeDifference")) or num(it.get("FeetClimb"))
    loss = num(it.get("AltitudeSumDown"))
    h_hi = round(h_hi) if h_hi and h_hi > 100 else (round(el) if el and el > 100 else None)
    h_lo = round(h_lo) if h_lo and h_lo > 100 else None
    gain = round(gain) if gain and gain > 0 else None
    loss = round(loss) if loss and loss > 0 else None
    dist_raw = num(it.get("DistanceLength"))
    dist_km = round(dist_raw / 1000, 1) if dist_raw and dist_raw > 80 else (round(dist_raw, 1) if dist_raw and dist_raw > 0 else None)
    dur_raw = num(it.get("DistanceDuration"))
    dur_min = round(dur_raw * 60) if dur_raw and 0 < dur_raw <= 15 else (round(dur_raw) if dur_raw and dur_raw > 15 else None)
    loc = it.get("LocationInfo") or {}
    mun = ((loc.get("MunicipalityInfo") or {}).get("Name") or {}).get("de") or ""
    area = ((loc.get("AreaInfo") or {}).get("Name") or {}).get("de") or ((loc.get("TvInfo") or {}).get("Name") or {}).get("de") or ""
    imgs = it.get("ImageGallery") or []
    img_url = None
    if isinstance(imgs, list) and imgs and isinstance(imgs[0], dict):
        u = imgs[0].get("ImageUrl") or imgs[0].get("CopyRight")
        if isinstance(u, str) and re.match(r"^https?://", u): img_url = u
    desc = clean_txt(det.get("IntroText") or det.get("BaseText") or det.get("AdditionalText") or "")
    asps = norm_aspects(it.get("Exposition"))
    raw_url = det.get("GetThereText") or ""
    url = None
    for c in (it.get("AdditionalContact") or {},):
        if isinstance(c, dict):
            w = c.get("Url")
            if isinstance(w, str) and re.match(r"^https?://", w): url = w; break
    if not url and isinstance(raw_url, str):
        m = re.search(r"https?://[^\s\"'<>]+", raw_url)
        if m: url = m.group(0)
    return {
        "id": f"odh:{it.get('Id') or norm_name(name)}",
        "dedupKey": str(it.get("Id") or it.get("SmgId") or norm_name(name)),
        "source": "ODH",
        "kind": kind,
        "name": name,
        "area": str(area or mun),
        "mun": str(mun or ""),
        "lon": round(lo, 5),
        "lat": round(la, 5),
        "minElevM": h_lo,
        "maxElevM": h_hi,
        "gainM": gain,
        "lossM": loss,
        "distKm": dist_km,
        "durationMin": dur_min,
        "diff": norm_diff(it.get("Difficulty")),
        "aspects": asps,
        "desc": desc,
        "img": img_url,
        "url": url,
        "lines": [],
    }

def fetch_osm():
    q = f"""[out:json][timeout:45];
(
  relation["route"="ski"]({OBBOX});
  relation["piste:type"="skitour"]({OBBOX});
  way["piste:type"="skitour"]({OBBOX});
);
out tags geom;"""
    data = up.urlencode({"data": q}).encode()
    for ep in ("https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"):
        try:
            return get_json(ep, data=data, timeout=50).get("elements") or []
        except Exception as e:
            print("WARN overpass:", ep, e)
    return []

def parse_osm_el(el):
    tags = el.get("tags") or {}
    pt = str(tags.get("piste:type") or "").lower()
    if pt in ("nordic", "downhill", "sled", "hike", "ice_skate", "playground", "connection"):
        return None
    name = str(tags.get("name") or tags.get("name:de") or tags.get("ref") or "").strip()
    if not name and pt != "skitour":
        return None
    if not name: name = f"Skitour (OSM {el.get('id')})"
    if not pt and "skitour" not in name.lower() and "tour" not in name.lower() and "ski" not in str(tags.get("description") or "").lower():
        if el.get("type") == "relation" and tags.get("route") == "ski":
            return None
    segs = []
    if el.get("type") == "way" and el.get("geometry"):
        pts = [(num(p.get("lon")), num(p.get("lat"))) for p in el["geometry"]]
        pts = [p for p in pts if in_st(p[0], p[1])]
        if len(pts) >= 2: segs.append(pts)
    elif el.get("type") == "relation":
        for m in el.get("members") or []:
            if m.get("type") == "way" and m.get("geometry"):
                pts = [(num(p.get("lon")), num(p.get("lat"))) for p in m["geometry"]]
                pts = [p for p in pts if in_st(p[0], p[1])]
                if len(pts) >= 2: segs.append(pts)
    if not segs: return None
    segs.sort(key=len, reverse=True)
    segs = [simplify(s, 55) for s in segs[:8]]
    all_pts = [p for s in segs for p in s]
    dist = round(sum(haversine_km(s[i], s[i+1]) for s in segs for i in range(len(s)-1)), 1)
    cx = sum(p[0] for p in all_pts) / len(all_pts)
    cy = sum(p[1] for p in all_pts) / len(all_pts)
    lo, la = segs[0][0]
    asps = norm_aspects(tags.get("aspect") or tags.get("exposition") or "")
    pdiff = str(tags.get("piste:difficulty") or tags.get("sac_scale") or "").strip()
    diff = {"novice": "leicht", "easy": "leicht", "intermediate": "mittel", "advanced": "schwer", "expert": "sehr schwer", "freeride": "schwer"}.get(pdiff.lower(), pdiff)
    return {
        "id": f"osm:{el.get('type')[0]}{el.get('id')}",
        "source": "OSM",
        "kind": "skitour",
        "name": name,
        "area": str(tags.get("operator") or tags.get("addr:city") or ""),
        "mun": "",
        "lon": round(lo, 5),
        "lat": round(la, 5),
        "cx": cx,
        "cy": cy,
        "minElevM": round(num(tags.get("ele:min"))) if num(tags.get("ele:min")) else None,
        "maxElevM": round(num(tags.get("ele"))) if num(tags.get("ele")) else None,
        "gainM": round(num(tags.get("ascent"))) if num(tags.get("ascent")) else None,
        "lossM": None,
        "distKm": dist if dist >= 0.3 else None,
        "durationMin": None,
        "diff": diff,
        "aspects": asps,
        "desc": clean_txt(tags.get("description") or tags.get("note") or ""),
        "img": None,
        "url": f"https://www.openstreetmap.org/{el.get('type')}/{el.get('id')}",
        "lines": segs,
    }

regs = load_micro_regions()
seen_gpx = [0]
odh_map = {}
for ep in ("ODHActivityPoi", "Activity"):
    try:
        for it in fetch_odh(ep):
            t = parse_odh_item(it, seen_gpx)
            if t and t["dedupKey"] not in odh_map:
                odh_map[t["dedupKey"]] = t
    except Exception as e:
        print("WARN ODH", ep, e)

tours = []
for t in odh_map.values():
    t.pop("dedupKey", None)
    tours.append(t)

odh_idx = [(norm_name(t["name"]), t["lon"], t["lat"]) for t in tours]
osm_added = 0
for el in fetch_osm():
    t = parse_osm_el(el)
    if not t: continue
    nm = norm_name(t["name"])
    cx, cy = t.pop("cx"), t.pop("cy")
    dup = any(nm and nm == onm and haversine_km((cx, cy), (ox, oy)) < 2.0 for onm, ox, oy in odh_idx)
    if not dup:
        tours.append(t); osm_added += 1

for t in tours:
    rid, rname = find_region(t["lon"], t["lat"], regs)
    t["microRegionId"] = rid
    t["microRegionName"] = rname

tours.sort(key=lambda x: (0 if x["kind"] == "skitour" else 1, x["name"].lower()))
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({
    "source": "Open Data Hub Südtirol (CC0/CC-BY) & OpenStreetMap (ODbL)",
    "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    "items": tours,
}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

print(f"TOURS {OUT.stat().st_size/1024:.1f}KiB | total={len(tours)} (odh={len(odh_map)} osm={osm_added}) | linien={sum(bool(t['lines']) for t in tours)} expo={sum(bool(t['aspects']) for t in tours)} region={sum(bool(t['microRegionId']) for t in tours)} hm={sum(bool(t['gainM'] or t['maxElevM']) for t in tours)} | gpx_urls={seen_gpx[0]} | mr_loaded={len(regs)}")
cp = Path("web/public/data/caaml_v6.json")
if cp.exists():
    cd = json.loads(cp.read_text("utf-8")); bs = cd.get("bulletins") or []
    print("CAAML:", len(bs), "keys:", sorted(bs[0].keys())[:10] if bs else "-", "reg0:", (bs[0].get("regions") or [{}])[0].get("regionID") if bs else "-")

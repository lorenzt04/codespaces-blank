import json, re, urllib.request as ur
from datetime import datetime, timezone
from pathlib import Path
API, OUT = "https://tourism.api.opendatahub.com/v1/WebcamInfo?language=de&pagesize=200", Path("web/public/data/webcams.json")
get = lambda p: json.loads(ur.urlopen(ur.Request(p, headers={"User-Agent":"SkitourApp/1.0"}), timeout=25).read())
def num(v):
    try: return float(str(v).replace(",", ".")) if v not in (None,"",False,True) else None
    except Exception: return None
def coords(it):
    g0 = it.get("GpsInfo")[0] if isinstance(it.get("GpsInfo"), list) and it.get("GpsInfo") else (it.get("GpsInfo") if isinstance(it.get("GpsInfo"), dict) else {})
    gp = (it.get("Geo") or {}).get("position") or {}
    la = num(it.get("Latitude")) or num(g0.get("Latitude")) or num(gp.get("Latitude"))
    lo = num(it.get("Longitude")) or num(g0.get("Longitude")) or num(gp.get("Longitude"))
    el = num(it.get("Altitude")) or num(g0.get("Altitude")) or num(gp.get("Altitude"))
    if la and lo and 45.5<=la<=47.6 and 10.0<=lo<=12.8: return round(lo,5), round(la,5), (round(el) if el else None)
    return None, None, None
def scan_urls(o, out_w, out_i, pk="", d=0):
    if d>4 or o is None: return
    if isinstance(o, str) and re.match(r"^https?://", o.strip(), re.I):
        u = o.strip()
        if "api.opendatahub.com" in u or "/v1/" in u: return
        kl = pk.lower()
        if re.search(r"\.(jpe?g|png|webp)(\?|$)", u, re.I) or any(x in kl for x in ("image","img","preview","thumb","pic")): out_i.append(u)
        else: out_w.append(u)
    elif isinstance(o, dict):
        for k, v in o.items():
            if k in ("LicenseInfo","_Meta","Self"): continue
            scan_urls(v, out_w, out_i, k, d+1)
    elif isinstance(o, list):
        for v in o[:15]: scan_urls(v, out_w, out_i, pk, d+1)
def title_of(it, i):
    d = (it.get("Detail") or {}).get("de") or {}
    n = it.get("Name")
    return str(d.get("Title") or it.get("Shortname") or (n.get("de") if isinstance(n,dict) else n) or it.get("Title") or f"Webcam {i}")
items, total_p, sample = [], 1, None
for pg in range(1, 11):
    raw = get(f"{API}&pagenumber={pg}")
    arr = raw if isinstance(raw, list) else (raw.get("Items") or [])
    if isinstance(raw, dict): total_p = min(int(raw.get("TotalPages") or 1), 10)
    if pg == 1 and arr: sample = arr[0]
    for i, it in enumerate(arr):
        lo, la, el = coords(it)
        if lo is None: continue
        uw, ui = [], []
        scan_urls(it, uw, ui)
        url = uw[0] if uw else (ui[0] if ui else None)
        if not url: continue
        items.append({"id":str(it.get("Id") or f"{pg}-{i}"),"name":title_of(it,i),"lon":lo,"lat":la,"elevM":el,"url":url,"img":ui[0] if ui else None})
    if pg >= total_p or isinstance(raw, list): break
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({"source":"Open Data Hub Südtirol (WebcamInfo)","fetchedAt":datetime.now(timezone.utc).isoformat(timespec="seconds"),"items":items}, ensure_ascii=False, separators=(",",":")), encoding="utf-8")
print(f"WC {OUT.stat().st_size/1024:.1f}KiB | n={len(items)} | pages={total_p}")
if not items and sample: print("WC_SAMPLE:", sorted(sample), json.dumps(sample, ensure_ascii=False)[:260])

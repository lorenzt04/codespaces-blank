import json, re, statistics, urllib.request as ur
from datetime import datetime, timedelta, timezone
from pathlib import Path
try:
    from zoneinfo import ZoneInfo; TZ = ZoneInfo("Europe/Rome")
except Exception:
    TZ = timezone(timedelta(hours=1))
API, OUT_W, OUT_N = "https://tourism.api.opendatahub.com/v1", Path("web/public/data/weather.json"), Path("web/public/data/nordic_status.json")
DIR = {"N":0,"NNO":22.5,"NNE":22.5,"NO":45,"NE":45,"ONO":67.5,"ENE":67.5,"O":90,"E":90,"OSO":112.5,"ESE":112.5,"SO":135,"SE":135,"SSO":157.5,"SSE":157.5,"S":180,"SSW":202.5,"SW":225,"WSW":247.5,"W":270,"WNW":292.5,"NW":315,"NNW":337.5}
get = lambda p: json.loads(ur.urlopen(ur.Request(f"{API}/{p}", headers={"User-Agent":"SkitourApp/1.0"}), timeout=25).read())
lst = lambda x: x if isinstance(x, list) else ((x or {}).get("Items") or [])
nk = lambda s: re.sub(r"[^a-z0-9]", "", str(s or "").lower())
num = lambda v: None if isinstance(v, bool) or v is None else (float(s) if re.fullmatch(r"-?\d+(?:\.\d+)?", s := str(v).strip().replace(",", ".")) else None)
txt = lambda v: v.strip() if isinstance(v, str) else (next((s for k in ("Weatherdesc","weatherdesc","Conditions","conditions","Title","title","Description") if (s := txt(v.get(k)))), "") if isinstance(v, dict) else "")
def ldate(s):
    try: return datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(TZ).strftime("%Y-%m-%d")
    except Exception: return str(s or "")[:10]
w, rt, fc = get("Weather?language=de"), lst(get("Weather/Realtime?language=de")), lst(get("Weather/Forecast?language=de"))
muni = {}
for m in lst(get("Municipality?language=de&pagesize=200")):
    g0 = (m.get("GpsInfo") or [{}])[0] if isinstance(m.get("GpsInfo"), list) and m.get("GpsInfo") else {}
    lo, la = num(m.get("Longitude")) or num(g0.get("Longitude")), num(m.get("Latitude")) or num(g0.get("Latitude"))
    if lo is None or la is None: continue
    pt = (round(lo, 5), round(la, 5))
    for key in (m.get("Id"), nk(m.get("Shortname")), nk(((m.get("Detail") or {}).get("de") or {}).get("Title")), nk((m.get("Name") or {}).get("de") if isinstance(m.get("Name"), dict) else "")):
        if key: muni[key] = pt
stations, latest = [], None
for i, it in enumerate(rt):
    lo, la = num(it.get("longitude")), num(it.get("latitude"))
    if lo is None or la is None: continue
    upd = it.get("lastUpdated") or (it.get("_Meta") or {}).get("LastUpdate")
    if upd and (not latest or str(upd) > latest): latest = str(upd)
    dd = str(it.get("dd") or "").strip().upper()
    stations.append({"id":str(it.get("id") or it.get("Id") or i),"name":str(it.get("name") or f"Station {i}"),"lon":round(lo,5),"lat":round(la,5),"elevM":num(it.get("altitude")),"updatedAt":str(upd) if upd else None,"tempC":num(it.get("t")),"snowTempC":None,"windKmh":num(it.get("ff")),"windGustKmh":num(it.get("wMax")),"windUnit":"km/h","windDirDeg":DIR.get(dd,num(dd)),"rhPct":num(it.get("rh")),"snowCm":num(it.get("hs")),"precipMm":num(it.get("n"))})
forecasts = []
for i, it in enumerate(fc):
    mi = (it.get("LocationInfo") or {}).get("MunicipalityInfo") or {}
    nm = ((it.get("MunicipalityName") or {}).get("de")) or it.get("Shortname") or ((mi.get("Name") or {}).get("de")) or f"Gemeinde {i}"
    lo, la = muni.get(mi.get("Id")) or muni.get(nk(it.get("Shortname"))) or muni.get(nk(nm)) or (None, None)
    days = [{"date":ldate(d.get("Date")),"tMin":num(d.get("MinTemp")),"tMax":num(d.get("MaxTemp")),"text":str(((d.get("WeatherDescription") or {}).get("de") if isinstance(d.get("WeatherDescription"), dict) else None) or d.get("WeatherDesc") or "").strip(),"precipProb":num(d.get("PrecipitationProbability")),"precipMm":num(d.get("Precipitation")),"sunH":num(d.get("SunshineDuration")),"zeroDegM":None} for d in (it.get("ForeCastDaily") or [])[:5]]
    forecasts.append({"id":str(it.get("Id") or i),"name":str(nm),"lon":lo,"lat":la,"updatedAt":(it.get("_Meta") or {}).get("LastUpdate"),"days":days})
mnt = w.get("Mountain") if isinstance(w.get("Mountain"), list) else []
summary = {"title":txt(w.get("evolutiontitle") or w.get("EvolutionTitle")),"today":(txt(mnt[0]) if mnt else "") or txt(w.get("Conditions")),"tomorrow":txt(mnt[1]) if len(mnt)>1 else "","evolution":txt(w.get("evolution") or w.get("Evolution"))}
now = datetime.now(timezone.utc).isoformat(timespec="seconds")
OUT_W.parent.mkdir(parents=True, exist_ok=True)
OUT_W.write_text(json.dumps({"source":"Open Data Hub Südtirol (SIAG)","fetchedAt":now,"updatedAt":latest,"summary":summary,"stations":stations,"forecasts":forecasts}, ensure_ascii=False, separators=(",",":")), encoding="utf-8")
lt = [s["tempC"] for s in stations if s["tempC"] is not None and (s["elevM"] is None or 800<=s["elevM"]<=1900)] or [s["tempC"] for s in stations if s["tempC"] is not None]
lh = [s["snowCm"] for s in stations if s["snowCm"] is not None]
OUT_N.write_text(json.dumps({"status":"live" if lt else "pending","updatedAt":latest or now,"source":"Open Data Hub Südtirol (SIAG)","openKm":None,"tempAirC":round(statistics.median(lt),1) if lt else None,"tempSnowC":None,"snowDepthCm":round(statistics.median(lh)) if lh else None,"snowCondition":"","groomingStatus":"","note":f"Median aus {len(lt)} Live-Stationen (800–1900 m). Offene Loipen-km & Spurstatus folgen separat."}, indent=2, ensure_ascii=False)+"\n", encoding="utf-8")
print(f"OK {OUT_W.stat().st_size/1024:.1f} KiB | st={len(stations)}/{len(rt)} | fc={len(forecasts)}/{len(fc)} coords={sum(f['lon'] is not None for f in forecasts)} days={sum(bool(f['days']) for f in forecasts)} | berg={bool(summary['today'])}")

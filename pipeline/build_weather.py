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
clean = lambda v: None if v is None or str(v).strip() in ("", "--", "-") else str(v).strip()
def num(v):
    s = clean(v)
    if s is None or isinstance(v, bool): return None
    s = s.replace(",", ".")
    return float(s) if re.fullmatch(r"-?\d+(?:\.\d+)?", s) else None
def txt(v):
    if isinstance(v, str): return v.strip()
    if isinstance(v, dict):
        for k in ("de","Weatherdesc","weatherdesc","Conditions","conditions","Title","title","Description","description"):
            r = txt(v.get(k))
            if r: return r
    return ""
def ldt(s, fmt="%Y-%m-%d"):
    try: return datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(TZ).strftime(fmt)
    except Exception: return str(s or "")[:10]
def pick(d, ks):
    if not isinstance(d, dict): return None
    lm = {k.lower(): v for k, v in d.items()}
    return next((lm[k.lower()] for k in ks if k.lower() in lm and lm[k.lower()] not in (None, "", "--")), None)

w, rt, fc = get("Weather?language=de"), lst(get("Weather/Realtime?language=de")), lst(get("Weather/Forecast?language=de"))
muni = {}
for m in lst(get("Municipality?language=de&pagesize=200")):
    gi = m.get("GpsInfo")
    g0 = gi[0] if isinstance(gi, list) and gi else {}
    lo, la = num(m.get("Longitude")) or num(g0.get("Longitude")), num(m.get("Latitude")) or num(g0.get("Latitude"))
    if lo is None or la is None: continue
    pt = (round(lo, 5), round(la, 5))
    for k in (m.get("Id"), nk(m.get("Shortname")), nk(((m.get("Detail") or {}).get("de") or {}).get("Title")), nk((m.get("Name") or {}).get("de") if isinstance(m.get("Name"), dict) else "")):
        if k: muni[k] = pt

stations, latest = [], None
for i, it in enumerate(rt):
    lo, la = num(it.get("longitude")), num(it.get("latitude"))
    if lo is None or la is None: continue
    upd = it.get("lastUpdated") or (it.get("_Meta") or {}).get("LastUpdate")
    if upd and (not latest or str(upd) > latest): latest = str(upd)
    dd = (clean(it.get("dd")) or "").upper()
    stations.append({"id":str(it.get("id") or it.get("Id") or i),"name":str(it.get("name") or f"Station {i}"),"lon":round(lo,5),"lat":round(la,5),"elevM":num(it.get("altitude")),"updatedAt":str(upd) if upd else None,"tempC":num(it.get("t")),"snowTempC":None,"windKmh":num(it.get("ff")),"windGustKmh":num(it.get("wMax")),"windUnit":"km/h","windDirDeg":DIR.get(dd,num(dd)),"rhPct":num(it.get("rh")),"snowCm":num(it.get("hs")),"precipMm":num(it.get("n")),"pressureHpa":num(it.get("p")),"sunCur":clean(it.get("sd")),"globalRad":num(it.get("gs")),"visKm":num(it.get("visibility"))})

forecasts, fc3_sample = [], None
for i, it in enumerate(fc):
    mi = (it.get("LocationInfo") or {}).get("MunicipalityInfo") or {}
    nm = ((it.get("MunicipalityName") or {}).get("de")) or it.get("Shortname") or ((mi.get("Name") or {}).get("de")) or f"Gemeinde {i}"
    lo, la = muni.get(mi.get("Id")) or muni.get(nk(it.get("Shortname"))) or muni.get(nk(nm)) or (None, None)
    days = [{"date":ldt(d.get("Date")),"tMin":num(d.get("MinTemp")),"tMax":num(d.get("MaxTemp")),"text":txt(d.get("WeatherDescription")) or str(d.get("WeatherDesc") or "").strip(),"precipProb":num(d.get("PrecipitationProbability")),"precipMm":num(d.get("Precipitation")),"sunH":num(d.get("SunshineDuration")),"icon":clean(d.get("WeatherImgUrl")),"zeroDegM":num(pick(d,("ZeroDegree","ZeroDegreeHeight","FreezingLevel")))} for d in (it.get("ForeCastDaily") or [])[:5]]
    raw3 = it.get("Forecast3HoursInterval") or []
    if raw3 and fc3_sample is None: fc3_sample = raw3[0]
    ivs = [{"time":ldt(pick(iv,("Date","Time","Timestamp","From")),"%d.%m. %H:%M"),"t":num(pick(iv,("Temp","Temperature","AvgTemp","MaxTemp","MinTemp"))),"precipProb":num(pick(iv,("PrecipitationProbability","PrecipProb","RainProb"))),"precipMm":num(pick(iv,("Precipitation","Rain"))),"windKmh":num(pick(iv,("WindSpeed","Wind","ff"))),"text":txt(pick(iv,("WeatherDescription","WeatherDesc","Description"))),"icon":clean(pick(iv,("WeatherImgUrl","ImgUrl"))),"sunH":num(pick(iv,("SunshineDuration","Sun"))),"zeroDegM":num(pick(iv,("ZeroDegree","FreezingLevel","SnowLine")))} for iv in (raw3 if isinstance(raw3,list) else [])[:12]]
    ivs = [x for x in ivs if x["t"] is not None or x["precipProb"] is not None or x["text"]]
    forecasts.append({"id":str(it.get("Id") or i),"name":str(nm),"lon":lo,"lat":la,"updatedAt":(it.get("_Meta") or {}).get("LastUpdate"),"days":days,"intervals":ivs})

mnt = w.get("Mountain") if isinstance(w.get("Mountain"), list) else []
today_t, tom_t, evo_t = (txt(mnt[0]) if mnt else "") or txt(w.get("Conditions")), (txt(mnt[1]) if len(mnt)>1 else ""), txt(w.get("evolution") or w.get("Evolution"))
m_sl = re.search(r"((?:schneefallgrenze|nullgradgrenze)[^.;\n]{0,36}?\d{3,4}(?:\s*[-–]\s*|\s+bis\s+)?\d{0,4}\s*m)", f"{today_t} {tom_t} {evo_t}", re.I)
summary = {"title":txt(w.get("evolutiontitle") or w.get("EvolutionTitle")),"today":today_t,"tomorrow":tom_t,"evolution":evo_t,"snowLineText":m_sl.group(1).strip() if m_sl else "","mountainImgUrl":clean(mnt[0].get("MountainImgurl")) if mnt and isinstance(mnt[0],dict) else None}
now = datetime.now(timezone.utc).isoformat(timespec="seconds")
OUT_W.parent.mkdir(parents=True, exist_ok=True)
OUT_W.write_text(json.dumps({"source":"Open Data Hub Südtirol (SIAG)","fetchedAt":now,"updatedAt":latest,"summary":summary,"stations":stations,"forecasts":forecasts}, ensure_ascii=False, separators=(",",":")), encoding="utf-8")
lt = [s["tempC"] for s in stations if s["tempC"] is not None and (s["elevM"] is None or 800<=s["elevM"]<=1900)] or [s["tempC"] for s in stations if s["tempC"] is not None]
lh = [s["snowCm"] for s in stations if s["snowCm"] is not None]
OUT_N.write_text(json.dumps({"status":"live" if lt else "pending","updatedAt":latest or now,"source":"Open Data Hub Südtirol (SIAG)","openKm":None,"tempAirC":round(statistics.median(lt),1) if lt else None,"tempSnowC":None,"snowDepthCm":round(statistics.median(lh)) if lh else None,"snowCondition":"","groomingStatus":"","note":f"Median aus {len(lt)} Live-Stationen (800–1900 m). Offene Loipen-km & Spurstatus folgen separat."}, indent=2, ensure_ascii=False)+"\n", encoding="utf-8")
print(f"WX {OUT_W.stat().st_size/1024:.1f}KiB | st={len(stations)} p={sum(s['pressureHpa'] is not None for s in stations)} sd={sum(bool(s['sunCur']) for s in stations)} gs={sum(s['globalRad'] is not None for s in stations)} vis={sum(s['visKm'] is not None for s in stations)} | fc={len(forecasts)} iv={sum(bool(f['intervals']) for f in forecasts)} | sl={bool(summary['snowLineText'])}")
if fc3_sample: print("FC3H:", json.dumps(fc3_sample, ensure_ascii=False)[:220])

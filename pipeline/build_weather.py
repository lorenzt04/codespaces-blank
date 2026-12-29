from __future__ import annotations
import json, re, statistics, urllib.request as ur
from datetime import datetime, timezone
from pathlib import Path

BASE = "https://tourism.api.opendatahub.com/v1/Weather"
OUT_W, OUT_N = Path("web/public/data/weather.json"), Path("web/public/data/nordic_status.json")
norm = lambda s: re.sub(r"[^a-z0-9]", "", str(s).lower())

def get_json(path: str):
  try:
    with ur.urlopen(ur.Request(BASE + path, headers={"User-Agent": "SkitourApp/1.0"}), timeout=20) as r:
      return json.loads(r.read().decode("utf-8"))
  except Exception as e:
    print("WARN", path, e); return None

def num(v):
  if isinstance(v, bool) or v is None: return None
  try: return float(str(v).replace(",", "."))
  except Exception: return None

def collect(obj, out: dict, depth=0):
  if depth > 3 or obj is None: return
  if isinstance(obj, dict):
    code = obj.get("code") or obj.get("Code") or obj.get("type")
    val = obj.get("value") if "value" in obj else obj.get("Value")
    if code and val is not None: out.setdefault(norm(code), (val, str(obj.get("unit") or obj.get("Unit") or "")))
    for k, v in obj.items():
      if isinstance(v, (dict, list)): collect(v, out, depth + 1)
      else: out.setdefault(norm(k), (v, ""))
  elif isinstance(obj, list) and len(obj) <= 60:
    for it in obj: collect(it, out, depth + 1)

def pick_num(m: dict, keys, lo=-1e9, hi=1e9, unit_fn=None):
  for k in keys:
    if k in m:
      v = num(m[k][0])
      if v is not None:
        if unit_fn: v = unit_fn(v, m[k][1].lower())
        if lo <= v <= hi: return round(v, 1), m[k][1]
  return None, ""

def coords(item: dict):
  g = item.get("geometry") or {}
  if g.get("type") == "Point" and isinstance(g.get("coordinates"), list) and len(g["coordinates"]) >= 2:
    lo, la = num(g["coordinates"][0]), num(g["coordinates"][1])
    if la and lo and 45.5 <= la <= 47.6 and 10.0 <= lo <= 12.8: return round(lo, 5), round(la, 5)
  m = {}; collect(item, m)
  la, _ = pick_num(m, ["latitude", "lat", "poslat"], 45.5, 47.6)
  lo, _ = pick_num(m, ["longitude", "lon", "lng", "poslon"], 10.0, 12.8)
  return (lo, la) if (lo is not None and la is not None) else (None, None)

def title_of(item: dict, fallback: str):
  d = (item.get("Detail") or {}).get("de") or {}
  return str(d.get("Title") or item.get("name") or item.get("Shortname") or item.get("Title") or item.get("municipality") or fallback)

def wind_conv(v, u): return v * 3.6 if "m/s" in u else v
def snow_conv(v, u): return v * 100 if u == "m" else (v / 10 if u == "mm" else v)

w_raw, rt_raw, fc_raw = get_json("?language=de"), get_json("/Realtime?language=de"), get_json("/Forecast?language=de")
rt_items = (rt_raw or {}).get("Items") if isinstance(rt_raw, dict) else []
fc_items = (fc_raw or {}).get("Items") if isinstance(fc_raw, dict) else []

stations, latest = [], None
for i, it in enumerate(rt_items or []):
  m = {}; collect(it, m)
  lo, la = coords(it)
  if lo is None: continue
  upd = (it.get("_Meta") or {}).get("LastUpdate") or it.get("lastUpdated") or it.get("date")
  if upd and (not latest or str(upd) > latest): latest = str(upd)
  t, _ = pick_num(m, ["lt", "t", "temp", "temperature", "airtemperature", "tt"], -50, 55)
  ts, _ = pick_num(m, ["to", "ts", "snowtemp", "snowtemperature", "tempsnow"], -50, 20)
  wk, wu = pick_num(m, ["wg", "ff", "windspeed", "wind", "windspd"], 0, 250, wind_conv)
  wd, _ = pick_num(m, ["wr", "dd", "winddirection", "winddir"], 0, 360)
  rh, _ = pick_num(m, ["rh", "lf", "humidity", "relativehumidity"], 0, 100)
  hs, _ = pick_num(m, ["hs", "snowheight", "snowdepth", "snow"], 0, 1000, snow_conv)
  pr, _ = pick_num(m, ["ns", "rr", "rain", "precipitation", "precip"], 0, 500)
  el, _ = pick_num(m, ["altitude", "elevation", "asl", "height"], 150, 4200)
  stations.append({"id": str((it.get("_Meta") or {}).get("Id") or i), "name": title_of(it, f"Station {i}"), "lon": lo, "lat": la, "elevM": el, "updatedAt": str(upd) if upd else None, "tempC": t, "snowTempC": ts, "windKmh": wk, "windUnit": ("km/h" if ("m/s" in wu.lower() or "km/h" in wu.lower()) else wu), "windDirDeg": wd, "rhPct": rh, "snowCm": hs, "precipMm": pr})

forecasts = []
for i, it in enumerate(fc_items or []):
  lo, la = coords(it)
  m = {}; collect(it, m)
  raw_days = it.get("forecast") or it.get("Forecast") or it.get("days") or it.get("dayForecast") or []
  days = []
  for dv in (raw_days if isinstance(raw_days, list) else [])[:5]:
    dm = {}; collect(dv, dm)
    tmin, _ = pick_num(dm, ["tempmin", "tmin", "mintemp"], -50, 50)
    tmax, _ = pick_num(dm, ["tempmax", "tmax", "maxtemp"], -50, 55)
    pp, _ = pick_num(dm, ["precipprob", "rainprob", "probability"], 0, 100)
    zm, _ = pick_num(dm, ["zerodegree", "freezing", "zerodegreeheight", "zerodeg"], 0, 6000)
    txt = str(dv.get("weatherdesc") or dv.get("weather") or dv.get("description") or dv.get("symbol") or "")
    days.append({"date": str(dv.get("date") or dv.get("Date") or ""), "tMin": tmin, "tMax": tmax, "text": txt, "precipProb": pp, "zeroDegM": zm})
  if not days:
    tmin, _ = pick_num(m, ["tempmin", "tmin", "mintemp"], -50, 50)
    tmax, _ = pick_num(m, ["tempmax", "tmax", "maxtemp"], -50, 55)
    if tmin is not None or tmax is not None:
      days.append({"date": str(((it.get("_Meta") or {}).get("LastUpdate") or ""))[:10], "tMin": tmin, "tMax": tmax, "text": "", "precipProb": None, "zeroDegM": None})
  forecasts.append({"id": str((it.get("_Meta") or {}).get("Id") or i), "name": title_of(it, f"Gemeinde {i}"), "lon": lo, "lat": la, "updatedAt": (it.get("_Meta") or {}).get("LastUpdate"), "days": days})

def pick_txt(obj, keys):
  if not isinstance(obj, dict): return ""
  for k in keys:
    v = obj.get(k)
    if isinstance(v, str) and v.strip(): return v.strip()
    if isinstance(v, dict):
      s = pick_txt(v, ["title", "Title", "weatherdesc", "Weatherdesc", "description", "reliability"])
      if s: return s
  return ""

summary = {"title": pick_txt(w_raw, ["Title", "title", "Conditions"]), "today": pick_txt(w_raw, ["Today", "today"]), "tomorrow": pick_txt(w_raw, ["Tomorrow", "tomorrow"]), "evolution": pick_txt(w_raw, ["Evolution", "evolution"])}
now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
OUT_W.parent.mkdir(parents=True, exist_ok=True)
OUT_W.write_text(json.dumps({"source": "Open Data Hub Südtirol (SIAG)", "fetchedAt": now_iso, "updatedAt": latest, "summary": summary, "stations": stations, "forecasts": forecasts}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

loip_t = [s["tempC"] for s in stations if s["tempC"] is not None and (s["elevM"] is None or 800 <= s["elevM"] <= 1900)] or [s["tempC"] for s in stations if s["tempC"] is not None]
loip_ts = [s["snowTempC"] for s in stations if s["snowTempC"] is not None]
loip_hs = [s["snowCm"] for s in stations if s["snowCm"] is not None]
nordic = {"status": "live" if loip_t else "pending", "updatedAt": latest or now_iso, "source": "Open Data Hub Südtirol (SIAG)", "openKm": None, "tempAirC": round(statistics.median(loip_t), 1) if loip_t else None, "tempSnowC": round(statistics.median(loip_ts), 1) if loip_ts else None, "snowDepthCm": round(statistics.median(loip_hs)) if loip_hs else None, "snowCondition": "", "groomingStatus": "", "note": f"Median aus {len(loip_t)} Live-Stationen (800–1900 m). Offene Loipen-km & Spurstatus folgen separat."}
OUT_N.write_text(json.dumps(nordic, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

print(f"OK weather.json ({OUT_W.stat().st_size/1024:.1f} KiB) | stations={len(stations)}/{len(rt_items or [])} temp={sum(s['tempC'] is not None for s in stations)} wind={sum(s['windKmh'] is not None for s in stations)} snow={sum(s['snowCm'] is not None for s in stations)} | forecasts={len(forecasts)}/{len(fc_items or [])}")
if rt_items: print("RT_KEYS:", sorted(rt_items[0].keys()), "SAMPLE:", json.dumps(rt_items[0], ensure_ascii=False)[:260])
if fc_items: print("FC_KEYS:", sorted(fc_items[0].keys()), "SAMPLE:", json.dumps(fc_items[0], ensure_ascii=False)[:260])
if not any(s["tempC"] is not None for s in stations): print("HINWEIS: temp=0 -> bitte RT_KEYS/SAMPLE schicken!")

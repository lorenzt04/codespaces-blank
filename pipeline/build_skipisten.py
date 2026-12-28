"""Lädt Südtiroler Skipisten, Lifte (aerialway) und Loipen aus OpenStreetMap (Overpass)
als schlankes, offline-fähiges GeoJSON nach web/public/data/skipisten.geojson."""
from __future__ import annotations

import json, os, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path

OUT = Path("web/public/data/skipisten.geojson")
OVERPASS_URL = os.environ.get("OVERPASS_URL", "https://overpass-api.de/api/interpreter")
BBOX = "46.20,10.35,47.12,12.26"  # Südtirol gesamt

QUERY = f"""[out:json][timeout:120];
(
  way["piste:type"="downhill"]({BBOX});
  way["piste:type"="nordic"]({BBOX});
  way["aerialway"~"^(gondola|cable_car|chair_lift|drag_lift|t-bar|j-bar|platter|rope_tow|magic_carpet|mixed_lift|funicular)$"]({BBOX});
);
out tags geom;
"""


def fetch_overpass(query: str) -> dict:
    data = urllib.parse.urlencode({"data": query}).encode("utf-8")
    req = urllib.request.Request(
        OVERPASS_URL,
        data=data,
        headers={"User-Agent": "SkitourEuregio-Pipeline/1.0 (local static GeoJSON build)"},
    )
    delays = [0, 5, 12]
    last_err: Exception | None = None
    for attempt, wait_s in enumerate(delays, 1):
        if wait_s:
            print(f"Warte {wait_s}s vor Versuch {attempt} ...")
            time.sleep(wait_s)
        try:
            with urllib.request.urlopen(req, timeout=150) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as err:
            last_err = err
            code = getattr(err, "code", None)
            print(f"Versuch {attempt} fehlgeschlagen ({err})")
            if code is not None and code not in (429, 500, 502, 503, 504):
                break
    raise RuntimeError(f"Overpass-Abruf fehlgeschlagen: {last_err}")


def main() -> None:
    print(f"Lade Pisten & Lifte für Südtirol ({BBOX}) von {OVERPASS_URL} ...")
    raw = fetch_overpass(QUERY)
    features = []
    counts = {"piste": 0, "nordic": 0, "lift": 0}
    diff_norm = {
        "novice": "novice",
        "easy": "easy",
        "intermediate": "intermediate",
        "advanced": "advanced",
        "expert": "expert",
        "freeride": "freeride",
    }

    for el in raw.get("elements", []):
        if el.get("type") != "way":
            continue
        geom = el.get("geometry") or []
        if len(geom) < 2:
            continue
        tags = el.get("tags") or {}
        pt = tags.get("piste:type")
        aw = tags.get("aerialway")

        if pt == "downhill":
            kind = "piste"
            props = {"kind": kind, "diff": diff_norm.get(str(tags.get("piste:difficulty", "")).lower(), "unknown")}
        elif pt == "nordic":
            kind = "nordic"
            props = {"kind": kind, "diff": diff_norm.get(str(tags.get("piste:difficulty", "")).lower(), "unknown")}
        elif aw:
            kind = "lift"
            props = {"kind": kind, "aw": str(aw)}
        else:
            continue

        name = tags.get("name") or tags.get("piste:name")
        if name:
            props["name"] = str(name)
        ref = tags.get("piste:ref") or tags.get("ref")
        if ref:
            props["ref"] = str(ref)

        coords = [[round(p["lon"], 5), round(p["lat"], 5)] for p in geom]
        features.append({"type": "Feature", "properties": props, "geometry": {"type": "LineString", "coordinates": coords}})
        counts[kind] += 1

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {"type": "FeatureCollection", "features": features}
    OUT.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    mb = OUT.stat().st_size / (1024 * 1024)
    print(f"FERTIG: {OUT} ({mb:.2f} MiB) | piste={counts['piste']}, lift={counts['lift']}, nordic={counts['nordic']}")


if __name__ == "__main__":
    main()

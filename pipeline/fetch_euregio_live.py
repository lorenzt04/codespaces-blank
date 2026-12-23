from __future__ import annotations

import collections
import json
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

CAAML_URL = "https://static.avalanche.report/bulletins/latest/EUREGIO_de_CAAMLv6.json"
REGIONS_CANDIDATES = (
    Path("web/public/data/micro_regions.geojson"),
    Path("data/bulletins/euregio_micro_regions_merged.geojson"),
)
OUT_DIR = Path("web/public/data")
OUT_CAAML = OUT_DIR / "caaml_v6.json"
OUT_META = OUT_DIR / "sync_meta.json"


def main() -> None:
    regions_path = next((p for p in REGIONS_CANDIDATES if p.exists()), None)
    if regions_path is None:
        raise SystemExit("Keine Mikroregionen-GeoJSON gefunden.")

    regions = json.loads(regions_path.read_text(encoding="utf-8-sig"))
    region_ids = set()
    for feat in regions.get("features", []):
        props = feat.get("properties") or {}
        rid = str(
            props.get("id")
            or props.get("regionID")
            or props.get("id_ext")
            or props.get("code")
            or ""
        )
        if rid:
            region_ids.add(rid)

    req = urllib.request.Request(CAAML_URL, headers={"User-Agent": "skitour-euregio/0.4"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        caaml = json.loads(resp.read().decode("utf-8-sig"))

    bulletins = caaml.get("bulletins")
    if not isinstance(bulletins, list) or len(bulletins) == 0:
        raise SystemExit("CAAMLv6 enthält kein gültiges 'bulletins'-Array – bestehende Daten bleiben erhalten.")

    matched = set()
    latest_end = None
    for b in bulletins:
        end = (b.get("validTime") or {}).get("endTime")
        if end and (latest_end is None or end > latest_end):
            latest_end = end
        for r in b.get("regions") or []:
            rid = str(r.get("regionID") or r.get("id") or "")
            if rid in region_ids:
                matched.add(rid)

    if len(matched) == 0:
        raise SystemExit("0 Regionen verknüpft – bestehende Daten bleiben erhalten.")

    # Nichts überschreiben oder unnötig deployen, falls der Inhalt identisch ist
    if OUT_CAAML.exists() and OUT_META.exists():
        try:
            old_caaml = json.loads(OUT_CAAML.read_text(encoding="utf-8-sig"))
            old_meta = json.loads(OUT_META.read_text(encoding="utf-8-sig"))
            if (
                old_caaml == caaml
                and old_meta.get("is_demo") is False
                and old_meta.get("source") == "live"
            ):
                print("Unverändert – kein neues Bulletin vorhanden.")
                return
        except Exception:
            pass

    meta = {
        "source": "live",
        "is_demo": False,
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "bulletin_count": len(bulletins),
        "matched_count": len(matched),
        "latest_valid_until": latest_end,
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    OUT_CAAML.write_text(
        json.dumps(caaml, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    OUT_META.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    prefixes = dict(
        collections.Counter(
            "-".join(i.split("-")[: 3 if i.startswith("IT-") else 2]) for i in matched
        )
    )
    print(json.dumps({**meta, "region_count": len(region_ids), "matched_prefixes": prefixes}, indent=2, ensure_ascii=False))
    print("OK: Neues Bulletin gespeichert.")


if __name__ == "__main__":
    main()

"""Packt einen XYZ-PNG-Kachelordner (inkl. metadata.json) in eine PMTiles-v3-Datei.
Hinweis: Kacheln werden strikt nach Hilbert-Kurve (zxy_to_tileid) sortiert.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write


def pack_xyz_dir_to_pmtiles(tile_dir: Path, output_path: Path) -> None:
    meta_path = tile_dir / "metadata.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"metadata.json fehlt in {tile_dir}")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    west, south, east, north = meta["bounds"]

    entries: list[tuple[int, int, int, int, Path]] = []
    for png in tile_dir.rglob("*.png"):
        parts = png.relative_to(tile_dir).parts
        if len(parts) != 3:
            continue
        z, x, y_stem = int(parts[0]), int(parts[1]), int(parts[2].removesuffix(".png"))
        tid = zxy_to_tileid(z, x, y_stem)
        entries.append((tid, z, x, y_stem, png))

    if not entries:
        raise ValueError(f"Keine PNG-Kacheln unter {tile_dir} gefunden.")

    # PMTiles erfordert aufsteigende TileID-Reihenfolge!
    entries.sort(key=lambda item: item[0])

    min_z = min(e[1] for e in entries)
    max_z = max(e[1] for e in entries)
    center_z = max(min_z, min(max_z, (min_z + max_z) // 2))

    header = {
        "tile_type": TileType.PNG,
        "tile_compression": Compression.NONE,
        "min_zoom": min_z,
        "max_zoom": max_z,
        "min_lon_e7": int(round(west * 1e7)),
        "min_lat_e7": int(round(south * 1e7)),
        "max_lon_e7": int(round(east * 1e7)),
        "max_lat_e7": int(round(north * 1e7)),
        "center_zoom": center_z,
        "center_lon_e7": int(round(((west + east) / 2.0) * 1e7)),
        "center_lat_e7": int(round(((south + north) / 2.0) * 1e7)),
    }

    pmtiles_metadata = {
        "name": meta.get("name", tile_dir.name),
        "format": "png",
        "type": "overlay" if meta.get("mode") == "slope" else "baselayer",
        "encoding": meta.get("encoding", ""),
        "tile_size": str(meta.get("tile_size", 256)),
        "bounds": f"{west},{south},{east},{north}",
        "minzoom": str(min_z),
        "maxzoom": str(max_z),
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with write(str(output_path)) as writer:
        seen_ids: set[int] = set()
        for tid, _, _, _, path in entries:
            if tid in seen_ids:
                continue
            seen_ids.add(tid)
            writer.write_tile(tid, path.read_bytes())
        writer.finalize(header, pmtiles_metadata)

    size_mb = output_path.stat().st_size / (1024 * 1024)
    print(f"Gepackt: {output_path} ({len(seen_ids)} Kacheln, {size_mb:.2f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="XYZ-Ordner -> PMTiles v3")
    parser.add_argument("--tile-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    pack_xyz_dir_to_pmtiles(args.tile_dir, args.output)


if __name__ == "__main__":
    main()

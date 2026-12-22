"""Prüft erzeugte Terrarium-Kacheln (Encoding/Decoding-Abweichung) und
simuliert die spätere Offline-Punkt-Abfrage gegen Raster + Lawinenbericht.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from pyproj import Transformer

from avalanche_sync import match_point_to_bulletin
from dtm_to_terrain import aspect_to_sector, tile_bounds_mercator


def decode_terrarium_rgb(rgb: np.ndarray) -> np.ndarray:
    r = rgb[..., 0].astype(np.float64)
    g = rgb[..., 1].astype(np.float64)
    b = rgb[..., 2].astype(np.float64)
    return (r * 256.0 + g + b / 256.0) - 32768.0


def sample_terrarium_tile(tile_dir: Path, zoom: int, lon: float, lat: float) -> float:
    lat_rad = math.radians(lat)
    n = 2**zoom
    x_f = (lon + 180.0) / 360.0 * n
    y_f = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n

    tx, ty = int(x_f), int(y_f)
    png_path = tile_dir / str(zoom) / str(tx) / f"{ty}.png"
    if not png_path.exists():
        raise FileNotFoundError(f"Kachel nicht gefunden: {png_path}")

    arr = np.array(Image.open(png_path).convert("RGB"))
    h, w, _ = arr.shape
    px = min(w - 1, max(0, int((x_f - tx) * w)))
    py = min(h - 1, max(0, int((y_f - ty) * h)))

    _ = tile_bounds_mercator(tx, ty, zoom)
    return float(decode_terrarium_rgb(arr[py, px]))


def sample_geotiff(tif_path: Path, lon: float, lat: float) -> float:
    with rasterio.open(tif_path) as src:
        tr = Transformer.from_crs("EPSG:4326", src.crs, always_xy=True)
        x, y = tr.transform(lon, lat)
        val = list(src.sample([(x, y)]))[0][0]
        return float(val)


def main() -> None:
    parser = argparse.ArgumentParser(description="End-to-End-Plausibilitätsprüfung Schritt 1")
    parser.add_argument("--processed-dir", type=Path, default=Path("data/processed"))
    parser.add_argument("--tiles-dir", type=Path, default=Path("data/tiles/terrain"))
    parser.add_argument("--caaml-file", type=Path, default=Path("data/bulletins/demo_caaml_v6.json"))
    parser.add_argument("--regions-file", type=Path, default=Path("data/bulletins/demo_micro_regions.geojson"))
    parser.add_argument("--lon", type=float, default=11.356)
    parser.add_argument("--lat", type=float, default=46.976)
    args = parser.parse_args()

    meta = json.loads((args.tiles_dir / "metadata.json").read_text(encoding="utf-8"))
    max_z = int(meta["maxzoom"])

    elev_tif = sample_geotiff(args.processed_dir / "dem_work.tif", args.lon, args.lat)
    elev_tile = sample_terrarium_tile(args.tiles_dir, max_z, args.lon, args.lat)
    slope_smooth = sample_geotiff(args.processed_dir / "slope_smooth.tif", args.lon, args.lat)
    slope_raw = sample_geotiff(args.processed_dir / "slope_raw.tif", args.lon, args.lat)
    aspect_true = sample_geotiff(args.processed_dir / "aspect_true.tif", args.lon, args.lat)

    print("=== Punkt-Prüfung ===")
    print(f"Koordinate:            {args.lat:.5f} N, {args.lon:.5f} E")
    print(f"Höhe (DTM-GeoTIFF):    {elev_tif:.2f} m")
    print(f"Höhe (Terrarium z{max_z}):  {elev_tile:.2f} m (Diff: {elev_tile - elev_tif:+.2f} m)")
    print(f"Steilheit (geglättet): {slope_smooth:.1f}° | (roh): {slope_raw:.1f}°")
    sector = None if math.isnan(aspect_true) else aspect_to_sector(aspect_true)
    print(f"Exposition (echt):     {aspect_true:.1f}° ({sector})")

    caaml = json.loads(args.caaml_file.read_text(encoding="utf-8"))
    regions = json.loads(args.regions_file.read_text(encoding="utf-8"))
    match = match_point_to_bulletin(
        lon=args.lon,
        lat=args.lat,
        elev_m=elev_tile,
        aspect_deg=None if math.isnan(aspect_true) else aspect_true,
        caaml=caaml,
        micro_regions_geojson=regions,
    )
    print("\n=== Gefilterter Lawinenreport für diesen Hang ===")
    print(json.dumps(match.__dict__, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

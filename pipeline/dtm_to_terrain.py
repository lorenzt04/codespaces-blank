"""Konvertiert amtliche DTM/LiDAR-GeoTIFFs in:
1. zusammengeführtes metrisches Arbeits-DTM (EPSG:25832)
2. geglättete & rohe Hangneigung (Grad) + echte geographische Exposition (Grad)
3. verlustfreie Terrarium-RGB-PNG-Kacheln (XYZ, EPSG:3857)
4. farbkodierte Hangneigungs-PNG-Kacheln (XYZ, EPSG:3857)
"""

from __future__ import annotations

import argparse
import json
import math
from contextlib import ExitStack
from pathlib import Path

import numpy as np
import rasterio
import yaml
from PIL import Image
from pyproj import Transformer
from rasterio.enums import Resampling
from rasterio.merge import merge
from rasterio.transform import from_bounds
from rasterio.vrt import WarpedVRT
from rasterio.warp import reproject, transform_bounds
from scipy.ndimage import distance_transform_edt, gaussian_filter

ORIGIN_SHIFT = 20037508.342789244  # pi * 6378137.0 (EPSG:3857)
ASPECT_SECTORS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]


def aspect_to_sector(aspect_deg: float) -> str:
    """Ordnet einen Azimut (0°=N, 90°=E, 180°=S, 270°=W) einem 8er-Sektor zu."""
    idx = int(((aspect_deg % 360.0) + 22.5) // 45.0) % 8
    return ASPECT_SECTORS[idx]


def nan_gaussian_filter(arr: np.ndarray, sigma_px: float) -> np.ndarray:
    """NaN-sichere normierte Gauß-Glättung (NaN-Bereiche fressen sich nicht ins Gelände)."""
    if sigma_px <= 0.0:
        return arr.astype(np.float32, copy=True)

    arr64 = arr.astype(np.float64, copy=False)
    mask = np.isfinite(arr64).astype(np.float64)
    filled = np.where(mask > 0.0, arr64, 0.0)

    num = gaussian_filter(filled, sigma=sigma_px, mode="nearest")
    den = gaussian_filter(mask, sigma=sigma_px, mode="nearest")

    out = np.full(arr.shape, np.nan, dtype=np.float64)
    valid = (mask > 0.0) & (den > 1e-6)
    out[valid] = num[valid] / den[valid]
    return out.astype(np.float32)


def compute_grid_az_of_true_north(lon: float, lat: float, work_crs: str) -> float:
    """Berechnet den Gitter-Azimut (in Grad) der wahren Nordrichtung.
    Vorzeichenfrei über direkte Projektion -> immun gegen PROJ-Vorzeichenkonventionen.
    Beispiel UTM 32N bei 11.4°E: ca. -1.75° (echt Nord liegt westlich von Gitter-Nord).
    """
    tr = Transformer.from_crs("EPSG:4326", work_crs, always_xy=True)
    x0, y0 = tr.transform(lon, lat)
    x1, y1 = tr.transform(lon, lat + 0.001)
    return math.degrees(math.atan2(x1 - x0, y1 - y0))


def compute_slope_and_aspect(
    dem: np.ndarray,
    dx: float,
    dy: float,
    grid_az_true_north_deg: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Berechnet Hangneigung (0–90°) und echte Exposition (0–360°, Uhrzeigersinn ab Nord)
    nach Horns 3x3-Methode auf einem nord-orientierten metrischen Raster.
    """
    dem64 = dem.astype(np.float64, copy=False)
    p = np.pad(dem64, pad_width=1, mode="edge")

    nw, n, ne = p[:-2, :-2], p[:-2, 1:-1], p[:-2, 2:]
    w, e = p[1:-1, :-2], p[1:-1, 2:]
    sw, s, se = p[2:, :-2], p[2:, 1:-1], p[2:, 2:]

    dz_dx = ((ne + 2.0 * e + se) - (nw + 2.0 * w + sw)) / (8.0 * dx)
    # Positive y-Richtung ist Nord (oben im Array = kleinerer Zeilenindex!)
    dz_dy_north = ((nw + 2.0 * n + ne) - (sw + 2.0 * s + se)) / (8.0 * dy)

    slope_deg = np.degrees(np.arctan(np.hypot(dz_dx, dz_dy_north)))

    # Exposition = Falllinie (bergab) = (-dz_dx, -dz_dy_north)
    d_east = -dz_dx
    d_north = -dz_dy_north
    grid_aspect = (np.degrees(np.arctan2(d_east, d_north)) + 360.0) % 360.0
    true_aspect = (grid_aspect - grid_az_true_north_deg) % 360.0

    invalid = ~np.isfinite(dem64) | ~np.isfinite(slope_deg)
    slope_deg[invalid] = np.nan
    true_aspect[invalid | (slope_deg < 0.1)] = np.nan

    return slope_deg.astype(np.float32), true_aspect.astype(np.float32)


def encode_terrarium(elevation_m: np.ndarray) -> np.ndarray:
    """Kodiert Höhe (Meter) als Terrarium-RGB (uint8, HxWx3).
    Dekodierung: elev = (R * 256 + G + B / 256) - 32768
    Bitshift verhindert Rundungs-Überträge (b == 256).
    """
    elev = np.where(np.isfinite(elevation_m), elevation_m, 0.0).astype(np.float64)
    scaled = np.rint((elev + 32768.0) * 256.0).astype(np.int64)
    scaled = np.clip(scaled, 0, (256**3) - 1)

    r = ((scaled >> 16) & 0xFF).astype(np.uint8)
    g = ((scaled >> 8) & 0xFF).astype(np.uint8)
    b = (scaled & 0xFF).astype(np.uint8)
    return np.stack([r, g, b], axis=-1)


def colorize_slope(slope_deg: np.ndarray, slope_classes: list[dict]) -> np.ndarray:
    """Überführt Hangneigung (Grad) in ein RGBA-Array gemäß Konfigurationsklassen."""
    rgba = np.zeros((*slope_deg.shape, 4), dtype=np.uint8)
    valid = np.isfinite(slope_deg)
    for cls in sorted(slope_classes, key=lambda c: float(c["min_deg"])):
        mask = valid & (slope_deg >= float(cls["min_deg"]))
        rgba[mask] = np.array(cls["rgba"], dtype=np.uint8)
    return rgba


def deg2num(lat_deg: float, lon_deg: float, zoom: int) -> tuple[int, int]:
    """Konvertiert WGS84-Koordinaten in XYZ-Kachelindizes (y=0 im Norden)."""
    lat_clamped = max(min(lat_deg, 85.05112878), -85.05112878)
    lat_rad = math.radians(lat_clamped)
    n = 2**zoom
    x = int((lon_deg + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_bounds_mercator(x: int, y: int, zoom: int) -> tuple[float, float, float, float]:
    """Liefert (west, south, east, north) in EPSG:3857 für XYZ-Kachel (x, y, z)."""
    n = 2**zoom
    span = (2.0 * ORIGIN_SHIFT) / n
    west = -ORIGIN_SHIFT + x * span
    east = west + span
    north = ORIGIN_SHIFT - y * span
    south = north - span
    return west, south, east, north


def fill_partial_nans(arr: np.ndarray) -> np.ndarray:
    """Füllt einzelne Rand-NaNs innerhalb einer Kachel mit dem nächsten gültigen Wert,
    damit in der 3D-Ansicht keine vertikalen Klippen auf 0 m entstehen.
    """
    invalid = ~np.isfinite(arr)
    if np.any(invalid) and not np.all(invalid):
        _, indices = distance_transform_edt(invalid, return_distances=True, return_indices=True)
        return arr[tuple(indices)]
    return arr


def build_working_dem(
    input_paths: list[Path],
    work_crs: str,
    work_res: float,
    src_nodata_override: float | None = None,
) -> tuple[np.ndarray, rasterio.Affine]:
    """Führt beliebig viele Eingabe-GeoTIFFs in ein gemeinsames metrisches Raster zusammen."""
    with ExitStack() as stack:
        vrts = []
        for path in input_paths:
            src = stack.enter_context(rasterio.open(path))
            effective_nodata = src.nodata if src.nodata is not None else src_nodata_override
            if src.nodata is None and src_nodata_override is None:
                print(f"[WARNUNG] {path.name} hat kein nodata-Tag definiert.")
            vrt = stack.enter_context(
                WarpedVRT(
                    src,
                    crs=work_crs,
                    resolution=(work_res, work_res),
                    resampling=Resampling.bilinear,
                    dtype="float32",
                    src_nodata=effective_nodata,
                    nodata=np.nan,
                )
            )
            vrts.append(vrt)

        mosaic, out_transform = merge(
            vrts,
            res=(work_res, work_res),
            nodata=np.nan,
            target_aligned_pixels=True,
        )
        return mosaic[0].astype(np.float32), out_transform


def save_geotiff(path: Path, data: np.ndarray, crs: str, transform: rasterio.Affine) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=data.shape[0],
        width=data.shape[1],
        count=1,
        dtype=np.float32,
        crs=crs,
        transform=transform,
        nodata=np.nan,
        compress="DEFLATE",
        tiled=True,
    ) as dst:
        dst.write(data, 1)


def export_tiles(
    src_tif: Path,
    out_dir: Path,
    min_zoom: int,
    max_zoom: int,
    tile_size: int,
    mode: str,
    slope_classes: list[dict] | None = None,
) -> dict:
    """Erzeugt XYZ-PNG-Kacheln (mode='terrarium' oder 'slope')."""
    out_dir.mkdir(parents=True, exist_ok=True)
    tile_count = 0

    with rasterio.open(src_tif) as src:
        west, south, east, north = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)

        for z in range(min_zoom, max_zoom + 1):
            x_min, y_min = deg2num(north, west, z)
            x_max, y_max = deg2num(south, east, z)

            for x in range(x_min, x_max + 1):
                for y in range(y_min, y_max + 1):
                    tw, ts, te, tn = tile_bounds_mercator(x, y, z)
                    tile_transform = from_bounds(tw, ts, te, tn, tile_size, tile_size)
                    dst_arr = np.full((tile_size, tile_size), np.nan, dtype=np.float32)

                    reproject(
                        source=rasterio.band(src, 1),
                        destination=dst_arr,
                        src_transform=src.transform,
                        src_crs=src.crs,
                        src_nodata=np.nan,
                        dst_transform=tile_transform,
                        dst_crs="EPSG:3857",
                        dst_nodata=np.nan,
                        resampling=Resampling.bilinear,
                    )

                    if not np.any(np.isfinite(dst_arr)):
                        continue

                    tile_path = out_dir / str(z) / str(x) / f"{y}.png"
                    tile_path.parent.mkdir(parents=True, exist_ok=True)

                    if mode == "terrarium":
                        filled = fill_partial_nans(dst_arr)
                        rgb = encode_terrarium(filled)
                        Image.fromarray(rgb, mode="RGB").save(tile_path, format="PNG")
                    elif mode == "slope":
                        assert slope_classes is not None
                        rgba = colorize_slope(dst_arr, slope_classes)
                        Image.fromarray(rgba, mode="RGBA").save(tile_path, format="PNG")
                    else:
                        raise ValueError(f"Unbekannter Kachel-Modus: {mode}")

                    tile_count += 1

    meta = {
        "name": f"skitour-{mode}",
        "mode": mode,
        "format": "png",
        "encoding": "terrarium" if mode == "terrarium" else "rgba",
        "tile_size": tile_size,
        "minzoom": min_zoom,
        "maxzoom": max_zoom,
        "bounds": [round(west, 6), round(south, 6), round(east, 6), round(north, 6)],
        "tile_count": tile_count,
    }
    (out_dir / "metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="LiDAR/DTM -> Hangneigung, Exposition & XYZ-Tiles")
    parser.add_argument("--config", type=Path, default=Path("config/regions.yaml"))
    parser.add_argument("--inputs", type=Path, nargs="+", required=True, help="Eine oder mehrere GeoTIFF-Dateien")
    parser.add_argument("--processed-dir", type=Path, default=Path("data/processed"))
    parser.add_argument("--tiles-dir", type=Path, default=Path("data/tiles"))
    parser.add_argument("--src-nodata", type=float, default=None, help="Fallback-Nodata falls Tag fehlt")
    parser.add_argument("--skip-tiles", action="store_true")
    args = parser.parse_args()

    cfg = yaml.safe_load(args.config.read_text(encoding="utf-8"))
    work_crs: str = cfg["project"]["work_crs"]
    work_res: float = float(cfg["project"]["work_resolution_m"])
    sigma_m: float = float(cfg["project"]["smooth_sigma_m"])

    print(f"[1/4] Führe {len(args.inputs)} DTM(s) in {work_crs} ({work_res} m/px) zusammen...")
    dem_raw, transform = build_working_dem(args.inputs, work_crs, work_res, args.src_nodata)

    # Zentrum für Meridiankonvergenz bestimmen
    h, w = dem_raw.shape
    cx, cy = transform * (w / 2.0, h / 2.0)
    to_wgs = Transformer.from_crs(work_crs, "EPSG:4326", always_xy=True)
    center_lon, center_lat = to_wgs.transform(cx, cy)
    conv_deg = compute_grid_az_of_true_north(center_lon, center_lat, work_crs)
    print(f"      Zentrum: ({center_lon:.4f}, {center_lat:.4f}), Gitter-Nord-Korrektur: {conv_deg:+.2f}°")

    print(f"[2/4] Glätte DTM (sigma={sigma_m} m -> {sigma_m / work_res:.2f} px) und berechne Ableitungen...")
    dx = abs(transform.a)
    dy = abs(transform.e)
    dem_smooth = nan_gaussian_filter(dem_raw, sigma_px=sigma_m / work_res)

    slope_raw, _ = compute_slope_and_aspect(dem_raw, dx, dy, conv_deg)
    slope_smooth, aspect_true = compute_slope_and_aspect(dem_smooth, dx, dy, conv_deg)

    dem_work_path = args.processed_dir / "dem_work.tif"
    slope_raw_path = args.processed_dir / "slope_raw.tif"
    slope_smooth_path = args.processed_dir / "slope_smooth.tif"
    aspect_path = args.processed_dir / "aspect_true.tif"

    save_geotiff(dem_work_path, dem_raw, work_crs, transform)
    save_geotiff(slope_raw_path, slope_raw, work_crs, transform)
    save_geotiff(slope_smooth_path, slope_smooth, work_crs, transform)
    save_geotiff(aspect_path, aspect_true, work_crs, transform)

    valid_slopes = slope_smooth[np.isfinite(slope_smooth)]
    if valid_slopes.size:
        print(
            f"      Hangneigung (geglättet): Median={np.median(valid_slopes):.1f}°, "
            f"P95={np.percentile(valid_slopes, 95):.1f}°, Max={np.max(valid_slopes):.1f}°"
        )

    if not args.skip_tiles:
        tc = cfg["tiling"]
        print(f"[3/4] Erzeuge Terrarium-PNG-Kacheln (z{tc['min_zoom']}–z{tc['max_zoom']})...")
        m_t = export_tiles(
            dem_work_path,
            args.tiles_dir / "terrain",
            int(tc["min_zoom"]),
            int(tc["max_zoom"]),
            int(tc["tile_size"]),
            mode="terrarium",
        )
        print(f"      -> {m_t['tile_count']} Terrain-Kacheln geschrieben.")

        print(f"[4/4] Erzeuge Hangneigungs-PNG-Kacheln (z{tc['min_zoom']}–z{tc['max_zoom']})...")
        m_s = export_tiles(
            slope_smooth_path,
            args.tiles_dir / "slope",
            int(tc["min_zoom"]),
            int(tc["max_zoom"]),
            int(tc["tile_size"]),
            mode="slope",
            slope_classes=cfg["slope_classes"],
        )
        print(f"      -> {m_s['tile_count']} Hangneigungs-Kacheln geschrieben.")

    print("Fertig.")


if __name__ == "__main__":
    main()

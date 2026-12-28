"""Lädt Südtirol-Tourenregionen kachelweise vom WCS, rechnet Hangneigung & PMTiles."""
from __future__ import annotations

import argparse, gc, json, math, shutil, sys, time, urllib.parse, urllib.request
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import rasterio, yaml
from PIL import Image
from pyproj import Transformer
from rasterio.transform import from_bounds
from rasterio.warp import Resampling, reproject, transform_bounds
from scipy.ndimage import distance_transform_edt, gaussian_filter

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pack_pmtiles import pack_xyz_dir_to_pmtiles  # noqa: E402

EARTH_HALF = 20037508.342789244
WCS_MIN_E, WCS_MAX_E = 605000.0, 768200.0
WCS_MIN_N, WCS_MAX_N = 5120000.0, 5220800.0
UA = {"User-Agent": "skitour-euregio/0.5"}


def deg2num(lat_deg: float, lon_deg: float, zoom: int) -> tuple[int, int]:
    lat_rad = math.radians(max(-85.0511, min(85.0511, lat_deg)))
    n = 2**zoom
    x = int((lon_deg + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_bounds_mercator(x: int, y: int, zoom: int) -> tuple[float, float, float, float]:
    span = (2.0 * EARTH_HALF) / (2**zoom)
    tw, tn = -EARTH_HALF + x * span, EARTH_HALF - y * span
    return tw, tn - span, tw + span, tn


def nan_gaussian_filter(arr: np.ndarray, sigma_px: float) -> np.ndarray:
    if sigma_px <= 0.0:
        return arr.copy()
    mask = np.isfinite(arr).astype(np.float32)
    filled = np.where(np.isfinite(arr), arr, 0.0).astype(np.float32)
    num = gaussian_filter(filled, sigma=sigma_px, mode="nearest")
    den = gaussian_filter(mask, sigma=sigma_px, mode="nearest")
    out = np.full(arr.shape, np.nan, dtype=np.float32)
    ok = (mask > 0.5) & (den > 1e-4)
    out[ok] = num[ok] / den[ok]
    return out


def fill_partial_nans(arr: np.ndarray) -> np.ndarray:
    inv = ~np.isfinite(arr)
    if not np.any(inv):
        return arr
    if np.all(inv):
        return np.zeros_like(arr)
    return arr[tuple(distance_transform_edt(inv, return_distances=False, return_indices=True))]


def encode_terrarium_quant(elev: np.ndarray, quant_m: float) -> np.ndarray:
    e = np.round(elev / quant_m) * quant_m if quant_m > 0 else elev
    raw = np.round(np.clip(e + 32768.0, 0.0, 65535.99609375) * 256.0).astype(np.int32)
    return np.stack([(raw >> 16) & 255, (raw >> 8) & 255, raw & 255], axis=-1).astype(np.uint8)


def requantize_terrain_tiles(tile_dir: Path, quant_m: float) -> None:
    step = int(round(quant_m * 256.0))
    for p in tile_dir.rglob("*.png"):
        a = np.array(Image.open(p).convert("RGB"), dtype=np.int32)
        raw = (a[:, :, 0] << 16) + (a[:, :, 1] << 8) + a[:, :, 2]
        q = np.clip(((raw + step // 2) // step) * step, 0, (1 << 24) - 1)
        rgb = np.stack([(q >> 16) & 255, (q >> 8) & 255, q & 255], axis=-1).astype(np.uint8)
        Image.fromarray(rgb, mode="RGB").save(p, format="PNG", compress_level=9)


def colorize_slope(slope_deg: np.ndarray, slope_classes: list[dict]) -> np.ndarray:
    rgba = np.zeros((*slope_deg.shape, 4), dtype=np.uint8)
    valid = np.isfinite(slope_deg)
    for cls in sorted(slope_classes, key=lambda c: float(c["min_deg"])):
        rgba[valid & (slope_deg >= float(cls["min_deg"]))] = np.array(cls["rgba"], dtype=np.uint8)
    return rgba


def save_geotiff(path: Path, data: np.ndarray, crs: str, transform: rasterio.Affine) -> None:
    with rasterio.open(
        path, "w", driver="GTiff", height=data.shape[0], width=data.shape[1], count=1,
        dtype="float32", crs=crs, transform=transform, nodata=np.nan,
        tiled=True, blockxsize=256, blockysize=256, compress="DEFLATE",
    ) as dst:
        dst.write(data.astype(np.float32), 1)


def download_chunk(base: str, cov: str, e0: float, e1: float, n0: float, n1: float, dest: Path) -> None:
    params = [
        ("service", "WCS"), ("version", "2.0.1"), ("request", "GetCoverage"),
        ("coverageId", cov), ("format", "image/tiff"),
        ("subset", f"E({e0:.1f},{e1:.1f})"), ("subset", f"N({n0:.1f},{n1:.1f})"),
    ]
    url = f"{base}?" + urllib.parse.urlencode(params, safe="(),.")
    last_err: Exception | None = None
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as resp:
                data = resp.read()
            if data[:2] not in (b"II", b"MM"):
                raise RuntimeError(f"Kein GeoTIFF: {data[:250].decode('utf-8', errors='replace')}")
            dest.write_bytes(data)
            return
        except Exception as exc:
            last_err = exc
            if attempt < 3:
                time.sleep(2.5 * attempt)
    raise RuntimeError(f"WCS-Fehler E({e0},{e1}) N({n0},{n1}): {last_err}")


def fetch_region_dem(cfg: dict, bbox_wgs84: list[float], tmp_dir: Path) -> tuple[np.ndarray, rasterio.Affine]:
    work_crs = cfg["work_crs"]
    res_m, chunk_m, overlap_m = float(cfg["work_resolution_m"]), float(cfg["wcs_chunk_m"]), float(cfg["wcs_overlap_m"])
    to_utm = Transformer.from_crs("EPSG:4326", work_crs, always_xy=True)
    w, s, e, n = bbox_wgs84
    xs, ys = zip(*(to_utm.transform(lon, lat) for lon, lat in [(w, s), (w, n), (e, s), (e, n)]))
    min_e, max_e = max(WCS_MIN_E, math.floor(min(xs) / 100.0) * 100.0), min(WCS_MAX_E, math.ceil(max(xs) / 100.0) * 100.0)
    min_n, max_n = max(WCS_MIN_N, math.floor(min(ys) / 100.0) * 100.0), min(WCS_MAX_N, math.ceil(max(ys) / 100.0) * 100.0)
    if max_e - min_e < 100.0 or max_n - min_n < 100.0:
        raise RuntimeError("BBox liegt außerhalb des Südtirol-WCS.")

    width, height = int(round((max_e - min_e) / res_m)), int(round((max_n - min_n) / res_m))
    dem = np.full((height, width), np.nan, dtype=np.float32)
    cols, rows = math.ceil((max_e - min_e) / chunk_m), math.ceil((max_n - min_n) / chunk_m)
    total, done, chunk_tif = rows * cols, 0, tmp_dir / "chunk.tif"

    for r in range(rows):
        for c in range(cols):
            e0 = max(min_e, min_e + c * chunk_m - (overlap_m if c > 0 else 0.0))
            e1 = min(max_e, min_e + (c + 1) * chunk_m + (overlap_m if c < cols - 1 else 0.0))
            n0 = max(min_n, min_n + r * chunk_m - (overlap_m if r > 0 else 0.0))
            n1 = min(max_n, min_n + (r + 1) * chunk_m + (overlap_m if r < rows - 1 else 0.0))
            done += 1
            if done == 1 or done % 6 == 0 or done == total:
                print(f"    Chunk {done:02d}/{total} (E {e0:.0f}-{e1:.0f}, N {n0:.0f}-{n1:.0f})", flush=True)
            download_chunk(cfg["wcs_base_url"], cfg["wcs_coverage_id"], e0, e1, n0, n1, chunk_tif)
            c0, c1 = max(0, int(math.floor((e0 - min_e) / res_m))), min(width, int(math.ceil((e1 - min_e) / res_m)))
            r0, r1 = max(0, int(math.floor((max_n - n1) / res_m))), min(height, int(math.ceil((max_n - n0) / res_m)))
            if r1 > r0 and c1 > c0:
                sub_tf = from_bounds(min_e + c0 * res_m, max_n - r1 * res_m, min_e + c1 * res_m, max_n - r0 * res_m, c1 - c0, r1 - r0)
                with rasterio.open(chunk_tif) as src:
                    nd = src.nodata if src.nodata is not None else -9999.0
                    arr = src.read(1).astype(np.float32)
                    arr[(arr == nd) | (arr <= -9000.0) | ~np.isfinite(arr)] = np.nan
                    if np.any(np.isfinite(arr)):
                        dst = np.full((r1 - r0, c1 - c0), np.nan, dtype=np.float32)
                        reproject(arr, dst, src_transform=src.transform, src_crs=src.crs or work_crs,
                                  src_nodata=np.nan, dst_transform=sub_tf, dst_crs=work_crs,
                                  dst_nodata=np.nan, resampling=Resampling.bilinear)
                        target, ok = dem[r0:r1, c0:c1], np.isfinite(dst)
                        target[ok] = dst[ok]
            chunk_tif.unlink(missing_ok=True)

    row_ok, col_ok = np.any(np.isfinite(dem), axis=1), np.any(np.isfinite(dem), axis=0)
    if not np.any(row_ok) or not np.any(col_ok):
        raise RuntimeError("Keine gültigen Höhendaten im Ausschnitt.")
    rr, cc = np.where(row_ok)[0], np.where(col_ok)[0]
    r0, r1, c0, c1 = int(rr[0]), int(rr[-1]) + 1, int(cc[0]), int(cc[-1]) + 1
    dem = np.ascontiguousarray(dem[r0:r1, c0:c1])
    tf = from_bounds(min_e + c0 * res_m, max_n - r1 * res_m, min_e + c1 * res_m, max_n - r0 * res_m, dem.shape[1], dem.shape[0])
    return dem, tf


def export_tiles(
    tif_path: Path, out_dir: Path, name: str, min_z: int, max_z: int,
    tile_size: int, mode: str, quant_m: float = 0.5, slope_classes: list[dict] | None = None,
) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    count = 0
    with rasterio.open(tif_path) as src:
        west, south, east, north = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
        for z in range(min_z, max_z + 1):
            x0, y0 = deg2num(north, west, z)
            x1, y1 = deg2num(south, east, z)
            for x in range(min(x0, x1), max(x0, x1) + 1):
                for y in range(min(y0, y1), max(y0, y1) + 1):
                    tw, ts, te, tn = tile_bounds_mercator(x, y, z)
                    dst = np.full((tile_size, tile_size), np.nan, dtype=np.float32)
                    reproject(rasterio.band(src, 1), dst, src_nodata=np.nan,
                              dst_transform=from_bounds(tw, ts, te, tn, tile_size, tile_size),
                              dst_crs="EPSG:3857", dst_nodata=np.nan, resampling=Resampling.bilinear)
                    if not np.any(np.isfinite(dst)):
                        continue
                    tp = out_dir / str(z) / str(x) / f"{y}.png"
                    tp.parent.mkdir(parents=True, exist_ok=True)
                    if mode == "terrarium":
                        Image.fromarray(encode_terrarium_quant(fill_partial_nans(dst), quant_m), mode="RGB").save(tp, format="PNG", compress_level=9)
                    else:
                        assert slope_classes is not None
                        Image.fromarray(colorize_slope(dst, slope_classes), mode="RGBA").save(tp, format="PNG", compress_level=9)
                    count += 1
    meta = {
        "name": name, "mode": mode, "format": "png",
        "encoding": "terrarium" if mode == "terrarium" else "rgba",
        "tile_size": tile_size, "minzoom": min_z, "maxzoom": max_z,
        "bounds": [round(west, 6), round(south, 6), round(east, 6), round(north, 6)],
        "tile_count": count,
    }
    (out_dir / "metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta


def build_region(cfg: dict, reg: dict, out_root: Path, force: bool, start_quant: float) -> dict:
    slug = reg["slug"]
    reg_out, tmp_dir = out_root / slug, out_root / "_tmp" / slug
    t_pm, s_pm, meta_file = reg_out / "terrain.pmtiles", reg_out / "slope.pmtiles", reg_out / "region_meta.json"
    if not force and t_pm.exists() and s_pm.exists() and meta_file.exists():
        print(f"[SKIP] {slug} existiert bereits.")
        return json.loads(meta_file.read_text(encoding="utf-8"))

    t0 = time.time()
    print(f"\n=== REGION: {slug} ({reg['name']}) ===", flush=True)
    shutil.rmtree(tmp_dir, ignore_errors=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    reg_out.mkdir(parents=True, exist_ok=True)
    try:
        dem_raw, tf = fetch_region_dem(cfg, reg["bbox_wgs84"], tmp_dir)
        e_min, e_max = int(round(float(np.nanmin(dem_raw)))), int(round(float(np.nanmax(dem_raw))))
        print(f"    Raster: {dem_raw.shape[1]}x{dem_raw.shape[0]} px | {e_min}-{e_max} m", flush=True)
        dem_tif, slope_tif = tmp_dir / "dem_work.tif", tmp_dir / "slope_smooth.tif"
        save_geotiff(dem_tif, dem_raw, cfg["work_crs"], tf)

        dem_smooth = nan_gaussian_filter(dem_raw, float(cfg["smooth_sigma_m"]) / float(cfg["work_resolution_m"]))
        del dem_raw; gc.collect()
        gy, gx = np.gradient(dem_smooth, abs(tf.e), abs(tf.a))
        slope = np.degrees(np.arctan(np.hypot(gx, gy))).astype(np.float32)
        slope[~np.isfinite(dem_smooth) | ~np.isfinite(slope)] = np.nan
        del dem_smooth, gx, gy; gc.collect()
        save_geotiff(slope_tif, slope, cfg["work_crs"], tf)
        del slope; gc.collect()

        t_dir, s_dir, used_quant = tmp_dir / "tiles_terrain", tmp_dir / "tiles_slope", start_quant
        mt = export_tiles(dem_tif, t_dir, f"{slug}-terrain", int(cfg["min_zoom"]), int(cfg["max_zoom"]),
                          int(cfg["tile_size"]), "terrarium", quant_m=used_quant)
        dem_tif.unlink(missing_ok=True)
        pack_xyz_dir_to_pmtiles(t_dir, t_pm)

        max_bytes = float(cfg["max_pmtiles_mb"]) * 1024 * 1024
        for next_q in (0.5, 1.0, 2.0):
            if t_pm.stat().st_size <= max_bytes:
                break
            if next_q <= used_quant:
                continue
            print(f"    terrain.pmtiles > {cfg['max_pmtiles_mb']} MiB -> runde auf {next_q} m...", flush=True)
            requantize_terrain_tiles(t_dir, next_q)
            t_pm.unlink(missing_ok=True)
            pack_xyz_dir_to_pmtiles(t_dir, t_pm)
            used_quant = next_q
        shutil.rmtree(t_dir, ignore_errors=True)

        export_tiles(slope_tif, s_dir, f"{slug}-slope", int(cfg["min_zoom"]), int(cfg["max_zoom"]),
                     int(cfg["tile_size"]), "slope", slope_classes=cfg["slope_classes"])
        slope_tif.unlink(missing_ok=True)
        pack_xyz_dir_to_pmtiles(s_dir, s_pm)
        shutil.rmtree(s_dir, ignore_errors=True)

        t_mb, s_mb = round(t_pm.stat().st_size / 1048576, 2), round(s_pm.stat().st_size / 1048576, 2)
        if max(t_mb, s_mb) > float(cfg["max_pmtiles_mb"]):
            print(f"    [WARNUNG] {slug}: terrain={t_mb} MiB, slope={s_mb} MiB (Limit {cfg['max_pmtiles_mb']} MiB)")
        entry = {
            "slug": slug, "name": reg["name"], "subtitle": reg.get("subtitle", ""),
            "bbox_wgs84": mt["bounds"],
            "terrain_url": f"./data/regions/{slug}/terrain.pmtiles",
            "slope_url": f"./data/regions/{slug}/slope.pmtiles",
            "terrain_mb": t_mb, "slope_mb": s_mb, "tiles": mt["tile_count"],
            "quant_m": used_quant, "min_zoom": int(cfg["min_zoom"]), "max_zoom": int(cfg["max_zoom"]),
            "elev_min_m": e_min, "elev_max_m": e_max,
        }
        meta_file.write_text(json.dumps(entry, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"    OK in {time.time() - t0:.0f}s | terrain={t_mb} MiB (q={used_quant}m) | slope={s_mb} MiB | {mt['tile_count']} Kacheln")
        return entry
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def write_manifest(cfg: dict, out_root: Path) -> None:
    entries = [
        json.loads((out_root / r["slug"] / "region_meta.json").read_text(encoding="utf-8"))
        for r in cfg["regions"] if (out_root / r["slug"] / "region_meta.json").exists()
    ]
    manifest = {
        "attribution": "DGM 2,5 m Südtirol · Autonome Provinz Bozen – Amt für Landesplanung und Kartografie (CC0 1.0)",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "default_region": "eisack-koenigsanger",
        "regions": entries,
    }
    (out_root / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n=== MANIFEST ({len(entries)}/{len(cfg['regions'])}): terrain={sum(e['terrain_mb'] for e in entries):.1f} MiB, slope={sum(e['slope_mb'] for e in entries):.1f} MiB ===")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", type=Path, default=Path("config/suedtirol_regions.yaml"))
    ap.add_argument("--out-dir", type=Path, default=Path("data/processed/suedtirol_out"))
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--quant", type=float, default=0.5, choices=[0.25, 0.5, 1.0, 2.0])
    args = ap.parse_args()
    cfg = yaml.safe_load(args.config.read_text(encoding="utf-8"))
    selected = [r for r in cfg["regions"] if not args.only or r["slug"] in args.only]
    if not selected:
        raise SystemExit("Keine passende Region gefunden.")
    args.out_dir.mkdir(parents=True, exist_ok=True)
    for reg in selected:
        build_region(cfg, reg, args.out_dir, args.force, args.quant)
        write_manifest(cfg, args.out_dir)


if __name__ == "__main__":
    main()

"""Baut overview_terrain.pmtiles & overview_slope.pmtiles (z8-z12) streifenfrei
und exakt auf die Südtiroler Landesgrenze (IT-32-BZ-*) maskiert neu."""
from __future__ import annotations

import io, json, math, shutil, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from pmtiles.reader import Reader
from scipy.ndimage import binary_closing, binary_dilation, distance_transform_edt

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pack_pmtiles import pack_xyz_dir_to_pmtiles  # noqa: E402

REG_ROOT = Path("web/public/data/regions")
MICRO_REGIONS = Path("web/public/data/micro_regions.geojson")
OUT_COPY = Path("data/processed/suedtirol_out")
TMP = Path("data/processed/_tmp_clean_overview")
MAX_BYTES = int(23.0 * 1024 * 1024)
BASE_Z = 12
FLAT_M = 1500.0  # Konstante Höhe außerhalb Südtirols (exakter Terrarium-Wert)


def deg2num(lat_deg: float, lon_deg: float, z: int) -> tuple[int, int]:
    r = math.radians(max(-85.05112878, min(85.05112878, lat_deg)))
    n = 2**z
    return (
        max(0, min(n - 1, int((lon_deg + 180.0) / 360.0 * n))),
        max(0, min(n - 1, int((1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * n))),
    )


def tile_bounds_wgs84(x: int, y: int, z: int) -> tuple[float, float, float, float]:
    n = 2**z
    w = x / n * 360.0 - 180.0
    e = (x + 1) / n * 360.0 - 180.0
    north = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n))))
    south = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + 1) / n))))
    return w, south, e, north


def tile_px_to_lonlat(px: float, py: float, tx: int, ty: int, z: int) -> tuple[float, float]:
    n = 2**z
    lon = (tx + px / 256.0) / n * 360.0 - 180.0
    merc_y = math.pi * (1.0 - 2.0 * (ty + py / 256.0) / n)
    lat = math.degrees(math.atan(math.sinh(merc_y)))
    return lon, lat


def lonlat_to_tile_px(lon: float, lat: float, tx: int, ty: int, z: int, pad: int) -> tuple[float, float]:
    n = 2**z
    fx = (lon + 180.0) / 360.0 * n
    r = math.radians(max(-85.05112878, min(85.05112878, lat)))
    fy = (1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * n
    return (fx - tx) * 256.0 + pad, (fy - ty) * 256.0 + pad


def load_bz_polygons() -> list[tuple[tuple[float, float, float, float], list[list[list[float]]]]]:
    mr = json.loads(MICRO_REGIONS.read_text(encoding="utf-8"))
    polys = []
    for ft in mr.get("features", []):
        rid = str((ft.get("properties") or {}).get("id", ""))
        if not rid.startswith("IT-32-BZ"):
            continue
        g = ft.get("geometry") or {}
        if g.get("type") == "Polygon":
            raw_polys = [g["coordinates"]]
        elif g.get("type") == "MultiPolygon":
            raw_polys = g["coordinates"]
        else:
            continue
        for rings in raw_polys:
            if not rings or not rings[0]:
                continue
            lons = [pt[0] for pt in rings[0]]
            lats = [pt[1] for pt in rings[0]]
            polys.append(((min(lons), min(lats), max(lons), max(lats)), rings))
    assert len(polys) > 0, f"Keine IT-32-BZ Polygone in {MICRO_REGIONS} gefunden!"
    return polys


def build_bz_mask(
    tx: int,
    ty: int,
    z: int,
    bz_polys: list[tuple[tuple[float, float, float, float], list[list[list[float]]]]],
    closing_iters: int = 2,
    dilate_iters: int = 1,
) -> np.ndarray:
    pad = 8
    size = 256 + 2 * pad
    w, n = tile_px_to_lonlat(-pad, -pad, tx, ty, z)
    e, s = tile_px_to_lonlat(256 + pad, 256 + pad, tx, ty, z)
    mask = np.zeros((size, size), dtype=bool)
    for (pw, ps, pe, pn), rings in bz_polys:
        if pe < w or pw > e or pn < s or ps > n:
            continue
        img = Image.new("L", (size, size), 0)
        draw = ImageDraw.Draw(img)
        outer = [lonlat_to_tile_px(pt[0], pt[1], tx, ty, z, pad) for pt in rings[0]]
        if len(outer) >= 3:
            draw.polygon(outer, fill=255)
        for hole in rings[1:]:
            hpts = [lonlat_to_tile_px(pt[0], pt[1], tx, ty, z, pad) for pt in hole]
            if len(hpts) >= 3:
                draw.polygon(hpts, fill=0)
        mask |= np.asarray(img, dtype=np.uint8) > 0
    if np.any(mask):
        if closing_iters > 0:
            mask = binary_closing(mask, iterations=closing_iters)
        if dilate_iters > 0:
            mask = binary_dilation(mask, iterations=dilate_iters)
    return mask[pad : pad + 256, pad : pad + 256]


def edge_smear_mask(rgb: np.ndarray, min_run: int = 6) -> np.ndarray:
    val = (
        (rgb[:, :, 0].astype(np.int32) << 16)
        | (rgb[:, :, 1].astype(np.int32) << 8)
        | rgb[:, :, 2].astype(np.int32)
    )
    top_eq = np.logical_and.accumulate(val == val[0:1, :], axis=0)
    bot_eq = np.logical_and.accumulate(val[::-1, :] == val[-1:, :], axis=0)[::-1, :]
    left_eq = np.logical_and.accumulate(val == val[:, 0:1], axis=1)
    right_eq = np.logical_and.accumulate(val[:, ::-1] == val[:, -1:], axis=1)[:, ::-1]
    mask = np.zeros(val.shape, dtype=bool)
    mask |= top_eq & (np.sum(top_eq, axis=0, keepdims=True) >= min_run)
    mask |= bot_eq & (np.sum(bot_eq, axis=0, keepdims=True) >= min_run)
    mask |= left_eq & (np.sum(left_eq, axis=1, keepdims=True) >= min_run)
    mask |= right_eq & (np.sum(right_eq, axis=1, keepdims=True) >= min_run)
    return mask


def decode_terrarium(rgb: np.ndarray) -> np.ndarray:
    f = rgb.astype(np.float32)
    return (f[..., 0] * 256.0 + f[..., 1] + f[..., 2] / 256.0) - 32768.0


def enc_terrarium(elev: np.ndarray, quant_m: float = 0.5) -> np.ndarray:
    e = np.round(elev / quant_m) * quant_m
    q = np.round(np.clip(e + 32768.0, 0.0, 65535.99609375) * 256.0).astype(np.int32)
    return np.stack([(q >> 16) & 255, (q >> 8) & 255, q & 255], axis=-1).astype(np.uint8)


def fill_nans(arr: np.ndarray) -> np.ndarray:
    inv = ~np.isfinite(arr)
    if not np.any(inv):
        return arr
    if np.all(inv):
        return np.full_like(arr, FLAT_M)
    return arr[tuple(distance_transform_edt(inv, return_distances=False, return_indices=True))]


def interior_streak_pct(rgb: np.ndarray, mask: np.ndarray) -> float | None:
    mr = mask[1:] & mask[:-1]
    mc = mask[:, 1:] & mask[:, :-1]
    if np.sum(mr) + np.sum(mc) < 100:
        return None
    sr = float(np.sum(np.all(rgb[1:] == rgb[:-1], axis=2) & mr)) / max(int(np.sum(mr)), 1)
    sc = float(np.sum(np.all(rgb[:, 1:] == rgb[:, :-1], axis=2) & mc)) / max(int(np.sum(mc)), 1)
    return max(sr, sc) * 100.0


def requantize_dir(tile_dir: Path, quant_m: float) -> None:
    step = int(round(quant_m * 256.0))
    for p in tile_dir.rglob("*.png"):
        a = np.array(Image.open(p).convert("RGB"), dtype=np.int32)
        raw = (a[:, :, 0] << 16) + (a[:, :, 1] << 8) + a[:, :, 2]
        q = np.clip(((raw + step // 2) // step) * step, 0, (1 << 24) - 1)
        rgb = np.stack([(q >> 16) & 255, (q >> 8) & 255, q & 255], axis=-1).astype(np.uint8)
        Image.fromarray(rgb).save(p, format="PNG", compress_level=9)


def main() -> None:
    manifest = json.loads((REG_ROOT / "manifest.json").read_text(encoding="utf-8"))
    regs = manifest["regions"]
    bz_polys = load_bz_polygons()
    print(f"Grenzmaske geladen: {len(bz_polys)} IT-32-BZ Polygone.")

    bounds = [
        min(r["bbox_wgs84"][0] for r in regs),
        min(r["bbox_wgs84"][1] for r in regs),
        max(r["bbox_wgs84"][2] for r in regs),
        max(r["bbox_wgs84"][3] for r in regs),
    ]

    readers_t, readers_s, files = [], [], []
    tile_candidates: dict[tuple[int, int], list[int]] = {}
    try:
        for idx, r in enumerate(regs):
            ft = open(REG_ROOT / r["slug"] / "terrain.pmtiles", "rb")
            fs = open(REG_ROOT / r["slug"] / "slope.pmtiles", "rb")
            files.extend([ft, fs])
            readers_t.append(Reader(lambda o, l, f=ft: (f.seek(o), f.read(l))[1]))
            readers_s.append(Reader(lambda o, l, f=fs: (f.seek(o), f.read(l))[1]))
            w, s, e, n = r["bbox_wgs84"]
            x0, y0 = deg2num(n, w, BASE_Z)
            x1, y1 = deg2num(s, e, BASE_Z)
            for x in range(min(x0, x1), max(x0, x1) + 1):
                for y in range(min(y0, y1), max(y0, y1) + 1):
                    tile_candidates.setdefault((x, y), []).append(idx)

        shutil.rmtree(TMP, ignore_errors=True)
        t_dir, s_dir = TMP / "terrain", TMP / "slope"
        t_dir.mkdir(parents=True, exist_ok=True)
        s_dir.mkdir(parents=True, exist_ok=True)

        lvl_elev: dict[tuple[int, int], np.ndarray] = {}
        lvl_valid: dict[tuple[int, int], np.ndarray] = {}
        lvl_slope: dict[tuple[int, int], np.ndarray] = {}
        flat_count = 0

        print(f"Kombiniere & maskiere {len(tile_candidates)} z{BASE_Z}-Kacheln ...")
        for (x, y), cands in sorted(tile_candidates.items()):
            bz_mask = build_bz_mask(x, y, BASE_Z, bz_polys, closing_iters=2, dilate_iters=1)
            if not np.any(bz_mask):
                elev = np.full((256, 256), FLAT_M, dtype=np.float32)
                valid = np.zeros((256, 256), dtype=bool)
                slope_out = np.zeros((256, 256, 4), dtype=np.uint8)
                flat_count += 1
            else:
                loaded = []
                for idx in cands:
                    raw_t = readers_t[idx].get(BASE_Z, x, y)
                    if not raw_t:
                        continue
                    rgb = np.array(Image.open(io.BytesIO(raw_t)).convert("RGB"), dtype=np.uint8)
                    raw_s = readers_s[idx].get(BASE_Z, x, y)
                    rgba = (
                        np.array(Image.open(io.BytesIO(raw_s)).convert("RGBA"), dtype=np.uint8)
                        if raw_s
                        else np.zeros((256, 256, 4), dtype=np.uint8)
                    )
                    loaded.append((idx, rgb, edge_smear_mask(rgb), rgba))
                if not loaded:
                    continue

                if len(loaded) == 1:
                    _, rgb, smear, rgba = loaded[0]
                    elev = decode_terrarium(rgb)
                    valid = ~smear
                    slope_out = rgba
                else:
                    tw, ts, te, tn = tile_bounds_wgs84(x, y, BASE_Z)
                    lons = tw + (np.arange(256, dtype=np.float32) + 0.5) / 256.0 * (te - tw)
                    lats = tn - (np.arange(256, dtype=np.float32) + 0.5) / 256.0 * (tn - ts)
                    best_p1 = np.full((256, 256), -1e9, dtype=np.float32)
                    best_p2 = np.full((256, 256), -1e9, dtype=np.float32)
                    win_p1 = np.full((256, 256), -1, dtype=np.int16)
                    win_p2 = np.full((256, 256), -1, dtype=np.int16)
                    for k, (idx, _, smear, _) in enumerate(loaded):
                        rw, rs, re, rn = regs[idx]["bbox_wgs84"]
                        mx = np.minimum(lons - rw, re - lons)[None, :]
                        my = np.minimum(lats - rs, rn - lats)[:, None]
                        m = np.minimum(mx, my)
                        ok1 = (~smear) & (m > -0.002) & (m > best_p1)
                        best_p1[ok1] = m[ok1]
                        win_p1[ok1] = k
                        ok2 = m > best_p2
                        best_p2[ok2] = m[ok2]
                        win_p2[ok2] = k

                    valid = win_p1 >= 0
                    winner = np.where(valid, win_p1, win_p2)
                    elev = np.zeros((256, 256), dtype=np.float32)
                    slope_out = np.zeros((256, 256, 4), dtype=np.uint8)
                    for k, (_, rgb, _, rgba) in enumerate(loaded):
                        sel = winner == k
                        if np.any(sel):
                            elev[sel] = decode_terrarium(rgb)[sel]
                            slope_out[sel] = rgba[sel]

                valid_in = valid & bz_mask
                if np.any(valid_in):
                    elev_in = fill_nans(np.where(valid_in, elev, np.nan))
                    elev = np.where(bz_mask, elev_in, FLAT_M).astype(np.float32)
                else:
                    elev = np.where(bz_mask, elev, FLAT_M).astype(np.float32)
                slope_out = slope_out.copy()
                slope_out[~bz_mask] = 0
                valid = valid_in

            lvl_elev[(x, y)] = elev
            lvl_valid[(x, y)] = valid
            lvl_slope[(x, y)] = slope_out
            tp = t_dir / str(BASE_Z) / str(x) / f"{y}.png"
            sp = s_dir / str(BASE_Z) / str(x) / f"{y}.png"
            tp.parent.mkdir(parents=True, exist_ok=True)
            sp.parent.mkdir(parents=True, exist_ok=True)
            Image.fromarray(enc_terrarium(elev, 0.5)).save(tp, format="PNG", compress_level=9)
            Image.fromarray(slope_out).save(sp, format="PNG", compress_level=9)

        cnt_all = len(lvl_elev)
        print(f"  z{BASE_Z}: {cnt_all} Kacheln geschrieben ({flat_count} rein flach außerhalb BZ).")

        for z in (11, 10, 9, 8):
            parents = sorted({(x // 2, y // 2) for (x, y) in lvl_elev})
            next_e, next_v, next_s = {}, {}, {}
            for px, py in parents:
                ec = np.full((512, 512), np.nan, dtype=np.float32)
                vc = np.zeros((512, 512), dtype=bool)
                sc = np.zeros((512, 512, 4), dtype=np.uint8)
                for dx in (0, 1):
                    for dy in (0, 1):
                        key = (2 * px + dx, 2 * py + dy)
                        if key in lvl_elev:
                            ec[dy * 256 : (dy + 1) * 256, dx * 256 : (dx + 1) * 256] = lvl_elev[key]
                            vc[dy * 256 : (dy + 1) * 256, dx * 256 : (dx + 1) * 256] = lvl_valid[key]
                            sc[dy * 256 : (dy + 1) * 256, dx * 256 : (dx + 1) * 256] = lvl_slope[key]

                bz_mask = build_bz_mask(px, py, z, bz_polys, closing_iters=1, dilate_iters=0)
                if np.any(bz_mask):
                    eb = ec.reshape(256, 2, 256, 2).transpose(0, 2, 1, 3).reshape(256, 256, 4)
                    vb = vc.reshape(256, 2, 256, 2).transpose(0, 2, 1, 3).reshape(256, 256, 4)
                    vcnt = np.sum(vb, axis=2)
                    vsum = np.sum(np.where(vb, eb, 0.0), axis=2)
                    raw_e = np.where(vcnt > 0, vsum / np.maximum(vcnt, 1), np.nan).astype(np.float32)
                    e_in = np.where(bz_mask, raw_e, np.nan)
                    if np.any(np.isfinite(e_in)):
                        e_in = fill_nans(e_in)
                        out_e = np.where(bz_mask, e_in, FLAT_M).astype(np.float32)
                    else:
                        out_e = np.full((256, 256), FLAT_M, dtype=np.float32)
                    sb = sc.reshape(256, 2, 256, 2, 4).transpose(0, 2, 1, 3, 4).reshape(256, 256, 4, 4)
                    idx_a = np.argmax(sb[..., 3], axis=2)
                    out_s = sb[np.arange(256)[:, None], np.arange(256)[None, :], idx_a].copy()
                    out_s[~bz_mask] = 0
                    out_v = bz_mask & (vcnt > 0)
                else:
                    out_e = np.full((256, 256), FLAT_M, dtype=np.float32)
                    out_s = np.zeros((256, 256, 4), dtype=np.uint8)
                    out_v = np.zeros((256, 256), dtype=bool)

                next_e[(px, py)], next_v[(px, py)], next_s[(px, py)] = out_e, out_v, out_s
                tp = t_dir / str(z) / str(px) / f"{py}.png"
                sp = s_dir / str(z) / str(px) / f"{py}.png"
                tp.parent.mkdir(parents=True, exist_ok=True)
                sp.parent.mkdir(parents=True, exist_ok=True)
                Image.fromarray(enc_terrarium(out_e, 0.5)).save(tp, format="PNG", compress_level=9)
                Image.fromarray(out_s).save(sp, format="PNG", compress_level=9)
            lvl_elev, lvl_valid, lvl_slope = next_e, next_v, next_s
            cnt_all += len(next_e)
            print(f"  z{z}: {len(next_e)} Kacheln geschrieben.")

        for kind, d in (("terrain", t_dir), ("slope", s_dir)):
            meta = {
                "name": f"suedtirol-overview-{kind}",
                "mode": "terrarium" if kind == "terrain" else "slope",
                "format": "png",
                "encoding": "terrarium" if kind == "terrain" else "rgba",
                "tile_size": 256,
                "minzoom": 8,
                "maxzoom": BASE_Z,
                "bounds": [round(b, 6) for b in bounds],
                "tile_count": cnt_all,
            }
            (d / "metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

        ov_t = REG_ROOT / "overview_terrain.pmtiles"
        ov_s = REG_ROOT / "overview_slope.pmtiles"
        pack_xyz_dir_to_pmtiles(t_dir, ov_t)
        if ov_t.stat().st_size > MAX_BYTES:
            print(f"overview_terrain.pmtiles > 23 MiB ({ov_t.stat().st_size/1048576:.2f} MiB) -> runde auf 1.0 m ...")
            requantize_dir(t_dir, 1.0)
            ov_t.unlink(missing_ok=True)
            pack_xyz_dir_to_pmtiles(t_dir, ov_t)
        assert ov_t.stat().st_size < 25 * 1024 * 1024, "overview_terrain.pmtiles >= 25 MiB!"

        pack_xyz_dir_to_pmtiles(s_dir, ov_s)
        assert ov_s.stat().st_size < 25 * 1024 * 1024, "overview_slope.pmtiles >= 25 MiB!"

        if OUT_COPY.exists():
            shutil.copy2(ov_t, OUT_COPY / "overview_terrain.pmtiles")
            shutil.copy2(ov_s, OUT_COPY / "overview_slope.pmtiles")

        print("=== MASKEN- & STREIFEN-CHECK (innen BZ / außen std) ===")
        check_coords = [
            (8, 136, 90), (9, 271, 180), (10, 543, 361), (10, 543, 362),
            (11, 1086, 723), (11, 1087, 723), (11, 1087, 724),
            (12, 2174, 1446), (12, 2174, 1447), (12, 2175, 1446),
        ]
        with open(ov_t, "rb") as f:
            rd = Reader(lambda o, l: (f.seek(o), f.read(l))[1])
            for z, x, y in check_coords:
                raw = rd.get(z, x, y)
                if not raw:
                    continue
                rgb = np.array(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.uint8)
                elev = decode_terrarium(rgb)
                bm = build_bz_mask(
                    x, y, z, bz_polys,
                    closing_iters=2 if z == BASE_Z else 1,
                    dilate_iters=1 if z == BASE_Z else 0,
                )
                in_pct = interior_streak_pct(rgb, bm)
                in_str = f"{in_pct:.1f}%" if in_pct is not None else "n/a"
                out_std = f"{float(np.std(elev[~bm])):.2f}m" if np.any(~bm) else "kein Außen"
                print(f"  {z}/{x}/{y}: innen_streifen={in_str:6s} | außen_std={out_std}")
        print(f"FERTIG: terrain={ov_t.stat().st_size/1048576:.2f} MiB, slope={ov_s.stat().st_size/1048576:.2f} MiB")
    finally:
        for f in files:
            f.close()
        shutil.rmtree(TMP, ignore_errors=True)


if __name__ == "__main__":
    main()

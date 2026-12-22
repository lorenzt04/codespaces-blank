"""Erzeugt synthetische Testdaten (DTM-GeoTIFF, CAAMLv6-JSON, Mikroregion-GeoJSON)
im Raum Stubai/Südtirol, damit die gesamte Pipeline sofort lokal getestet werden kann.
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.transform import from_origin


def generate_demo_dtm(
    output_path: Path,
    center_lon: float = 11.35,
    center_lat: float = 46.97,
    size_px: int = 1024,
    pixel_size_m: float = 5.0,
    crs: str = "EPSG:25832",
) -> tuple[float, float, float, float]:
    """Erstellt einen synthetischen Gipfel inkl. Nebengrat und kleinem Mikro-Rauschen."""
    transformer_to_utm = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    transformer_to_wgs = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)

    cx, cy = transformer_to_utm.transform(center_lon, center_lat)
    half_extent = (size_px * pixel_size_m) / 2.0
    west_utm = cx - half_extent
    north_utm = cy + half_extent

    xs = np.linspace(-half_extent, half_extent, size_px, dtype=np.float64)
    ys = np.linspace(half_extent, -half_extent, size_px, dtype=np.float64)
    xx, yy = np.meshgrid(xs, ys)

    # Hauptgipfel (~3080 m) mit realistischem Talboden (~1800 m)
    base_elev = 1800.0
    main_peak = 1280.0 * np.exp(-((xx**2) / (2.0 * 680.0**2) + (yy**2) / (2.0 * 620.0**2)))
    # Seitengrat nach Südost für abwechslungsreiche Hänge
    ridge = 520.0 * np.exp(-(((xx - 900.0) ** 2) / (2.0 * 520.0**2) + ((yy + 550.0) ** 2) / (2.0 * 280.0**2)))
    # Kleines Steilcouloir / Felsrippe als Mikro-Rauschen-Test
    rng = np.random.default_rng(42)
    micro_noise = 0.6 * rng.normal(0.0, 1.0, size=(size_px, size_px))

    dem = (base_elev + main_peak + ridge + micro_noise).astype(np.float32)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    transform = from_origin(west_utm, north_utm, pixel_size_m, pixel_size_m)
    with rasterio.open(
        output_path,
        "w",
        driver="GTiff",
        height=size_px,
        width=size_px,
        count=1,
        dtype=np.float32,
        crs=crs,
        transform=transform,
        nodata=np.nan,
        compress="DEFLATE",
        tiled=True,
    ) as dst:
        dst.write(dem, 1)

    east_utm = west_utm + size_px * pixel_size_m
    south_utm = north_utm - size_px * pixel_size_m
    west, south = transformer_to_wgs.transform(west_utm, south_utm)
    east, north = transformer_to_wgs.transform(east_utm, north_utm)
    return west, south, east, north


def generate_demo_avalanche_data(
    out_dir: Path,
    bbox_wgs84: tuple[float, float, float, float],
) -> None:
    """Erzeugt ein valides CAAMLv6-Testbulletin und zwei Mikroregionen."""
    west, south, east, north = bbox_wgs84
    mid_lon = (west + east) / 2.0
    pad = 0.05

    micro_regions = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"id": "DEMO-WEST-01", "name": "Demo-Region West (Stubai-Test)"},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[
                        [west - pad, south - pad],
                        [mid_lon, south - pad],
                        [mid_lon, north + pad],
                        [west - pad, north + pad],
                        [west - pad, south - pad],
                    ]],
                },
            },
            {
                "type": "Feature",
                "properties": {"id": "DEMO-OST-02", "name": "Demo-Region Ost (Südtirol-Test)"},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[
                        [mid_lon, south - pad],
                        [east + pad, south - pad],
                        [east + pad, north + pad],
                        [mid_lon, north + pad],
                        [mid_lon, south - pad],
                    ]],
                },
            },
        ],
    }

    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    caaml = {
        "bulletins": [
            {
                "bulletinID": "DEMO-BULLETIN-001",
                "publicationTime": (now - timedelta(hours=1)).isoformat(),
                "validTime": {
                    "startTime": (now - timedelta(hours=1)).isoformat(),
                    "endTime": (now + timedelta(hours=23)).isoformat(),
                },
                "regions": [
                    {"regionID": "DEMO-WEST-01", "name": "Demo-Region West (Stubai-Test)"},
                    {"regionID": "DEMO-OST-02", "name": "Demo-Region Ost (Südtirol-Test)"},
                ],
                "dangerRatings": [
                    {
                        "mainValue": "moderate",
                        "elevation": {"upperBound": "2200"},
                        "validTimePeriod": "all_day",
                    },
                    {
                        "mainValue": "considerable",
                        "elevation": {"lowerBound": "2200"},
                        "validTimePeriod": "all_day",
                    },
                ],
                "avalancheProblems": [
                    {
                        "problemType": "wind_slab",
                        "aspects": ["NW", "N", "NE", "E"],
                        "elevation": {"lowerBound": "2200"},
                        "validTimePeriod": "all_day",
                    },
                    {
                        "problemType": "wet_snow",
                        "aspects": ["SE", "S", "SW"],
                        "elevation": {"upperBound": "2400"},
                        "validTimePeriod": "later",
                    },
                    {
                        "problemType": "persistent_weak_layers",
                        "aspects": ["N", "NE"],
                        "elevation": {"lowerBound": "treeline"},
                        "validTimePeriod": "all_day",
                    },
                ],
                "avalancheActivity": {
                    "highlights": "Frische Triebschneeansammlungen im kammnahen Steilgelände beachten.",
                    "comment": (
                        "An schattigen Steilhängen oberhalb von etwa 2200 m können schon einzelne "
                        "Wintersportler Schneebrettlawinen auslösen. Nachmittags an steilen Sonnenhängen "
                        "zunehmende Gefahr feuchter Rutsche."
                    ),
                },
                "snowpackStructure": {
                    "comment": "Kantige Aufbauzonen im Bereich schwacher Altschneeschichten vor allem Nord/Nordost."
                },
                "tendency": [
                    {
                        "tendencyType": "steady",
                        "highlights": "Keine wesentliche Änderung der Lawinengefahr.",
                    }
                ],
            }
        ]
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "demo_micro_regions.geojson").write_text(
        json.dumps(micro_regions, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (out_dir / "demo_caaml_v6.json").write_text(
        json.dumps(caaml, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Synthetische Demo-Daten generieren")
    parser.add_argument("--out-raw", type=Path, default=Path("data/raw"))
    parser.add_argument("--out-bulletins", type=Path, default=Path("data/bulletins"))
    args = parser.parse_args()

    dtm_path = args.out_raw / "demo_dtm.tif"
    bbox = generate_demo_dtm(dtm_path)
    generate_demo_avalanche_data(args.out_bulletins, bbox)
    print(f"Demo-DTM erstellt: {dtm_path}")
    print(f"WGS84-Bounds: {bbox}")
    print(f"Demo-Lawinenbericht & Mikroregionen in: {args.out_bulletins}")


if __name__ == "__main__":
    main()

from __future__ import annotations

import math
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from avalanche_sync import aspect_to_sector, match_point_to_bulletin
from dtm_to_terrain import (
    compute_grid_az_of_true_north,
    compute_slope_and_aspect,
    encode_terrarium,
    nan_gaussian_filter,
)
from verify_pipeline import decode_terrarium_rgb


def test_terrarium_roundtrip_and_carry() -> None:
    elevs = np.array([-12.345, 0.0, 1842.671, 2000.9999, 3890.0], dtype=np.float64)
    rgb = encode_terrarium(elevs)
    decoded = decode_terrarium_rgb(rgb)
    # 1/256 m ≈ 0.003906 m max. Quantisierungsfehler
    assert np.max(np.abs(decoded - elevs)) <= (1.0 / 256.0) + 1e-6


@pytest.mark.parametrize(
    "target_aspect_deg, expected_deg",
    [(0.0, 0.0), (90.0, 90.0), (180.0, 180.0), (270.0, 270.0)],
)
def test_analytical_planes_slope_and_aspect(target_aspect_deg: float, expected_deg: float) -> None:
    # Exakte Ebene mit 35° Neigung in pixel_size=2 m
    size = 11
    dx = dy = 2.0
    slope_true_deg = 35.0
    grad = math.tan(math.radians(slope_true_deg))

    # Vektor bergab (d_east, d_north)
    az = math.radians(target_aspect_deg)
    d_east = math.sin(az)
    d_north = math.cos(az)

    # z steigt entgegen der Falllinie
    cols = np.arange(size) * dx
    rows = np.arange(size) * dy  # nach Süden wachsend -> north = -rows
    xx, yy_south = np.meshgrid(cols, rows)
    yy_north = -yy_south
    dem = 2000.0 - grad * (d_east * xx + d_north * yy_north)

    slope, aspect = compute_slope_and_aspect(dem, dx, dy, grid_az_true_north_deg=0.0)
    assert slope[5, 5] == pytest.approx(slope_true_deg, abs=1e-3)
    diff = abs((aspect[5, 5] - expected_deg + 180.0) % 360.0 - 180.0)
    assert diff < 1e-3


def test_aspect_sector_boundaries() -> None:
    assert aspect_to_sector(0.0) == "N"
    assert aspect_to_sector(22.4) == "N"
    assert aspect_to_sector(22.5) == "NE"
    assert aspect_to_sector(67.5) == "E"
    assert aspect_to_sector(180.0) == "S"
    assert aspect_to_sector(337.4) == "NW"
    assert aspect_to_sector(337.5) == "N"
    assert aspect_to_sector(359.9) == "N"


def test_nan_smoothing_does_not_bleed() -> None:
    arr = np.full((9, 9), 2500.0, dtype=np.float32)
    arr[0:2, 0:2] = np.nan
    out = nan_gaussian_filter(arr, sigma_px=1.5)
    assert np.all(np.isnan(out[0:2, 0:2]))
    assert np.allclose(out[np.isfinite(out)], 2500.0)


def test_meridian_convergence_stubai_sign() -> None:
    # Bei 11.4°E (östlich des 9°E-Mittelmeridians in UTM 32N) liegt echt Nord
    # leicht westlich von Gitter-Nord -> grid_az_true_north negativ (~ -1.75°).
    conv = compute_grid_az_of_true_north(11.4, 46.8, "EPSG:25832")
    assert -2.5 < conv < -1.0


def test_caaml_matching_and_warnings() -> None:
    now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
    regions = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"id": "TEST-1", "name": "Testregion"},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[[11.0, 46.5], [12.0, 46.5], [12.0, 47.2], [11.0, 47.2], [11.0, 46.5]]],
                },
            }
        ],
    }
    caaml = {
        "bulletins": [
            {
                "bulletinID": "B1",
                "publicationTime": (now - timedelta(hours=2)).isoformat(),
                "validTime": {"endTime": (now + timedelta(hours=6)).isoformat()},
                "regions": [{"regionID": "TEST-1"}],
                "dangerRatings": [
                    {"mainValue": "moderate", "elevation": {"upperBound": "2200"}},
                    {"mainValue": "considerable", "elevation": {"lowerBound": "2200"}},
                ],
                "avalancheProblems": [
                    {"problemType": "wind_slab", "aspects": ["NE"], "elevation": {"lowerBound": "2200"}},
                    {"problemType": "persistent_weak_layers", "aspects": ["N"], "elevation": {"lowerBound": "treeline"}},
                ],
            }
        ]
    }

    # Treffer 2250 m, NE (Grenzbereich ±100 m zu 2200 m -> Warnung erwartet!)
    m_ne = match_point_to_bulletin(11.3, 46.9, 2250.0, 45.0, caaml, regions, now_utc=now)
    assert m_ne.max_danger_level == 3
    assert any(p["problemType"] == "wind_slab" for p in m_ne.matching_problems)
    assert any("Grenzbereich" in w for w in m_ne.warnings)
    assert not m_ne.is_expired

    # Treffer 1950 m, N -> trifft 'treeline'-Fallback (1900 m) + Warnung
    m_n = match_point_to_bulletin(11.3, 46.9, 1950.0, 0.0, caaml, regions, treeline_fallback_m=1900, now_utc=now)
    assert m_n.max_danger_level == 2
    assert any(p["problemType"] == "persistent_weak_layers" for p in m_n.matching_problems)
    assert any("Waldgrenze" in w for w in m_n.warnings)

    # Abgelaufenes Bulletin simulieren
    m_old = match_point_to_bulletin(11.3, 46.9, 2500.0, 45.0, caaml, regions, now_utc=now + timedelta(days=2))
    assert m_old.is_expired

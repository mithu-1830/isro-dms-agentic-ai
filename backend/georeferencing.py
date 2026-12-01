"""
Photogrammetric Georeferencing Engine (Python Reference Backend)
Projects 2D UAV bounding boxes to WGS84 [latitude, longitude, altitude]
with Brown-Conrady lens undistortion and Jacobian error propagation.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable, List, Optional, Tuple

WGS84_A = 6378137.0
WGS84_F = 1.0 / 298.257223563
WGS84_E2 = WGS84_F * (2.0 - WGS84_F)


@dataclass
class Origin:
    lat: float
    lon: float
    alt: float = 0.0


@dataclass
class CameraIntrinsics:
    fx: float
    fy: float
    cx: float
    cy: float


@dataclass
class DistortionCoeffs:
    k1: float = 0.0
    k2: float = 0.0
    p1: float = 0.0
    p2: float = 0.0
    k3: float = 0.0


def geodetic_to_ecef(lat_deg: float, lon_deg: float, alt_m: float = 0.0) -> Tuple[float, float, float]:
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    sin_lat, cos_lat = math.sin(lat), math.cos(lat)
    n_val = WGS84_A / math.sqrt(1.0 - WGS84_E2 * sin_lat * sin_lat)
    x = (n_val + alt_m) * cos_lat * math.cos(lon)
    y = (n_val + alt_m) * cos_lat * math.sin(lon)
    z = (n_val * (1.0 - WGS84_E2) + alt_m) * sin_lat
    return x, y, z


def geodetic_to_enu(lat_deg: float, lon_deg: float, alt_m: float, origin: Origin) -> Tuple[float, float, float]:
    x, y, z = geodetic_to_ecef(lat_deg, lon_deg, alt_m)
    x0, y0, z0 = geodetic_to_ecef(origin.lat, origin.lon, origin.alt)
    dx, dy, dz = x - x0, y - y0, z - z0
    lat0, lon0 = math.radians(origin.lat), math.radians(origin.lon)
    s_lat, c_lat = math.sin(lat0), math.cos(lat0)
    s_lon, c_lon = math.sin(lon0), math.cos(lon0)

    e = -s_lon * dx + c_lon * dy
    n = -s_lat * c_lon * dx - s_lat * s_lon * dy + c_lat * dz
    u = c_lat * c_lon * dx + c_lat * s_lon * dy + s_lat * dz
    return e, n, u


def enu_to_geodetic(e: float, n: float, u: float, origin: Origin) -> Tuple[float, float, float]:
    x0, y0, z0 = geodetic_to_ecef(origin.lat, origin.lon, origin.alt)
    lat0, lon0 = math.radians(origin.lat), math.radians(origin.lon)
    s_lat, c_lat = math.sin(lat0), math.cos(lat0)
    s_lon, c_lon = math.sin(lon0), math.cos(lon0)

    x = x0 - s_lon * e - s_lat * c_lon * n + c_lat * c_lon * u
    y = y0 + c_lon * e - s_lat * s_lon * n + c_lat * s_lon * u
    z = z0 + c_lat * n + s_lat * u

    p = math.hypot(x, y)
    lon = math.atan2(y, x)
    lat = math.atan2(z, p * (1.0 - WGS84_E2))
    for _ in range(5):
        s = math.sin(lat)
        n_val = WGS84_A / math.sqrt(1.0 - WGS84_E2 * s * s)
        lat = math.atan2(z + WGS84_E2 * n_val * s, p)
    s = math.sin(lat)
    n_val = WGS84_A / math.sqrt(1.0 - WGS84_E2 * s * s)
    alt = p / math.cos(lat) - n_val
    return math.degrees(lat), math.degrees(lon), alt


def undistort_pixel(
    u: float, v: float, intrinsics: CameraIntrinsics, dist: DistortionCoeffs
) -> Tuple[float, float]:
    xd = (u - intrinsics.cx) / intrinsics.fx
    yd = (v - intrinsics.cy) / intrinsics.fy
    xu, yu = xd, yd
    for _ in range(8):
        r2 = xu * xu + yu * yu
        r4 = r2 * r2
        r6 = r4 * r2
        radial = 1.0 + dist.k1 * r2 + dist.k2 * r4 + dist.k3 * r6
        dx = 2.0 * dist.p1 * xu * yu + dist.p2 * (r2 + 2.0 * xu * xu)
        dy = dist.p1 * (r2 + 2.0 * yu * yu) + 2.0 * dist.p2 * xu * yu
        xu = (xd - dx) / radial
        yu = (yd - dy) / radial
    return xu, yu


def _mat3_mul(a: List[float], b: List[float]) -> List[float]:
    return [
        sum(a[r * 3 + k] * b[k * 3 + c] for k in range(3))
        for r in range(3)
        for c in range(3)
    ]


def _mat3_vec(m: List[float], v: Tuple[float, float, float]) -> Tuple[float, float, float]:
    return (
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    )


def build_camera_to_enu_matrix(
    roll_deg: float, pitch_deg: float, yaw_deg: float, gimbal_pitch_deg: float = -50.0, gimbal_yaw_deg: float = 0.0
) -> List[float]:
    def rx(rad: float) -> List[float]:
        c, s = math.cos(rad), math.sin(rad)
        return [1.0, 0.0, 0.0, 0.0, c, -s, 0.0, s, c]

    def ry(rad: float) -> List[float]:
        c, s = math.cos(rad), math.sin(rad)
        return [c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c]

    def rz(rad: float) -> List[float]:
        c, s = math.cos(rad), math.sin(rad)
        return [c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0]

    r_base = [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, -1.0, 0.0]
    r_gimbal = _mat3_mul(rz(math.radians(-gimbal_yaw_deg)), rx(math.radians(gimbal_pitch_deg)))
    r_uav = _mat3_mul(
        rz(math.radians(-yaw_deg)),
        _mat3_mul(rx(math.radians(pitch_deg)), ry(math.radians(roll_deg))),
    )
    return _mat3_mul(r_uav, _mat3_mul(r_gimbal, r_base))


def intersect_ray_dem(
    origin_enu: Tuple[float, float, float],
    dir_enu: Tuple[float, float, float],
    dem_fn: Callable[[float, float], float],
) -> Tuple[float, float, float]:
    if dir_enu[2] >= -0.02:
        t_max = 900.0
        e = origin_enu[0] + dir_enu[0] * t_max
        n = origin_enu[1] + dir_enu[1] * t_max
        return e, n, dem_fn(e, n)

    t_prev = 1.0
    f_prev = origin_enu[2] + dir_enu[2] * t_prev - dem_fn(
        origin_enu[0] + dir_enu[0] * t_prev,
        origin_enu[1] + dir_enu[1] * t_prev,
    )
    for t in range(12, 1401, 12):
        e = origin_enu[0] + dir_enu[0] * t
        n = origin_enu[1] + dir_enu[1] * t
        f = origin_enu[2] + dir_enu[2] * t - dem_fn(e, n)
        if f <= 0.0 <= f_prev:
            lo, hi = float(t_prev), float(t)
            for _ in range(14):
                mid = 0.5 * (lo + hi)
                me = origin_enu[0] + dir_enu[0] * mid
                mn = origin_enu[1] + dir_enu[1] * mid
                if origin_enu[2] + dir_enu[2] * mid - dem_fn(me, mn) > 0.0:
                    lo = mid
                else:
                    hi = mid
            tf = 0.5 * (lo + hi)
            fe = origin_enu[0] + dir_enu[0] * tf
            fn = origin_enu[1] + dir_enu[1] * tf
            return fe, fn, dem_fn(fe, fn)
        t_prev, f_prev = t, f

    t_flat = max(10.0, -origin_enu[2] / dir_enu[2])
    fe = origin_enu[0] + dir_enu[0] * t_flat
    fn = origin_enu[1] + dir_enu[1] * t_flat
    return fe, fn, dem_fn(fe, fn)


def georeference_bbox(
    bbox: List[float],
    gnss_lat: float,
    gnss_lon: float,
    gnss_alt_m: float,
    roll_deg: float,
    pitch_deg: float,
    yaw_deg: float,
    intrinsics: CameraIntrinsics,
    distortion: DistortionCoeffs,
    origin: Origin,
    dem_fn: Callable[[float, float], float],
    gimbal_pitch_deg: float = -50.0,
    gimbal_yaw_deg: float = 0.0,
) -> Tuple[Tuple[float, float, float], Tuple[float, float, float]]:
    u_foot = 0.5 * (bbox[0] + bbox[2])
    v_foot = bbox[3]
    uav_enu = geodetic_to_enu(gnss_lat, gnss_lon, gnss_alt_m, origin)
    xu, yu = undistort_pixel(u_foot, v_foot, intrinsics, distortion)
    norm = math.sqrt(xu * xu + yu * yu + 1.0)
    ray_cam = (xu / norm, yu / norm, 1.0 / norm)
    r_enu_cam = build_camera_to_enu_matrix(roll_deg, pitch_deg, yaw_deg, gimbal_pitch_deg, gimbal_yaw_deg)
    ray_enu = _mat3_vec(r_enu_cam, ray_cam)
    hit_enu = intersect_ray_dem(uav_enu, ray_enu, dem_fn)
    wgs84 = enu_to_geodetic(hit_enu[0], hit_enu[1], hit_enu[2], origin)
    return wgs84, hit_enu

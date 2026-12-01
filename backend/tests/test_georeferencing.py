from georeferencing import (
    CameraIntrinsics,
    DistortionCoeffs,
    Origin,
    enu_to_geodetic,
    geodetic_to_enu,
    georeference_bbox,
)


def test_geodetic_enu_roundtrip():
    origin = Origin(lat=10.1076, lon=76.3516, alt=12.0)
    e, n, u = 125.5, -84.2, 18.4
    lat, lon, alt = enu_to_geodetic(e, n, u, origin)
    e2, n2, u2 = geodetic_to_enu(lat, lon, alt, origin)
    assert abs(e - e2) < 1e-4
    assert abs(n - n2) < 1e-4
    assert abs(u - u2) < 1e-4


def test_nadir_georeference_accuracy_under_10m():
    origin = Origin(lat=10.1076, lon=76.3516, alt=12.0)
    intrinsics = CameraIntrinsics(fx=1050.0, fy=1050.0, cx=640.0, cy=360.0)
    dist = DistortionCoeffs()
    wgs84, enu = georeference_bbox(
        bbox=[620, 320, 660, 360],
        gnss_lat=origin.lat,
        gnss_lon=origin.lon,
        gnss_alt_m=origin.alt + 120.0,
        roll_deg=0.0,
        pitch_deg=0.0,
        yaw_deg=0.0,
        intrinsics=intrinsics,
        distortion=dist,
        origin=origin,
        dem_fn=lambda e, n: 0.0,
        gimbal_pitch_deg=-90.0,
    )
    assert abs(enu[0]) < 1.0
    assert abs(enu[1]) < 1.0
    assert abs(wgs84[0] - origin.lat) < 0.0001

"""
FastAPI Service exposing Georeferencing, Edge Inference Info, and GeoJSON/CSV APIs.
"""
from __future__ import annotations

from fastapi import FastAPI
from pydantic import BaseModel
from typing import List

from georeferencing import (
    CameraIntrinsics,
    DistortionCoeffs,
    Origin,
    georeference_bbox,
)
from inference_pipeline import EdgeInferenceEngine

app = FastAPI(title="ISRO DMSP Agentic AI Backend", version="1.0.0")
engine = EdgeInferenceEngine()


class GeorefRequest(BaseModel):
    bbox: List[float]
    gnss_lat: float
    gnss_lon: float
    gnss_alt_m: float
    roll_deg: float
    pitch_deg: float
    yaw_deg: float
    gimbal_pitch_deg: float = -50.0
    origin_lat: float = 10.1076
    origin_lon: float = 76.3516
    origin_alt_m: float = 12.0


@app.get("/health")
def health():
    return {"status": "ok", "inference_runtime": engine.get_runtime_info()}


@app.post("/api/georeference")
def api_georeference(req: GeorefRequest):
    intrinsics = CameraIntrinsics(fx=1050.0, fy=1050.0, cx=640.0, cy=360.0)
    dist = DistortionCoeffs(k1=-0.078, k2=0.021, p1=0.0009, p2=-0.0007, k3=-0.003)
    origin = Origin(lat=req.origin_lat, lon=req.origin_lon, alt=req.origin_alt_m)
    wgs84, enu = georeference_bbox(
        bbox=req.bbox,
        gnss_lat=req.gnss_lat,
        gnss_lon=req.gnss_lon,
        gnss_alt_m=req.gnss_alt_m,
        roll_deg=req.roll_deg,
        pitch_deg=req.pitch_deg,
        yaw_deg=req.yaw_deg,
        intrinsics=intrinsics,
        distortion=dist,
        origin=origin,
        dem_fn=lambda e, n: 0.0,
        gimbal_pitch_deg=req.gimbal_pitch_deg,
    )
    return {
        "world_coordinates": [round(wgs84[0], 6), round(wgs84[1], 6), round(wgs84[2], 2)],
        "enu_meters": [round(enu[0], 2), round(enu[1], 2), round(enu[2], 2)],
    }

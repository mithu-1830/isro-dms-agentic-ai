"""
Streamlit Deployment Entrypoint for ISRO DMSP Agentic AI Disaster Assessment System.
Serves the interactive 3D Three.js + Multi-Agent + Annotated UAV Dashboard inside Streamlit
and exposes Python georeferencing verification & direct GeoJSON/CSV downloads.
"""
from __future__ import annotations

import base64
import json
import math
import re
import sys
from pathlib import Path

import streamlit as st
import streamlit.components.v1 as components

ROOT_DIR = Path(__file__).resolve().parent
BACKEND_DIR = ROOT_DIR / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from georeferencing import (  # noqa: E402
    CameraIntrinsics,
    DistortionCoeffs,
    Origin,
    georeference_bbox,
)

st.set_page_config(
    page_title="ISRO DMSP · Agentic AI Disaster Assessment",
    page_icon="🛰️",
    layout="wide",
    initial_sidebar_state="collapsed",
)

# Topological order of local ES modules (leaves first) so relative imports
# resolve cleanly into self-contained data-URI ES modules inside Streamlit iframes.
MODULE_ORDER = [
    "src/store/offlineCache.js",
    "src/store/useDisasterStore.js",
    "src/core/georeferencing.js",
    "src/core/edgeDetector.js",
    "src/data/scenarioData.js",
    "src/agents/agentOrchestrator.js",
    "src/core/exporters.js",
    "src/renderers/terrainTextureBuilder.js",
    "src/renderers/uavVideoPlayer.js",
    "src/renderers/canvas2dFallback.js",
    "src/renderers/sceneViewport.js",
    "src/ui/dashboard.js",
    "src/main.js",
]

IMPORT_PATTERN = re.compile(
    r"""(from\s+['"]|import\s*\(\s*['"]|import\s+['"])(\.\.?/[^'"]+)(['"])"""
)


def get_bundle_cache_key() -> str:
    """Computes a fingerprint of index.html, styles.css, and all ES modules."""
    watched = [ROOT_DIR / "index.html", ROOT_DIR / "src/styles.css", *(ROOT_DIR / p for p in MODULE_ORDER)]
    parts = []
    for path in watched:
        stat = path.stat()
        parts.append(f"{path.name}:{stat.st_mtime_ns}:{stat.st_size}")
    return "|".join(parts)


@st.cache_data(show_spinner=False)
def build_self_contained_dashboard_html(cache_key: str) -> str:
    """Bundles index.html, styles.css, and ES modules into a single Streamlit-safe HTML document."""
    _ = cache_key
    module_data_uris: dict[str, str] = {}

    for rel_path in MODULE_ORDER:
        abs_path = (ROOT_DIR / rel_path).resolve()
        source = abs_path.read_text(encoding="utf-8")

        def _replace_import(match: re.Match[str]) -> str:
            prefix, target_rel, suffix = match.group(1), match.group(2), match.group(3)
            resolved = (abs_path.parent / target_rel).resolve()
            try:
                key = resolved.relative_to(ROOT_DIR).as_posix()
            except ValueError:
                return match.group(0)
            data_uri = module_data_uris.get(key)
            if not data_uri:
                return match.group(0)
            return f"{prefix}{data_uri}{suffix}"

        rewritten = IMPORT_PATTERN.sub(_replace_import, source)
        encoded = base64.b64encode(rewritten.encode("utf-8")).decode("ascii")
        module_data_uris[rel_path] = f"data:application/javascript;base64,{encoded}"

    html = (ROOT_DIR / "index.html").read_text(encoding="utf-8")
    css = (ROOT_DIR / "src/styles.css").read_text(encoding="utf-8")

    html = html.replace(
        '<link rel="stylesheet" href="./src/styles.css" />',
        f"<style>\n{css}\n</style>",
    )
    html = html.replace(
        '<script type="module" src="./src/main.js"></script>',
        f'<script type="module" src="{module_data_uris["src/main.js"]}"></script>',
    )
    return html


def run_python_georef_check(
    bbox: list[float],
    gnss_lat: float,
    gnss_lon: float,
    gnss_alt_m: float,
    roll_deg: float,
    pitch_deg: float,
    yaw_deg: float,
    gimbal_pitch_deg: float,
) -> dict:
    origin = Origin(lat=10.1076, lon=76.3516, alt=12.0)
    intrinsics = CameraIntrinsics(fx=1050.0, fy=1050.0, cx=640.0, cy=360.0)
    dist = DistortionCoeffs(k1=-0.078, k2=0.021, p1=0.0009, p2=-0.0007, k3=-0.003)

    def _dem(e: float, n: float) -> float:
        river_center = 45.0 * math.sin(n * 0.0075) + 0.18 * n
        dist_river = abs(e - river_center)
        channel = -3.8 * math.exp(-(dist_river ** 2) / (58.0 ** 2))
        rise = 0.011 * max(0.0, dist_river - 65.0)
        return channel + rise

    wgs84, enu = georeference_bbox(
        bbox=bbox,
        gnss_lat=gnss_lat,
        gnss_lon=gnss_lon,
        gnss_alt_m=gnss_alt_m,
        roll_deg=roll_deg,
        pitch_deg=pitch_deg,
        yaw_deg=yaw_deg,
        intrinsics=intrinsics,
        distortion=dist,
        origin=origin,
        dem_fn=_dem,
        gimbal_pitch_deg=gimbal_pitch_deg,
    )
    return {
        "world_coordinates": [round(wgs84[0], 6), round(wgs84[1], 6), round(wgs84[2], 2)],
        "enu_meters": [round(enu[0], 2), round(enu[1], 2), round(enu[2], 2)],
    }


st.markdown(
    """
    <style>
      .block-container { padding-top: 0.75rem; padding-bottom: 0.5rem; padding-left: 1rem; padding-right: 1rem; }
      header[data-testid="stHeader"] { height: 2.2rem; }
    </style>
    """,
    unsafe_allow_html=True,
)

tab_dashboard, tab_python_api = st.tabs(
    ["🛰️ Live 3D / Multi-Agent Command Dashboard", "🧮 Python Georeferencing Sandbox & Backend Info"]
)

with tab_dashboard:
    dashboard_html = build_self_contained_dashboard_html(get_bundle_cache_key())
    components.html(dashboard_html, height=860, scrolling=True)

with tab_python_api:
    st.subheader("Python Georeferencing Engine (`backend/georeferencing.py`)")
    st.caption(
        "Runs the Python photogrammetric ray-DEM projection engine alongside the live WebGL dashboard."
    )
    col1, col2, col3 = st.columns(3)
    with col1:
        gnss_lat = st.number_input("UAV GNSS Latitude (°N)", value=10.1076, format="%.6f")
        gnss_lon = st.number_input("UAV GNSS Longitude (°E)", value=76.3516, format="%.6f")
        gnss_alt = st.number_input("UAV Altitude (m MSL)", value=132.0, step=1.0)
    with col2:
        roll_deg = st.number_input("UAV Roll (°)", value=0.0, step=0.5)
        pitch_deg = st.number_input("UAV Pitch (°)", value=0.0, step=0.5)
        yaw_deg = st.number_input("UAV Yaw (°)", value=35.0, step=1.0)
    with col3:
        gimbal_pitch = st.number_input("Gimbal Pitch (°)", value=-50.0, step=1.0)
        x_center = st.slider("BBox Center X (px)", 100, 1180, 640)
        y_bottom = st.slider("BBox Footpoint Y (px)", 100, 700, 360)

    bbox = [x_center - 20, y_bottom - 30, x_center + 20, y_bottom]
    result = run_python_georef_check(
        bbox, gnss_lat, gnss_lon, gnss_alt, roll_deg, pitch_deg, yaw_deg, gimbal_pitch
    )

    st.json(result)
    st.download_button(
        label="Download Georeferenced Point (GeoJSON)",
        data=json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Point",
                            "coordinates": [
                                result["world_coordinates"][1],
                                result["world_coordinates"][0],
                                result["world_coordinates"][2],
                            ],
                        },
                        "properties": {
                            "object_class": "person",
                            "bounding_box": bbox,
                            "world_coordinates": result["world_coordinates"],
                        },
                    }
                ],
            },
            indent=2,
        ),
        file_name="isro_dmsp_sample_point.geojson",
        mime="application/geo+json",
    )

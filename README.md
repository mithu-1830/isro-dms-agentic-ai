# ISRO DMSP — Agentic AI Disaster Assessment & Emergency Response System

A production-grade, multimodal **Agentic AI-Powered Disaster Assessment & Emergency Response System** aligned with **ISRO's Disaster Management Support Programme (DMSP)** and Earth Observation missions (Cartosat-3 Optical, EOS-04 / RISAT-1A C-Band SAR, HySIS Hyperspectral).

## Key Capabilities

1. **Multimodal & Multi-Temporal Data Ingestion**
   - Satellite overlays: Cartosat-3 Optical, EOS-04 C-Band SAR (cloud/night-penetrating), and HySIS Hyperspectral moisture/turbidity maps.
   - UAV Video & Telemetry: Synchronized multi-temporal aerial feed with GNSS `[lat, lon, alt]`, attitude `[roll, pitch, yaw]`, gimbal angles, camera intrinsics `K`, and Brown-Conrady lens distortion coefficients.
   - GIS Layers: Road network graph, population density heatmap, critical facilities (hospitals, substations, shelters, helipad), and rescue assets.

2. **Photogrammetric Georeferencing Engine (Mean Positional Error ≤ 10 m)**
   - Brown-Conrady radial & tangential lens undistortion.
   - Camera-to-Body-to-ENU 3D rotation and iterative ray-DEM terrain intersection.
   - WGS84 geodetic projection (`[latitude, longitude, altitude]`).
   - First-order Jacobian covariance propagation for per-detection `positional_error_estimate` plus GCP least-squares bore-sight calibration.

3. **Autonomous Multi-Agent Decision Core**
   - **Perception Agent**: Edge-optimized object detection (`person`, `vehicle`, `building`) with bounding boxes and confidence scores.
   - **Geospatial & Georeferencing Agent**: Pixel-to-WGS84 GeoJSON conversion and pre/post-disaster flood change detection.
   - **Damage Assessor Agent**: Structural impact grading, road depth-passability checks, and facility isolation analysis.
   - **Action & Resource Allocation Agent**: Dijkstra accessible-route solver + explainable priority scoring and rescue dispatch recommendations.

4. **Responsive 3D Visualization, Stability & Offline Edge Cache**
   - **Three.js WebGL 3D Viewport** with automatic desktop/mobile performance profiling, Dynamic Resolution Scaling (DRS), and a built-in zero-dependency WebGL2/2D Tactical Canvas fallback if WebGL context is lost or offline.
   - **Isolated State Store** separating the 60 FPS render loop from telemetry and agent state updates.
   - **IndexedDB Persistence** for offline/edge operation.
   - **Standardized GeoJSON (RFC 7946) & CSV Export**.

## Quick Start

### Deploy on GitHub + Streamlit Community Cloud (Recommended)
1. Push this project directory (`isro-dms-agentic-ai`) to a GitHub repository.
2. Open [share.streamlit.io](https://share.streamlit.io) and click **New app**.
3. Select your repository, branch (`main`), and set **Main file path** to `streamlit_app.py`.
4. Click **Deploy!** (Streamlit installs `requirements.txt` and uses `.streamlit/config.toml`).

### Run Locally with Streamlit
```bash
pip install -r requirements.txt
streamlit run streamlit_app.py
```

### Zero-Build Local Run (Any Static HTTP Server)
Serve the project root over HTTP (e.g. `python -m http.server 8080` or PowerShell `serve.ps1`) and open `http://127.0.0.1:8080` in Chrome/Edge/Mobile Safari.

### Vite Dev Server (if Node.js is installed)
```bash
npm install
npm run dev
```

### Python Edge & Inference Backend (`backend/`)
```bash
cd backend
pip install -r requirements.txt
uvicorn main:app --reload --port 8000
pytest
```

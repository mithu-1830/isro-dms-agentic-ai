/**
 * Annotated UAV Video Feed Renderer (Synchronized with 3D Telemetry & Georeferencing)
 * Renders multi-temporal aerial imagery, HUD attitude ladder, and real-time bounding boxes.
 */
import { projectEnuToPixel } from '../core/georeferencing.js';
import {
  GROUND_TRUTH_OBJECTS,
  TRUE_BORESIGHT_DRIFT,
  CAMERA_INTRINSICS,
  CAMERA_DISTORTION,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';

const CLASS_COLORS = {
  person: '#ff4d6d',
  vehicle: '#22d3ee',
  building: '#34d399'
};

export class UavVideoPlayer {
  constructor(canvas, store, onSelectEntity) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.store = store;
    this.onSelectEntity = onSelectEntity;
    this.renderedBoxes = [];
    this.uploadedImage = null;

    this.canvas.addEventListener('click', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const scaleX = this.canvas.width / rect.width;
      const scaleY = this.canvas.height / rect.height;
      const x = (e.clientX - rect.left) * scaleX;
      const y = (e.clientY - rect.top) * scaleY;

      for (const item of this.renderedBoxes) {
        const [x1, y1, x2, y2] = item.canvasBbox;
        if (x >= x1 && x <= x2 && y >= y1 && y <= y2) {
          this.onSelectEntity?.(item.objectId);
          break;
        }
      }
    });
  }

  setUploadedFrame(imgElement) {
    this.uploadedImage = imgElement;
  }

  clearUploadedFrame() {
    this.uploadedImage = null;
  }

  renderFrame(frameData) {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    const state = this.store.getState();

    ctx.clearRect(0, 0, w, h);

    if (this.uploadedImage) {
      ctx.drawImage(this.uploadedImage, 0, 0, w, h);
      this._drawEdgeHudOverlay(w, h, frameData?.telemetry, state, true);
      return;
    }

    if (!frameData) return;
    const { telemetry, detections } = frameData;
    const trueOrient = {
      rollDeg: telemetry.orientation.rollDeg + TRUE_BORESIGHT_DRIFT.dRollDeg,
      pitchDeg: telemetry.orientation.pitchDeg + TRUE_BORESIGHT_DRIFT.dPitchDeg,
      yawDeg: telemetry.orientation.yawDeg + TRUE_BORESIGHT_DRIFT.dYawDeg
    };

    const isSarMode = state.activeSatelliteLayer === 'sar';
    const isHyperMode = state.activeSatelliteLayer === 'hyperspectral';

    // 1. Background terrain & floodwater raster projection (sampled coarse grid for 60fps smoothness)
    const cols = 32;
    const rows = 18;
    const cellW = w / cols;
    const cellH = h / rows;

    // Sample world ENU ground under camera footprint
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        // Approximate ground footprint mapping from UAV pose
        const nx = (c + 0.5) / cols - 0.5;
        const ny = (r + 0.5) / rows - 0.5;
        const yawRad = (trueOrient.yawDeg * Math.PI) / 180;
        const lookDist = 115;
        const fwdE = Math.sin(yawRad);
        const fwdN = Math.cos(yawRad);
        const rightE = Math.cos(yawRad);
        const rightN = -Math.sin(yawRad);

        const groundE = telemetry.trueUavEnu[0] + fwdE * (lookDist - ny * 170) + rightE * (nx * 230);
        const groundN = telemetry.trueUavEnu[1] + fwdN * (lookDist - ny * 170) + rightN * (nx * 230);
        const elev = getTerrainHeightEnu(groundE, groundN);
        const depth = getFloodDepthAtEnu(groundE, groundN, state.floodStageOffsetM);

        let fill;
        if (isSarMode) {
          // SAR backscatter: smooth water = dark specular; land = textured grey-cyan
          if (depth > 0.05) {
            const v = Math.max(8, 28 - depth * 6);
            fill = `rgb(${v}, ${v + 14}, ${v + 24})`;
          } else {
            const speckle = 72 + Math.round(elev * 7 + ((c * 17 + r * 31) % 18));
            fill = `rgb(${speckle}, ${speckle + 10}, ${speckle + 16})`;
          }
        } else if (isHyperMode) {
          // HySIS Moisture / NDWI false color
          if (depth > 0.05) {
            const blue = Math.min(245, 130 + depth * 35);
            fill = `rgb(18, ${Math.round(95 - depth * 12)}, ${Math.round(blue)})`;
          } else {
            const g = Math.min(200, Math.round(95 + elev * 10));
            fill = `rgb(${Math.round(70 + elev * 6)}, ${g}, 58)`;
          }
        } else {
          // Optical RGB aerial view
          if (depth > 0.05) {
            const turbidity = Math.min(45, depth * 14);
            fill = `rgb(${Math.round(32 + turbidity * 0.6)}, ${Math.round(88 + turbidity * 0.4)}, ${Math.round(115 - depth * 8)})`;
          } else {
            const veg = Math.min(135, Math.max(48, Math.round(68 + elev * 9)));
            fill = `rgb(${Math.round(veg * 0.72)}, ${veg}, ${Math.round(veg * 0.58)})`;
          }
        }
        ctx.fillStyle = fill;
        ctx.fillRect(c * cellW, r * cellH, cellW + 1, cellH + 1);
      }
    }

    // 2. Cloud cover veil in Optical mode if monsoon clouds active
    if (state.cloudCoverActive && !isSarMode) {
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, 'rgba(226, 232, 240, 0.46)');
      grad.addColorStop(0.5, 'rgba(203, 213, 225, 0.24)');
      grad.addColorStop(1, 'rgba(226, 232, 240, 0.42)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }

    // 3. Project ground-truth buildings & bridge visual markers into video space
    const sx = w / CAMERA_INTRINSICS.width;
    const sy = h / CAMERA_INTRINSICS.height;

    GROUND_TRUTH_OBJECTS.forEach((obj) => {
      if (obj.objectClass !== 'building') return;
      const p = projectEnuToPixel(
        obj.enu,
        telemetry.trueUavEnu,
        trueOrient,
        telemetry.gimbal,
        CAMERA_INTRINSICS,
        CAMERA_DISTORTION
      );
      if (!p || p.u < -60 || p.u > CAMERA_INTRINSICS.width + 60 || p.v < -60 || p.v > CAMERA_INTRINSICS.height + 60) {
        return;
      }
      const bw = Math.max(18, (obj.widthM / Math.max(25, p.depthM)) * CAMERA_INTRINSICS.fx * sx);
      const bh = bw * 0.65;
      ctx.fillStyle = isSarMode ? 'rgba(226, 232, 240, 0.55)' : 'rgba(148, 163, 184, 0.75)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.fillRect(p.u * sx - bw / 2, p.v * sy - bh, bw, bh);
      ctx.strokeRect(p.u * sx - bw / 2, p.v * sy - bh, bw, bh);
    });

    // 4. Draw Real-Time Detection Bounding Boxes + Georeferenced Coordinates
    const geoMap = new Map(state.detections.map((d) => [d.objectId, d]));
    this.renderedBoxes = [];

    detections.forEach((det) => {
      const [x1, y1, x2, y2] = det.bbox;
      const cx1 = x1 * sx;
      const cy1 = y1 * sy;
      const cw = (x2 - x1) * sx;
      const ch = (y2 - y1) * sy;
      const color = CLASS_COLORS[det.objectClass] || '#facc15';
      const isSelected = state.selectedEntityId === det.objectId;

      this.renderedBoxes.push({
        objectId: det.objectId,
        canvasBbox: [cx1, cy1, cx1 + cw, cy1 + ch]
      });

      // Box border & corner ticks
      ctx.strokeStyle = isSelected ? '#ffffff' : color;
      ctx.lineWidth = isSelected ? 2.5 : 1.75;
      ctx.strokeRect(cx1, cy1, cw, ch);

      ctx.fillStyle = isSelected ? 'rgba(255,255,255,0.16)' : `${color}22`;
      ctx.fillRect(cx1, cy1, cw, ch);

      // Label tag
      const geoDet = geoMap.get(det.objectId);
      const coordText = geoDet
        ? `${geoDet.worldCoordinates[0].toFixed(4)}°N, ${geoDet.worldCoordinates[1].toFixed(4)}°E (±${geoDet.positionalErrorEstimateM}m)`
        : '';
      const header = `${det.objectClass.toUpperCase()} ${(det.confidence * 100).toFixed(0)}% [${det.objectId}]`;

      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      const tagW = Math.max(ctx.measureText(header).width, ctx.measureText(coordText).width) + 10;
      const tagH = coordText ? 26 : 15;
      const tagY = Math.max(2, cy1 - tagH - 2);

      ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
      ctx.fillRect(cx1, tagY, tagW, tagH);
      ctx.fillStyle = color;
      ctx.fillText(header, cx1 + 5, tagY + 11);
      if (coordText) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '500 9px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(coordText, cx1 + 5, tagY + 22);
      }
    });

    this._drawEdgeHudOverlay(w, h, telemetry, state, false);
  }

  _drawEdgeHudOverlay(w, h, telemetry, state, isCustomFrame) {
    const { ctx } = this;
    // Center reticle
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(w / 2 - 14, h / 2);
    ctx.lineTo(w / 2 + 14, h / 2);
    ctx.moveTo(w / 2, h / 2 - 14);
    ctx.lineTo(w / 2, h / 2 + 14);
    ctx.stroke();

    // Top telemetry bar
    ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
    ctx.fillRect(0, 0, w, 24);
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#38bdf8';
    const modeTag = isCustomFrame
      ? 'CUSTOM FRAME EDGE INFERENCE'
      : `ISRO UAV-04 | ${state.activeSatelliteLayer.toUpperCase()} FUSION | ONNX-TRT 11.4ms`;
    ctx.fillText(modeTag, 8, 15);

    if (telemetry) {
      ctx.fillStyle = '#e2e8f0';
      const rightTxt = `GNSS ${telemetry.gnss.lat.toFixed(5)}N ${telemetry.gnss.lon.toFixed(5)}E | ALT ${telemetry.gnss.altM.toFixed(1)}m | YAW ${telemetry.orientation.yawDeg.toFixed(1)}°`;
      const tw = ctx.measureText(rightTxt).width;
      ctx.fillText(rightTxt, Math.max(220, w - tw - 8), 15);
    }
  }
}

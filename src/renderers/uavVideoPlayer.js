/**
 * High-Definition Annotated UAV Aerial Video Feed & EO-IR Gimbal HUD
 * Reuses terrainTextureBuilder for 512px hillshaded ortho/SAR rendering,
 * supports live client-side CV detection on uploaded frames, and PNG snapshot export.
 */
import { projectEnuToPixel, georeferenceBoundingBox } from '../core/georeferencing.js';
import { detectObjectsInImage } from '../core/edgeDetector.js';
import {
  MISSION_ORIGIN,
  GROUND_TRUTH_OBJECTS,
  TRUE_BORESIGHT_DRIFT,
  CAMERA_INTRINSICS,
  CAMERA_DISTORTION,
  getTerrainHeightEnu
} from '../data/scenarioData.js';
import { renderSatelliteTerrainCanvas } from './terrainTextureBuilder.js';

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
    this.uploadedDetections = [];

    this.orthoCanvas = document.createElement('canvas');
    this.orthoKey = '';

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

  /**
   * Loads a custom user image and runs client-side edge CV detection + georeferencing.
   */
  setUploadedFrame(imgElement, activeTelemetry = null) {
    this.uploadedImage = imgElement;
    const rawBoxes = detectObjectsInImage(imgElement, {
      targetWidth: CAMERA_INTRINSICS.width,
      targetHeight: CAMERA_INTRINSICS.height
    });
    const telemetry = activeTelemetry || this.store.getState().currentTelemetry;
    this.uploadedDetections = rawBoxes.map((det) => {
      let worldCoordinates = [MISSION_ORIGIN.lat, MISSION_ORIGIN.lon, 0];
      let positionalErrorEstimateM = 2.5;
      if (telemetry) {
        const geo = georeferenceBoundingBox({
          bbox: det.bbox,
          telemetry,
          origin: MISSION_ORIGIN,
          getTerrainHeightEnu,
          boresightBias: this.store.getState().calibrationApplied ? TRUE_BORESIGHT_DRIFT : null
        });
        worldCoordinates = geo.worldCoordinates;
        positionalErrorEstimateM = geo.positionalErrorEstimateM;
      }
      return {
        ...det,
        worldCoordinates,
        positionalErrorEstimateM
      };
    });
    return this.uploadedDetections.length;
  }

  clearUploadedFrame() {
    this.uploadedImage = null;
    this.uploadedDetections = [];
  }

  exportSnapshotDataUrl() {
    return this.canvas.toDataURL('image/png');
  }

  _ensureOrthoCache(state) {
    const key = `${state.activeSatelliteLayer}_${state.floodStageOffsetM.toFixed(2)}_${state.cloudCoverActive}`;
    if (this.orthoKey === key) return;
    this.orthoKey = key;

    renderSatelliteTerrainCanvas({
      canvas: this.orthoCanvas,
      size: 512,
      activeSatelliteLayer: state.activeSatelliteLayer,
      floodStageOffsetM: state.floodStageOffsetM,
      cloudCoverActive: state.cloudCoverActive,
      showFloodWater: true,
      highlightContours: true,
      includeRoads: true
    });
  }

  renderFrame(frameData) {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    const state = this.store.getState();
    const sx = w / CAMERA_INTRINSICS.width;
    const sy = h / CAMERA_INTRINSICS.height;

    ctx.clearRect(0, 0, w, h);

    if (this.uploadedImage) {
      ctx.drawImage(this.uploadedImage, 0, 0, w, h);
      const customGeoMap = new Map(this.uploadedDetections.map((d) => [d.objectId, d]));
      this._drawDetectionBoxes(this.uploadedDetections, sx, sy, state, customGeoMap);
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
    this._ensureOrthoCache(state);

    // 1. Smooth HD ortho background aligned to UAV ground look-point & heading
    const yawRad = (trueOrient.yawDeg * Math.PI) / 180;
    const lookAheadM = 95;
    const centerE = telemetry.trueUavEnu[0] + Math.sin(yawRad) * lookAheadM;
    const centerN = telemetry.trueUavEnu[1] + Math.cos(yawRad) * lookAheadM;

    const orthoPxPerMeter = 512 / 800;
    const targetPxPerMeter = w / 220;
    const scale = targetPxPerMeter / orthoPxPerMeter;
    const orthoCx = (centerE + 400) * orthoPxPerMeter;
    const orthoCy = (400 - centerN) * orthoPxPerMeter;

    ctx.save();
    ctx.fillStyle = '#061224';
    ctx.fillRect(0, 0, w, h);
    ctx.translate(w * 0.5, h * 0.52);
    ctx.rotate(-yawRad);
    ctx.scale(scale, scale);
    ctx.drawImage(this.orthoCanvas, -orthoCx, -orthoCy);
    ctx.restore();

    const tSec = performance.now() * 0.001;
    if (!isSarMode) {
      ctx.fillStyle = `rgba(56, 189, 248, ${0.04 + 0.02 * Math.sin(tSec * 2.5)})`;
      ctx.fillRect(0, 0, w, h);
    }

    if (state.cloudCoverActive && !isSarMode) {
      const shift = Math.sin(tSec * 0.35) * 28;
      const grad = ctx.createLinearGradient(shift, 0, w + shift, h);
      grad.addColorStop(0, 'rgba(226, 232, 240, 0.42)');
      grad.addColorStop(0.5, 'rgba(203, 213, 225, 0.18)');
      grad.addColorStop(1, 'rgba(226, 232, 240, 0.40)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }

    // 2. Projected building & vehicle silhouettes
    GROUND_TRUTH_OBJECTS.forEach((obj) => {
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
      const px = p.u * sx;
      const py = p.v * sy;
      if (obj.objectClass === 'building') {
        const bw = Math.max(18, (obj.widthM / Math.max(25, p.depthM)) * CAMERA_INTRINSICS.fx * sx);
        const bh = bw * 0.58;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
        ctx.fillRect(px - bw / 2 + 4, py - bh + 4, bw, bh);
        ctx.fillStyle = isSarMode ? 'rgba(226, 232, 240, 0.62)' : 'rgba(148, 163, 184, 0.85)';
        ctx.fillRect(px - bw / 2, py - bh, bw, bh);
        ctx.fillStyle = isSarMode ? 'rgba(56, 189, 248, 0.45)' : 'rgba(51, 65, 85, 0.85)';
        ctx.fillRect(px - bw * 0.4, py - bh * 0.85, bw * 0.8, bh * 0.5);
      } else if (obj.objectClass === 'vehicle') {
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(px - 6, py - 4, 12, 6);
      }
    });

    const geoMap = new Map(state.detections.map((d) => [d.objectId, d]));
    this._drawDetectionBoxes(detections, sx, sy, state, geoMap);
    this._drawEdgeHudOverlay(w, h, telemetry, state, false);
  }

  _drawDetectionBoxes(detections, sx, sy, state, geoMap) {
    const { ctx } = this;
    this.renderedBoxes = [];

    detections.forEach((det) => {
      const [x1, y1, x2, y2] = det.bbox;
      const cx1 = x1 * sx;
      const cy1 = y1 * sy;
      const cw = Math.max(12, (x2 - x1) * sx);
      const ch = Math.max(12, (y2 - y1) * sy);
      const color = CLASS_COLORS[det.objectClass] || '#facc15';
      const isSelected = state.selectedEntityId === det.objectId;

      this.renderedBoxes.push({
        objectId: det.objectId,
        canvasBbox: [cx1, cy1, cx1 + cw, cy1 + ch]
      });

      const strokeCol = isSelected ? '#ffffff' : color;
      ctx.fillStyle = isSelected ? 'rgba(255,255,255,0.16)' : `${color}1c`;
      ctx.fillRect(cx1, cy1, cw, ch);

      const br = Math.min(7, cw * 0.3, ch * 0.3);
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = isSelected ? 2.4 : 1.75;
      ctx.beginPath();
      ctx.moveTo(cx1, cy1 + br); ctx.lineTo(cx1, cy1); ctx.lineTo(cx1 + br, cy1);
      ctx.moveTo(cx1 + cw - br, cy1); ctx.lineTo(cx1 + cw, cy1); ctx.lineTo(cx1 + cw, cy1 + br);
      ctx.moveTo(cx1 + cw, cy1 + ch - br); ctx.lineTo(cx1 + cw, cy1 + ch); ctx.lineTo(cx1 + cw - br, cy1 + ch);
      ctx.moveTo(cx1 + br, cy1 + ch); ctx.lineTo(cx1, cy1 + ch); ctx.lineTo(cx1, cy1 + ch - br);
      ctx.stroke();

      const geoDet = geoMap.get(det.objectId);
      const coordText = geoDet
        ? `${geoDet.worldCoordinates[0].toFixed(4)}°N ${geoDet.worldCoordinates[1].toFixed(4)}°E (±${geoDet.positionalErrorEstimateM}m)`
        : '';
      const header = `${det.objectClass.toUpperCase()} ${(det.confidence * 100).toFixed(0)}% · ${det.objectId}`;

      ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      const tagW = Math.max(ctx.measureText(header).width, ctx.measureText(coordText).width) + 8;
      const tagH = coordText ? 24 : 14;
      const tagY = Math.max(24, cy1 - tagH - 2);

      ctx.fillStyle = 'rgba(2, 6, 23, 0.84)';
      ctx.fillRect(cx1, tagY, tagW, tagH);
      ctx.fillStyle = strokeCol;
      ctx.fillText(header, cx1 + 4, tagY + 10);
      if (coordText) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '500 8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(coordText, cx1 + 4, tagY + 20);
      }
    });
  }

  _drawEdgeHudOverlay(w, h, telemetry, state, isCustomFrame) {
    const { ctx } = this;
    const rollRad = ((telemetry?.orientation?.rollDeg || 0) * Math.PI) / 180;
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-rollRad);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(-26, 0); ctx.lineTo(-10, 0);
    ctx.moveTo(10, 0); ctx.lineTo(26, 0);
    ctx.moveTo(0, -18); ctx.lineTo(0, -7);
    ctx.moveTo(0, 7); ctx.lineTo(0, 18);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = 'rgba(2, 6, 23, 0.78)';
    ctx.fillRect(0, 0, w, 22);
    ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#38bdf8';
    const modeTag = isCustomFrame
      ? `CUSTOM FRAME CV (${this.uploadedDetections.length} DET)`
      : `ISRO UAV-04 · ${state.activeSatelliteLayer.toUpperCase()} · ONNX-TRT 11.4ms`;
    ctx.fillText(modeTag, 8, 14);

    if (telemetry) {
      ctx.fillStyle = '#e2e8f0';
      const rightTxt = `HDG ${((telemetry.orientation.yawDeg + 360) % 360).toFixed(0)}° | ALT ${telemetry.gnss.altM.toFixed(1)}m | GIMBAL ${telemetry.gimbal.pitchDeg.toFixed(0)}°`;
      const tw = ctx.measureText(rightTxt).width;
      ctx.fillText(rightTxt, Math.max(220, w - tw - 8), 14);
    }
  }
}

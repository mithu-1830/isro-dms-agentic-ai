/**
 * Lightweight 2D Tactical Canvas Vector Map Fallback.
 * Activated automatically if WebGL context is lost, mobile GPU memory is constrained,
 * or Three.js CDN is unavailable in airgapped edge deployments.
 */
import {
  BASE_FLOOD_LEVEL_ENU_M,
  POPULATION_CLUSTERS,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';

export class Canvas2DFallbackRenderer {
  constructor(container, store, { onHoverEntity, onSelectEntity }) {
    this.container = container;
    this.store = store;
    this.onHoverEntity = onHoverEntity;
    this.onSelectEntity = onSelectEntity;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'w-full h-full block touch-none select-none';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');

    this.panX = 0;
    this.panY = 0;
    this.zoom = 1.0;
    this.dragging = false;
    this.lastPtr = null;
    this.hitTargets = [];
    this.timelineFrames = [];
    this.terrainCacheCanvas = document.createElement('canvas');
    this.terrainCacheKey = '';

    this._bindEvents();
    this.resize();
  }

  setTimeline(frames) {
    this.timelineFrames = frames || [];
  }

  resize() {
    const rect = this.container.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.canvas.width = Math.max(300, Math.floor(rect.width * dpr));
    this.canvas.height = Math.max(240, Math.floor(rect.height * dpr));
    this.dpr = dpr;
  }

  _enuToScreen(e, n) {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const baseScale = Math.min(w, h) / 820;
    const s = baseScale * this.zoom;
    return [w * 0.5 + this.panX + e * s, h * 0.5 + this.panY - n * s, s];
  }

  _bindEvents() {
    const el = this.canvas;
    el.addEventListener('pointerdown', (ev) => {
      this.dragging = true;
      this.lastPtr = { x: ev.clientX, y: ev.clientY, moved: false };
    });

    window.addEventListener('pointermove', (ev) => {
      if (this.dragging && this.lastPtr) {
        const dx = (ev.clientX - this.lastPtr.x) * this.dpr;
        const dy = (ev.clientY - this.lastPtr.y) * this.dpr;
        if (Math.hypot(dx, dy) > 2) this.lastPtr.moved = true;
        this.panX += dx;
        this.panY += dy;
        this.lastPtr.x = ev.clientX;
        this.lastPtr.y = ev.clientY;
      } else {
        const hit = this._hitTest(ev.clientX, ev.clientY);
        this.onHoverEntity?.(hit, ev.clientX, ev.clientY);
      }
    });

    window.addEventListener('pointerup', (ev) => {
      if (this.dragging && this.lastPtr && !this.lastPtr.moved) {
        const hit = this._hitTest(ev.clientX, ev.clientY);
        if (hit) this.onSelectEntity?.(hit.id);
      }
      this.dragging = false;
    });

    el.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.1 : 0.9;
      this.zoom = Math.max(0.45, Math.min(4.0, this.zoom * factor));
    }, { passive: false });
  }

  _hitTest(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = (clientX - rect.left) * this.dpr;
    const y = (clientY - rect.top) * this.dpr;
    for (let i = this.hitTargets.length - 1; i >= 0; i--) {
      const t = this.hitTargets[i];
      if (Math.hypot(x - t.sx, y - t.sy) <= t.radius) return t;
    }
    return null;
  }

  _ensureTerrainBitmap(state) {
    const key = `${state.activeSatelliteLayer}_${state.floodStageOffsetM.toFixed(2)}_${state.layers.floodWater}`;
    if (this.terrainCacheKey === key) return;
    this.terrainCacheKey = key;

    const size = 128;
    this.terrainCacheCanvas.width = size;
    this.terrainCacheCanvas.height = size;
    const tctx = this.terrainCacheCanvas.getContext('2d');
    const img = tctx.createImageData(size, size);
    const data = img.data;

    for (let py = 0; py < size; py++) {
      const n = 400 - (py / (size - 1)) * 800;
      for (let px = 0; px < size; px++) {
        const e = -400 + (px / (size - 1)) * 800;
        const elev = getTerrainHeightEnu(e, n);
        const depth = state.layers.floodWater ? getFloodDepthAtEnu(e, n, state.floodStageOffsetM) : 0;
        const idx = (py * size + px) * 4;

        let r, g, b;
        if (state.activeSatelliteLayer === 'sar') {
          if (depth > 0.05) {
            r = 10;
            g = Math.max(25, Math.round(62 - depth * 12));
            b = Math.max(45, Math.round(105 - depth * 10));
          } else {
            const v = Math.min(200, Math.max(38, Math.round(75 + elev * 9)));
            r = v;
            g = v + 8;
            b = v + 14;
          }
        } else if (state.activeSatelliteLayer === 'hyperspectral') {
          if (depth > 0.05) {
            r = 14;
            g = 90;
            b = Math.min(245, Math.round(145 + depth * 32));
          } else {
            r = Math.round(64 + elev * 6);
            g = Math.min(195, Math.round(105 + elev * 10));
            b = 58;
          }
        } else {
          if (depth > 0.05) {
            r = 24;
            g = Math.max(45, Math.round(100 - depth * 15));
            b = Math.max(95, Math.round(165 - depth * 12));
          } else {
            r = Math.round(44 + elev * 6);
            g = Math.min(140, Math.round(72 + elev * 8));
            b = Math.round(52 + elev * 4);
          }
        }

        // Contour highlight at water boundary
        const boundary = Math.abs(depth - 0.15) < 0.14;
        if (boundary && state.layers.floodContours && state.layers.floodWater) {
          r = 56;
          g = 189;
          b = 248;
        }

        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }
    tctx.putImageData(img, 0, 0);
  }

  renderFrame(timeSec) {
    const state = this.store.getState();
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    this.hitTargets = [];

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, w, h);

    // 1. Satellite / Terrain / Flood raster
    this._ensureTerrainBitmap(state);
    const [x0, y0] = this._enuToScreen(-400, 400);
    const [x1, y1] = this._enuToScreen(400, -400);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.terrainCacheCanvas, x0, y0, x1 - x0, y1 - y0);
    ctx.restore();

    // 2. Grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (let g = -300; g <= 300; g += 100) {
      const [gxA, gyA] = this._enuToScreen(g, -400);
      const [gxB, gyB] = this._enuToScreen(g, 400);
      ctx.beginPath();
      ctx.moveTo(gxA, gyA);
      ctx.lineTo(gxB, gyB);
      ctx.stroke();

      const [hxA, hyA] = this._enuToScreen(-400, g);
      const [hxB, hyB] = this._enuToScreen(400, g);
      ctx.beginPath();
      ctx.moveTo(hxA, hyA);
      ctx.lineTo(hxB, hyB);
      ctx.stroke();
    }

    // 3. Population heatmap
    if (state.layers.populationHeatmap) {
      POPULATION_CLUSTERS.forEach((pop) => {
        const [sx, sy, scale] = this._enuToScreen(pop.enu[0], pop.enu[1]);
        const r = 75 * scale;
        const grad = ctx.createRadialGradient(sx, sy, 2, sx, sy, r);
        grad.addColorStop(0, 'rgba(249, 115, 22, 0.55)');
        grad.addColorStop(1, 'rgba(249, 115, 22, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // 4. GIS Roads
    if (state.layers.roadsAndFacilities) {
      state.roads.forEach((road) => {
        const [ax, ay] = this._enuToScreen(road.fromEnu[0], road.fromEnu[1]);
        const [bx, by] = this._enuToScreen(road.toEnu[0], road.toEnu[1]);
        ctx.strokeStyle =
          road.status === 'blocked'
            ? '#ef4444'
            : road.status === 'restricted'
            ? '#f59e0b'
            : '#22c55e';
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      });
    }

    // 5. Rescue Corridors
    if (state.layers.rescueCorridors) {
      state.actionPlan.forEach((plan) => {
        if (!plan.waypointsEnu || plan.waypointsEnu.length < 2) return;
        ctx.save();
        ctx.strokeStyle = plan.tier.startsWith('P1') ? '#38bdf8' : '#a855f7';
        ctx.lineWidth = 2.5;
        ctx.setLineDash([8, 6]);
        ctx.lineDashOffset = -timeSec * 24;
        ctx.beginPath();
        plan.waypointsEnu.forEach((wp, i) => {
          const [wx, wy] = this._enuToScreen(wp[0], wp[1]);
          if (i === 0) ctx.moveTo(wx, wy);
          else ctx.lineTo(wx, wy);
        });
        ctx.stroke();
        ctx.restore();
      });
    }

    // 6. Critical Facilities
    if (state.layers.roadsAndFacilities) {
      state.facilities.forEach((fac) => {
        const [fx, fy] = this._enuToScreen(fac.enu[0], fac.enu[1]);
        ctx.fillStyle = fac.status === 'operational' ? '#10b981' : '#f43f5e';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.fillRect(fx - 7, fy - 7, 14, 14);
        ctx.strokeRect(fx - 7, fy - 7, 14, 14);
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(fac.name, fx + 10, fy + 3);
        this.hitTargets.push({ id: fac.id, title: fac.name, subtitle: `${fac.category} | ${fac.status}`, sx: fx, sy: fy, radius: 14 });
      });
    }

    // 7. Georeferenced Detections
    if (state.layers.detections3D) {
      state.detections.forEach((det) => {
        const [dx, dy] = this._enuToScreen(det.enu[0], det.enu[1]);
        const isSelected = state.selectedEntityId === det.objectId;
        const color =
          det.objectClass === 'person'
            ? '#ff4d6d'
            : det.objectClass === 'vehicle'
            ? '#22d3ee'
            : '#34d399';

        // Pulse ring for critical targets
        if (det.severity === 'critical' || isSelected) {
          const pulse = 8 + ((timeSec * 14) % 10);
          ctx.strokeStyle = isSelected ? '#ffffff' : color;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(dx, dy, pulse, 0, Math.PI * 2);
          ctx.stroke();
        }

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(dx, dy, isSelected ? 7 : 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        this.hitTargets.push({
          id: det.objectId,
          title: `${det.label} (${det.objectId})`,
          subtitle: `${det.damageGrade} | Err ±${det.positionalErrorEstimateM}m`,
          sx: dx,
          sy: dy,
          radius: 13
        });
      });
    }

    // 8. UAV Trajectory & Live Position
    if (state.layers.uavTrajectory && this.timelineFrames.length > 0) {
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.75)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      this.timelineFrames.forEach((f, idx) => {
        const [ux, uy] = this._enuToScreen(f.telemetry.trueUavEnu[0], f.telemetry.trueUavEnu[1]);
        if (idx === 0) ctx.moveTo(ux, uy);
        else ctx.lineTo(ux, uy);
      });
      ctx.stroke();

      const frame = this.timelineFrames[state.activeFrameIndex] || this.timelineFrames[0];
      if (frame) {
        const [ux, uy] = this._enuToScreen(frame.telemetry.trueUavEnu[0], frame.telemetry.trueUavEnu[1]);
        const yawRad = (frame.telemetry.orientation.yawDeg * Math.PI) / 180;
        ctx.save();
        ctx.translate(ux, uy);
        ctx.rotate(yawRad);
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.moveTo(0, -10);
        ctx.lineTo(7, 8);
        ctx.lineTo(0, 4);
        ctx.lineTo(-7, 8);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    // 9. Mode Badge
    ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
    ctx.fillRect(10, h - 32, 275, 22);
    ctx.fillStyle = '#38bdf8';
    ctx.font = '600 10px ui-monospace, monospace';
    ctx.fillText(
      `2D TACTICAL FALLBACK | WATER ${(BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM).toFixed(1)}m`,
      18,
      h - 17
    );
  }

  dispose() {
    this.canvas.remove();
  }
}

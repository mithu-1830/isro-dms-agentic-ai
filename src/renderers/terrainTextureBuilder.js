/**
 * Shared Hillshaded Satellite Terrain & Flood Texture Builder.
 * Eliminates duplicate pixel-shading loops across 3D WebGL, HD UAV Ortho, and 2D Canvas Fallback.
 */
import {
  GIS_NODES,
  GIS_ROADS,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';

const LIGHT_DIR = (() => {
  const lx = 0.56;
  const ly = 0.62;
  const lz = 0.55;
  const len = Math.hypot(lx, ly, lz);
  return [lx / len, ly / len, lz / len];
})();

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Renders a satellite terrain bitmap onto the target HTMLCanvasElement (creating one if omitted).
 * Supports EOS-04 C-Band SAR, Cartosat-3 Optical, and HySIS Hyperspectral modes,
 * plus optional flood contours, pre-disaster dry mask, and GIS road traces.
 */
export function renderSatelliteTerrainCanvas({
  canvas = null,
  size = 256,
  activeSatelliteLayer = 'sar',
  floodStageOffsetM = 0,
  cloudCoverActive = false,
  showFloodWater = true,
  highlightContours = false,
  includeRoads = false
}) {
  const outCanvas = canvas || document.createElement('canvas');
  outCanvas.width = size;
  outCanvas.height = size;
  const ctx = outCanvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;

  const isSar = activeSatelliteLayer === 'sar';
  const isHyper = activeSatelliteLayer === 'hyperspectral';
  const [lx, ly, lz] = LIGHT_DIR;

  for (let py = 0; py < size; py++) {
    const n = 400 - (py / (size - 1)) * 800;
    for (let px = 0; px < size; px++) {
      const e = -400 + (px / (size - 1)) * 800;
      const elev = getTerrainHeightEnu(e, n);
      const dEd = (getTerrainHeightEnu(e + 4, n) - getTerrainHeightEnu(e - 4, n)) / 8;
      const dNd = (getTerrainHeightEnu(e, n + 4) - getTerrainHeightEnu(e, n - 4)) / 8;

      const nx = -dEd;
      const ny = 1.0;
      const nz = -dNd;
      const nLen = Math.hypot(nx, ny, nz);
      const shade = Math.max(0.45, Math.min(1.25, ((nx * lx + ny * ly + nz * lz) / nLen) * 1.16));

      const depth = showFloodWater ? getFloodDepthAtEnu(e, n, floodStageOffsetM) : 0;
      const parcel = Math.sin(e * 0.065) * Math.cos(n * 0.065) > 0.35 ? 1.08 : 0.94;
      const micro = ((((px * 73856093) ^ (py * 19349663)) & 31) - 15) * 0.75;

      let r, g, b;
      if (isSar) {
        if (depth > 0.05) {
          r = 12;
          g = 28;
          b = 46;
        } else {
          const base = Math.max(38, Math.min(215, (84 + elev * 10) * shade + micro * 1.4));
          r = base * 0.88;
          g = base * 1.02;
          b = base * 1.12;
        }
      } else if (isHyper) {
        if (depth > 0.05) {
          r = 14;
          g = Math.max(46, 114 - depth * 18);
          b = Math.min(248, 152 + depth * 35);
        } else {
          r = (70 + elev * 7) * shade * parcel;
          g = Math.min(220, (126 + elev * 10) * shade * parcel);
          b = 62 * shade;
        }
      } else {
        if (depth > 0.05) {
          const shallow = Math.max(0, 1 - depth / 1.4);
          r = 34 + shallow * 35;
          g = 78 + shallow * 22;
          b = 104 - shallow * 11;
        } else if (elev < 1.2) {
          r = (68 + elev * 8) * shade + micro;
          g = (92 + elev * 9) * shade + micro;
          b = (56 + elev * 4) * shade;
        } else {
          r = (50 + elev * 5.5) * shade * parcel + micro;
          g = Math.min(168, (94 + elev * 7.5) * shade * parcel + micro);
          b = (48 + elev * 3.5) * shade;
        }

        if (cloudCoverActive) {
          const cloud = 0.42 * (0.5 + 0.5 * Math.sin(e * 0.011 + 0.6) * Math.cos(n * 0.01));
          r = r * (1 - cloud) + 228 * cloud;
          g = g * (1 - cloud) + 235 * cloud;
          b = b * (1 - cloud) + 244 * cloud;
        }
      }

      if (highlightContours && showFloodWater && Math.abs(depth - 0.14) < 0.11) {
        r = 56;
        g = 189;
        b = 248;
      }

      const idx = (py * size + px) * 4;
      data[idx] = clampByte(r);
      data[idx + 1] = clampByte(g);
      data[idx + 2] = clampByte(b);
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);

  if (includeRoads) {
    const nodeMap = new Map(GIS_NODES.map((nd) => [nd.id, nd]));
    ctx.lineCap = 'round';
    GIS_ROADS.forEach((rd) => {
      const a = nodeMap.get(rd.from);
      const b = nodeMap.get(rd.to);
      if (!a || !b) return;
      const ax = ((a.enu[0] + 400) / 800) * size;
      const ay = ((400 - a.enu[1]) / 800) * size;
      const bx = ((b.enu[0] + 400) / 800) * size;
      const by = ((400 - b.enu[1]) / 800) * size;
      ctx.strokeStyle = rd.roadClass === 'bridge' ? 'rgba(203,213,225,0.85)' : 'rgba(71,85,105,0.78)';
      ctx.lineWidth = rd.roadClass === 'highway' ? 5 : 3.5;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
    });
  }

  return outCanvas;
}

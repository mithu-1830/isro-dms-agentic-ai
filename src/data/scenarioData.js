/**
 * ISRO DMSP Periyar Basin Flood Corridor Scenario Dataset
 * Includes DEM terrain elevation, multi-temporal UAV flight keyframes, camera intrinsics,
 * GIS road network, critical facilities, population grid, rescue assets, and ground-truth objects.
 */
import { enuToGeodetic, projectEnuToPixel } from '../core/georeferencing.js';

export const MISSION_ORIGIN = { lat: 10.1076, lon: 76.3516, alt: 12.0 };
export const BASE_FLOOD_LEVEL_ENU_M = 2.4; // Base river flood stage above local datum (meters)

export const CAMERA_INTRINSICS = {
  width: 1280,
  height: 720,
  fx: 1050,
  fy: 1050,
  cx: 640,
  cy: 360,
  sensorWidthMm: 35.9,
  sensorHeightMm: 24.0,
  focalLengthMm: 29.4
};

export const CAMERA_DISTORTION = {
  k1: -0.078,
  k2: 0.021,
  p1: 0.0009,
  p2: -0.0007,
  k3: -0.003
};

// Realistic systematic uncalibrated boresight drift (deg) that GCP calibration solves
export const TRUE_BORESIGHT_DRIFT = {
  dRollDeg: 1.85,
  dPitchDeg: -2.95,
  dYawDeg: 3.10
};

/**
 * Deterministic Terrain Digital Elevation Model (DEM) in local ENU meters.
 * River flows meandering SW -> NE across the central basin.
 * North-West and South-East flanks rise onto safe higher ground (hospital & shelters).
 */
export function getTerrainHeightEnu(e, n) {
  // Meandering river centerline: e_river(n)
  const riverCenterE = 45 * Math.sin(n * 0.0075) + 0.18 * n;
  const distToRiver = Math.abs(e - riverCenterE);

  // Riverbed channel depth
  const channel = -3.8 * Math.exp(-(distToRiver * distToRiver) / (58 * 58));

  // Gentle basin slope rising away from the floodplain
  const basinRise = 0.011 * Math.max(0, distToRiver - 65) + 0.000018 * distToRiver * distToRiver;

  // Higher ground ridge in NW (District Hospital) & SE (Relief Camp & Helipad)
  const nwRidge = 7.2 * Math.exp(-(((e + 290) ** 2 + (n - 210) ** 2) / (155 ** 2)));
  const seRidge = 6.5 * Math.exp(-(((e - 300) ** 2 + (n + 210) ** 2) / (165 ** 2)));

  // Bridge causeway embankment crossing river near n = -10
  const bridgeCauseway =
    distToRiver < 95 ? 2.1 * Math.exp(-(((n + 10) ** 2) / (20 ** 2))) : 0;

  // Natural micro-undulation
  const micro = 0.35 * Math.sin(e * 0.022) * Math.cos(n * 0.019);

  return Number((channel + basinRise + nwRidge + seRidge + bridgeCauseway + micro).toFixed(3));
}

/**
 * Computes flood water depth (meters) at (e, n) for a given flood stage offset.
 */
export function getFloodDepthAtEnu(e, n, floodStageOffsetM = 0) {
  const waterSurfaceZ = BASE_FLOOD_LEVEL_ENU_M + floodStageOffsetM;
  const terrainZ = getTerrainHeightEnu(e, n);
  return Math.max(0, waterSurfaceZ - terrainZ);
}

/**
 * Ground-truth objects across the disaster corridor (ENU meters + physical dimensions).
 */
export const GROUND_TRUTH_OBJECTS = [
  // Stranded civilians on rooftops & bridge embankment
  { id: 'PER-01', objectClass: 'person', label: 'Stranded Group A (Rooftop)', count: 4, enu: [-22, -62, 0], heightM: 1.7, widthM: 1.6, cluster: 'Aluva Ward-4' },
  { id: 'PER-02', objectClass: 'person', label: 'Civilians on Submerged Veranda', count: 3, enu: [38, -95, 0], heightM: 1.7, widthM: 1.4, cluster: 'Aluva Ward-4' },
  { id: 'PER-03', objectClass: 'person', label: 'Bridge Embankment Evacuees', count: 5, enu: [-14, -8, 0], heightM: 1.7, widthM: 2.0, cluster: 'Aluva Bridge' },
  { id: 'PER-04', objectClass: 'person', label: 'Isolated Elderly Resident', count: 2, enu: [66, 82, 0], heightM: 1.7, widthM: 1.2, cluster: 'Periyar East Bank' },
  { id: 'PER-05', objectClass: 'person', label: 'Trapped Family (Market Roof)', count: 6, enu: [-68, 128, 0], heightM: 1.7, widthM: 2.2, cluster: 'Market Junction' },
  { id: 'PER-06', objectClass: 'person', label: 'Power Substation Crew', count: 2, enu: [115, 25, 0], heightM: 1.7, widthM: 1.3, cluster: '110kV Substation' },

  // Vehicles (submerged / stalled / emergency)
  { id: 'VEH-01', objectClass: 'vehicle', label: 'Stalled Bus on Causeway', enu: [18, -12, 0], heightM: 3.1, widthM: 4.5, cluster: 'Aluva Bridge' },
  { id: 'VEH-02', objectClass: 'vehicle', label: 'Submerged Ambulance', enu: [-58, -52, 0], heightM: 2.4, widthM: 3.6, cluster: 'Aluva Ward-4' },
  { id: 'VEH-03', objectClass: 'vehicle', label: 'Stranded Cargo Truck', enu: [94, -88, 0], heightM: 2.9, widthM: 4.4, cluster: 'Canal Link Rd' },
  { id: 'VEH-04', objectClass: 'vehicle', label: 'Flooded Sedan Cluster', enu: [-88, 96, 0], heightM: 1.6, widthM: 3.2, cluster: 'Market Junction' },
  { id: 'VEH-05', objectClass: 'vehicle', label: 'NDRF Reconnaissance Van', enu: [-215, 165, 0], heightM: 2.2, widthM: 3.8, cluster: 'NH-544 Approach' },

  // Buildings (residential, market, clinic, substation)
  { id: 'BLD-01', objectClass: 'building', label: 'Ward-4 Residential Block', enu: [-25, -66, 0], heightM: 8.5, widthM: 18, cluster: 'Aluva Ward-4', floors: 2 },
  { id: 'BLD-02', objectClass: 'building', label: 'Periyar Riverside Clinic', enu: [42, -98, 0], heightM: 7.2, widthM: 16, cluster: 'Aluva Ward-4', floors: 2 },
  { id: 'BLD-03', objectClass: 'building', label: 'Aluva Wholesale Market', enu: [-72, 132, 0], heightM: 9.0, widthM: 24, cluster: 'Market Junction', floors: 2 },
  { id: 'BLD-04', objectClass: 'building', label: 'East Bank Primary School', enu: [70, 86, 0], heightM: 8.0, widthM: 20, cluster: 'Periyar East Bank', floors: 2 },
  { id: 'BLD-05', objectClass: 'building', label: '110kV Grid Substation', enu: [122, 28, 0], heightM: 7.5, widthM: 22, cluster: '110kV Substation', floors: 1 },
  { id: 'BLD-06', objectClass: 'building', label: 'District General Hospital', enu: [-285, 205, 0], heightM: 14.0, widthM: 34, cluster: 'NW High Ground', floors: 4 },
  { id: 'BLD-07', objectClass: 'building', label: 'Relief Shelter (High School)', enu: [285, -195, 0], heightM: 10.5, widthM: 28, cluster: 'SE High Ground', floors: 3 }
].map((obj) => ({
  ...obj,
  enu: [obj.enu[0], obj.enu[1], getTerrainHeightEnu(obj.enu[0], obj.enu[1])]
}));

/**
 * GIS Road Network Graph (nodes in ENU + road segments).
 */
export const GIS_NODES = [
  { id: 'N_HOSP', name: 'District General Hospital', enu: [-285, 205], type: 'facility' },
  { id: 'N_NH544', name: 'NH-544 Northern Junction', enu: [-215, 165], type: 'junction' },
  { id: 'N_MKT', name: 'Market Junction', enu: [-72, 132], type: 'junction' },
  { id: 'N_BR_W', name: 'Aluva Bridge West', enu: [-95, -10], type: 'junction' },
  { id: 'N_BR_E', name: 'Aluva Bridge East', enu: [95, -10], type: 'junction' },
  { id: 'N_W4', name: 'Aluva Ward-4 Sector', enu: [-25, -66], type: 'zone' },
  { id: 'N_CLINIC', name: 'Riverside Clinic Sector', enu: [42, -98], type: 'zone' },
  { id: 'N_EAST', name: 'Periyar East Bank', enu: [70, 86], type: 'zone' },
  { id: 'N_SUB', name: '110kV Substation', enu: [122, 28], type: 'facility' },
  { id: 'N_SHELTER', name: 'SE Relief Shelter & Helipad', enu: [285, -195], type: 'facility' },
  { id: 'N_BYPASS_S', name: 'Southern Elevated Bypass', enu: [110, -210], type: 'junction' }
].map((node) => ({
  ...node,
  enu: [node.enu[0], node.enu[1], getTerrainHeightEnu(node.enu[0], node.enu[1])],
  wgs84: enuToGeodetic(node.enu[0], node.enu[1], getTerrainHeightEnu(node.enu[0], node.enu[1]), MISSION_ORIGIN)
}));

export const GIS_ROADS = [
  { id: 'R1', name: 'NH-544 Hospital Link', from: 'N_HOSP', to: 'N_NH544', roadClass: 'highway', blockedByDebris: false },
  { id: 'R2', name: 'Market Arterial Road', from: 'N_NH544', to: 'N_MKT', roadClass: 'arterial', blockedByDebris: false },
  { id: 'R3', name: 'West Riverfront Road', from: 'N_MKT', to: 'N_BR_W', roadClass: 'arterial', blockedByDebris: false },
  { id: 'R4', name: 'Aluva Bridge Causeway', from: 'N_BR_W', to: 'N_BR_E', roadClass: 'bridge', blockedByDebris: true },
  { id: 'R5', name: 'Ward-4 Approach', from: 'N_BR_W', to: 'N_W4', roadClass: 'local', blockedByDebris: false },
  { id: 'R6', name: 'Canal Link Road', from: 'N_W4', to: 'N_CLINIC', roadClass: 'local', blockedByDebris: false },
  { id: 'R7', name: 'East Bank Substation Rd', from: 'N_BR_E', to: 'N_SUB', roadClass: 'arterial', blockedByDebris: false },
  { id: 'R8', name: 'East School Access', from: 'N_SUB', to: 'N_EAST', roadClass: 'local', blockedByDebris: false },
  { id: 'R9', name: 'SE Relief Highway', from: 'N_BR_E', to: 'N_SHELTER', roadClass: 'highway', blockedByDebris: false },
  { id: 'R10', name: 'Southern Elevated Bypass', from: 'N_CLINIC', to: 'N_BYPASS_S', roadClass: 'arterial', blockedByDebris: false },
  { id: 'R11', name: 'Bypass to Relief Shelter', from: 'N_BYPASS_S', to: 'N_SHELTER', roadClass: 'highway', blockedByDebris: false }
];

export const CRITICAL_FACILITIES = [
  {
    id: 'FAC-HOSP',
    name: 'District General Hospital',
    category: 'hospital',
    capacity: '420 beds | Trauma ICU',
    enu: [-285, 205, getTerrainHeightEnu(-285, 205)],
    nodeId: 'N_HOSP'
  },
  {
    id: 'FAC-SUB',
    name: '110kV Grid Substation',
    category: 'power_grid',
    capacity: '65 MW Feeder',
    enu: [122, 28, getTerrainHeightEnu(122, 28)],
    nodeId: 'N_SUB'
  },
  {
    id: 'FAC-SHELTER',
    name: 'High School Relief Camp',
    category: 'shelter',
    capacity: '1,200 evacuees',
    enu: [285, -195, getTerrainHeightEnu(285, -195)],
    nodeId: 'N_SHELTER'
  },
  {
    id: 'FAC-HELIPAD',
    name: 'NDRF Staging Helipad',
    category: 'helipad',
    capacity: 'HAL Dhruv / Mi-17',
    enu: [315, -165, getTerrainHeightEnu(315, -165)],
    nodeId: 'N_SHELTER'
  }
].map((f) => ({
  ...f,
  wgs84: enuToGeodetic(f.enu[0], f.enu[1], f.enu[2], MISSION_ORIGIN)
}));

export const RESCUE_RESOURCES = [
  { id: 'RES-BOAT-1', name: 'NDRF Swift-Water Boat Alpha', type: 'boat', baseNode: 'N_BR_W', enu: [-105, -22, 3], speedKmh: 28, capacityPeople: 12, status: 'standby' },
  { id: 'RES-BOAT-2', name: 'NDRF Gemini Craft Bravo', type: 'boat', baseNode: 'N_SHELTER', enu: [265, -180, 6], speedKmh: 25, capacityPeople: 10, status: 'standby' },
  { id: 'RES-AMPH-1', name: 'Amphibious Rescue Truck (Sherp)', type: 'amphibious', baseNode: 'N_NH544', enu: [-215, 165, 5], speedKmh: 35, capacityPeople: 16, maxWaterDepthM: 1.6, status: 'standby' },
  { id: 'RES-HELI-1', name: 'IAF HAL Dhruv Airlift', type: 'helicopter', baseNode: 'N_SHELTER', enu: [315, -165, 9], speedKmh: 185, capacityPeople: 8, status: 'standby' },
  { id: 'RES-AMB-1', name: 'Mobile Trauma Ambulance Unit', type: 'ambulance', baseNode: 'N_HOSP', enu: [-285, 205, 9], speedKmh: 50, capacityPeople: 4, maxWaterDepthM: 0.35, status: 'standby' }
];

export const POPULATION_CLUSTERS = [
  { id: 'POP-1', name: 'Aluva Ward-4', enu: [-25, -70], densityPerKm2: 6800, estimatedAffected: 420 },
  { id: 'POP-2', name: 'Market Junction', enu: [-72, 132], densityPerKm2: 5400, estimatedAffected: 310 },
  { id: 'POP-3', name: 'Periyar East Bank', enu: [70, 86], densityPerKm2: 3900, estimatedAffected: 195 },
  { id: 'POP-4', name: 'Canal Link Settlement', enu: [42, -98], densityPerKm2: 4600, estimatedAffected: 240 }
];

function deterministicNoise(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

/**
 * Generates 49 synchronized UAV flight keyframes (t = 0..48s) sweeping over the flooded basin,
 * along with realistic raw telemetry + camera-projected bounding boxes for visible objects.
 */
export function generateUavTimeline() {
  const frames = [];
  const totalSec = 48;

  for (let t = 0; t <= totalSec; t++) {
    const u = t / totalSec;
    // S-curve aerial reconnaissance sweep from South-West over river -> Bridge -> Market -> East Bank
    const e = -135 + 280 * u + 48 * Math.sin(u * Math.PI * 2.1);
    const n = -160 + 315 * u;
    const terrainUnder = getTerrainHeightEnu(e, n);
    const altEnu = Math.max(115, terrainUnder + 118 + 6 * Math.sin(u * Math.PI * 3));

    // Look slightly ahead along the river valley
    const uNext = Math.min(1, u + 0.04);
    const eNext = -135 + 280 * uNext + 48 * Math.sin(uNext * Math.PI * 2.1);
    const nNext = -160 + 315 * uNext;
    const headingRad = Math.atan2(eNext - e, nNext - n);
    const yawDeg = (headingRad * 180) / Math.PI;

    const pitchDeg = 1.8 * Math.sin(t * 0.45);
    const rollDeg = 2.6 * Math.cos(t * 0.35);

    // Raw sensor telemetry includes small realistic GNSS/IMU noise + systematic boresight drift
    const gnssNoiseE = deterministicNoise(t * 3 + 1) * 0.85;
    const gnssNoiseN = deterministicNoise(t * 3 + 2) * 0.85;
    const gnssNoiseU = deterministicNoise(t * 3 + 3) * 1.1;

    const trueUavEnu = [e, n, altEnu];
    const measuredUavEnu = [e + gnssNoiseE, n + gnssNoiseN, altEnu + gnssNoiseU];
    const gnssWgs84 = enuToGeodetic(measuredUavEnu[0], measuredUavEnu[1], measuredUavEnu[2], MISSION_ORIGIN);

    const orientation = {
      rollDeg: Number((rollDeg - TRUE_BORESIGHT_DRIFT.dRollDeg + deterministicNoise(t * 5 + 1) * 0.18).toFixed(3)),
      pitchDeg: Number((pitchDeg - TRUE_BORESIGHT_DRIFT.dPitchDeg + deterministicNoise(t * 5 + 2) * 0.18).toFixed(3)),
      yawDeg: Number((yawDeg - TRUE_BORESIGHT_DRIFT.dYawDeg + deterministicNoise(t * 5 + 3) * 0.22).toFixed(3))
    };

    const gimbal = {
      pitchDeg: -50 + 3 * Math.sin(t * 0.25),
      yawDeg: 0
    };

    const telemetry = {
      frameIndex: t,
      timestamp: new Date(Date.UTC(2026, 11, 1, 4, 10, t)).toISOString(),
      missionTimeSec: t,
      trueUavEnu,
      uavEnu: measuredUavEnu,
      gnss: {
        lat: Number(gnssWgs84[0].toFixed(7)),
        lon: Number(gnssWgs84[1].toFixed(7)),
        altM: Number(gnssWgs84[2].toFixed(2))
      },
      orientation,
      gimbal,
      intrinsics: CAMERA_INTRINSICS,
      distortion: CAMERA_DISTORTION,
      uncertainties: {
        gnssHorizM: 1.1,
        gnssVertM: 1.6,
        attitudeDeg: 0.32,
        pixelPx: 2.2
      },
      batteryPct: Number((94 - t * 0.28).toFixed(1)),
      groundSpeedMs: 11.4,
      linkStatus: 'EDGE-5G/SATCOM'
    };

    // Project ground-truth objects using TRUE UAV pose so bounding boxes match physical reality
    const trueOrientation = {
      rollDeg: orientation.rollDeg + TRUE_BORESIGHT_DRIFT.dRollDeg,
      pitchDeg: orientation.pitchDeg + TRUE_BORESIGHT_DRIFT.dPitchDeg,
      yawDeg: orientation.yawDeg + TRUE_BORESIGHT_DRIFT.dYawDeg
    };

    const frameDetections = [];
    GROUND_TRUTH_OBJECTS.forEach((obj, idx) => {
      const footProj = projectEnuToPixel(
        obj.enu,
        trueUavEnu,
        trueOrientation,
        gimbal,
        CAMERA_INTRINSICS,
        CAMERA_DISTORTION
      );
      if (!footProj) return;
      if (
        footProj.u < 40 ||
        footProj.u > CAMERA_INTRINSICS.width - 40 ||
        footProj.v < 45 ||
        footProj.v > CAMERA_INTRINSICS.height - 30
      ) {
        return;
      }

      const topProj = projectEnuToPixel(
        [obj.enu[0], obj.enu[1], obj.enu[2] + obj.heightM],
        trueUavEnu,
        trueOrientation,
        gimbal,
        CAMERA_INTRINSICS,
        CAMERA_DISTORTION
      );
      const pxHeight = topProj ? Math.max(16, Math.abs(footProj.v - topProj.v)) : 24;
      const pxWidth = Math.max(
        16,
        (obj.widthM / Math.max(25, footProj.depthM)) * CAMERA_INTRINSICS.fx
      );

      // Small detector bbox jitter (1-2px)
      const jU = deterministicNoise(t * 17 + idx) * 1.4;
      const jV = deterministicNoise(t * 19 + idx) * 1.4;

      const xMin = Math.max(0, Math.round(footProj.u - pxWidth * 0.5 + jU));
      const xMax = Math.min(CAMERA_INTRINSICS.width, Math.round(footProj.u + pxWidth * 0.5 + jU));
      const yMax = Math.min(CAMERA_INTRINSICS.height, Math.round(footProj.v + jV));
      const yMin = Math.max(0, Math.round(yMax - pxHeight));

      const baseConf = obj.objectClass === 'building' ? 0.94 : obj.objectClass === 'vehicle' ? 0.89 : 0.86;
      const confidence = Number(
        Math.min(0.99, baseConf + 0.04 * Math.abs(deterministicNoise(t + idx * 7))).toFixed(2)
      );

      frameDetections.push({
        detectionId: `${obj.id}-F${String(t).padStart(2, '0')}`,
        objectId: obj.id,
        objectClass: obj.objectClass,
        label: obj.label,
        cluster: obj.cluster,
        count: obj.count || 1,
        confidence,
        bbox: [xMin, yMin, xMax, yMax],
        truthEnu: obj.enu,
        truthWgs84: enuToGeodetic(obj.enu[0], obj.enu[1], obj.enu[2], MISSION_ORIGIN),
        frameIndex: t,
        timestamp: telemetry.timestamp
      });
    });

    frames.push({
      telemetry,
      detections: frameDetections
    });
  }

  return frames;
}

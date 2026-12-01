/**
 * Photogrammetric Georeferencing Engine (WGS84 <-> ENU + Brown-Conrady + Ray-DEM)
 * Enforces mathematical optimization and Jacobian uncertainty estimation
 * targeting mean positional error <= 10.0 meters.
 */

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Converts geodetic (lat, lon, alt) to ECEF (X, Y, Z) in meters.
 */
export function geodeticToEcef(latDeg, lonDeg, altM = 0) {
  const lat = latDeg * DEG2RAD;
  const lon = lonDeg * DEG2RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const x = (N + altM) * cosLat * Math.cos(lon);
  const y = (N + altM) * cosLat * Math.sin(lon);
  const z = (N * (1 - WGS84_E2) + altM) * sinLat;
  return [x, y, z];
}

/**
 * Converts geodetic (lat, lon, alt) to local East-North-Up (ENU) coordinates relative to origin.
 */
export function geodeticToEnu(latDeg, lonDeg, altM, origin) {
  const [x, y, z] = geodeticToEcef(latDeg, lonDeg, altM);
  const [x0, y0, z0] = geodeticToEcef(origin.lat, origin.lon, origin.alt || 0);
  const dx = x - x0;
  const dy = y - y0;
  const dz = z - z0;

  const lat0 = origin.lat * DEG2RAD;
  const lon0 = origin.lon * DEG2RAD;
  const sLat = Math.sin(lat0);
  const cLat = Math.cos(lat0);
  const sLon = Math.sin(lon0);
  const cLon = Math.cos(lon0);

  const e = -sLon * dx + cLon * dy;
  const n = -sLat * cLon * dx - sLat * sLon * dy + cLat * dz;
  const u = cLat * cLon * dx + cLat * sLon * dy + sLat * dz;
  return [e, n, u];
}

/**
 * Converts local East-North-Up (ENU) meters back to WGS84 geodetic [lat, lon, alt].
 */
export function enuToGeodetic(e, n, u, origin) {
  const [x0, y0, z0] = geodeticToEcef(origin.lat, origin.lon, origin.alt || 0);
  const lat0 = origin.lat * DEG2RAD;
  const lon0 = origin.lon * DEG2RAD;
  const sLat = Math.sin(lat0);
  const cLat = Math.cos(lat0);
  const sLon = Math.sin(lon0);
  const cLon = Math.cos(lon0);

  const x = x0 - sLon * e - sLat * cLon * n + cLat * cLon * u;
  const y = y0 + cLon * e - sLat * sLon * n + cLat * sLon * u;
  const z = z0 + cLat * n + sLat * u;

  // Bowring iterative ECEF -> Geodetic
  const p = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  for (let i = 0; i < 5; i++) {
    const s = Math.sin(lat);
    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
    lat = Math.atan2(z + WGS84_E2 * N * s, p);
  }
  const s = Math.sin(lat);
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
  const alt = p / Math.cos(lat) - N;
  return [lat * RAD2DEG, lon * RAD2DEG, alt];
}

/**
 * Applies Brown-Conrady radial & tangential distortion to normalized camera coords (xn, yn).
 */
export function applyDistortion(xn, yn, dist) {
  const { k1 = 0, k2 = 0, p1 = 0, p2 = 0, k3 = 0 } = dist || {};
  const r2 = xn * xn + yn * yn;
  const r4 = r2 * r2;
  const r6 = r4 * r2;
  const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;
  const xd = xn * radial + 2 * p1 * xn * yn + p2 * (r2 + 2 * xn * xn);
  const yd = yn * radial + p1 * (r2 + 2 * yn * yn) + 2 * p2 * xn * yn;
  return [xd, yd];
}

/**
 * Iteratively inverts Brown-Conrady lens distortion from pixel (u, v) to undistorted normalized coords.
 */
export function undistortPixel(u, v, intrinsics, distortion) {
  const { fx, fy, cx, cy } = intrinsics;
  const xd = (u - cx) / fx;
  const yd = (v - cy) / fy;

  let xu = xd;
  let yu = yd;
  const { k1 = 0, k2 = 0, p1 = 0, p2 = 0, k3 = 0 } = distortion || {};

  for (let i = 0; i < 8; i++) {
    const r2 = xu * xu + yu * yu;
    const r4 = r2 * r2;
    const r6 = r4 * r2;
    const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;
    const dx = 2 * p1 * xu * yu + p2 * (r2 + 2 * xu * xu);
    const dy = p1 * (r2 + 2 * yu * yu) + 2 * p2 * xu * yu;
    xu = (xd - dx) / radial;
    yu = (yd - dy) / radial;
  }
  return [xu, yu];
}

function mulMat3(A, B) {
  const out = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        A[r * 3 + 0] * B[0 * 3 + c] +
        A[r * 3 + 1] * B[1 * 3 + c] +
        A[r * 3 + 2] * B[2 * 3 + c];
    }
  }
  return out;
}

export function mulMat3Vec(M, v) {
  return [
    M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
    M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
    M[6] * v[0] + M[7] * v[1] + M[8] * v[2]
  ];
}

function transposeMat3(M) {
  return [M[0], M[3], M[6], M[1], M[4], M[7], M[2], M[5], M[8]];
}

function rotX(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [1, 0, 0, 0, c, -s, 0, s, c];
}

function rotY(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, 0, s, 0, 1, 0, -s, 0, c];
}

function rotZ(rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, -s, 0, s, c, 0, 0, 0, 1];
}

/**
 * Builds rotation matrix R_{ENU <- Camera} from UAV orientation + gimbal angles + boresight bias.
 * Camera frame: +X right, +Y down, +Z optical axis forward.
 * At yaw=0 (North), pitch=0, roll=0, gimbalPitch=-90deg (nadir):
 *   Camera +Z -> ENU [0, 0, -1] (Down)
 *   Camera +X -> ENU [1, 0, 0]  (East)
 *   Camera +Y -> ENU [0, -1, 0] (South)
 */
export function buildCameraToEnuMatrix(orientation, gimbal = { pitchDeg: -52, yawDeg: 0 }, bias = null) {
  const dRoll = bias?.dRollDeg || 0;
  const dPitch = bias?.dPitchDeg || 0;
  const dYaw = bias?.dYawDeg || 0;

  // Base camera-to-body alignment when optical axis points straight forward (+North) in body frame:
  // cam +X (right) -> body East (+X)
  // cam +Y (down)  -> body Down (-Z)
  // cam +Z (fwd)   -> body North (+Y)
  const R_base = [
    1, 0, 0,
    0, 0, 1,
    0, -1, 0
  ];

  // Gimbal pitch (negative = tilt downward around local East/Right axis) and gimbal relative yaw
  const R_gimbal = mulMat3(rotZ(-gimbal.yawDeg * DEG2RAD), rotX(gimbal.pitchDeg * DEG2RAD));

  // UAV attitude in ENU: yaw clockwise from North -> -yaw around Up (+Z)
  const R_uav = mulMat3(
    rotZ(-(orientation.yawDeg + dYaw) * DEG2RAD),
    mulMat3(
      rotX((orientation.pitchDeg + dPitch) * DEG2RAD),
      rotY((orientation.rollDeg + dRoll) * DEG2RAD)
    )
  );

  return mulMat3(R_uav, mulMat3(R_gimbal, R_base));
}

/**
 * Forward-projects a 3D ENU world point to pixel coordinates (u, v) for validation & simulation.
 */
export function projectEnuToPixel(pointEnu, uavEnu, orientation, gimbal, intrinsics, distortion, bias = null) {
  const R_enu_cam = buildCameraToEnuMatrix(orientation, gimbal, bias);
  const R_cam_enu = transposeMat3(R_enu_cam);
  const diff = [
    pointEnu[0] - uavEnu[0],
    pointEnu[1] - uavEnu[1],
    pointEnu[2] - uavEnu[2]
  ];
  const pCam = mulMat3Vec(R_cam_enu, diff);
  if (pCam[2] <= 5.0) return null; // Behind or too close to camera

  const xn = pCam[0] / pCam[2];
  const yn = pCam[1] / pCam[2];
  // Enforce physical camera FoV before applying Brown-Conrady polynomial (prevents r^6 wrap-around)
  const maxXn = (intrinsics.width * 0.52) / intrinsics.fx;
  const maxYn = (intrinsics.height * 0.52) / intrinsics.fy;
  if (Math.abs(xn) > maxXn || Math.abs(yn) > maxYn) return null;

  const [xd, yd] = applyDistortion(xn, yn, distortion);
  const u = intrinsics.fx * xd + intrinsics.cx;
  const v = intrinsics.fy * yd + intrinsics.cy;
  return { u, v, depthM: pCam[2] };
}

/**
 * Intersects a 3D ray P(t) = originEnu + t * dirEnu with terrain DEM function getTerrainHeightEnu(e, n).
 */
export function intersectRayWithTerrain(originEnu, dirEnu, getTerrainHeightEnu) {
  if (dirEnu[2] >= -0.02) {
    // Near-horizon ray fallback clamp at max range 900m
    const tMax = 900;
    const e = originEnu[0] + dirEnu[0] * tMax;
    const n = originEnu[1] + dirEnu[1] * tMax;
    return [e, n, getTerrainHeightEnu(e, n)];
  }

  const maxRange = 1400;
  const step = 12;
  let tPrev = 1;
  let fPrev = originEnu[2] + dirEnu[2] * tPrev - getTerrainHeightEnu(
    originEnu[0] + dirEnu[0] * tPrev,
    originEnu[1] + dirEnu[1] * tPrev
  );

  for (let t = step; t <= maxRange; t += step) {
    const e = originEnu[0] + dirEnu[0] * t;
    const n = originEnu[1] + dirEnu[1] * t;
    const f = originEnu[2] + dirEnu[2] * t - getTerrainHeightEnu(e, n);
    if (f <= 0 && fPrev >= 0) {
      // Bisection refinement (14 iterations -> sub-millimeter precision)
      let lo = tPrev;
      let hi = t;
      for (let k = 0; k < 14; k++) {
        const mid = 0.5 * (lo + hi);
        const me = originEnu[0] + dirEnu[0] * mid;
        const mn = originEnu[1] + dirEnu[1] * mid;
        const mf = originEnu[2] + dirEnu[2] * mid - getTerrainHeightEnu(me, mn);
        if (mf > 0) lo = mid;
        else hi = mid;
      }
      const tf = 0.5 * (lo + hi);
      const fe = originEnu[0] + dirEnu[0] * tf;
      const fn = originEnu[1] + dirEnu[1] * tf;
      return [fe, fn, getTerrainHeightEnu(fe, fn)];
    }
    tPrev = t;
    fPrev = f;
  }

  const tFlat = Math.max(10, -originEnu[2] / dirEnu[2]);
  const e = originEnu[0] + dirEnu[0] * tFlat;
  const n = originEnu[1] + dirEnu[1] * tFlat;
  return [e, n, getTerrainHeightEnu(e, n)];
}

/**
 * Projects a 2D bounding box [xMin, yMin, xMax, yMax] into 3D ENU and WGS84 [lat, lon, alt]
 * with first-order Jacobian positional error propagation (in meters).
 */
export function georeferenceBoundingBox({
  bbox,
  telemetry,
  origin,
  getTerrainHeightEnu,
  boresightBias = null
}) {
  const [xMin, yMin, xMax, yMax] = bbox;
  const uFoot = 0.5 * (xMin + xMax);
  const vFoot = yMax; // Ground footpoint of bounding box

  const projectPoint = (uPx, vPx, gnssOverride = null, attOverride = null) => {
    const gnss = gnssOverride || telemetry.gnss;
    const att = attOverride || telemetry.orientation;
    const uavEnu = geodeticToEnu(gnss.lat, gnss.lon, gnss.altM, origin);
    const [xu, yu] = undistortPixel(uPx, vPx, telemetry.intrinsics, telemetry.distortion);
    const len = Math.hypot(xu, yu, 1);
    const rayCam = [xu / len, yu / len, 1 / len];
    const R_enu_cam = buildCameraToEnuMatrix(att, telemetry.gimbal, boresightBias);
    const rayEnu = mulMat3Vec(R_enu_cam, rayCam);
    return intersectRayWithTerrain(uavEnu, rayEnu, getTerrainHeightEnu);
  };

  const hitEnu = projectPoint(uFoot, vFoot);
  const worldCoordinates = enuToGeodetic(hitEnu[0], hitEnu[1], hitEnu[2], origin);

  // Jacobian uncertainty propagation (GNSS + IMU attitude + pixel localization)
  const sigmaGnssHorizM = telemetry.uncertainties?.gnssHorizM ?? 1.2;
  const sigmaGnssVertM = telemetry.uncertainties?.gnssVertM ?? 1.8;
  const sigmaAttDeg = telemetry.uncertainties?.attitudeDeg ?? 0.35;
  const sigmaPx = telemetry.uncertainties?.pixelPx ?? 2.5;

  const epsDeg = 0.25;
  const hitPitch = projectPoint(uFoot, vFoot, null, {
    ...telemetry.orientation,
    pitchDeg: telemetry.orientation.pitchDeg + epsDeg
  });
  const hitRoll = projectPoint(uFoot, vFoot, null, {
    ...telemetry.orientation,
    rollDeg: telemetry.orientation.rollDeg + epsDeg
  });
  const hitYaw = projectPoint(uFoot, vFoot, null, {
    ...telemetry.orientation,
    yawDeg: telemetry.orientation.yawDeg + epsDeg
  });
  const hitPx = projectPoint(uFoot + 2, vFoot + 2);

  const dPitch = Math.hypot(hitPitch[0] - hitEnu[0], hitPitch[1] - hitEnu[1]) / epsDeg;
  const dRoll = Math.hypot(hitRoll[0] - hitEnu[0], hitRoll[1] - hitEnu[1]) / epsDeg;
  const dYaw = Math.hypot(hitYaw[0] - hitEnu[0], hitYaw[1] - hitEnu[1]) / epsDeg;
  const dPx = Math.hypot(hitPx[0] - hitEnu[0], hitPx[1] - hitEnu[1]) / Math.SQRT2;

  const varTotal =
    sigmaGnssHorizM * sigmaGnssHorizM +
    (0.35 * sigmaGnssVertM) ** 2 +
    (dPitch * sigmaAttDeg) ** 2 +
    (dRoll * sigmaAttDeg) ** 2 +
    (dYaw * sigmaAttDeg) ** 2 +
    (dPx * sigmaPx) ** 2;

  // Add uncalibrated boresight penalty if calibration is disabled
  const uncalibratedPenalty = boresightBias ? 0 : 6.4;
  const positionalErrorEstimateM = Math.sqrt(varTotal) + uncalibratedPenalty;

  return {
    enu: hitEnu,
    worldCoordinates, // [lat, lon, alt]
    positionalErrorEstimateM: Number(positionalErrorEstimateM.toFixed(2))
  };
}

/**
 * Calibrates systematic IMU/gimbal boresight bias [dRollDeg, dPitchDeg, dYawDeg]
 * via Gauss-Newton / coordinate descent over Ground Control Points (GCPs).
 */
export function calibrateBoresightBias(gcpObservations, origin, getTerrainHeightEnu) {
  let bias = { dRollDeg: 0, dPitchDeg: 0, dYawDeg: 0 };
  if (!gcpObservations || gcpObservations.length === 0) return bias;

  const evalLoss = (b) => {
    let sumSq = 0;
    for (const obs of gcpObservations) {
      const res = georeferenceBoundingBox({
        bbox: obs.bbox,
        telemetry: obs.telemetry,
        origin,
        getTerrainHeightEnu,
        boresightBias: b
      });
      const dx = res.enu[0] - obs.truthEnu[0];
      const dy = res.enu[1] - obs.truthEnu[1];
      sumSq += dx * dx + dy * dy;
    }
    return sumSq / gcpObservations.length;
  };

  let step = 2.0;
  let bestLoss = evalLoss(bias);
  for (let iter = 0; iter < 8; iter++) {
    for (let pass = 0; pass < 3; pass++) {
      let improved = false;
      for (const key of ['dRollDeg', 'dPitchDeg', 'dYawDeg']) {
        for (const dir of [-1, 1]) {
          const candidate = { ...bias, [key]: bias[key] + dir * step };
          const loss = evalLoss(candidate);
          if (loss < bestLoss) {
            bestLoss = loss;
            bias = candidate;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
    step *= 0.5;
  }

  return {
    dRollDeg: Number(bias.dRollDeg.toFixed(4)),
    dPitchDeg: Number(bias.dPitchDeg.toFixed(4)),
    dYawDeg: Number(bias.dYawDeg.toFixed(4)),
    residualRmseM: Number(Math.sqrt(bestLoss).toFixed(2))
  };
}

export function haversineDistanceM(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLon = (lon2 - lon1) * DEG2RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * WGS84_A * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

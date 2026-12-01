/**
 * Multi-Agent AI Decision Core aligned with ISRO DMSP:
 * 1. Perception Agent
 * 2. Geospatial & Georeferencing Agent
 * 3. Damage Assessor Agent
 * 4. Action & Resource Allocation Agent (Explainable Planning + Dijkstra Routing)
 */
import {
  calibrateBoresightBias,
  georeferenceBoundingBox
} from '../core/georeferencing.js';
import {
  MISSION_ORIGIN,
  GIS_NODES,
  GIS_ROADS,
  CRITICAL_FACILITIES,
  RESCUE_RESOURCES,
  POPULATION_CLUSTERS,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';

function createAgentLog(agent, phase, summary, details = {}) {
  return {
    id: `${agent}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    agent,
    phase,
    summary,
    details
  };
}

/**
 * 1. Perception Agent: aggregates edge-detected objects across UAV video keyframes.
 */
export function runPerceptionAgent(timelineFrames) {
  const bestByObject = new Map();
  let totalRawDetections = 0;

  for (const frame of timelineFrames) {
    for (const det of frame.detections) {
      totalRawDetections++;
      const existing = bestByObject.get(det.objectId);
      // Prefer frame closer to image center & higher confidence
      const cx = 0.5 * (det.bbox[0] + det.bbox[2]);
      const cy = 0.5 * (det.bbox[1] + det.bbox[3]);
      const centerDist = Math.hypot(cx - 640, cy - 360);
      const score = det.confidence * 100 - centerDist * 0.04;

      if (!existing || score > existing._viewScore) {
        bestByObject.set(det.objectId, {
          ...det,
          telemetry: frame.telemetry,
          _viewScore: score,
          observationCount: (existing?.observationCount || 0) + 1
        });
      } else {
        existing.observationCount += 1;
      }
    }
  }

  const aggregated = Array.from(bestByObject.values());
  const counts = aggregated.reduce(
    (acc, item) => {
      acc[item.objectClass] = (acc[item.objectClass] || 0) + 1;
      if (item.objectClass === 'person') acc.totalPeople += item.count || 1;
      return acc;
    },
    { person: 0, vehicle: 0, building: 0, totalPeople: 0 }
  );

  const log = createAgentLog(
    'Perception Agent',
    'EDGE_DETECTION',
    `Processed ${timelineFrames.length} UAV keyframes (${totalRawDetections} raw detections) into ${aggregated.length} tracked entities (${counts.totalPeople} people, ${counts.vehicle} vehicles, ${counts.building} buildings).`,
    { runtime: 'ONNX Runtime / TensorRT FP16', latencyMs: 11.4, counts }
  );

  return { trackedDetections: aggregated, totalRawDetections, counts, log };
}

/**
 * 2. Geospatial & Georeferencing Agent: calibrates boresight, georeferences detections,
 * evaluates <= 10m positional error, and computes multi-temporal SAR/optical flood extent.
 */
export function runGeospatialAgent({
  trackedDetections,
  floodStageOffsetM,
  cloudCoverActive,
  activeSatelliteLayer,
  calibrationApplied
}) {
  // Use 4 known road/building GCPs from the tracked set to solve systematic IMU boresight bias
  const gcpCandidates = trackedDetections.filter((d) =>
    ['BLD-01', 'BLD-03', 'BLD-04', 'VEH-01'].includes(d.objectId)
  );
  const boresightBias = calibrationApplied
    ? calibrateBoresightBias(gcpCandidates, MISSION_ORIGIN, getTerrainHeightEnu)
    : null;

  // Evaluate both calibrated and uncalibrated errors for rigorous comparison
  const errorsM = [];
  const uncalibratedErrorsM = [];

  const georeferenced = trackedDetections.map((det) => {
    const geoRes = georeferenceBoundingBox({
      bbox: det.bbox,
      telemetry: det.telemetry,
      origin: MISSION_ORIGIN,
      getTerrainHeightEnu,
      boresightBias
    });

    const uncalRes = georeferenceBoundingBox({
      bbox: det.bbox,
      telemetry: det.telemetry,
      origin: MISSION_ORIGIN,
      getTerrainHeightEnu,
      boresightBias: null
    });

    const actualErrorM = Math.hypot(
      geoRes.enu[0] - det.truthEnu[0],
      geoRes.enu[1] - det.truthEnu[1]
    );
    const uncalActualErrorM = Math.hypot(
      uncalRes.enu[0] - det.truthEnu[0],
      uncalRes.enu[1] - det.truthEnu[1]
    );

    errorsM.push(actualErrorM);
    uncalibratedErrorsM.push(uncalActualErrorM);

    const waterDepthM = Number(
      getFloodDepthAtEnu(geoRes.enu[0], geoRes.enu[1], floodStageOffsetM).toFixed(2)
    );

    return {
      detectionId: det.detectionId,
      objectId: det.objectId,
      objectClass: det.objectClass,
      label: det.label,
      cluster: det.cluster,
      count: det.count || 1,
      confidence: det.confidence,
      bbox: det.bbox,
      worldCoordinates: [
        Number(geoRes.worldCoordinates[0].toFixed(6)),
        Number(geoRes.worldCoordinates[1].toFixed(6)),
        Number(geoRes.worldCoordinates[2].toFixed(2))
      ],
      enu: geoRes.enu,
      truthEnu: det.truthEnu,
      timestamp: det.timestamp,
      frameIndex: det.frameIndex,
      positionalErrorEstimateM: geoRes.positionalErrorEstimateM,
      actualErrorM: Number(actualErrorM.toFixed(2)),
      waterDepthM,
      observationCount: det.observationCount
    };
  });

  const sortedErr = [...errorsM].sort((a, b) => a - b);
  const meanPositionalErrorM = Number(
    (errorsM.reduce((a, b) => a + b, 0) / Math.max(1, errorsM.length)).toFixed(2)
  );
  const maxPositionalErrorM = Number((sortedErr[sortedErr.length - 1] || 0).toFixed(2));
  const p95Idx = Math.min(sortedErr.length - 1, Math.floor(sortedErr.length * 0.95));
  const p95PositionalErrorM = Number((sortedErr[p95Idx] || 0).toFixed(2));
  const uncalibratedMeanErrorM = Number(
    (uncalibratedErrorsM.reduce((a, b) => a + b, 0) / Math.max(1, uncalibratedErrorsM.length)).toFixed(2)
  );

  // Per-class error breakdown against <= 10.0m target
  const perClassAccuracy = {};
  for (const cls of ['person', 'vehicle', 'building']) {
    const clsItems = georeferenced.filter((d) => d.objectClass === cls);
    const clsMean = clsItems.length
      ? clsItems.reduce((acc, d) => acc + d.actualErrorM, 0) / clsItems.length
      : 0;
    const clsMax = clsItems.length ? Math.max(...clsItems.map((d) => d.actualErrorM)) : 0;
    perClassAccuracy[cls] = {
      count: clsItems.length,
      meanErrorM: Number(clsMean.toFixed(2)),
      maxErrorM: Number(clsMax.toFixed(2))
    };
  }

  // Multi-temporal pre vs post flood area estimation over 720m x 720m study corridor
  let preFloodCells = 0;
  let postFloodCells = 0;
  let totalDepthSum = 0;
  let maxDepthM = 0;
  const stepM = 20;
  const cellAreaKm2 = (stepM * stepM) / 1e6;

  for (let e = -360; e <= 360; e += stepM) {
    for (let n = -360; n <= 360; n += stepM) {
      const preDepth = Math.max(0, -1.2 - getTerrainHeightEnu(e, n));
      if (preDepth > 0.05) preFloodCells++;

      const postDepth = getFloodDepthAtEnu(e, n, floodStageOffsetM);
      if (postDepth > 0.05) {
        postFloodCells++;
        totalDepthSum += postDepth;
        if (postDepth > maxDepthM) maxDepthM = postDepth;
      }
    }
  }

  const preFloodAreaKm2 = Number((preFloodCells * cellAreaKm2).toFixed(3));
  const postFloodAreaKm2 = Number((postFloodCells * cellAreaKm2).toFixed(3));
  const inundatedExpansionKm2 = Number(Math.max(0, postFloodAreaKm2 - preFloodAreaKm2).toFixed(3));
  const meanFloodDepthM = Number((totalDepthSum / Math.max(1, postFloodCells)).toFixed(2));

  const sensorNote = cloudCoverActive
    ? activeSatelliteLayer === 'sar'
      ? 'EOS-04 C-Band SAR active: 100% monsoon cloud penetration achieved.'
      : 'Heavy cloud cover detected: Optical visibility degraded; SAR fusion recommended.'
    : 'Clear sky: Cartosat-3 optical + HySIS NDWI moisture fusion active.';

  const georefMetrics = {
    meanPositionalErrorM,
    maxPositionalErrorM,
    p95PositionalErrorM,
    targetThresholdM: 10.0,
    passedThreshold: meanPositionalErrorM <= 10.0,
    uncalibratedMeanErrorM,
    perClassAccuracy,
    boresightBias,
    preFloodAreaKm2,
    postFloodAreaKm2,
    inundatedExpansionKm2,
    meanFloodDepthM,
    maxFloodDepthM: Number(maxDepthM.toFixed(2))
  };

  const log = createAgentLog(
    'Geospatial Agent',
    'GEOREF_AND_FLOOD_CHANGE',
    `Georeferenced ${georeferenced.length} detections with mean error ${meanPositionalErrorM} m (target <= 10.0 m: ${georefMetrics.passedThreshold ? 'PASS' : 'EXCEEDED'}). Flood extent expanded +${inundatedExpansionKm2} km² (${sensorNote})`,
    georefMetrics
  );

  return { georeferenced, georefMetrics, log };
}

/**
 * 3. Damage Assessor Agent: assesses structural impact, road passability, and facility risk.
 */
export function runDamageAssessorAgent({ georeferenced, floodStageOffsetM }) {
  const nodeMap = new Map(GIS_NODES.map((n) => [n.id, n]));

  const assessedRoads = GIS_ROADS.map((road) => {
    const nA = nodeMap.get(road.from);
    const nB = nodeMap.get(road.to);
    const lengthM = Math.hypot(nB.enu[0] - nA.enu[0], nB.enu[1] - nA.enu[1]);

    // Sample 11 points along road segment
    let maxDepthM = 0;
    let sumDepthM = 0;
    const samples = 11;
    for (let i = 0; i < samples; i++) {
      const t = i / (samples - 1);
      const e = nA.enu[0] + (nB.enu[0] - nA.enu[0]) * t;
      const n = nA.enu[1] + (nB.enu[1] - nA.enu[1]) * t;
      const d = getFloodDepthAtEnu(e, n, floodStageOffsetM);
      sumDepthM += d;
      if (d > maxDepthM) maxDepthM = d;
    }
    const avgDepthM = sumDepthM / samples;

    let status = 'clear';
    if (road.blockedByDebris || maxDepthM > 1.35) {
      status = 'blocked';
    } else if (maxDepthM > 0.35) {
      status = 'restricted';
    }

    return {
      ...road,
      fromEnu: nA.enu,
      toEnu: nB.enu,
      lengthM: Math.round(lengthM),
      maxDepthM: Number(maxDepthM.toFixed(2)),
      avgDepthM: Number(avgDepthM.toFixed(2)),
      status,
      passableStandard: status === 'clear',
      passableAmphibious: !road.blockedByDebris && maxDepthM <= 1.65
    };
  });

  const assessedDetections = georeferenced.map((det) => {
    const d = det.waterDepthM;
    let severity = 'low';
    let damageGrade = 'Operational';
    if (det.objectClass === 'person') {
      if (d > 1.2) {
        severity = 'critical';
        damageGrade = 'Stranded in Deep Floodwater';
      } else if (d > 0.4) {
        severity = 'high';
        damageGrade = 'Flood-Isolated / Rooftop';
      } else {
        severity = 'moderate';
        damageGrade = 'At-Risk Embankment';
      }
    } else if (det.objectClass === 'vehicle') {
      if (d > 1.0) {
        severity = 'critical';
        damageGrade = 'Submerged / Immobilized';
      } else if (d > 0.35) {
        severity = 'high';
        damageGrade = 'Waterlogged / Stalled';
      } else {
        severity = 'low';
        damageGrade = 'Accessible';
      }
    } else if (det.objectClass === 'building') {
      if (d > 1.6) {
        severity = 'critical';
        damageGrade = 'Ground Floor Submerged (>1.6m)';
      } else if (d > 0.75) {
        severity = 'high';
        damageGrade = 'Major Flood Inundation';
      } else if (d > 0.2) {
        severity = 'moderate';
        damageGrade = 'Minor Perimeter Flooding';
      } else {
        severity = 'low';
        damageGrade = 'Intact / Dry Ground';
      }
    }
    return { ...det, severity, damageGrade };
  });

  const assessedFacilities = CRITICAL_FACILITIES.map((fac) => {
    const depthM = Number(getFloodDepthAtEnu(fac.enu[0], fac.enu[1], floodStageOffsetM).toFixed(2));
    const connectedRoads = assessedRoads.filter((r) => r.from === fac.nodeId || r.to === fac.nodeId);
    const clearRoads = connectedRoads.filter((r) => r.status === 'clear').length;
    const status = depthM > 0.6 ? 'compromised' : clearRoads === 0 ? 'isolated' : 'operational';
    return { ...fac, floodDepthM: depthM, clearRoadLinks: clearRoads, status };
  });

  const blockedCount = assessedRoads.filter((r) => r.status === 'blocked').length;
  const restrictedCount = assessedRoads.filter((r) => r.status === 'restricted').length;
  const criticalEntities = assessedDetections.filter((d) => d.severity === 'critical').length;
  const highRiskEntities = assessedDetections.filter((d) => d.severity === 'high').length;
  const totalAffectedPop = POPULATION_CLUSTERS.reduce((sum, p) => sum + p.estimatedAffected, 0);

  const damageSummary = {
    totalRoads: assessedRoads.length,
    blockedRoads: blockedCount,
    restrictedRoads: restrictedCount,
    clearRoads: assessedRoads.length - blockedCount - restrictedCount,
    criticalEntities,
    highRiskEntities,
    estimatedAffectedPopulation: Math.round(totalAffectedPop * (1 + Math.max(0, floodStageOffsetM) * 0.22)),
    compromisedFacilities: assessedFacilities.filter((f) => f.status !== 'operational').map((f) => f.name)
  };

  const log = createAgentLog(
    'Damage Assessor Agent',
    'STRUCTURAL_AND_ACCESS_EVAL',
    `Identified ${criticalEntities} critical & ${highRiskEntities} high-risk targets. Road network: ${blockedCount} blocked, ${restrictedCount} restricted, ${damageSummary.clearRoads} clear.`,
    damageSummary
  );

  return { assessedDetections, assessedRoads, assessedFacilities, damageSummary, log };
}

/**
 * Dijkstra shortest accessible path solver on the GIS road graph.
 */
function findAccessiblePath(startNodeId, endNodeId, assessedRoads, mode = 'amphibious') {
  const dist = new Map();
  const prev = new Map();
  const unvisited = new Set(GIS_NODES.map((n) => n.id));
  for (const id of unvisited) dist.set(id, Infinity);
  dist.set(startNodeId, 0);

  while (unvisited.size > 0) {
    let current = null;
    let bestD = Infinity;
    for (const id of unvisited) {
      if (dist.get(id) < bestD) {
        bestD = dist.get(id);
        current = id;
      }
    }
    if (!current || bestD === Infinity || current === endNodeId) break;
    unvisited.delete(current);

    for (const road of assessedRoads) {
      if (road.from !== current && road.to !== current) continue;
      const neighbor = road.from === current ? road.to : road.from;
      if (!unvisited.has(neighbor)) continue;

      const passable =
        mode === 'standard' ? road.passableStandard : road.passableAmphibious;
      if (!passable) continue;

      const waterPenalty = 1 + road.avgDepthM * (mode === 'standard' ? 4 : 0.65);
      const cost = road.lengthM * waterPenalty;
      const alt = bestD + cost;
      if (alt < dist.get(neighbor)) {
        dist.set(neighbor, alt);
        prev.set(neighbor, { nodeId: current, roadName: road.name });
      }
    }
  }

  if (dist.get(endNodeId) === Infinity) return null;
  const pathNodes = [];
  const roadNames = [];
  let cur = endNodeId;
  while (cur) {
    pathNodes.unshift(cur);
    const p = prev.get(cur);
    if (p) {
      roadNames.unshift(p.roadName);
      cur = p.nodeId;
    } else {
      cur = null;
    }
  }
  return { pathNodes, roadNames, effectiveCostM: Math.round(dist.get(endNodeId)) };
}

/**
 * 4. Action & Resource Allocation Agent:
 * Combines GIS + damage assessment to generate prioritized, explainable response plans.
 */
export function runActionAllocationAgent({
  assessedDetections,
  assessedRoads,
  assessedFacilities,
  cloudCoverActive
}) {
  const nodeMap = new Map(GIS_NODES.map((n) => [n.id, n]));
  const availableResources = RESCUE_RESOURCES.map((r) => ({ ...r, assigned: false }));

  // Group stranded people & critical incidents by geographic cluster / nearest GIS node
  const clusterNodeLookup = {
    'Aluva Ward-4': 'N_W4',
    'Aluva Bridge': 'N_BR_W',
    'Periyar East Bank': 'N_EAST',
    'Market Junction': 'N_MKT',
    '110kV Substation': 'N_SUB',
    'Canal Link Rd': 'N_CLINIC'
  };

  const clusterGroups = new Map();
  for (const det of assessedDetections) {
    if (det.objectClass === 'building' && det.severity === 'low') continue;
    const key = det.cluster;
    if (!clusterGroups.has(key)) {
      clusterGroups.set(key, {
        cluster: key,
        nodeId: clusterNodeLookup[key] || 'N_W4',
        peopleCount: 0,
        vehicleCount: 0,
        buildingRisks: 0,
        maxDepthM: 0,
        detections: []
      });
    }
    const g = clusterGroups.get(key);
    g.detections.push(det);
    if (det.objectClass === 'person') g.peopleCount += det.count || 1;
    if (det.objectClass === 'vehicle') g.vehicleCount += 1;
    if (det.objectClass === 'building' && (det.severity === 'critical' || det.severity === 'high')) {
      g.buildingRisks += 1;
    }
    if (det.waterDepthM > g.maxDepthM) g.maxDepthM = det.waterDepthM;
  }

  const scoredZones = Array.from(clusterGroups.values()).map((zone) => {
    const targetNode = nodeMap.get(zone.nodeId);
    const stdPathFromHosp = findAccessiblePath('N_HOSP', zone.nodeId, assessedRoads, 'standard');
    const amphPathFromNH = findAccessiblePath('N_NH544', zone.nodeId, assessedRoads, 'amphibious');
    const roadIsolated = !stdPathFromHosp;

    // Explainable multi-criteria priority scoring (0-100)
    const lifeRiskPts = Math.min(45, zone.peopleCount * 6.5);
    const floodSeverityPts = Math.min(25, zone.maxDepthM * 10.5);
    const isolationPts = roadIsolated ? 18 : 4;
    const infraPts = zone.cluster.includes('Substation') ? 14 : zone.buildingRisks * 5;
    const priorityScore = Math.min(99, Math.round(lifeRiskPts + floodSeverityPts + isolationPts + infraPts));

    return {
      ...zone,
      targetNode,
      stdPathFromHosp,
      amphPathFromNH,
      roadIsolated,
      priorityScore,
      scoreBreakdown: {
        lifeRiskPts: Math.round(lifeRiskPts),
        floodSeverityPts: Math.round(floodSeverityPts),
        isolationPts,
        infraPts
      }
    };
  });

  scoredZones.sort((a, b) => b.priorityScore - a.priorityScore);

  const actionPlan = scoredZones.map((zone, idx) => {
    // Select best unassigned rescue unit based on flood depth & road accessibility
    let selectedResource = null;
    let deploymentMode = 'Amphibious Ground Corridor';
    let waypointsEnu = [];
    let routeSummary = '';
    let etaMin = 8;

    if (zone.maxDepthM > 1.3 || (zone.roadIsolated && !zone.amphPathFromNH)) {
      selectedResource =
        availableResources.find((r) => !r.assigned && r.type === 'boat') ||
        availableResources.find((r) => !r.assigned && r.type === 'helicopter');
    } else if (zone.amphPathFromNH) {
      selectedResource =
        availableResources.find((r) => !r.assigned && r.type === 'amphibious') ||
        availableResources.find((r) => !r.assigned && r.type === 'boat');
    }

    if (!selectedResource) {
      selectedResource = availableResources.find((r) => !r.assigned) || RESCUE_RESOURCES[0];
    }
    selectedResource.assigned = true;

    const targetEnu = zone.targetNode.enu;

    if (selectedResource.type === 'boat') {
      deploymentMode = 'Swift-Water Boat Channel';
      waypointsEnu = [selectedResource.enu, targetEnu];
      const distM = Math.hypot(targetEnu[0] - selectedResource.enu[0], targetEnu[1] - selectedResource.enu[1]);
      etaMin = Math.max(2, Math.round((distM / 1000 / selectedResource.speedKmh) * 60 + 1.5));
      routeSummary = `Direct flood-channel navigation from ${selectedResource.name} staging point (${Math.round(distM)} m)`;
    } else if (selectedResource.type === 'helicopter') {
      deploymentMode = cloudCoverActive ? 'SAR-Guided Airlift Vector' : 'Direct Airlift Vector';
      waypointsEnu = [selectedResource.enu, [targetEnu[0], targetEnu[1], targetEnu[2] + 35]];
      const distM = Math.hypot(targetEnu[0] - selectedResource.enu[0], targetEnu[1] - selectedResource.enu[1]);
      etaMin = Math.max(2, Math.round((distM / 1000 / selectedResource.speedKmh) * 60 + 2));
      routeSummary = `Aerial evacuation corridor from Staging Helipad to ${zone.cluster} (${Math.round(distM)} m)`;
    } else if (zone.amphPathFromNH) {
      deploymentMode = 'Amphibious Road Corridor';
      waypointsEnu = zone.amphPathFromNH.pathNodes.map((nid) => nodeMap.get(nid).enu);
      etaMin = Math.max(3, Math.round((zone.amphPathFromNH.effectiveCostM / 1000 / selectedResource.speedKmh) * 60 + 2));
      routeSummary = `Via ${zone.amphPathFromNH.roadNames.join(' -> ')} (avoiding Aluva Bridge blockage)`;
    } else {
      waypointsEnu = [selectedResource.enu, targetEnu];
      routeSummary = `Direct emergency vector to ${zone.cluster}`;
    }

    const tier = zone.priorityScore >= 75 ? 'P1 - IMMEDIATE' : zone.priorityScore >= 55 ? 'P2 - URGENT' : 'P3 - MONITOR';
    const explanation =
      `Assigned ${selectedResource.name} via ${deploymentMode}. ` +
      `Priority ${zone.priorityScore}/100 driven by ${zone.peopleCount} stranded person(s) (+${zone.scoreBreakdown.lifeRiskPts}), ` +
      `peak flood depth ${zone.maxDepthM} m (+${zone.scoreBreakdown.floodSeverityPts}), ` +
      `${zone.roadIsolated ? 'standard road isolation (+18)' : 'partial road access (+4)'}` +
      `${zone.scoreBreakdown.infraPts > 0 ? `, critical asset proximity (+${zone.scoreBreakdown.infraPts})` : ''}. ` +
      `Route: ${routeSummary}.`;

    return {
      planId: `ACT-${String(idx + 1).padStart(2, '0')}`,
      rank: idx + 1,
      tier,
      priorityScore: zone.priorityScore,
      cluster: zone.cluster,
      peopleAtRisk: zone.peopleCount,
      maxDepthM: zone.maxDepthM,
      roadIsolated: zone.roadIsolated,
      resourceId: selectedResource.id,
      resourceName: selectedResource.name,
      resourceType: selectedResource.type,
      deploymentMode,
      routeSummary,
      waypointsEnu,
      targetWgs84: zone.targetNode.wgs84,
      etaMin,
      scoreBreakdown: zone.scoreBreakdown,
      explanation
    };
  });

  const substation = assessedFacilities.find((f) => f.id === 'FAC-SUB');
  const log = createAgentLog(
    'Action & Resource Agent',
    'EXPLAINABLE_DISPATCH',
    `Generated ${actionPlan.length} prioritized response plans. Top priority: ${actionPlan[0]?.cluster || 'N/A'} (${actionPlan[0]?.priorityScore || 0}/100, ETA ${actionPlan[0]?.etaMin || 0} min). Substation status: ${substation?.status || 'unknown'}.`,
    { planCount: actionPlan.length }
  );

  return { actionPlan, resources: availableResources, log };
}

/**
 * Executes the full end-to-end 4-Agent pipeline and emits status updates to the store.
 */
export function executeMultiAgentCycle(timelineFrames, config, onStatus = () => {}) {
  onStatus('perception', 'running');
  const perception = runPerceptionAgent(timelineFrames);
  onStatus('perception', 'completed');

  onStatus('geospatial', 'running');
  const geospatial = runGeospatialAgent({
    trackedDetections: perception.trackedDetections,
    floodStageOffsetM: config.floodStageOffsetM,
    cloudCoverActive: config.cloudCoverActive,
    activeSatelliteLayer: config.activeSatelliteLayer,
    calibrationApplied: config.calibrationApplied
  });
  onStatus('geospatial', 'completed');

  onStatus('damage', 'running');
  const damage = runDamageAssessorAgent({
    georeferenced: geospatial.georeferenced,
    floodStageOffsetM: config.floodStageOffsetM
  });
  onStatus('damage', 'completed');

  onStatus('action', 'running');
  const action = runActionAllocationAgent({
    assessedDetections: damage.assessedDetections,
    assessedRoads: damage.assessedRoads,
    assessedFacilities: damage.assessedFacilities,
    cloudCoverActive: config.cloudCoverActive
  });
  onStatus('action', 'completed');

  return {
    detections: damage.assessedDetections,
    georefMetrics: geospatial.georefMetrics,
    roads: damage.assessedRoads,
    facilities: damage.assessedFacilities,
    resources: action.resources,
    damageSummary: damage.damageSummary,
    actionPlan: action.actionPlan,
    agentMessages: [perception.log, geospatial.log, damage.log, action.log]
  };
}

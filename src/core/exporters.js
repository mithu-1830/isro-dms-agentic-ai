/**
 * Standardized Georeferenced Detection Export Engine (GeoJSON RFC 7946 & CSV).
 * Outputs required fields: object_class, bounding_box, world_coordinates,
 * timestamp, and positional_error_estimate.
 */

export function buildGeoJson(detections, missionMeta = {}) {
  return {
    type: 'FeatureCollection',
    name: missionMeta.missionId || 'ISRO-DMSP-Detections',
    generated_at: new Date().toISOString(),
    metadata: {
      mean_positional_error_m: missionMeta.meanPositionalErrorM ?? null,
      target_threshold_m: 10.0,
      satellite_fusion_layer: missionMeta.activeSatelliteLayer ?? 'sar'
    },
    features: detections.map((det) => ({
      type: 'Feature',
      id: det.objectId,
      geometry: {
        type: 'Point',
        // GeoJSON standard coordinate order is [longitude, latitude, altitude]
        coordinates: [
          det.worldCoordinates[1],
          det.worldCoordinates[0],
          det.worldCoordinates[2]
        ]
      },
      properties: {
        detection_id: det.detectionId,
        object_id: det.objectId,
        object_class: det.objectClass,
        label: det.label,
        bounding_box: det.bbox,
        world_coordinates: det.worldCoordinates,
        timestamp: det.timestamp,
        positional_error_estimate: det.positionalErrorEstimateM,
        actual_validation_error_m: det.actualErrorM,
        confidence: det.confidence,
        water_depth_m: det.waterDepthM,
        severity: det.severity,
        damage_grade: det.damageGrade,
        cluster: det.cluster
      }
    }))
  };
}

export function buildCsv(detections) {
  const headers = [
    'detection_id',
    'object_id',
    'object_class',
    'label',
    'bounding_box',
    'world_coordinates',
    'latitude',
    'longitude',
    'altitude',
    'timestamp',
    'positional_error_estimate',
    'confidence',
    'water_depth_m',
    'severity',
    'damage_grade'
  ];

  const escapeCsv = (val) => {
    const str = String(val ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = detections.map((det) => [
    det.detectionId,
    det.objectId,
    det.objectClass,
    det.label,
    JSON.stringify(det.bbox),
    JSON.stringify(det.worldCoordinates),
    det.worldCoordinates[0],
    det.worldCoordinates[1],
    det.worldCoordinates[2],
    det.timestamp,
    det.positionalErrorEstimateM,
    det.confidence,
    det.waterDepthM,
    det.severity,
    det.damageGrade
  ]);

  return [headers.join(','), ...rows.map((r) => r.map(escapeCsv).join(','))].join('\n');
}

export function triggerFileDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Isolated Zustand-style reactive state store separating 60 FPS 3D render loops
 * from telemetry ingestion, georeferencing records, and multi-agent decisions.
 */
import { cachePut, cacheGet, STORES } from './offlineCache.js';

export function createStore(initializer) {
  let state;
  const listeners = new Set();

  const setState = (partial, replace = false) => {
    const nextState = typeof partial === 'function' ? partial(state) : partial;
    if (!Object.is(nextState, state)) {
      const prevState = state;
      state = replace ? nextState : Object.assign({}, state, nextState);
      listeners.forEach((listener) => listener(state, prevState));
    }
  };

  const getState = () => state;

  const subscribe = (listener, selector = null, equalityFn = Object.is) => {
    if (!selector) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
    let currentSlice = selector(state);
    const wrapped = (nextState, prevState) => {
      const nextSlice = selector(nextState);
      if (!equalityFn(currentSlice, nextSlice)) {
        const oldSlice = currentSlice;
        currentSlice = nextSlice;
        listener(nextSlice, oldSlice);
      }
    };
    listeners.add(wrapped);
    return () => listeners.delete(wrapped);
  };

  state = initializer(setState, getState);
  return { getState, setState, subscribe };
}

export const useDisasterStore = createStore((set, get) => ({
  // Mission & Scenario State
  missionId: 'ISRO-DMSP-2026-PERIYAR-04',
  missionName: 'Periyar Basin Flood Corridor (Aluva Sector)',
  regionOrigin: { lat: 10.1076, lon: 76.3516, alt: 12.0 },

  // Environmental & Sensor Parameters
  floodStageOffsetM: 0.0, // -1.0 to +3.5 m scenario slider
  cloudCoverActive: true, // When true, SAR penetration mode is critical
  activeSatelliteLayer: 'sar', // 'optical' | 'sar' | 'hyperspectral'
  calibrationApplied: true, // Bore-sight GCP least-squares refinement
  cameraMode: 'orbit', // 'orbit' | 'follow_uav' | 'top_down'
  lightingMode: 'monsoon', // 'monsoon' | 'daylight' | 'night_sar'

  // Interactive Spatial Layer Visibility
  layers: {
    terrain: true,
    floodWater: true,
    floodContours: true,
    satelliteOverlay: true,
    uavTrajectory: true,
    detections3D: true,
    populationHeatmap: false,
    roadsAndFacilities: true,
    rescueCorridors: true
  },

  // Playback & Telemetry Frame State (decoupled from render RAF)
  isPlaying: true,
  playbackSpeed: 1.0,
  missionTimeSec: 0,
  missionDurationSec: 48,
  activeFrameIndex: 0,
  currentTelemetry: null,

  // Georeferenced Detections & Error Metrics
  detections: [],
  georefMetrics: {
    meanPositionalErrorM: 0,
    maxPositionalErrorM: 0,
    p95PositionalErrorM: 0,
    targetThresholdM: 10.0,
    passedThreshold: true,
    uncalibratedMeanErrorM: 0
  },

  // GIS & Multi-Agent Outputs
  roads: [],
  facilities: [],
  resources: [],
  damageSummary: null,
  actionPlan: [],
  agentMessages: [],
  agentStatus: {
    perception: 'idle',
    geospatial: 'idle',
    damage: 'idle',
    action: 'idle'
  },

  // Rendering, Performance & Stability State
  viewportProfile: 'desktop', // 'desktop' | 'mobile'
  renderMode: 'threejs', // 'threejs' | 'webgl2' | 'canvas2d'
  webglContextLost: false,
  drsScale: 1.0,
  perfStats: {
    fps: 60,
    frameTimeMs: 16.6,
    drawCalls: 0,
    targetFps: 60
  },

  // Offline / Edge Cache State
  offlineStatus: {
    indexedDbReady: false,
    lastSyncedAt: null,
    cachedRecordCount: 0
  },

  // Selected Entity for Inspector / Explainability
  selectedEntityId: null,

  // Actions
  setLayerVisibility: (layerKey, visible) =>
    set((s) => ({
      layers: { ...s.layers, [layerKey]: visible }
    })),

  setSatelliteLayer: (layerType) => set({ activeSatelliteLayer: layerType }),
  setCloudCover: (active) => set({ cloudCoverActive: active }),
  setFloodStageOffset: (offsetM) => set({ floodStageOffsetM: offsetM }),
  setCalibrationApplied: (applied) => set({ calibrationApplied: applied }),
  setCameraMode: (cameraMode) => set({ cameraMode }),
  setLightingMode: (lightingMode) => set({ lightingMode }),
  setPlaying: (playing) => set({ isPlaying: playing }),
  setPlaybackSpeed: (speed) => set({ playbackSpeed: speed }),
  setMissionTime: (timeSec, frameIndex, telemetry) =>
    set({
      missionTimeSec: timeSec,
      activeFrameIndex: frameIndex,
      currentTelemetry: telemetry
    }),

  setDetectionsAndMetrics: (detections, georefMetrics) =>
    set({ detections, georefMetrics }),

  setGisAndAgentResults: ({ roads, facilities, resources, damageSummary, actionPlan, agentMessages }) =>
    set({ roads, facilities, resources, damageSummary, actionPlan, agentMessages }),

  setAgentStatus: (agentKey, status) =>
    set((s) => ({
      agentStatus: { ...s.agentStatus, [agentKey]: status }
    })),

  setViewportProfile: (profile, targetFps) =>
    set((s) => ({
      viewportProfile: profile,
      drsScale: profile === 'mobile' ? 0.78 : 1.0,
      perfStats: { ...s.perfStats, targetFps }
    })),

  setRenderMode: (mode, webglContextLost = false) =>
    set({ renderMode: mode, webglContextLost }),

  updatePerfStats: (fps, frameTimeMs, drawCalls, drsScale) =>
    set((s) => ({
      drsScale: drsScale ?? s.drsScale,
      perfStats: {
        ...s.perfStats,
        fps,
        frameTimeMs,
        drawCalls
      }
    })),

  setSelectedEntity: (id) => set({ selectedEntityId: id }),

  persistToEdgeCache: async () => {
    const state = get();
    const ok1 = await cachePut(STORES.MISSIONS, {
      id: state.missionId,
      missionName: state.missionName,
      floodStageOffsetM: state.floodStageOffsetM,
      cloudCoverActive: state.cloudCoverActive,
      calibrationApplied: state.calibrationApplied,
      georefMetrics: state.georefMetrics
    });
    const ok2 = await cachePut(STORES.DETECTIONS, {
      id: `${state.missionId}_detections`,
      items: state.detections
    });
    const ok3 = await cachePut(STORES.REPORTS, {
      id: `${state.missionId}_action_plan`,
      damageSummary: state.damageSummary,
      actionPlan: state.actionPlan,
      agentMessages: state.agentMessages
    });
    const syncedAt = new Date().toISOString();
    set({
      offlineStatus: {
        indexedDbReady: ok1 && ok2 && ok3,
        lastSyncedAt: ok1 ? syncedAt : null,
        cachedRecordCount: state.detections.length
      }
    });
    return ok1 && ok2 && ok3;
  },

  hydrateFromEdgeCache: async () => {
    const state = get();
    const cachedMission = await cacheGet(STORES.MISSIONS, state.missionId);
    const cachedDetections = await cacheGet(STORES.DETECTIONS, `${state.missionId}_detections`);
    const cachedReports = await cacheGet(STORES.REPORTS, `${state.missionId}_action_plan`);
    if (cachedMission || cachedDetections || cachedReports) {
      set({
        offlineStatus: {
          indexedDbReady: true,
          lastSyncedAt: cachedMission?.cachedAt || null,
          cachedRecordCount: cachedDetections?.items?.length || 0
        }
      });
      return { cachedMission, cachedDetections, cachedReports };
    }
    return null;
  }
}));

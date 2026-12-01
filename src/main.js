/**
 * Application Bootstrap for ISRO DMSP Agentic AI Disaster Assessment System.
 */
import { useDisasterStore } from './store/useDisasterStore.js';
import { generateUavTimeline } from './data/scenarioData.js';
import { executeMultiAgentCycle } from './agents/agentOrchestrator.js';
import { SceneViewportController } from './renderers/sceneViewport.js';
import { UavVideoPlayer } from './renderers/uavVideoPlayer.js';
import { DashboardUI } from './ui/dashboard.js';

async function bootstrap() {
  const timelineFrames = generateUavTimeline();
  const tooltipEl = document.getElementById('viewport-tooltip');

  const runAgents = () => {
    const state = useDisasterStore.getState();
    const results = executeMultiAgentCycle(
      timelineFrames,
      {
        floodStageOffsetM: state.floodStageOffsetM,
        cloudCoverActive: state.cloudCoverActive,
        activeSatelliteLayer: state.activeSatelliteLayer,
        calibrationApplied: state.calibrationApplied
      },
      (agentKey, status) => useDisasterStore.getState().setAgentStatus(agentKey, status)
    );
    useDisasterStore.getState().setDetectionsAndMetrics(results.detections, results.georefMetrics);
    useDisasterStore.getState().setGisAndAgentResults(results);
    useDisasterStore.getState().persistToEdgeCache();
  };

  // Initial hydrate & agent execution
  await useDisasterStore.getState().hydrateFromEdgeCache();
  runAgents();
  useDisasterStore.getState().setMissionTime(0, 0, timelineFrames[0].telemetry);

  // Initialize UAV Video Feed
  const videoCanvas = document.getElementById('uav-video-canvas');
  const videoPlayer = new UavVideoPlayer(videoCanvas, useDisasterStore, (id) => {
    useDisasterStore.getState().setSelectedEntity(id);
  });

  // Initialize 3D / 2D Responsive Viewport
  const viewportHost = document.getElementById('viewport-container');
  const probeBadge = document.getElementById('cursor-probe-badge');
  const viewport = new SceneViewportController(viewportHost, useDisasterStore, {
    onHoverEntity: (hit, clientX, clientY) => {
      if (!tooltipEl) return;
      if (!hit) {
        tooltipEl.classList.add('hidden');
        return;
      }
      tooltipEl.innerHTML = `<strong>${hit.title}</strong><br/><span style="color:#94a3b8;">${hit.subtitle}</span>`;
      tooltipEl.style.left = `${clientX + 14}px`;
      tooltipEl.style.top = `${clientY + 14}px`;
      tooltipEl.classList.remove('hidden');
    },
    onTerrainProbe: (probe) => {
      if (!probeBadge) return;
      probeBadge.textContent =
        `${probe.lat.toFixed(5)}°N ${probe.lon.toFixed(5)}°E | Elev ${probe.elevM.toFixed(1)}m | Flood ${probe.floodDepthM.toFixed(2)}m`;
    },
    onSelectEntity: (id) => {
      useDisasterStore.getState().setSelectedEntity(id);
    }
  });
  viewport.setTimeline(timelineFrames);
  await viewport.init();

  // Initialize Dashboard UI
  const ui = new DashboardUI(useDisasterStore, {
    onRerunAgents: runAgents,
    onFocusEnu: (enu) => viewport.focusOnEnu(enu),
    onSetCameraPreset: (mode) => viewport.setCameraPreset(mode),
    onToggleFallback: (use2D) => viewport.toggleFallbackMode(use2D),
    onCustomFrameUpload: (img) => videoPlayer.setUploadedFrame(img, useDisasterStore.getState().currentTelemetry),
    onClearCustomFrame: () => videoPlayer.clearUploadedFrame(),
    onSnapshotUav: () => {
      const url = videoPlayer.exportSnapshotDataUrl();
      const a = document.createElement('a');
      a.href = url;
      a.download = `${useDisasterStore.getState().missionId}_uav_frame.png`;
      a.click();
    }
  });
  ui.renderAll();

  // Synchronized Telemetry & Annotated UAV Video Playback Loop (isolated from 3D RAF)
  let accumSec = 0;
  let lastTick = performance.now();
  const playbackLoop = (now) => {
    requestAnimationFrame(playbackLoop);
    const dt = Math.min(0.1, (now - lastTick) / 1000);
    lastTick = now;
    const state = useDisasterStore.getState();

    if (state.isPlaying) {
      accumSec += dt * state.playbackSpeed;
      if (accumSec >= 1.0) {
        const steps = Math.floor(accumSec);
        accumSec -= steps;
        const nextIdx = (state.activeFrameIndex + steps) % timelineFrames.length;
        useDisasterStore
          .getState()
          .setMissionTime(nextIdx, nextIdx, timelineFrames[nextIdx].telemetry);
      }
    }

    const activeIdx = useDisasterStore.getState().activeFrameIndex;
    videoPlayer.renderFrame(timelineFrames[activeIdx]);
  };
  requestAnimationFrame(playbackLoop);

  // Expose debug handle for automated verification & profiling
  window.__ISRO_DMS__ = {
    store: useDisasterStore,
    viewport,
    timelineFrames
  };
}

bootstrap();

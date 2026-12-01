/**
 * Responsive Dashboard UI Controller
 * Binds multi-pane desktop / mobile drawer controls, explainable action reports,
 * georeferencing accuracy audit, and GeoJSON/CSV exports.
 */
import { buildCsv, buildGeoJson, triggerFileDownload } from '../core/exporters.js';

export class DashboardUI {
  constructor(store, { onRerunAgents, onFocusEnu, onSetCameraPreset, onToggleFallback, onCustomFrameUpload }) {
    this.store = store;
    this.onRerunAgents = onRerunAgents;
    this.onFocusEnu = onFocusEnu;
    this.onSetCameraPreset = onSetCameraPreset;
    this.onToggleFallback = onToggleFallback;
    this.onCustomFrameUpload = onCustomFrameUpload;

    this.activeTab = 'action';
    this._bindStaticControls();
    this._subscribeToStore();
  }

  _bindStaticControls() {
    // Mobile drawer
    const drawer = document.getElementById('left-drawer');
    document.getElementById('mobile-drawer-btn')?.addEventListener('click', () => {
      drawer?.classList.toggle('open');
    });
    document.getElementById('close-drawer-btn')?.addEventListener('click', () => {
      drawer?.classList.remove('open');
    });

    // Satellite fusion switcher
    document.querySelectorAll('#sat-layer-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#sat-layer-group .seg-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.store.getState().setSatelliteLayer(btn.dataset.sat);
        this.onRerunAgents();
      });
    });

    // Lighting mode switcher
    document.querySelectorAll('#lighting-mode-group .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#lighting-mode-group .seg-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.store.getState().setLightingMode(btn.dataset.light);
      });
    });

    // Camera mode preset buttons
    document.querySelectorAll('#camera-mode-group .cam-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#camera-mode-group .cam-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.onSetCameraPreset?.(btn.dataset.cam);
      });
    });

    // Cloud cover & GCP calibration toggles
    document.getElementById('chk-cloud-cover')?.addEventListener('change', (e) => {
      this.store.getState().setCloudCover(e.target.checked);
      this.onRerunAgents();
    });
    document.getElementById('chk-calibration')?.addEventListener('change', (e) => {
      this.store.getState().setCalibrationApplied(e.target.checked);
      this.onRerunAgents();
    });

    // Flood stage slider
    const floodSlider = document.getElementById('slider-flood-stage');
    floodSlider?.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      document.getElementById('flood-stage-val').textContent = `${val >= 0 ? '+' : ''}${val.toFixed(2)} m`;
      this.store.getState().setFloodStageOffset(val);
      this.onRerunAgents();
    });

    // Spatial layer visibility toggles
    document.querySelectorAll('#layer-toggles input[data-layer]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        this.store.getState().setLayerVisibility(e.target.dataset.layer, e.target.checked);
      });
    });

    // Re-run agents
    document.getElementById('btn-run-agents')?.addEventListener('click', () => {
      this.onRerunAgents();
    });

    // Playback controls
    const playBtn = document.getElementById('btn-play-pause');
    playBtn?.addEventListener('click', () => {
      const next = !this.store.getState().isPlaying;
      this.store.getState().setPlaying(next);
      playBtn.textContent = next ? 'Pause' : 'Play';
    });

    document.getElementById('slider-timeline')?.addEventListener('input', (e) => {
      const idx = parseInt(e.target.value, 10);
      this.store.getState().setPlaying(false);
      if (playBtn) playBtn.textContent = 'Play';
      this.store.getState().setMissionTime(idx, idx, this.store.getState().currentTelemetry);
    });

    document.getElementById('select-speed')?.addEventListener('change', (e) => {
      this.store.getState().setPlaybackSpeed(parseFloat(e.target.value));
    });

    // Custom image upload for edge inference preview
    document.getElementById('input-custom-frame')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => this.onCustomFrameUpload?.(img);
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });

    // 2D Fallback toggle
    document.getElementById('btn-toggle-fallback')?.addEventListener('click', () => {
      const is2D = this.store.getState().renderMode === 'canvas2d';
      this.onToggleFallback(!is2D);
    });

    // Edge cache sync
    document.getElementById('btn-sync-cache')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-sync-cache');
      const ok = await this.store.getState().persistToEdgeCache();
      if (btn) btn.textContent = ok ? 'Cached (IDB)' : 'Cache Err';
    });

    // Exporters
    document.getElementById('btn-export-geojson')?.addEventListener('click', () => {
      const s = this.store.getState();
      const gj = buildGeoJson(s.detections, {
        missionId: s.missionId,
        meanPositionalErrorM: s.georefMetrics.meanPositionalErrorM,
        activeSatelliteLayer: s.activeSatelliteLayer
      });
      triggerFileDownload(`${s.missionId}_detections.geojson`, JSON.stringify(gj, null, 2), 'application/geo+json');
    });

    document.getElementById('btn-export-csv')?.addEventListener('click', () => {
      const s = this.store.getState();
      const csv = buildCsv(s.detections);
      triggerFileDownload(`${s.missionId}_detections.csv`, csv, 'text/csv');
    });

    // Right-pane tabs
    document.querySelectorAll('#right-tabs .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        document.querySelectorAll('#right-tabs .tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById(`tab-content-${this.activeTab}`)?.classList.add('active');
        this.renderRightPanels();
      });
    });
  }

  _subscribeToStore() {
    this.store.subscribe(
      (perf) => {
        const state = this.store.getState();
        const pill = document.getElementById('perf-pill');
        if (pill) {
          const modeLabel =
            state.renderMode === 'canvas2d'
              ? '2D FALLBACK'
              : `3D WEBGL · DRS ${state.drsScale.toFixed(2)}x`;
          pill.textContent = `${perf.fps} FPS · ${modeLabel} · ${state.viewportProfile.toUpperCase()}`;
        }
        const fbBtn = document.getElementById('btn-toggle-fallback');
        if (fbBtn) {
          fbBtn.textContent = state.renderMode === 'canvas2d' ? 'Enable 3D' : '2D Fallback';
        }
      },
      (s) => s.perfStats
    );

    this.store.subscribe(
      () => this.renderAll(),
      (s) =>
        `${s.detections.length}_${s.floodStageOffsetM}_${s.calibrationApplied}_${s.activeSatelliteLayer}_${s.cloudCoverActive}_${s.georefMetrics?.meanPositionalErrorM}_${s.selectedEntityId}_${s.actionPlan.length}`
    );

    this.store.subscribe(
      (t) => {
        const s = this.store.getState();
        const slider = document.getElementById('slider-timeline');
        if (slider && document.activeElement !== slider) slider.value = String(s.activeFrameIndex);
        const clock = document.getElementById('timeline-clock');
        if (clock) clock.textContent = `${String(s.activeFrameIndex).padStart(2, '0')}s / ${s.missionDurationSec}s`;
        const readout = document.getElementById('telemetry-readout');
        if (readout && t) {
          readout.textContent =
            `GNSS ${t.gnss.lat.toFixed(5)}°N, ${t.gnss.lon.toFixed(5)}°E (${t.gnss.altM.toFixed(1)}m) | ` +
            `R:${t.orientation.rollDeg.toFixed(1)}° P:${t.orientation.pitchDeg.toFixed(1)}° Y:${t.orientation.yawDeg.toFixed(1)}° | ` +
            `Bat ${t.batteryPct}%`;
        }
      },
      (s) => s.currentTelemetry
    );
  }

  renderAll() {
    const s = this.store.getState();
    const gm = s.georefMetrics;
    const ds = s.damageSummary;

    // Header accuracy pill
    const accPill = document.getElementById('accuracy-pill');
    if (accPill && gm) {
      accPill.textContent = `Mean Error: ${gm.meanPositionalErrorM} m ${gm.passedThreshold ? '≤ 10m [PASS]' : '> 10m [UNCAL]'}`;
      accPill.className = `status-pill ${gm.passedThreshold ? 'pill-ok' : 'pill-warn'}`;
    }

    // HUD KPIs
    if (gm) {
      document.getElementById('kpi-flood-area').textContent = `${gm.postFloodAreaKm2} km² (+${gm.inundatedExpansionKm2})`;
    }
    if (ds) {
      document.getElementById('kpi-critical').textContent = `${ds.criticalEntities} / ${ds.highRiskEntities} High`;
      document.getElementById('kpi-blocked-roads').textContent = `${ds.blockedRoads} Blk · ${ds.restrictedRoads} Restr`;
      document.getElementById('kpi-pop').textContent = `~${ds.estimatedAffectedPopulation}`;
    }

    // Mini agent log feed
    const miniFeed = document.getElementById('agent-mini-feed');
    if (miniFeed) {
      miniFeed.innerHTML = s.agentMessages
        .map((m) => `<div style="margin-bottom:5px;"><strong style="color:#7dd3fc;">${m.agent}:</strong> ${m.summary}</div>`)
        .join('');
    }

    this.renderRightPanels();
  }

  renderRightPanels() {
    const s = this.store.getState();

    // 1. Action Plan Tab
    const actionEl = document.getElementById('tab-content-action');
    if (actionEl) {
      actionEl.innerHTML = s.actionPlan
        .map((plan) => {
          const tierCls = plan.tier.startsWith('P1')
            ? 'tier-p1'
            : plan.tier.startsWith('P2')
            ? 'tier-p2'
            : 'tier-p3';
          return `
            <div class="action-card">
              <div class="row-between">
                <strong>#${plan.rank} ${plan.cluster}</strong>
                <span class="tier-badge ${tierCls}">${plan.tier} · ${plan.priorityScore}/100</span>
              </div>
              <div class="mono-badge">${plan.resourceName} · ETA ${plan.etaMin} min</div>
              <p class="explain-text">${plan.explanation}</p>
              <div class="row-between">
                <span style="font-size:10.5px;color:#94a3b8;">Mode: ${plan.deploymentMode}</span>
                <button class="btn-accent" data-focus-idx="${plan.rank - 1}">Focus 3D</button>
              </div>
            </div>
          `;
        })
        .join('');

      actionEl.querySelectorAll('button[data-focus-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const plan = s.actionPlan[parseInt(btn.dataset.focusIdx, 10)];
          if (plan?.waypointsEnu?.length) {
            const target = plan.waypointsEnu[plan.waypointsEnu.length - 1];
            this.onFocusEnu?.(target);
          }
        });
      });
    }

    // 2. Detections Tab
    const detEl = document.getElementById('tab-content-detections');
    if (detEl) {
      detEl.innerHTML = s.detections
        .map((det) => {
          const sel = s.selectedEntityId === det.objectId ? 'selected' : '';
          return `
            <div class="det-card ${sel}" data-det-id="${det.objectId}" style="cursor:pointer;">
              <div class="row-between">
                <strong>${det.label}</strong>
                <span class="mono-badge">${det.objectClass.toUpperCase()} · ${(det.confidence * 100).toFixed(0)}%</span>
              </div>
              <div class="mono-badge" style="color:#cbd5e1;">
                ${det.worldCoordinates[0].toFixed(5)}°N, ${det.worldCoordinates[1].toFixed(5)}°E, ${det.worldCoordinates[2]}m
              </div>
              <div class="row-between" style="font-size:11px;color:#94a3b8;">
                <span>${det.damageGrade} (Depth ${det.waterDepthM}m)</span>
                <span>Est Err: ±${det.positionalErrorEstimateM}m (Act: ${det.actualErrorM}m)</span>
              </div>
            </div>
          `;
        })
        .join('');

      detEl.querySelectorAll('.det-card').forEach((card) => {
        card.addEventListener('click', () => {
          const id = card.dataset.detId;
          this.store.getState().setSelectedEntity(id);
          const det = s.detections.find((d) => d.objectId === id);
          if (det) this.onFocusEnu?.(det.enu);
        });
      });
    }

    // 3. Accuracy & GIS Tab
    const accEl = document.getElementById('tab-content-accuracy');
    if (accEl && s.georefMetrics) {
      const gm = s.georefMetrics;
      accEl.innerHTML = `
        <div class="panel-card">
          <div class="section-title">Georeferencing Accuracy Audit (Target ≤ 10m)</div>
          <div class="explain-text">
            <div><strong>Calibrated Mean Error:</strong> <span class="mono-badge">${gm.meanPositionalErrorM} m</span></div>
            <div><strong>Uncalibrated Baseline:</strong> <span class="mono-badge">${gm.uncalibratedMeanErrorM} m</span></div>
            <div><strong>P95 Error / Max Error:</strong> <span class="mono-badge">${gm.p95PositionalErrorM} m / ${gm.maxPositionalErrorM} m</span></div>
            <div><strong>Pre → Post Flood Area:</strong> <span class="mono-badge">${gm.preFloodAreaKm2} → ${gm.postFloodAreaKm2} km²</span></div>
          </div>
        </div>
        <div class="panel-card">
          <div class="section-title">GIS Road Network Passability</div>
          ${s.roads
            .map(
              (r) => `
            <div class="row-between" style="font-size:11px;border-bottom:1px solid rgba(148,163,184,0.1);padding-bottom:4px;">
              <span>${r.name}</span>
              <span class="mono-badge" style="color:${r.status === 'blocked' ? '#fb7185' : r.status === 'restricted' ? '#fbbf24' : '#34d399'};">
                ${r.status.toUpperCase()} (${r.maxDepthM}m)
              </span>
            </div>`
            )
            .join('')}
        </div>
      `;
    }

    // 4. Export Preview Tab
    const expEl = document.getElementById('tab-content-export');
    if (expEl) {
      const gj = buildGeoJson(s.detections.slice(0, 3), {
        missionId: s.missionId,
        meanPositionalErrorM: s.georefMetrics.meanPositionalErrorM,
        activeSatelliteLayer: s.activeSatelliteLayer
      });
      const csvSample = buildCsv(s.detections.slice(0, 4));
      expEl.innerHTML = `
        <div class="panel-card">
          <div class="section-title">GeoJSON Sample (First 3 of ${s.detections.length} Features)</div>
          <pre class="code-preview">${JSON.stringify(gj, null, 2)}</pre>
        </div>
        <div class="panel-card">
          <div class="section-title">CSV Sample</div>
          <pre class="code-preview">${csvSample}</pre>
        </div>
      `;
    }
  }
}

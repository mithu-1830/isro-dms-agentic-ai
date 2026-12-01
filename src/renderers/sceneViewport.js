/**
 * Hardware-Accelerated 3D Visualization Viewport (Three.js / WebGL)
 * - Auto-detects Desktop (60 FPS full mesh/shadows) vs Mobile (30+ FPS + DRS)
 * - Touch gestures (pinch-to-zoom, 2-finger tilt, 1-finger rotate) & Keyboard WASD nav
 * - Graceful WebGL context-loss / GPU limit fallback to 2D Canvas Tactical Vector Map
 * - Isolated render loop reading from useDisasterStore.getState() without memory leaks
 */
import {
  BASE_FLOOD_LEVEL_ENU_M,
  POPULATION_CLUSTERS,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';
import { Canvas2DFallbackRenderer } from './canvas2dFallback.js';

// Map local ENU (East=+X, North=+Y, Up=+Z) -> Three.js (East=+X, Up=+Y, South=+Z => z = -North)
function enuToThree(e, n, u = 0) {
  return [e, u, -n];
}

export class SceneViewportController {
  constructor(container, store, callbacks = {}) {
    this.container = container;
    this.store = store;
    this.callbacks = callbacks;

    this.THREE = null;
    this.OrbitControls = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.controls = null;
    this.fallback2d = null;

    this.timelineFrames = [];
    this.groups = {};
    this.pickables = [];
    this.animatedBeacons = [];
    this.uavMesh = null;
    this.uavFrustum = null;
    this.waterMesh = null;
    this.waterBasePositions = null;
    this.terrainMesh = null;
    this.terrainTex = null;

    this.keysPressed = new Set();
    this.rafId = null;
    this.lastFrameTs = performance.now();
    this.fpsWindowFrames = 0;
    this.fpsWindowStart = performance.now();
    this.unsubscribers = [];
    this.disposed = false;

    this._detectProfile();
    this._bindGlobalInputs();
  }

  _detectProfile() {
    const isMobile =
      window.innerWidth < 768 ||
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    this.store.getState().setViewportProfile(isMobile ? 'mobile' : 'desktop', isMobile ? 30 : 60);
  }

  async init() {
    const mode = this.store.getState().renderMode;
    if (mode === 'canvas2d') {
      this._activateFallback2D(false);
      if (!this.rafId) this._startLoop();
      return;
    }

    try {
      const [threeMod, controlsMod] = await Promise.all([
        import('three'),
        import('three/addons/controls/OrbitControls.js')
      ]);
      this.THREE = threeMod;
      this.OrbitControls = controlsMod.OrbitControls;
      this._initThreeScene();
      if (this.timelineFrames.length) this.setTimeline(this.timelineFrames);
      this.store.getState().setRenderMode('threejs', false);
    } catch (err) {
      console.warn('Three.js WebGL unavailable, switching gracefully to 2D Canvas fallback:', err);
      this._activateFallback2D(false);
    }

    if (this.unsubscribers.length === 0) this._subscribeToStore();
    if (!this.rafId) this._startLoop();
  }

  _initThreeScene() {
    const THREE = this.THREE;
    const state = this.store.getState();
    const isMobile = state.viewportProfile === 'mobile';

    const rect = this.container.getBoundingClientRect();
    const width = Math.max(300, rect.width);
    const height = Math.max(240, rect.height);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isMobile,
      powerPreference: isMobile ? 'low-power' : 'high-performance',
      alpha: false
    });
    renderer.setSize(width, height);
    const baseDpr = isMobile ? 0.85 : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(baseDpr);
    renderer.shadowMap.enabled = !isMobile;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;

    renderer.domElement.className = 'w-full h-full block touch-none';
    this.container.innerHTML = '';
    this.container.appendChild(renderer.domElement);

    // WebGL Context Loss stability rule
    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._activateFallback2D(true);
    });

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#060d1b');
    scene.fog = new THREE.FogExp2('#060d1b', isMobile ? 0.0014 : 0.00085);

    const camera = new THREE.PerspectiveCamera(48, width / height, 2, isMobile ? 1600 : 2800);
    camera.position.set(-240, 235, 310);

    const controls = new this.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.maxPolarAngle = Math.PI * 0.47;
    controls.minDistance = 45;
    controls.maxDistance = isMobile ? 650 : 950;
    controls.target.set(0, 6, 0);

    // Mobile touch gestures: 1-finger rotate, 2-finger pinch-zoom & tilt
    controls.touches = {
      ONE: THREE.TOUCH.ROTATE,
      TWO: THREE.TOUCH.DOLLY_PAN
    };

    // Lighting
    const hemi = new THREE.HemisphereLight('#7dd3fc', '#1e293b', 0.85);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight('#f8fafc', 1.45);
    sun.position.set(220, 320, 180);
    if (!isMobile) {
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      sun.shadow.camera.left = -380;
      sun.shadow.camera.right = 380;
      sun.shadow.camera.top = 380;
      sun.shadow.camera.bottom = -380;
    }
    scene.add(sun);

    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.controls = controls;
    this.raycaster = new THREE.Raycaster();
    this.pointerNdc = new THREE.Vector2();

    this.groups = {
      terrain: new THREE.Group(),
      water: new THREE.Group(),
      contours: new THREE.Group(),
      roads: new THREE.Group(),
      facilities: new THREE.Group(),
      detections: new THREE.Group(),
      heatmap: new THREE.Group(),
      corridors: new THREE.Group(),
      uav: new THREE.Group()
    };
    Object.values(this.groups).forEach((g) => scene.add(g));

    this._buildTerrainMesh();
    this._buildWaterMesh();
    this._buildUavActor();
    this._rebuildDynamicGisAndAgents();

    // Pointer hover & click picking
    renderer.domElement.addEventListener('pointermove', (ev) => this._onPointerMove(ev));
    renderer.domElement.addEventListener('click', (ev) => this._onPointerClick(ev));
  }

  _buildSatelliteTexture() {
    const THREE = this.THREE;
    const state = this.store.getState();
    const size = state.viewportProfile === 'mobile' ? 128 : 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(size, size);
    const data = img.data;

    for (let py = 0; py < size; py++) {
      // PlaneGeometry rotated -PI/2 around X maps v=0->N=+400, v=1->N=-400
      const n = 400 - (py / (size - 1)) * 800;
      for (let px = 0; px < size; px++) {
        const e = -400 + (px / (size - 1)) * 800;
        const elev = getTerrainHeightEnu(e, n);
        const depth = getFloodDepthAtEnu(e, n, state.floodStageOffsetM);
        const idx = (py * size + px) * 4;

        let r, g, b;
        if (state.activeSatelliteLayer === 'sar') {
          // EOS-04 C-Band SAR backscatter
          const speckle = (((px * 73856093) ^ (py * 19349663)) & 31) - 15;
          if (depth > 0.05) {
            r = 16;
            g = 34;
            b = 56;
          } else {
            const v = Math.min(220, Math.max(40, Math.round(92 + elev * 10 + speckle)));
            r = v - 6;
            g = v + 6;
            b = v + 14;
          }
        } else if (state.activeSatelliteLayer === 'hyperspectral') {
          // HySIS NDWI moisture & material signatures
          if (depth > 0.05) {
            r = 14;
            g = 116;
            b = Math.min(248, Math.round(160 + depth * 35));
          } else {
            r = Math.max(30, Math.round(78 + elev * 7));
            g = Math.min(210, Math.round(125 + elev * 9));
            b = 65;
          }
        } else {
          // Cartosat-3 Optical
          if (depth > 0.05) {
            r = 38;
            g = 86;
            b = 114;
          } else {
            r = Math.max(35, Math.round(52 + elev * 7));
            g = Math.min(155, Math.round(84 + elev * 9));
            b = Math.max(35, Math.round(50 + elev * 5));
          }
          if (state.cloudCoverActive) {
            const cloud = 0.45 * (0.5 + 0.5 * Math.sin(e * 0.013) * Math.cos(n * 0.011));
            r = Math.round(r * (1 - cloud) + 225 * cloud);
            g = Math.round(g * (1 - cloud) + 232 * cloud);
            b = Math.round(b * (1 - cloud) + 240 * cloud);
          }
        }

        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    if (this.terrainTex) this.terrainTex.dispose();
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.terrainTex = tex;
    return tex;
  }

  _buildTerrainMesh() {
    const THREE = this.THREE;
    const isMobile = this.store.getState().viewportProfile === 'mobile';
    const segs = isMobile ? 52 : 96;
    const geom = new THREE.PlaneGeometry(800, 800, segs, segs);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const e = pos.getX(i);
      const n = -pos.getZ(i);
      const h = getTerrainHeightEnu(e, n);
      pos.setY(i, h);
    }
    geom.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      map: this._buildSatelliteTexture(),
      roughness: 0.86,
      metalness: 0.08
    });

    const mesh = new THREE.Mesh(geom, mat);
    mesh.receiveShadow = !isMobile;
    this.terrainMesh = mesh;
    this.groups.terrain.add(mesh);
  }

  _buildWaterMesh() {
    const THREE = this.THREE;
    const state = this.store.getState();
    const isMobile = state.viewportProfile === 'mobile';
    const segs = isMobile ? 36 : 64;
    const geom = new THREE.PlaneGeometry(780, 780, segs, segs);
    geom.rotateX(-Math.PI / 2);

    this.waterBasePositions = Float32Array.from(geom.attributes.position.array);

    const mat = new THREE.MeshPhysicalMaterial({
      color: '#0ea5e9',
      emissive: '#082f49',
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.72,
      roughness: 0.18,
      metalness: 0.15
    });

    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.y = BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM;
    this.waterMesh = mesh;
    this.groups.water.add(mesh);

    this._buildFloodContours();
  }

  _buildFloodContours() {
    const THREE = this.THREE;
    this._clearGroup(this.groups.contours);
    const state = this.store.getState();
    const waterZ = BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM;

    const contourMat = new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.7 });
    // Trace shoreline contour points along horizontal & vertical scanlines
    const pts = [];
    const step = 16;
    for (let n = -360; n <= 360; n += step) {
      for (let e = -360; e < 360; e += step) {
        const d1 = waterZ - getTerrainHeightEnu(e, n);
        const d2 = waterZ - getTerrainHeightEnu(e + step, n);
        if ((d1 >= 0 && d2 < 0) || (d1 < 0 && d2 >= 0)) {
          const t = Math.abs(d1) / (Math.abs(d1) + Math.abs(d2) + 1e-5);
          const ce = e + t * step;
          pts.push(new THREE.Vector3(...enuToThree(ce, n, waterZ + 0.25)));
        }
      }
    }
    if (pts.length > 0) {
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const cloud = new THREE.Points(
        geo,
        new THREE.PointsMaterial({ color: '#38bdf8', size: 3.2, sizeAttenuation: true })
      );
      this.groups.contours.add(cloud);
    }
    contourMat.dispose();
  }

  _buildUavActor() {
    const THREE = this.THREE;
    const drone = new THREE.Group();

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(5, 1.8, 7),
      new THREE.MeshStandardMaterial({ color: '#facc15', emissive: '#ca8a04', emissiveIntensity: 0.5 })
    );
    drone.add(body);

    // 4 rotor arms
    const armMat = new THREE.MeshStandardMaterial({ color: '#e2e8f0' });
    const rotorMat = new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.7 });
    const offsets = [
      [-4.5, 0.8, -4.5],
      [4.5, 0.8, -4.5],
      [-4.5, 0.8, 4.5],
      [4.5, 0.8, 4.5]
    ];
    offsets.forEach(([ox, oy, oz]) => {
      const rotor = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 0.25, 12), rotorMat);
      rotor.position.set(ox, oy, oz);
      drone.add(rotor);
      const hub = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), armMat);
      hub.position.set(ox * 0.5, 0.4, oz * 0.5);
      drone.add(hub);
    });

    // Camera FoV frustum cone pointing downward-forward
    const frustumGeo = new THREE.ConeGeometry(44, 118, 4, 1, true);
    frustumGeo.translate(0, -59, 0);
    frustumGeo.rotateX(-0.62); // tilted forward ~35 deg from nadir
    const frustumMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      wireframe: true,
      transparent: true,
      opacity: 0.34
    });
    const frustum = new THREE.Mesh(frustumGeo, frustumMat);
    drone.add(frustum);

    this.uavMesh = drone;
    this.uavFrustum = frustum;
    this.groups.uav.add(drone);
  }

  setTimeline(frames) {
    this.timelineFrames = frames || [];
    if (this.fallback2d) this.fallback2d.setTimeline(frames);
    if (!this.THREE || !this.groups.uav) return;

    // Draw trajectory line
    const THREE = this.THREE;
    const oldTraj = this.groups.uav.getObjectByName('uavTrajectoryLine');
    if (oldTraj) {
      this.groups.uav.remove(oldTraj);
      oldTraj.geometry.dispose();
    }

    if (this.timelineFrames.length > 1) {
      const pts = this.timelineFrames.map(
        (f) => new THREE.Vector3(...enuToThree(...f.telemetry.trueUavEnu))
      );
      const curve = new THREE.CatmullRomCurve3(pts);
      const trajGeo = new THREE.TubeGeometry(curve, 64, 0.9, 6, false);
      const trajMat = new THREE.MeshBasicMaterial({ color: '#facc15', transparent: true, opacity: 0.8 });
      const line = new THREE.Mesh(trajGeo, trajMat);
      line.name = 'uavTrajectoryLine';
      this.groups.uav.add(line);
    }
  }

  _clearGroup(group) {
    if (!group) return;
    while (group.children.length > 0) {
      const child = group.children[0];
      group.remove(child);
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
        else child.material.dispose();
      }
    }
  }

  _rebuildDynamicGisAndAgents() {
    if (!this.THREE) return;
    const THREE = this.THREE;
    const state = this.store.getState();

    this.pickables = [];
    this.animatedBeacons = [];

    // 1. Roads
    this._clearGroup(this.groups.roads);
    state.roads.forEach((road) => {
      const pA = new THREE.Vector3(...enuToThree(road.fromEnu[0], road.fromEnu[1], road.fromEnu[2] + 1.2));
      const pB = new THREE.Vector3(...enuToThree(road.toEnu[0], road.toEnu[1], road.toEnu[2] + 1.2));
      const mid = pA.clone().lerp(pB, 0.5);
      mid.y += 1.0;
      const curve = new THREE.CatmullRomCurve3([pA, mid, pB]);
      const geo = new THREE.TubeGeometry(curve, 10, 2.0, 6, false);
      const color =
        road.status === 'blocked' ? '#ef4444' : road.status === 'restricted' ? '#f59e0b' : '#22c55e';
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.25
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { id: road.id, title: road.name, subtitle: `${road.status.toUpperCase()} | max depth ${road.maxDepthM}m` };
      this.groups.roads.add(mesh);
      this.pickables.push(mesh);
    });

    // 2. Facilities
    this._clearGroup(this.groups.facilities);
    state.facilities.forEach((fac) => {
      const color = fac.status === 'operational' ? '#10b981' : '#f43f5e';
      const geo =
        fac.category === 'helipad'
          ? new THREE.CylinderGeometry(11, 11, 2.5, 16)
          : new THREE.BoxGeometry(16, 12, 16);
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.35
      });
      const mesh = new THREE.Mesh(geo, mat);
      const pos = enuToThree(fac.enu[0], fac.enu[1], fac.enu[2] + 5);
      mesh.position.set(...pos);
      mesh.userData = { id: fac.id, title: fac.name, subtitle: `${fac.category} | ${fac.status}` };
      this.groups.facilities.add(mesh);
      this.pickables.push(mesh);
    });

    // 3. Detections (Buildings, Vehicles, Stranded People Beacons)
    this._clearGroup(this.groups.detections);
    state.detections.forEach((det) => {
      const isSelected = state.selectedEntityId === det.objectId;
      const pos = enuToThree(det.enu[0], det.enu[1], det.enu[2]);

      if (det.objectClass === 'building') {
        const bHeight = det.objectId === 'BLD-06' ? 16 : 10;
        const bWidth = det.objectId === 'BLD-06' ? 26 : 16;
        const geo = new THREE.BoxGeometry(bWidth, bHeight, bWidth * 0.8);
        const color =
          det.severity === 'critical'
            ? '#f43f5e'
            : det.severity === 'high'
            ? '#fb923c'
            : '#34d399';
        const mat = new THREE.MeshStandardMaterial({
          color: isSelected ? '#ffffff' : '#94a3b8',
          emissive: color,
          emissiveIntensity: isSelected ? 0.6 : 0.25
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(pos[0], pos[1] + bHeight * 0.5, pos[2]);
        mesh.userData = {
          id: det.objectId,
          title: `${det.label} (${det.objectId})`,
          subtitle: `${det.damageGrade} | Err ±${det.positionalErrorEstimateM}m`
        };
        this.groups.detections.add(mesh);
        this.pickables.push(mesh);
      } else {
        const isPerson = det.objectClass === 'person';
        const color = isPerson ? '#ff4d6d' : '#22d3ee';
        const markerGeo = isPerson
          ? new THREE.OctahedronGeometry(4.2, 0)
          : new THREE.BoxGeometry(7.5, 4.2, 4.8);
        const markerMat = new THREE.MeshStandardMaterial({
          color: isSelected ? '#ffffff' : color,
          emissive: color,
          emissiveIntensity: 0.7
        });
        const mesh = new THREE.Mesh(markerGeo, markerMat);
        const baseY = Math.max(pos[1], BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM) + 4.5;
        mesh.position.set(pos[0], baseY, pos[2]);
        mesh.userData = {
          id: det.objectId,
          title: `${det.label} (${det.objectId})`,
          subtitle: `${det.damageGrade} | Err ±${det.positionalErrorEstimateM}m`
        };
        this.groups.detections.add(mesh);
        this.pickables.push(mesh);

        // Pulsing halo ring
        const ringGeo = new THREE.RingGeometry(5.5, 7.5, 20);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          color: isSelected ? '#ffffff' : color,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.75
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.set(pos[0], baseY - 2.5, pos[2]);
        this.groups.detections.add(ring);
        this.animatedBeacons.push({ mesh, ring, baseY, phase: Math.random() * Math.PI * 2 });
      }
    });

    // 4. Population Heatmap Discs
    this._clearGroup(this.groups.heatmap);
    POPULATION_CLUSTERS.forEach((pop) => {
      const geo = new THREE.CircleGeometry(65, 24);
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.MeshBasicMaterial({
        color: '#f97316',
        transparent: true,
        opacity: 0.24,
        depthWrite: false
      });
      const disc = new THREE.Mesh(geo, mat);
      const p = enuToThree(pop.enu[0], pop.enu[1], BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM + 0.4);
      disc.position.set(...p);
      this.groups.heatmap.add(disc);
    });

    // 5. Rescue Corridors
    this._clearGroup(this.groups.corridors);
    state.actionPlan.forEach((plan) => {
      if (!plan.waypointsEnu || plan.waypointsEnu.length < 2) return;
      const pts = plan.waypointsEnu.map((wp) => {
        const p = enuToThree(wp[0], wp[1], Math.max(wp[2], BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM) + 6);
        return new THREE.Vector3(...p);
      });
      const curve = new THREE.CatmullRomCurve3(pts);
      const geo = new THREE.TubeGeometry(curve, 24, 1.5, 6, false);
      const color = plan.tier.startsWith('P1') ? '#38bdf8' : '#a855f7';
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.65,
        transparent: true,
        opacity: 0.85
      });
      const tube = new THREE.Mesh(geo, mat);
      this.groups.corridors.add(tube);
    });
  }

  _subscribeToStore() {
    this.unsubscribers.push(
      this.store.subscribe(
        () => {
          if (this.terrainMesh) {
            this.terrainMesh.material.map = this._buildSatelliteTexture();
            this.terrainMesh.material.needsUpdate = true;
          }
          if (this.waterMesh) {
            this.waterMesh.position.y =
              BASE_FLOOD_LEVEL_ENU_M + this.store.getState().floodStageOffsetM;
            this._buildFloodContours();
          }
          this._rebuildDynamicGisAndAgents();
        },
        (s) =>
          `${s.activeSatelliteLayer}_${s.cloudCoverActive}_${s.floodStageOffsetM}_${s.detections.length}_${s.selectedEntityId}`
      )
    );

    this.unsubscribers.push(
      this.store.subscribe(
        (layers) => {
          if (!this.groups.terrain) return;
          this.groups.terrain.visible = layers.terrain;
          this.groups.water.visible = layers.floodWater;
          this.groups.contours.visible = layers.floodWater && layers.floodContours;
          this.groups.uav.visible = layers.uavTrajectory;
          this.groups.detections.visible = layers.detections3D;
          this.groups.heatmap.visible = layers.populationHeatmap;
          this.groups.roads.visible = layers.roadsAndFacilities;
          this.groups.facilities.visible = layers.roadsAndFacilities;
          this.groups.corridors.visible = layers.rescueCorridors;
        },
        (s) => s.layers
      )
    );
  }

  _activateFallback2D(contextLost) {
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = null;
    }
    this.THREE = null;
    this.container.innerHTML = '';
    this.fallback2d = new Canvas2DFallbackRenderer(this.container, this.store, {
      onHoverEntity: this.callbacks.onHoverEntity,
      onSelectEntity: this.callbacks.onSelectEntity
    });
    this.fallback2d.setTimeline(this.timelineFrames);
    this.store.getState().setRenderMode('canvas2d', contextLost);
  }

  toggleFallbackMode(use2D) {
    if (use2D && !this.fallback2d) {
      this._activateFallback2D(false);
    } else if (!use2D && this.fallback2d) {
      this.fallback2d.dispose();
      this.fallback2d = null;
      this.store.getState().setRenderMode('threejs', false);
      this.init();
    }
  }

  focusOnEnu(enu) {
    if (this.controls && this.camera) {
      const target = enuToThree(enu[0], enu[1], enu[2]);
      this.controls.target.set(target[0], target[1], target[2]);
      this.camera.position.set(target[0] - 85, target[1] + 95, target[2] + 105);
      this.controls.update();
    }
  }

  _bindGlobalInputs() {
    this._onKeyDown = (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      this.keysPressed.add(e.key.toLowerCase());
    };
    this._onKeyUp = (e) => {
      this.keysPressed.delete(e.key.toLowerCase());
    };
    this._onResize = () => {
      this._detectProfile();
      if (this.fallback2d) {
        this.fallback2d.resize();
        return;
      }
      if (this.renderer && this.camera) {
        const rect = this.container.getBoundingClientRect();
        const w = Math.max(300, rect.width);
        const h = Math.max(240, rect.height);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h);
      }
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('resize', this._onResize);
  }

  _updateKeyboardNavigation(dt) {
    if (!this.controls || !this.camera || this.keysPressed.size === 0) return;
    const speed = 110 * dt;
    const forward = new this.THREE.Vector3();
    this.camera.getWorldDirection(forward);
    forward.y = 0;
    forward.normalize();
    const right = new this.THREE.Vector3().crossVectors(forward, this.camera.up).normalize();

    const move = new this.THREE.Vector3();
    if (this.keysPressed.has('w') || this.keysPressed.has('arrowup')) move.addScaledVector(forward, speed);
    if (this.keysPressed.has('s') || this.keysPressed.has('arrowdown')) move.addScaledVector(forward, -speed);
    if (this.keysPressed.has('d') || this.keysPressed.has('arrowright')) move.addScaledVector(right, speed);
    if (this.keysPressed.has('a') || this.keysPressed.has('arrowleft')) move.addScaledVector(right, -speed);

    this.camera.position.add(move);
    this.controls.target.add(move);
  }

  _onPointerMove(ev) {
    if (!this.renderer || !this.camera) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length > 0) {
      this.renderer.domElement.style.cursor = 'pointer';
      this.callbacks.onHoverEntity?.(hits[0].object.userData, ev.clientX, ev.clientY);
    } else {
      this.renderer.domElement.style.cursor = 'grab';
      this.callbacks.onHoverEntity?.(null, ev.clientX, ev.clientY);
    }
  }

  _onPointerClick(ev) {
    if (!this.renderer || !this.camera) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length > 0) {
      this.callbacks.onSelectEntity?.(hits[0].object.userData.id);
    }
  }

  _startLoop() {
    const tick = (now) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);

      const dt = Math.min(0.1, (now - this.lastFrameTs) / 1000);
      this.lastFrameTs = now;
      const elapsedSec = now / 1000;
      const state = this.store.getState();

      if (this.fallback2d) {
        this.fallback2d.renderFrame(elapsedSec);
      } else if (this.renderer && this.scene && this.camera) {
        this._updateKeyboardNavigation(dt);

        // Animate flood water waves gently
        if (this.waterMesh && this.waterBasePositions && state.layers.floodWater) {
          const pos = this.waterMesh.geometry.attributes.position;
          const base = this.waterBasePositions;
          for (let i = 0; i < pos.count; i++) {
            const x = base[i * 3];
            const z = base[i * 3 + 2];
            pos.setY(i, Math.sin(x * 0.04 + elapsedSec * 1.8) * 0.16 + Math.cos(z * 0.045 + elapsedSec * 1.4) * 0.16);
          }
          pos.needsUpdate = true;
        }

        // Animate UAV position & orientation along trajectory
        if (this.uavMesh && this.timelineFrames.length > 0) {
          const frame = this.timelineFrames[state.activeFrameIndex] || this.timelineFrames[0];
          const [tx, ty, tz] = enuToThree(...frame.telemetry.trueUavEnu);
          this.uavMesh.position.set(tx, ty, tz);
          this.uavMesh.rotation.set(
            0,
            (-frame.telemetry.orientation.yawDeg * Math.PI) / 180,
            0
          );
        }

        // Animate distress beacons
        for (const b of this.animatedBeacons) {
          const s = 1 + 0.35 * Math.sin(elapsedSec * 3.5 + b.phase);
          b.ring.scale.set(s, s, 1);
          b.mesh.position.y = b.baseY + Math.sin(elapsedSec * 2.5 + b.phase) * 1.2;
        }

        this.controls.update();
        this.renderer.render(this.scene, this.camera);
      }

      // FPS & Dynamic Resolution Scaling (DRS) monitor every 750ms
      this.fpsWindowFrames++;
      const winMs = now - this.fpsWindowStart;
      if (winMs >= 750) {
        const fps = Math.round((this.fpsWindowFrames * 1000) / winMs);
        const avgFrameMs = Number((winMs / this.fpsWindowFrames).toFixed(1));
        let drs = state.drsScale;

        if (this.renderer) {
          const targetFps = state.viewportProfile === 'mobile' ? 30 : 60;
          if (fps < targetFps - 6 && drs > 0.6) {
            drs = Number(Math.max(0.6, drs - 0.1).toFixed(2));
            this.renderer.setPixelRatio(drs);
          } else if (fps >= targetFps && drs < (state.viewportProfile === 'mobile' ? 1.0 : 1.5)) {
            drs = Number(Math.min(state.viewportProfile === 'mobile' ? 1.0 : 1.5, drs + 0.05).toFixed(2));
            this.renderer.setPixelRatio(drs);
          }
        }

        this.store.getState().updatePerfStats(
          fps,
          avgFrameMs,
          this.renderer ? this.renderer.info.render.calls : 1,
          drs
        );
        this.fpsWindowFrames = 0;
        this.fpsWindowStart = now;
      }
    };

    this.rafId = requestAnimationFrame(tick);
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.unsubscribers.forEach((u) => u());
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('resize', this._onResize);
    if (this.fallback2d) this.fallback2d.dispose();
    if (this.renderer) this.renderer.dispose();
  }
}

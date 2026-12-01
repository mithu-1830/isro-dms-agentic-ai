/**
 * High-Fidelity Hardware-Accelerated 3D Visualization Viewport (Three.js / WebGL)
 * - Hillshaded 512px satellite DEM textures (EOS-04 SAR, Cartosat-3 Optical, HySIS)
 * - Atmospheric Sky Dome + Monsoon / Daylight / Night-SAR lighting modes
 * - Multi-part 3D buildings, Aluva Bridge with debris blockage, Substation, Hospital Helipad
 * - Live animated rescue units (HAL Dhruv Helicopter, NDRF Boats, Amphibious Sherp)
 * - Real-time raycasted UAV ground camera footprint polygon
 * - Camera modes: Free Orbit, Follow UAV, Top-Down Tactical + live cursor WGS84/depth probe
 * - Graceful fallback to 2D Canvas Tactical Vector Map on WebGL loss / offline mode
 */
import {
  enuToGeodetic,
  undistortPixel,
  buildCameraToEnuMatrix,
  intersectRayWithTerrain
} from '../core/georeferencing.js';
import {
  MISSION_ORIGIN,
  BASE_FLOOD_LEVEL_ENU_M,
  POPULATION_CLUSTERS,
  TRUE_BORESIGHT_DRIFT,
  CAMERA_INTRINSICS,
  CAMERA_DISTORTION,
  getTerrainHeightEnu,
  getFloodDepthAtEnu
} from '../data/scenarioData.js';
import { Canvas2DFallbackRenderer } from './canvas2dFallback.js';

function enuToThree(e, n, u = 0) {
  return [e, u, -n];
}

function threeToEnu(x, y, z) {
  return [x, -z, y];
}

function mulMat3VecLocal(M, v) {
  return [
    M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
    M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
    M[6] * v[0] + M[7] * v[1] + M[8] * v[2]
  ];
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
    this.animatedVehicles = [];
    this.uavMesh = null;
    this.uavRotors = [];
    this.uavFootprintLine = null;
    this.waterMesh = null;
    this.waterBasePositions = null;
    this.terrainMesh = null;
    this.terrainTex = null;
    this.skyDome = null;
    this.hemiLight = null;
    this.sunLight = null;

    this.keysPressed = new Set();
    this.rafId = null;
    this.lastFrameTs = performance.now();
    this.fpsWindowFrames = 0;
    this.fpsWindowStart = performance.now();
    this.unsubscribers = [];
    this.disposed = false;
    this.smoothUavPos = null;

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
    renderer.toneMappingExposure = 1.12;

    renderer.domElement.className = 'w-full h-full block touch-none';
    this.container.innerHTML = '';
    this.container.appendChild(renderer.domElement);

    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._activateFallback2D(true);
    });

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#071124');
    scene.fog = new THREE.FogExp2('#091529', isMobile ? 0.0012 : 0.00072);

    const camera = new THREE.PerspectiveCamera(46, width / height, 2, isMobile ? 1800 : 3200);
    camera.position.set(-220, 210, 290);

    const controls = new this.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.maxPolarAngle = Math.PI * 0.47;
    controls.minDistance = 40;
    controls.maxDistance = isMobile ? 700 : 980;
    controls.target.set(0, 6, 0);
    controls.touches = {
      ONE: THREE.TOUCH.ROTATE,
      TWO: THREE.TOUCH.DOLLY_PAN
    };

    // Sky Dome Gradient
    const skyGeo = new THREE.SphereGeometry(1400, 24, 16);
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        topColor: { value: new THREE.Color('#061228') },
        horizonColor: { value: new THREE.Color('#132a4a') }
      },
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 horizonColor;
        varying vec3 vWorldPos;
        void main() {
          float h = clamp(normalize(vWorldPos).y * 1.8, 0.0, 1.0);
          gl_FragColor = vec4(mix(horizonColor, topColor, pow(h, 0.65)), 1.0);
        }
      `
    });
    const skyDome = new THREE.Mesh(skyGeo, skyMat);
    scene.add(skyDome);
    this.skyDome = skyDome;

    // Three-point Atmospheric Lighting
    const hemi = new THREE.HemisphereLight('#93c5fd', '#1e293b', 0.95);
    scene.add(hemi);
    this.hemiLight = hemi;

    const sun = new THREE.DirectionalLight('#fff7ed', 1.55);
    sun.position.set(240, 310, 190);
    if (!isMobile) {
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.bias = -0.0005;
      sun.shadow.camera.left = -400;
      sun.shadow.camera.right = 400;
      sun.shadow.camera.top = 400;
      sun.shadow.camera.bottom = -400;
    }
    scene.add(sun);
    this.sunLight = sun;

    const rim = new THREE.DirectionalLight('#38bdf8', 0.45);
    rim.position.set(-240, 140, -220);
    scene.add(rim);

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
      infrastructure: new THREE.Group(),
      facilities: new THREE.Group(),
      detections: new THREE.Group(),
      heatmap: new THREE.Group(),
      corridors: new THREE.Group(),
      rescueUnits: new THREE.Group(),
      uav: new THREE.Group()
    };
    Object.values(this.groups).forEach((g) => scene.add(g));

    this._applyLightingMode();
    this._buildTerrainMesh();
    this._buildWaterMesh();
    this._buildStaticInfrastructure();
    this._buildUavActor();
    this._rebuildDynamicGisAndAgents();

    renderer.domElement.addEventListener('pointermove', (ev) => this._onPointerMove(ev));
    renderer.domElement.addEventListener('click', (ev) => this._onPointerClick(ev));
  }

  _applyLightingMode() {
    if (!this.scene || !this.skyDome || !this.hemiLight || !this.sunLight) return;
    const mode = this.store.getState().lightingMode;
    if (mode === 'daylight') {
      this.skyDome.material.uniforms.topColor.value.set('#0c4a6e');
      this.skyDome.material.uniforms.horizonColor.value.set('#38bdf8');
      this.scene.fog.color.set('#1e3a5f');
      this.hemiLight.intensity = 1.25;
      this.sunLight.intensity = 2.0;
      this.sunLight.color.set('#fffbeb');
    } else if (mode === 'night_sar') {
      this.skyDome.material.uniforms.topColor.value.set('#020617');
      this.skyDome.material.uniforms.horizonColor.value.set('#0f172a');
      this.scene.fog.color.set('#020617');
      this.hemiLight.intensity = 0.42;
      this.sunLight.intensity = 0.55;
      this.sunLight.color.set('#7dd3fc');
    } else {
      // Monsoon overcast
      this.skyDome.material.uniforms.topColor.value.set('#081529');
      this.skyDome.material.uniforms.horizonColor.value.set('#1e334d');
      this.scene.fog.color.set('#0b192e');
      this.hemiLight.intensity = 0.95;
      this.sunLight.intensity = 1.5;
      this.sunLight.color.set('#f1f5f9');
    }
  }

  _buildSatelliteTexture() {
    const THREE = this.THREE;
    const state = this.store.getState();
    const size = state.viewportProfile === 'mobile' ? 256 : 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(size, size);
    const data = img.data;

    // Light vector for analytical DEM hillshade
    const lx = 0.56;
    const ly = 0.62;
    const lz = 0.55;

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
        const shade = Math.max(0.45, Math.min(1.25, ((nx * lx + ny * ly + nz * lz) / nLen) * 1.18));

        const depth = getFloodDepthAtEnu(e, n, state.floodStageOffsetM);
        const idx = (py * size + px) * 4;

        // Subtle agricultural parcel & urban texture pattern
        const parcel =
          Math.sin(e * 0.065) * Math.cos(n * 0.065) > 0.35 ? 1.08 : 0.94;
        const microNoise = ((((px * 73856093) ^ (py * 19349663)) & 31) - 15) * 0.8;

        let r, g, b;
        if (state.activeSatelliteLayer === 'sar') {
          const speckle = microNoise * 1.4;
          if (depth > 0.05) {
            r = 12;
            g = 28;
            b = 46;
          } else {
            const base = Math.max(38, Math.min(215, (86 + elev * 10) * shade + speckle));
            r = base * 0.88;
            g = base * 1.02;
            b = base * 1.12;
          }
        } else if (state.activeSatelliteLayer === 'hyperspectral') {
          if (depth > 0.05) {
            r = 14;
            g = Math.max(45, 115 - depth * 18);
            b = Math.min(248, 155 + depth * 35);
          } else {
            r = (70 + elev * 7) * shade * parcel;
            g = Math.min(220, (128 + elev * 10) * shade * parcel);
            b = 62 * shade;
          }
        } else {
          // Cartosat-3 High-Res Optical
          if (depth > 0.05) {
            // Silt-laden floodwater near shallow banks
            const shallow = Math.max(0, 1 - depth / 1.4);
            r = 34 + shallow * 36;
            g = 78 + shallow * 22;
            b = 104 - shallow * 12;
          } else if (elev < 1.2) {
            // Wet riverbank mud & riparian grass
            r = (68 + elev * 8) * shade + microNoise;
            g = (92 + elev * 9) * shade + microNoise;
            b = (56 + elev * 4) * shade;
          } else {
            // Tropical foliage & higher ridge soil
            r = (50 + elev * 5.5) * shade * parcel + microNoise;
            g = Math.min(168, (94 + elev * 7.5) * shade * parcel + microNoise);
            b = (48 + elev * 3.5) * shade;
          }

          if (state.cloudCoverActive) {
            const cloud =
              0.42 * (0.5 + 0.5 * Math.sin(e * 0.011 + 0.6) * Math.cos(n * 0.01));
            r = r * (1 - cloud) + 228 * cloud;
            g = g * (1 - cloud) + 235 * cloud;
            b = b * (1 - cloud) + 244 * cloud;
          }
        }

        data[idx] = Math.max(0, Math.min(255, Math.round(r)));
        data[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
        data[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    if (this.terrainTex) this.terrainTex.dispose();
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.terrainTex = tex;
    return tex;
  }

  _buildTerrainMesh() {
    const THREE = this.THREE;
    const isMobile = this.store.getState().viewportProfile === 'mobile';
    const segs = isMobile ? 64 : 112;
    const geom = new THREE.PlaneGeometry(800, 800, segs, segs);
    geom.rotateX(-Math.PI / 2);

    const pos = geom.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const e = pos.getX(i);
      const n = -pos.getZ(i);
      pos.setY(i, getTerrainHeightEnu(e, n));
    }
    geom.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({
      map: this._buildSatelliteTexture(),
      roughness: 0.84,
      metalness: 0.06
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
    const segs = isMobile ? 42 : 76;
    const geom = new THREE.PlaneGeometry(785, 785, segs, segs);
    geom.rotateX(-Math.PI / 2);

    this.waterBasePositions = Float32Array.from(geom.attributes.position.array);

    const mat = new THREE.MeshPhysicalMaterial({
      color: '#0284c7',
      emissive: '#082f49',
      emissiveIntensity: 0.4,
      transparent: true,
      opacity: 0.74,
      roughness: 0.14,
      metalness: 0.2,
      clearcoat: 0.65,
      clearcoatRoughness: 0.2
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

    const pts = [];
    const step = 12;
    for (let n = -360; n <= 360; n += step) {
      for (let e = -360; e < 360; e += step) {
        const d1 = waterZ - getTerrainHeightEnu(e, n);
        const d2 = waterZ - getTerrainHeightEnu(e + step, n);
        if ((d1 >= 0 && d2 < 0) || (d1 < 0 && d2 >= 0)) {
          const t = Math.abs(d1) / (Math.abs(d1) + Math.abs(d2) + 1e-5);
          pts.push(new THREE.Vector3(...enuToThree(e + t * step, n, waterZ + 0.22)));
        }
        const d3 = waterZ - getTerrainHeightEnu(e, n + step);
        if ((d1 >= 0 && d3 < 0) || (d1 < 0 && d3 >= 0)) {
          const t = Math.abs(d1) / (Math.abs(d1) + Math.abs(d3) + 1e-5);
          pts.push(new THREE.Vector3(...enuToThree(e, n + t * step, waterZ + 0.22)));
        }
      }
    }
    if (pts.length > 0) {
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const cloud = new THREE.Points(
        geo,
        new THREE.PointsMaterial({ color: '#38bdf8', size: 2.6, sizeAttenuation: true })
      );
      this.groups.contours.add(cloud);
    }
  }

  /**
   * Builds detailed Aluva Bridge causeway, piers, debris blockage, and surrounding trees.
   */
  _buildStaticInfrastructure() {
    const THREE = this.THREE;
    this._clearGroup(this.groups.infrastructure);
    const isMobile = this.store.getState().viewportProfile === 'mobile';

    // Aluva Bridge Causeway spanning [-95, -10] to [95, -10]
    const deckMat = new THREE.MeshStandardMaterial({ color: '#64748b', roughness: 0.7 });
    const deck = new THREE.Mesh(new THREE.BoxGeometry(190, 2.0, 14), deckMat);
    const bridgePos = enuToThree(0, -10, 2.2);
    deck.position.set(...bridgePos);
    deck.castShadow = !isMobile;
    deck.receiveShadow = !isMobile;
    this.groups.infrastructure.add(deck);

    // Bridge guard rails
    const railMat = new THREE.MeshStandardMaterial({ color: '#cbd5e1' });
    [-6.6, 6.6].forEach((offsetZ) => {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(190, 1.1, 0.6), railMat);
      rail.position.set(bridgePos[0], bridgePos[1] + 1.4, bridgePos[2] + offsetZ);
      this.groups.infrastructure.add(rail);
    });

    // Bridge piers
    const pierMat = new THREE.MeshStandardMaterial({ color: '#475569' });
    for (let px = -70; px <= 70; px += 35) {
      const pier = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.8, 9, 10), pierMat);
      pier.position.set(px, -1.8, bridgePos[2]);
      this.groups.infrastructure.add(pier);
    }

    // Debris blockage on Aluva Bridge
    const debrisMat = new THREE.MeshStandardMaterial({ color: '#9a3412', roughness: 0.9 });
    for (let i = 0; i < 6; i++) {
      const log = new THREE.Mesh(new THREE.DodecahedronGeometry(2.2 + (i % 2) * 0.9, 0), debrisMat);
      log.position.set(8 + i * 3.5, 3.6 + (i % 2) * 0.6, bridgePos[2] + ((i % 3) - 1) * 2.5);
      log.rotation.set(i * 0.5, i * 0.8, 0.2);
      this.groups.infrastructure.add(log);
    }

    // Procedural riparian tree clusters on higher flanks (instanced for 60 FPS)
    const treePositions = [];
    for (let i = 0; i < 90; i++) {
      const e = Math.sin(i * 19.3) * 355;
      const n = Math.cos(i * 27.7) * 355;
      const h = getTerrainHeightEnu(e, n);
      if (h > 2.6 && Math.hypot(e + 285, n - 205) > 45 && Math.hypot(e - 285, n + 195) > 45) {
        treePositions.push([e, n, h]);
      }
    }
    if (treePositions.length > 0) {
      const canopyGeo = new THREE.ConeGeometry(4.2, 10, 6);
      const canopyMat = new THREE.MeshStandardMaterial({ color: '#15803d', roughness: 0.9 });
      const inst = new THREE.InstancedMesh(canopyGeo, canopyMat, treePositions.length);
      const dummy = new THREE.Object3D();
      treePositions.forEach(([e, n, h], idx) => {
        const p = enuToThree(e, n, h + 5);
        dummy.position.set(...p);
        const s = 0.8 + (idx % 4) * 0.18;
        dummy.scale.set(s, s, s);
        dummy.updateMatrix();
        inst.setMatrixAt(idx, dummy.matrix);
      });
      inst.castShadow = !isMobile;
      this.groups.infrastructure.add(inst);
    }
  }

  _buildUavActor() {
    const THREE = this.THREE;
    const drone = new THREE.Group();
    this.uavRotors = [];

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(6.5, 2.2, 8.5),
      new THREE.MeshStandardMaterial({
        color: '#facc15',
        emissive: '#ca8a04',
        emissiveIntensity: 0.55,
        metalness: 0.4,
        roughness: 0.3
      })
    );
    drone.add(body);

    // EO/IR Gimbal Pod underneath
    const gimbalPod = new THREE.Mesh(
      new THREE.SphereGeometry(1.6, 12, 12),
      new THREE.MeshStandardMaterial({ color: '#0f172a', metalness: 0.7, roughness: 0.2 })
    );
    gimbalPod.position.set(0, -1.6, -1.5);
    drone.add(gimbalPod);

    const armMat = new THREE.MeshStandardMaterial({ color: '#e2e8f0' });
    const rotorMat = new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.75 });
    const offsets = [
      [-5.5, 0.9, -5.5],
      [5.5, 0.9, -5.5],
      [-5.5, 0.9, 5.5],
      [5.5, 0.9, 5.5]
    ];
    offsets.forEach(([ox, oy, oz]) => {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.5, 1.0), armMat);
      arm.position.set(ox * 0.5, 0.5, oz * 0.5);
      drone.add(arm);

      const rotor = new THREE.Mesh(new THREE.CylinderGeometry(2.8, 2.8, 0.22, 12), rotorMat);
      rotor.position.set(ox, oy, oz);
      drone.add(rotor);
      this.uavRotors.push(rotor);
    });

    // Camera FoV frustum wireframe cone
    const frustumGeo = new THREE.ConeGeometry(46, 118, 4, 1, true);
    frustumGeo.translate(0, -59, 0);
    frustumGeo.rotateX(-0.62);
    const frustumMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      wireframe: true,
      transparent: true,
      opacity: 0.28
    });
    const frustum = new THREE.Mesh(frustumGeo, frustumMat);
    drone.add(frustum);

    this.uavMesh = drone;
    this.groups.uav.add(drone);

    // Ground-projected Camera Footprint Polygon
    const footGeo = new THREE.BufferGeometry();
    footGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(15), 3));
    const footMat = new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.9 });
    const footLine = new THREE.Line(footGeo, footMat);
    footLine.frustumCulled = false;
    this.uavFootprintLine = footLine;
    this.groups.uav.add(footLine);
  }

  _updateUavGroundFootprint(frame) {
    if (!this.uavFootprintLine || !frame) return;
    const t = frame.telemetry;
    const trueOrient = {
      rollDeg: t.orientation.rollDeg + TRUE_BORESIGHT_DRIFT.dRollDeg,
      pitchDeg: t.orientation.pitchDeg + TRUE_BORESIGHT_DRIFT.dPitchDeg,
      yawDeg: t.orientation.yawDeg + TRUE_BORESIGHT_DRIFT.dYawDeg
    };
    const R_enu_cam = buildCameraToEnuMatrix(trueOrient, t.gimbal);
    const corners = [
      [80, 60],
      [CAMERA_INTRINSICS.width - 80, 60],
      [CAMERA_INTRINSICS.width - 80, CAMERA_INTRINSICS.height - 60],
      [80, CAMERA_INTRINSICS.height - 60],
      [80, 60]
    ];

    const posAttr = this.uavFootprintLine.geometry.attributes.position;
    const floodZ = BASE_FLOOD_LEVEL_ENU_M + this.store.getState().floodStageOffsetM;
    corners.forEach(([u, v], idx) => {
      const [xu, yu] = undistortPixel(u, v, CAMERA_INTRINSICS, CAMERA_DISTORTION);
      const len = Math.hypot(xu, yu, 1);
      const rayCam = [xu / len, yu / len, 1 / len];
      const rayEnu = mulMat3VecLocal(R_enu_cam, rayCam);
      const hit = intersectRayWithTerrain(t.trueUavEnu, rayEnu, getTerrainHeightEnu);
      const p3 = enuToThree(hit[0], hit[1], Math.max(hit[2], floodZ) + 0.6);
      posAttr.setXYZ(idx, p3[0], p3[1], p3[2]);
    });
    posAttr.needsUpdate = true;
  }

  setTimeline(frames) {
    this.timelineFrames = frames || [];
    if (this.fallback2d) this.fallback2d.setTimeline(frames);
    if (!this.THREE || !this.groups.uav) return;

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
      const trajGeo = new THREE.TubeGeometry(curve, 72, 0.85, 6, false);
      const trajMat = new THREE.MeshBasicMaterial({ color: '#facc15', transparent: true, opacity: 0.82 });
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
      if (child.traverse) {
        child.traverse((node) => {
          if (node.geometry) node.geometry.dispose();
          if (node.material) {
            if (Array.isArray(node.material)) node.material.forEach((m) => m.dispose());
            else node.material.dispose();
          }
        });
      }
    }
  }

  _createDetailedBuilding(det, isSelected, isMobile) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    const isHosp = det.objectId === 'BLD-06';
    const isSub = det.objectId === 'BLD-05';
    const bHeight = isHosp ? 18 : isSub ? 8 : 11;
    const bWidth = isHosp ? 30 : isSub ? 20 : 16;
    const bDepth = isHosp ? 22 : 14;

    const accentColor =
      det.severity === 'critical' ? '#f43f5e' : det.severity === 'high' ? '#fb923c' : '#34d399';

    // Main concrete structure
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(bWidth, bHeight, bDepth),
      new THREE.MeshStandardMaterial({
        color: isSelected ? '#ffffff' : isHosp ? '#e2e8f0' : '#94a3b8',
        emissive: accentColor,
        emissiveIntensity: isSelected ? 0.45 : 0.16,
        roughness: 0.72
      })
    );
    body.position.y = bHeight * 0.5;
    body.castShadow = !isMobile;
    body.receiveShadow = !isMobile;
    group.add(body);

    // Rooftop cap / pitched penthouse
    const roof = new THREE.Mesh(
      new THREE.BoxGeometry(bWidth * 0.86, 1.8, bDepth * 0.86),
      new THREE.MeshStandardMaterial({ color: isHosp ? '#0ea5e9' : '#334155', roughness: 0.6 })
    );
    roof.position.y = bHeight + 0.9;
    group.add(roof);

    // Illuminated window band
    const winBand = new THREE.Mesh(
      new THREE.BoxGeometry(bWidth + 0.3, bHeight * 0.25, bDepth + 0.3),
      new THREE.MeshBasicMaterial({ color: '#fde68a', transparent: true, opacity: 0.48 })
    );
    winBand.position.y = bHeight * 0.66;
    group.add(winBand);

    // Attach picking metadata on body
    body.userData = {
      id: det.objectId,
      title: `${det.label} (${det.objectId})`,
      subtitle: `${det.damageGrade} | Depth ${det.waterDepthM}m | Err ±${det.positionalErrorEstimateM}m`
    };
    this.pickables.push(body);
    return group;
  }

  _createRescueUnitMesh(plan) {
    const THREE = this.THREE;
    const unit = new THREE.Group();
    let rotors = [];

    if (plan.resourceType === 'helicopter') {
      // IAF HAL Dhruv style helicopter
      const hull = new THREE.Mesh(
        new THREE.BoxGeometry(4.5, 3.2, 9.5),
        new THREE.MeshStandardMaterial({ color: '#f8fafc', emissive: '#0284c7', emissiveIntensity: 0.35 })
      );
      unit.add(hull);
      const boom = new THREE.Mesh(
        new THREE.BoxGeometry(1.2, 1.2, 7.5),
        new THREE.MeshStandardMaterial({ color: '#f43f5e' })
      );
      boom.position.set(0, 0.6, 7.5);
      unit.add(boom);

      const mainRotor = new THREE.Mesh(
        new THREE.BoxGeometry(14, 0.25, 0.9),
        new THREE.MeshBasicMaterial({ color: '#38bdf8' })
      );
      mainRotor.position.y = 2.4;
      unit.add(mainRotor);
      rotors.push(mainRotor);
    } else if (plan.resourceType === 'boat') {
      // NDRF Swift-Water Inflatable Rescue Boat
      const hull = new THREE.Mesh(
        new THREE.ConeGeometry(3.2, 8.5, 4),
        new THREE.MeshStandardMaterial({ color: '#f97316', emissive: '#ea580c', emissiveIntensity: 0.4 })
      );
      hull.rotation.x = Math.PI / 2;
      unit.add(hull);
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.9, 8, 8),
        new THREE.MeshBasicMaterial({ color: '#38bdf8' })
      );
      beacon.position.y = 2.2;
      unit.add(beacon);
    } else {
      // Amphibious Sherp / Rescue Truck
      const hull = new THREE.Mesh(
        new THREE.BoxGeometry(4.8, 3.4, 7.2),
        new THREE.MeshStandardMaterial({ color: '#eab308', emissive: '#a16207', emissiveIntensity: 0.35 })
      );
      unit.add(hull);
    }

    return { unit, rotors };
  }

  _rebuildDynamicGisAndAgents() {
    if (!this.THREE) return;
    const THREE = this.THREE;
    const state = this.store.getState();
    const isMobile = state.viewportProfile === 'mobile';

    this.pickables = [];
    this.animatedBeacons = [];
    this.animatedVehicles = [];

    // 1. GIS Roads
    this._clearGroup(this.groups.roads);
    state.roads.forEach((road) => {
      const pA = new THREE.Vector3(...enuToThree(road.fromEnu[0], road.fromEnu[1], road.fromEnu[2] + 1.0));
      const pB = new THREE.Vector3(...enuToThree(road.toEnu[0], road.toEnu[1], road.toEnu[2] + 1.0));
      const mid = pA.clone().lerp(pB, 0.5);
      mid.y += 1.2;
      const curve = new THREE.CatmullRomCurve3([pA, mid, pB]);
      const geo = new THREE.TubeGeometry(curve, 12, 2.1, 6, false);
      const color =
        road.status === 'blocked' ? '#ef4444' : road.status === 'restricted' ? '#f59e0b' : '#22c55e';
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.28
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = {
        id: road.id,
        title: road.name,
        subtitle: `${road.status.toUpperCase()} | max depth ${road.maxDepthM}m`
      };
      this.groups.roads.add(mesh);
      this.pickables.push(mesh);
    });

    // 2. Critical Facilities (with Hospital Cross & Helipad 'H')
    this._clearGroup(this.groups.facilities);
    state.facilities.forEach((fac) => {
      const color = fac.status === 'operational' ? '#10b981' : '#f43f5e';
      const pos = enuToThree(fac.enu[0], fac.enu[1], fac.enu[2]);
      let pickMesh;

      if (fac.category === 'helipad') {
        const pad = new THREE.Mesh(
          new THREE.CylinderGeometry(12, 13, 2.2, 20),
          new THREE.MeshStandardMaterial({ color: '#1e293b', emissive: color, emissiveIntensity: 0.35 })
        );
        pad.position.set(pos[0], pos[1] + 1.2, pos[2]);
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(8.5, 10.5, 24),
          new THREE.MeshBasicMaterial({ color: '#facc15', side: THREE.DoubleSide })
        );
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(pos[0], pos[1] + 2.4, pos[2]);
        this.groups.facilities.add(pad, ring);
        pickMesh = pad;
      } else {
        const marker = new THREE.Mesh(
          new THREE.CylinderGeometry(3.2, 3.2, 16, 12),
          new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.55 })
        );
        marker.position.set(pos[0], pos[1] + 10, pos[2]);
        this.groups.facilities.add(marker);
        pickMesh = marker;
      }
      pickMesh.userData = { id: fac.id, title: fac.name, subtitle: `${fac.category} | ${fac.status}` };
      this.pickables.push(pickMesh);
    });

    // 3. Detections (Detailed Buildings, Vehicles, Stranded People Beacons)
    this._clearGroup(this.groups.detections);
    state.detections.forEach((det) => {
      const isSelected = state.selectedEntityId === det.objectId;
      const pos = enuToThree(det.enu[0], det.enu[1], det.enu[2]);

      if (det.objectClass === 'building') {
        const bGroup = this._createDetailedBuilding(det, isSelected, isMobile);
        bGroup.position.set(pos[0], pos[1], pos[2]);
        this.groups.detections.add(bGroup);
      } else {
        const isPerson = det.objectClass === 'person';
        const color = isPerson ? '#ff4d6d' : '#22d3ee';
        const markerGeo = isPerson
          ? new THREE.OctahedronGeometry(3.6, 0)
          : new THREE.BoxGeometry(7.2, 3.6, 4.2);
        const markerMat = new THREE.MeshStandardMaterial({
          color: isSelected ? '#ffffff' : color,
          emissive: color,
          emissiveIntensity: 0.78
        });
        const mesh = new THREE.Mesh(markerGeo, markerMat);
        const baseY = Math.max(pos[1], BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM) + 4.0;
        mesh.position.set(pos[0], baseY, pos[2]);
        mesh.userData = {
          id: det.objectId,
          title: `${det.label} (${det.objectId})`,
          subtitle: `${det.damageGrade} | Depth ${det.waterDepthM}m | Err ±${det.positionalErrorEstimateM}m`
        };
        this.groups.detections.add(mesh);
        this.pickables.push(mesh);

        const ringGeo = new THREE.RingGeometry(5.0, 7.0, 20);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          color: isSelected ? '#ffffff' : color,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.75
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.set(pos[0], baseY - 2.3, pos[2]);
        this.groups.detections.add(ring);
        this.animatedBeacons.push({ mesh, ring, baseY, phase: Math.random() * Math.PI * 2 });
      }
    });

    // 4. Population Heatmap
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

    // 5. Rescue Corridors + Live Animated Rescue Assets
    this._clearGroup(this.groups.corridors);
    this._clearGroup(this.groups.rescueUnits);
    const floodZ = BASE_FLOOD_LEVEL_ENU_M + state.floodStageOffsetM;

    state.actionPlan.forEach((plan, idx) => {
      if (!plan.waypointsEnu || plan.waypointsEnu.length < 2) return;
      const pts = plan.waypointsEnu.map((wp) => {
        const elev = Math.max(wp[2], floodZ) + (plan.resourceType === 'helicopter' ? 18 : 2.2);
        return new THREE.Vector3(...enuToThree(wp[0], wp[1], elev));
      });
      const curve = new THREE.CatmullRomCurve3(pts);
      const geo = new THREE.TubeGeometry(curve, 28, 1.35, 6, false);
      const color = plan.tier.startsWith('P1') ? '#38bdf8' : '#a855f7';
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.6,
        transparent: true,
        opacity: 0.78
      });
      const tube = new THREE.Mesh(geo, mat);
      this.groups.corridors.add(tube);

      // Spawn animated rescue vehicle on top 4 priority plans
      if (idx < 4) {
        const { unit, rotors } = this._createRescueUnitMesh(plan);
        this.groups.rescueUnits.add(unit);
        this.animatedVehicles.push({
          unit,
          rotors,
          curve,
          speed: plan.resourceType === 'helicopter' ? 0.12 : 0.065,
          phase: idx * 0.27
        });
      }
    });
  }

  _subscribeToStore() {
    this.unsubscribers.push(
      this.store.subscribe(
        () => {
          this._applyLightingMode();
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
          `${s.activeSatelliteLayer}_${s.cloudCoverActive}_${s.floodStageOffsetM}_${s.lightingMode}_${s.detections.length}_${s.selectedEntityId}`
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
          this.groups.rescueUnits.visible = layers.rescueCorridors;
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
      this.store.getState().setCameraMode('orbit');
      const target = enuToThree(enu[0], enu[1], enu[2]);
      this.controls.target.set(target[0], target[1], target[2]);
      this.camera.position.set(target[0] - 85, target[1] + 95, target[2] + 105);
      this.controls.update();
    }
  }

  setCameraPreset(mode) {
    this.store.getState().setCameraMode(mode);
    if (!this.camera || !this.controls) return;
    if (mode === 'top_down') {
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(0, 480, 35);
      this.controls.update();
    } else if (mode === 'orbit') {
      this.controls.target.set(0, 6, 0);
      this.camera.position.set(-220, 210, 290);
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
    const speed = 115 * dt;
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

    // Terrain cursor probe for live lat/lon/depth readout
    if (this.terrainMesh) {
      const terrainHits = this.raycaster.intersectObject(this.terrainMesh, false);
      if (terrainHits.length > 0) {
        const pt = terrainHits[0].point;
        const [e, n, u] = threeToEnu(pt.x, pt.y, pt.z);
        const wgs = enuToGeodetic(e, n, u, MISSION_ORIGIN);
        const depth = getFloodDepthAtEnu(e, n, this.store.getState().floodStageOffsetM);
        this.callbacks.onTerrainProbe?.({
          lat: wgs[0],
          lon: wgs[1],
          elevM: u,
          floodDepthM: depth
        });
      }
    }

    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length > 0 && hits[0].object.userData?.id) {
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
    if (hits.length > 0 && hits[0].object.userData?.id) {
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

        // Animate flood water directional river ripples
        if (this.waterMesh && this.waterBasePositions && state.layers.floodWater) {
          const pos = this.waterMesh.geometry.attributes.position;
          const base = this.waterBasePositions;
          for (let i = 0; i < pos.count; i++) {
            const x = base[i * 3];
            const z = base[i * 3 + 2];
            const wave =
              Math.sin(x * 0.045 - elapsedSec * 2.1 + z * 0.02) * 0.18 +
              Math.cos(z * 0.055 - elapsedSec * 1.6) * 0.14;
            pos.setY(i, wave);
          }
          pos.needsUpdate = true;
        }

        // Smooth UAV interpolation along timeline & rotor spin
        if (this.uavMesh && this.timelineFrames.length > 0) {
          const frame = this.timelineFrames[state.activeFrameIndex] || this.timelineFrames[0];
          const [tx, ty, tz] = enuToThree(...frame.telemetry.trueUavEnu);
          if (!this.smoothUavPos) this.smoothUavPos = new this.THREE.Vector3(tx, ty, tz);
          this.smoothUavPos.lerp(new this.THREE.Vector3(tx, ty, tz), 0.16);
          this.uavMesh.position.copy(this.smoothUavPos);
          this.uavMesh.rotation.set(0, (-frame.telemetry.orientation.yawDeg * Math.PI) / 180, 0);

          this.uavRotors.forEach((r) => {
            r.rotation.y += dt * 26;
          });

          this._updateUavGroundFootprint(frame);

          if (state.cameraMode === 'follow_uav') {
            const yawRad = (frame.telemetry.orientation.yawDeg * Math.PI) / 180;
            const chaseX = this.smoothUavPos.x - Math.sin(yawRad) * 95;
            const chaseZ = this.smoothUavPos.z + Math.cos(yawRad) * 95;
            this.camera.position.lerp(
              new this.THREE.Vector3(chaseX, this.smoothUavPos.y + 42, chaseZ),
              0.08
            );
            this.controls.target.lerp(
              new this.THREE.Vector3(
                this.smoothUavPos.x + Math.sin(yawRad) * 45,
                10,
                this.smoothUavPos.z - Math.cos(yawRad) * 45
              ),
              0.1
            );
          }
        }

        // Animate rescue boats, amphibious trucks & HAL Dhruv helicopter along corridors
        for (const rv of this.animatedVehicles) {
          const pingPong = 0.5 - 0.5 * Math.cos((elapsedSec * rv.speed + rv.phase) * Math.PI * 2);
          const posPt = rv.curve.getPointAt(pingPong);
          const nextPt = rv.curve.getPointAt(Math.min(1, pingPong + 0.02));
          rv.unit.position.copy(posPt);
          rv.unit.lookAt(nextPt);
          rv.rotors.forEach((r) => {
            r.rotation.y += dt * 30;
          });
        }

        // Animate distress beacons
        for (const b of this.animatedBeacons) {
          const s = 1 + 0.42 * Math.sin(elapsedSec * 3.8 + b.phase);
          b.ring.scale.set(s, s, 1);
          b.mesh.position.y = b.baseY + Math.sin(elapsedSec * 2.8 + b.phase) * 1.1;
          b.mesh.rotation.y += dt * 1.8;
        }

        this.controls.update();
        this.renderer.render(this.scene, this.camera);
      }

      // FPS & Dynamic Resolution Scaling (DRS) monitor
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

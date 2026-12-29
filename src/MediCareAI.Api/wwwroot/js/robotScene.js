// Yaraani (يرعاني) Original Rigged GLB 3D Healthcare Companion Renderer (Local Three.js, zero remote resources).
// Loads /models/yaraani-character.glb with graceful fallback, studio PMREM reflections, 1024x512 expressive
// digital face canvas, 11-state animation blending, articulated hands/fingers, and adaptive rendering tiers.
import * as THREE from '../vendor/three.module.min.js';
import { loadYaraaniGlb } from './glbLoader.js';
import { detectRenderTier, ROBOT_STATES, resolveRobotAnimationState, toCanonicalVisualState } from './robotStateMachine.js';

const DEFAULT_MODEL_URL = '/models/yaraani-character.glb';

function createFaceCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;

  function draw({ animState, rawVoiceState, examStep, blink, gazeX, gazeY, mouthOpen, t }) {
    if (!ctx) return;
    const W = 1024;
    const H = 512;
    ctx.clearRect(0, 0, W, H);

    // Rich deep-navy optical visor gradient backdrop
    const bg = ctx.createRadialGradient(W * 0.5, H * 0.44, 42, W * 0.5, H * 0.5, 520);
    if (animState === ROBOT_STATES.EMERGENCY) {
      bg.addColorStop(0, '#3e141e');
      bg.addColorStop(1, '#12060a');
    } else if (animState === ROBOT_STATES.CONNECTION_RECOVERY) {
      bg.addColorStop(0, '#272617');
      bg.addColorStop(1, '#09151d');
    } else {
      bg.addColorStop(0, '#103b4d');
      bg.addColorStop(0.65, '#092331');
      bg.addColorStop(1, '#05151e');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Subtle glass sheen arc near upper visor rim
    ctx.save();
    const sheen = ctx.createLinearGradient(0, 0, 0, H * 0.32);
    sheen.addColorStop(0, 'rgba(215, 255, 250, 0.085)');
    sheen.addColorStop(1, 'rgba(215, 255, 250, 0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(0, 0, W, H * 0.32);
    ctx.restore();

    const accent =
      animState === ROBOT_STATES.EMERGENCY
        ? '#ff7d73'
        : animState === ROBOT_STATES.CONNECTION_RECOVERY
          ? '#ffd166'
          : animState === ROBOT_STATES.INTERRUPTED
            ? '#8effe4'
            : animState === ROBOT_STATES.LISTENING
              ? '#45f2ca'
              : animState === ROBOT_STATES.THINKING
                ? '#7cd9ff'
                : animState === ROBOT_STATES.WAITING_MEASUREMENTS
                  ? '#68ebd7'
                  : rawVoiceState === 'muted'
                    ? '#739ea6'
                    : '#7af7eb';

    const eyeY = 216;
    const eyeSpread = 186;
    const isMuted = rawVoiceState === 'muted';
    const isThinking = animState === ROBOT_STATES.THINKING;
    const isEmergency = animState === ROBOT_STATES.EMERGENCY;
    const isHappy =
      animState === ROBOT_STATES.GREETING ||
      animState === ROBOT_STATES.PRESENTING_RESULTS ||
      examStep === 'complete';

    // Soft warm cheek luminescence
    if (!isEmergency) {
      ctx.save();
      ctx.fillStyle = isHappy ? 'rgba(94, 240, 215, 0.17)' : 'rgba(94, 240, 215, 0.075)';
      for (const dir of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(W * 0.5 + dir * 268, 294, 52, 22, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Expressive smooth eyebrows
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.lineCap = 'round';
    ctx.lineWidth = 13;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 16;
    for (const dir of [-1, 1]) {
      const cx = W * 0.5 + dir * eyeSpread;
      const browY = isEmergency
        ? 122
        : isThinking
          ? 116 + (dir === 1 ? -10 : 7)
          : isHappy
            ? 106
            : 118;
      const tilt = isEmergency
        ? dir * -15
        : isThinking
          ? dir * -13
          : animState === ROBOT_STATES.LISTENING || animState === ROBOT_STATES.INTERRUPTED
            ? dir * 8
            : 0;
      ctx.beginPath();
      ctx.moveTo(cx - 52, browY - tilt * 0.45);
      ctx.quadraticCurveTo(cx, browY - 14, cx + 52, browY + tilt * 0.45);
      ctx.stroke();
    }
    ctx.restore();

    // Expressive luminous digital eyes with layered iris & dual catchlights
    for (const dir of [-1, 1]) {
      const cx = W * 0.5 + dir * eyeSpread;
      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = isMuted ? 6 : 26;

      if (isMuted) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 13;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 8, 48, Math.PI * 0.15, Math.PI * 0.85, false);
        ctx.stroke();
      } else if (isHappy && blink > 0.4 && animState !== ROBOT_STATES.SPEAKING) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 15;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 24, 54, Math.PI * 1.13, Math.PI * 1.87, false);
        ctx.stroke();
      } else {
        const openH = Math.max(8, 66 * blink);
        const eyeGrad = ctx.createRadialGradient(cx, eyeY - 12, 8, cx, eyeY, 68);
        eyeGrad.addColorStop(0, '#eafffd');
        eyeGrad.addColorStop(0.55, accent);
        eyeGrad.addColorStop(1, isEmergency ? '#d94848' : '#18a89d');
        ctx.fillStyle = eyeGrad;
        ctx.beginPath();
        ctx.ellipse(cx, eyeY, 52, openH, 0, 0, Math.PI * 2);
        ctx.fill();

        if (openH > 22) {
          const gx = gazeX * 15;
          const gy = gazeY * 11;
          ctx.shadowBlur = 0;
          ctx.fillStyle = isEmergency ? '#2d0c12' : '#082d3c';
          ctx.beginPath();
          ctx.ellipse(cx + gx, eyeY + gy, 24, Math.min(28, openH * 0.6), 0, 0, Math.PI * 2);
          ctx.fill();

          // Soft inner iris rim
          ctx.strokeStyle = 'rgba(130, 255, 244, 0.42)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.ellipse(cx + gx, eyeY + gy, 26, Math.min(30, openH * 0.64), 0, 0, Math.PI * 2);
          ctx.stroke();

          // Dual specular catchlights
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(cx + gx - 9, eyeY + gy - 9, 8.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(cx + gx + 8, eyeY + gy + 7, 4.0, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // Audio-driven mouth (RMS envelope modulation — not fake phoneme lip-sync)
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 20;
    ctx.lineCap = 'round';
    const my = 368;

    if ((animState === ROBOT_STATES.SPEAKING || animState === ROBOT_STATES.EMERGENCY) && mouthOpen > 0.03) {
      const harmonic = 0.92 + 0.08 * Math.sin(t * 14.0);
      const w = (66 + mouthOpen * 34) * harmonic;
      const h = 13 + mouthOpen * 42;
      ctx.beginPath();
      ctx.ellipse(W * 0.5, my, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = isEmergency ? '#2b0b11' : '#093140';
      ctx.beginPath();
      ctx.ellipse(W * 0.5, my + 4, w * 0.66, Math.max(4, h * 0.52), 0, 0, Math.PI * 2);
      ctx.fill();
    } else if (isThinking || animState === ROBOT_STATES.CONNECTION_RECOVERY) {
      for (let i = -1; i <= 1; i++) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 4.8 - i * 0.9);
        ctx.globalAlpha = 0.38 + 0.62 * pulse;
        ctx.beginPath();
        ctx.arc(W * 0.5 + i * 40, my, 8.5 + pulse * 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (isEmergency) {
      ctx.lineWidth = 13;
      ctx.beginPath();
      ctx.moveTo(W * 0.5 - 60, my + 6);
      ctx.quadraticCurveTo(W * 0.5, my - 10, W * 0.5 + 60, my + 6);
      ctx.stroke();
    } else {
      const smileDepth = isMuted ? 8 : isHappy ? 34 : animState === ROBOT_STATES.LISTENING ? 24 : 26;
      ctx.lineWidth = 13;
      ctx.beginPath();
      ctx.moveTo(W * 0.5 - 68, my - 4);
      ctx.quadraticCurveTo(W * 0.5, my + smileDepth, W * 0.5 + 68, my - 4);
      ctx.stroke();
    }
    ctx.restore();

    texture.needsUpdate = true;
  }

  return { texture, draw };
}

function createStudioEnvironment(renderer) {
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0xe6f3f2);
    const panelMat1 = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const panelMat2 = new THREE.MeshBasicMaterial({ color: 0x9cf0e5 });
    const panelMat3 = new THREE.MeshBasicMaterial({ color: 0xcbe6ff });
    const boxGeo = new THREE.BoxGeometry(1, 1, 1);
    const addPanel = (mat, pos, scale) => {
      const m = new THREE.Mesh(boxGeo, mat);
      m.position.set(...pos);
      m.scale.set(...scale);
      envScene.add(m);
    };
    addPanel(panelMat1, [4, 6, 4], [6, 0.2, 6]);
    addPanel(panelMat2, [-6, 2.5, 2], [0.2, 5, 6]);
    addPanel(panelMat3, [0, 3.5, -6], [7, 4, 0.2]);
    const rt = pmrem.fromScene(envScene, 0.04);
    boxGeo.dispose();
    panelMat1.dispose();
    panelMat2.dispose();
    panelMat3.dispose();
    pmrem.dispose();
    return rt;
  } catch {
    return null;
  }
}

function buildFallbackRig(visorScreenMat) {
  const geometries = new Set();
  const materials = new Set();
  const ceramic = new THREE.MeshPhysicalMaterial({ color: 0xf5fbfb, roughness: 0.18, metalness: 0.1, clearcoat: 0.85 });
  const deepNavy = new THREE.MeshPhysicalMaterial({ color: 0x0b2230, roughness: 0.14, metalness: 0.2, clearcoat: 1.0 });
  const statusGlow = new THREE.MeshBasicMaterial({ color: 0x22c8a8, transparent: true, opacity: 0.78 });
  const crestGlow = new THREE.MeshBasicMaterial({ color: 0x7efcf0 });
  materials.add(ceramic);
  materials.add(deepNavy);
  materials.add(statusGlow);
  materials.add(crestGlow);

  const add = (parent, geo, mat, pos, scale = [1, 1, 1]) => {
    geometries.add(geo);
    const m = new THREE.Mesh(geo, mat);
    m.position.set(...pos);
    m.scale.set(...scale);
    parent.add(m);
    return m;
  };

  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);
  add(body, new THREE.SphereGeometry(1, 28, 20), ceramic, [0, 1.18, 0], [0.60, 0.78, 0.42]);

  const head = new THREE.Group();
  head.position.set(0, 2.08, 0);
  body.add(head);
  add(head, new THREE.SphereGeometry(1, 28, 20), ceramic, [0, 0.46, 0], [0.84, 0.62, 0.64]);
  add(head, new THREE.SphereGeometry(1, 28, 20, Math.PI * 0.20, Math.PI * 0.60, Math.PI * 0.27, Math.PI * 0.44), visorScreenMat, [0, 0.46, 0.048], [0.86, 0.63, 0.66]);

  const nodesByName = new Map([
    ['BodyGroup', body],
    ['HeadGroup', head],
  ]);

  for (const side of [-1, 1]) {
    const tag = side < 0 ? 'L' : 'R';
    const sh = new THREE.Group();
    sh.position.set(side * 0.66, 1.66, 0.02);
    body.add(sh);
    add(sh, new THREE.CapsuleGeometry(0.12, 0.34, 6, 14), ceramic, [0, -0.26, 0]);
    const el = new THREE.Group();
    el.position.set(0, -0.52, 0);
    sh.add(el);
    add(el, new THREE.CapsuleGeometry(0.10, 0.28, 6, 14), ceramic, [0, -0.22, 0]);
    const hand = new THREE.Group();
    hand.position.set(0, -0.43, 0.02);
    el.add(hand);
    add(hand, new THREE.SphereGeometry(0.11, 14, 12), ceramic, [0, -0.05, 0]);
    nodesByName.set(`Shoulder${tag}`, sh);
    nodesByName.set(`Elbow${tag}`, el);
    nodesByName.set(`Hand${tag}`, hand);
  }

  return {
    root,
    nodesByName,
    materialsByName: new Map([
      ['YaraaniStatusGlow', statusGlow],
      ['YaraaniCrestGlow', crestGlow],
    ]),
    geometries,
    materials,
  };
}

export function mountRobotScene(container, options = {}) {
  const modelUrl = options.modelUrl ?? DEFAULT_MODEL_URL;
  const renderTier = detectRenderTier(window);
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      antialias: renderTier.antialias,
      alpha: true,
      powerPreference: renderTier.tier === 'high' ? 'high-performance' : 'low-power',
    });
  } catch {
    container.dataset.renderer = 'unavailable';
    container.dataset.modelSource = 'svg-fallback';
    return {
      setState() {},
      setAnimationState() {},
      setExamStep() {},
      setSpeechLevelSource() {},
      setVisible() {},
      getPerformanceStats: () => ({ tier: 'fallback', modelSource: 'svg-fallback', avgFrameMs: 0, framesRendered: 0, state: ROBOT_STATES.IDLE, active: false }),
      dispose() {},
    };
  }

  renderer.setPixelRatio(renderTier.maxDpr);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.96;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  container.appendChild(renderer.domElement);
  container.dataset.renderer = 'webgl';
  container.dataset.renderTier = renderTier.tier;
  container.dataset.modelSource = 'loading';
  container.dataset.robotState = ROBOT_STATES.IDLE;

  const scene = new THREE.Scene();
  const envTarget = renderTier.tier !== 'low' ? createStudioEnvironment(renderer) : null;
  if (envTarget) scene.environment = envTarget.texture;

  const camera = new THREE.PerspectiveCamera(29, 1, 0.1, 40);
  camera.position.set(0, 1.64, 6.25);
  camera.lookAt(0, 1.44, 0);

  // Sculptural 3-point healthcare studio lighting: warm key, cool-teal rim, deep-navy bounce for crisp ceramic depth
  scene.add(new THREE.HemisphereLight(0xeef9fa, 0x1a3e4d, 0.82));
  for (const [color, power, pos] of [
    [0xfff8ee, 1.92, [3.6, 5.6, 4.8]],
    [0x3ed8cc, 1.35, [-4.6, 2.7, 1.6]],
    [0xa8deff, 1.65, [-0.5, 4.4, -5.2]],
  ]) {
    const light = new THREE.DirectionalLight(color, power);
    light.position.set(...pos);
    scene.add(light);
  }

  const faceCanvas = createFaceCanvas();
  const visorScreenMat = new THREE.MeshBasicMaterial({ map: faceCanvas.texture });

  const shadowMat = new THREE.MeshBasicMaterial({ color: 0x0d4c54, transparent: true, opacity: 0.11, depthWrite: false });
  const sharedGeos = new Set();
  const sharedMats = new Set([visorScreenMat, shadowMat]);
  for (let i = 0; i < 4; i++) {
    const g = new THREE.CircleGeometry(1, 36);
    sharedGeos.add(g);
    const m = new THREE.Mesh(g, shadowMat);
    m.position.set(0, 0.02 + i * 0.001, 0);
    m.scale.set(0.72 + i * 0.14, 0.32 + i * 0.06, 1);
    m.rotation.set(-Math.PI / 2, 0, 0);
    scene.add(m);
  }

  let rig = null;
  let modelSource = 'loading';
  let loadController = new AbortController();

  function attachRig(nextRig, sourceLabel) {
    if (disposed) {
      nextRig.geometries.forEach((g) => g.dispose());
      nextRig.materials.forEach((m) => m.dispose());
      return;
    }
    if (rig) {
      scene.remove(rig.root);
      rig.geometries.forEach((g) => g.dispose());
      rig.materials.forEach((m) => m.dispose());
    }
    rig = nextRig;
    modelSource = sourceLabel;
    container.dataset.modelSource = sourceLabel;
    scene.add(rig.root);
    renderPose(performance.now(), true);
  }

  void loadYaraaniGlb(modelUrl, { visorMaterial: visorScreenMat, signal: loadController.signal })
    .then((loaded) => attachRig(loaded, 'glb'))
    .catch(() => {
      if (!disposed) attachRig(buildFallbackRig(visorScreenMat), 'fallback');
    });

  let readSpeechLevel = () => 0;
  let rawVoiceState = 'inactive';
  let animState = ROBOT_STATES.IDLE;
  let examStep = null;
  let presented = false;
  let visible = true;
  let raf = 0;
  let disposed = false;
  let lastFrameMs = 0;
  let lastRenderWallMs = 0;
  let framesRendered = 0;
  let totalFrameWorkMs = 0;
  let smoothLevel = 0;
  let nextBlinkAt = 2.4;
  let blinkUntil = 0;
  let gazeX = 0;
  let gazeY = 0;

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const headPoses = {
    [ROBOT_STATES.IDLE]: [0, 0, 0],
    [ROBOT_STATES.GREETING]: [-0.04, 0.06, 0.03],
    [ROBOT_STATES.LISTENING]: [-0.06, 0.08, 0.05],
    [ROBOT_STATES.THINKING]: [0.07, -0.13, -0.05],
    [ROBOT_STATES.SPEAKING]: [0.01, 0.03, 0.02],
    [ROBOT_STATES.INTERRUPTED]: [-0.08, 0.12, 0.06],
    [ROBOT_STATES.GUIDING_EXAM]: [-0.03, 0.05, 0.04],
    [ROBOT_STATES.WAITING_MEASUREMENTS]: [0.02, 0.02, 0.06],
    [ROBOT_STATES.PRESENTING_RESULTS]: [-0.04, 0.11, 0.02],
    [ROBOT_STATES.CONNECTION_RECOVERY]: [0.05, -0.06, 0.02],
    [ROBOT_STATES.EMERGENCY]: [0, 0, 0.04],
  };

  function haloHexForState(st) {
    switch (st) {
      case ROBOT_STATES.EMERGENCY: return 0xe5484d;
      case ROBOT_STATES.CONNECTION_RECOVERY: return 0xf2b544;
      case ROBOT_STATES.INTERRUPTED: return 0x45f0c8;
      case ROBOT_STATES.LISTENING: return 0x22e3b0;
      case ROBOT_STATES.THINKING: return 0x5cc9ff;
      case ROBOT_STATES.WAITING_MEASUREMENTS: return 0x38d9c0;
      case ROBOT_STATES.PRESENTING_RESULTS: return 0x16b888;
      case ROBOT_STATES.GREETING: return 0x22d8b8;
      default: return rawVoiceState === 'muted' ? 0x6f949a : 0x16b8a2;
    }
  }

  function renderPose(ms, instant = false) {
    const workStart = performance.now();
    const t = ms / 1000;
    const motion = reduced.matches ? 0 : 1;
    const d = lastFrameMs ? Math.min(0.1, (ms - lastFrameMs) / 1000) : 0.016;
    lastFrameMs = ms;
    const k = instant ? 1 : 1 - Math.exp(-7.2 * d);

    if (motion && t >= nextBlinkAt) {
      blinkUntil = t + 0.14;
      nextBlinkAt = t + 2.7 + Math.random() * 2.9;
    }
    const blink = t < blinkUntil ? 0.12 : 1.0;

    const targetGazeX =
      animState === ROBOT_STATES.THINKING || animState === ROBOT_STATES.CONNECTION_RECOVERY
        ? 0.52 * Math.sin(t * 0.9)
        : animState === ROBOT_STATES.PRESENTING_RESULTS
          ? 0.62
          : animState === ROBOT_STATES.GUIDING_EXAM
            ? 0.18 * Math.sin(t * 1.1)
            : motion * 0.24 * Math.sin(t * 0.55);
    const targetGazeY =
      animState === ROBOT_STATES.THINKING
        ? -0.44
        : animState === ROBOT_STATES.WAITING_MEASUREMENTS || animState === ROBOT_STATES.GUIDING_EXAM
          ? 0.34
          : animState === ROBOT_STATES.PRESENTING_RESULTS
            ? 0.08
            : 0;
    gazeX = THREE.MathUtils.lerp(gazeX, targetGazeX, k * 0.85);
    gazeY = THREE.MathUtils.lerp(gazeY, targetGazeY, k * 0.85);

    const isActivelySpeakingState = animState === ROBOT_STATES.SPEAKING || animState === ROBOT_STATES.EMERGENCY;
    const sampledLevel = isActivelySpeakingState && motion ? THREE.MathUtils.clamp(readSpeechLevel(), 0, 1) : 0;
    const rawLevel = sampledLevel > 0.02 ? sampledLevel : 0;
    if (!isActivelySpeakingState) {
      // Immediate stop: zero phantom lip movement once audio playback ends or is cancelled.
      smoothLevel = 0;
    } else {
      // Fast attack, crisp decay for audio-driven mouth synchronization.
      const mouthRate = rawLevel > smoothLevel ? 24 : 18;
      smoothLevel = THREE.MathUtils.lerp(smoothLevel, rawLevel, instant ? 1 : 1 - Math.exp(-mouthRate * d));
      if (rawLevel === 0 && smoothLevel < 0.03) smoothLevel = 0;
    }

    faceCanvas.draw({
      animState,
      rawVoiceState,
      examStep,
      blink,
      gazeX,
      gazeY,
      mouthOpen: smoothLevel,
      t,
    });

    if (rig) {
      const body = rig.nodesByName.get('BodyGroup');
      const head = rig.nodesByName.get('HeadGroup');
      const statusRingMat = rig.materialsByName.get('YaraaniStatusGlow');
      const crestGlowMat = rig.materialsByName.get('YaraaniCrestGlow');

      if (body) {
        const breathAmp = animState === ROBOT_STATES.WAITING_MEASUREMENTS ? 0.025 : 0.042;
        body.position.y = motion * breathAmp * Math.sin(t * 1.75);
        // Subtle attentive body lean when presenting results or listening
        const targetBodyYRot =
          animState === ROBOT_STATES.PRESENTING_RESULTS
            ? 0.12
            : animState === ROBOT_STATES.LISTENING
              ? -0.04
              : 0;
        body.rotation.y = THREE.MathUtils.lerp(body.rotation.y, targetBodyYRot, k * 0.6);
      }

      if (statusRingMat) {
        statusRingMat.color.setHex(haloHexForState(animState));
        statusRingMat.opacity =
          animState === ROBOT_STATES.SPEAKING
            ? 0.65 + 0.32 * smoothLevel
            : animState === ROBOT_STATES.EMERGENCY
              ? 0.74 + 0.24 * Math.sin(t * 5.0)
              : 0.62 + 0.16 * Math.sin(t * 2.1);
      }
      if (crestGlowMat) {
        crestGlowMat.color.setHex(animState === ROBOT_STATES.EMERGENCY ? 0xff9f96 : 0x7efcf0);
      }

      if (head) {
        const hp = headPoses[animState] ?? headPoses[ROBOT_STATES.IDLE];
        const speechNod = animState === ROBOT_STATES.SPEAKING ? motion * 0.045 * smoothLevel * Math.sin(t * 6.5) : 0;
        const resultTurn = animState === ROBOT_STATES.PRESENTING_RESULTS ? 0.16 : 0;
        head.rotation.z = THREE.MathUtils.lerp(head.rotation.z, hp[0] + motion * 0.024 * Math.sin(t * 1.2), k);
        head.rotation.y = THREE.MathUtils.lerp(head.rotation.y, hp[1] + resultTurn + motion * 0.036 * Math.sin(t * 0.8), k);
        head.rotation.x = THREE.MathUtils.lerp(head.rotation.x, hp[2] + speechNod + motion * 0.018 * Math.sin(t * 1.55), k);
      }

      for (const side of [-1, 1]) {
        const tag = side < 0 ? 'L' : 'R';
        const isRight = side > 0;
        const sh = rig.nodesByName.get(`Shoulder${tag}`);
        const el = rig.nodesByName.get(`Elbow${tag}`);
        const hand = rig.nodesByName.get(`Hand${tag}`);
        const fingers = rig.nodesByName.get(`Fingers${tag}`);
        if (!sh || !el) continue;

        let shZ = side * 0.22;
        let shX = -0.06;
        let elX = -0.22;
        let handZ = side * -0.06;
        let fingerCurl = -0.22; // gentle natural resting curl

        if (animState === ROBOT_STATES.EMERGENCY) {
          shZ = side * 0.24; shX = -0.24; elX = -0.52; fingerCurl = -0.05;
        } else if (animState === ROBOT_STATES.PRESENTING_RESULTS && isRight) {
          // Clear open-palm pointing gesture toward the docked results card
          shZ = 1.08 + motion * 0.04 * Math.sin(t * 2.2); shX = -0.22; elX = -0.64; handZ = 0.28; fingerCurl = 0.14;
        } else if (animState === ROBOT_STATES.GREETING && isRight && motion) {
          shZ = 1.34 + 0.16 * Math.sin(t * 5.2); shX = -0.20; elX = -0.92; handZ = 0.18 * Math.sin(t * 5.2); fingerCurl = 0.12;
        } else if (animState === ROBOT_STATES.GUIDING_EXAM) {
          // Pointing gently downward-forward toward examination instruction panel
          shZ = isRight ? 0.56 : -0.28; shX = isRight ? -0.44 + motion * 0.06 * Math.sin(t * 2.2) : -0.22; elX = isRight ? -0.52 : -0.42; handZ = isRight ? 0.18 : -0.06; fingerCurl = 0.10;
        } else if (animState === ROBOT_STATES.WAITING_MEASUREMENTS) {
          if (examStep === 'temperature' && isRight) {
            shZ = 0.54; shX = -0.58; elX = -0.44; handZ = 0.14; fingerCurl = 0.10;
          } else {
            shZ = side * 0.30; shX = -0.36; elX = -0.78; fingerCurl = 0.06;
          }
        } else if (animState === ROBOT_STATES.INTERRUPTED) {
          shZ = side * 0.26; shX = -0.18; elX = -0.38; fingerCurl = 0.04;
        } else if (animState === ROBOT_STATES.SPEAKING) {
          shZ = side * (0.24 + motion * (0.08 + 0.12 * smoothLevel) * Math.sin(t * 3.0 + (isRight ? 1.4 : 0)));
          shX = -0.12 - motion * 0.11 * smoothLevel;
          elX = -0.26 - motion * 0.16 * Math.abs(Math.sin(t * 2.6 + (isRight ? 1 : 0)));
          fingerCurl = -0.06 + 0.14 * smoothLevel;
        } else if (animState === ROBOT_STATES.LISTENING) {
          shZ = side * 0.21; shX = -0.11; elX = -0.26; fingerCurl = -0.12;
        } else if (animState === ROBOT_STATES.THINKING) {
          shZ = side * 0.19; shX = isRight ? -0.44 : -0.06; elX = isRight ? -0.92 : -0.16; fingerCurl = isRight ? -0.28 : -0.20;
        } else if (animState === ROBOT_STATES.CONNECTION_RECOVERY) {
          shZ = side * 0.22; shX = -0.14; elX = -0.30;
        }

        sh.rotation.z = THREE.MathUtils.lerp(sh.rotation.z, shZ, k);
        sh.rotation.x = THREE.MathUtils.lerp(sh.rotation.x, shX, k);
        el.rotation.x = THREE.MathUtils.lerp(el.rotation.x, elX, k);
        if (hand) hand.rotation.z = THREE.MathUtils.lerp(hand.rotation.z, handZ, k);
        if (fingers) fingers.rotation.x = THREE.MathUtils.lerp(fingers.rotation.x, fingerCurl, k);
      }
    }

    renderer.render(scene, camera);
    framesRendered += 1;
    totalFrameWorkMs += performance.now() - workStart;
  }

  function size() {
    if (disposed || !visible) return;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.position.z = camera.aspect < 0.72 ? 7.85 : camera.aspect < 0.92 ? 7.25 : 6.25;
    camera.lookAt(0, 1.44, 0);
    camera.updateProjectionMatrix();
    renderPose(performance.now(), true);
  }
  const observer = new ResizeObserver(size);
  observer.observe(container);

  function frame(ms) {
    if (disposed || !visible || document.hidden) {
      raf = 0;
      return;
    }
    if (reduced.matches) {
      renderPose(ms, true);
      raf = 0;
      return;
    }
    const isActiveMotion =
      animState === ROBOT_STATES.SPEAKING ||
      animState === ROBOT_STATES.GREETING ||
      animState === ROBOT_STATES.EMERGENCY;
    const targetFps = isActiveMotion ? renderTier.activeFps : renderTier.idleFps;
    const minIntervalMs = 1000 / Math.max(15, targetFps);
    if (!lastRenderWallMs || ms - lastRenderWallMs >= minIntervalMs - 1) {
      lastRenderWallMs = ms;
      renderPose(ms, false);
    }
    raf = requestAnimationFrame(frame);
  }

  function resume() {
    if (!visible || disposed || document.hidden) return;
    if (reduced.matches) {
      cancelAnimationFrame(raf);
      raf = 0;
      size();
      return;
    }
    if (!raf) {
      lastFrameMs = 0;
      size();
      raf = requestAnimationFrame(frame);
    }
  }

  function visibility() {
    if (document.hidden) {
      cancelAnimationFrame(raf);
      raf = 0;
    } else {
      resume();
    }
  }

  function onReducedChange() {
    if (reduced.matches) {
      cancelAnimationFrame(raf);
      raf = 0;
      renderPose(performance.now(), true);
    } else {
      resume();
    }
  }

  document.addEventListener('visibilitychange', visibility);
  if (typeof reduced.addEventListener === 'function') {
    reduced.addEventListener('change', onReducedChange);
  }
  resume();

  return {
    setState(next, showResult = false) {
      rawVoiceState = next;
      presented = showResult;
      const nextAnim = resolveRobotAnimationState({
        voiceStatus: next,
        examStep,
        hasResults: showResult,
      });
      if (nextAnim !== animState) {
        animState = nextAnim;
        if (animState !== ROBOT_STATES.SPEAKING && animState !== ROBOT_STATES.EMERGENCY) {
          smoothLevel = 0;
        }
        container.dataset.robotState = animState;
        container.dataset.robotVisualState = toCanonicalVisualState(animState);
        if (reduced.matches) {
          cancelAnimationFrame(raf);
          raf = 0;
          if (visible && !disposed) renderPose(performance.now(), true);
        }
      }
    },
    setAnimationState(nextAnim, rawVoice = null, visualOpts = {}) {
      if (rawVoice !== null) rawVoiceState = rawVoice;
      const resolved = nextAnim || ROBOT_STATES.IDLE;
      const visualState = toCanonicalVisualState(resolved, visualOpts);
      const changed = resolved !== animState || container.dataset.robotVisualState !== visualState;
      if (changed) {
        animState = resolved;
        if (animState !== ROBOT_STATES.SPEAKING && animState !== ROBOT_STATES.EMERGENCY) {
          smoothLevel = 0;
        }
        container.dataset.robotState = animState;
        container.dataset.robotVisualState = visualState;
        if (reduced.matches) {
          cancelAnimationFrame(raf);
          raf = 0;
          if (visible && !disposed) renderPose(performance.now(), true);
        }
      }
    },
    setExamStep(stepKey) {
      examStep = stepKey || null;
    },
    setSpeechLevelSource(read) {
      readSpeechLevel = read;
    },
    setVisible(next) {
      const changed = visible !== next;
      visible = next;
      if (!visible) {
        cancelAnimationFrame(raf);
        raf = 0;
      } else if (changed || (!raf && !reduced.matches)) {
        resume();
      }
    },
    getPerformanceStats() {
      return {
        tier: renderTier.tier,
        maxDpr: renderTier.maxDpr,
        modelSource,
        framesRendered,
        avgFrameMs: framesRendered > 0 ? Number((totalFrameWorkMs / framesRendered).toFixed(2)) : 0,
        state: animState,
        active: raf !== 0,
        reducedMotion: reduced.matches,
      };
    },
    dispose() {
      disposed = true;
      loadController.abort();
      cancelAnimationFrame(raf);
      raf = 0;
      observer.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      if (typeof reduced.removeEventListener === 'function') {
        reduced.removeEventListener('change', onReducedChange);
      }
      if (rig) {
        scene.remove(rig.root);
        rig.geometries.forEach((g) => g.dispose());
        rig.materials.forEach((m) => m.dispose());
        rig = null;
      }
      faceCanvas.texture.dispose();
      sharedGeos.forEach((g) => g.dispose());
      sharedMats.forEach((m) => m.dispose());
      envTarget?.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

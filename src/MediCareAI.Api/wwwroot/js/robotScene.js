// Yaraani (يرعاني) Expressive 3D Healthcare Companion Avatar (Local Three.js, zero remote resources).
// Implements IRobotAvatar: { setState, setAnimationState, setExamStep, setSpeechLevelSource, setVisible, getPerformanceStats, dispose }.
import * as THREE from '../vendor/three.module.min.js';
import { detectRenderTier, ROBOT_STATES, resolveRobotAnimationState } from './robotStateMachine.js';

function createFaceCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = 768;
  canvas.height = 384;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;

  function draw({ animState, rawVoiceState, examStep, blink, gazeX, gazeY, mouthOpen, t }) {
    if (!ctx) return;
    const W = 768;
    const H = 384;
    ctx.clearRect(0, 0, W, H);

    // Deep glossy navy-teal medical visor backdrop
    const bg = ctx.createRadialGradient(W * 0.5, H * 0.45, 30, W * 0.5, H * 0.5, 390);
    if (animState === ROBOT_STATES.EMERGENCY) {
      bg.addColorStop(0, '#3a131c');
      bg.addColorStop(1, '#14070c');
    } else {
      bg.addColorStop(0, '#0f3848');
      bg.addColorStop(1, '#061a24');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    const accent =
      animState === ROBOT_STATES.EMERGENCY
        ? '#ff7a70'
        : animState === ROBOT_STATES.CONNECTION_RECOVERY
          ? '#ffd06b'
          : animState === ROBOT_STATES.INTERRUPTED
            ? '#88ffe2'
            : animState === ROBOT_STATES.LISTENING
              ? '#43f0c8'
              : animState === ROBOT_STATES.THINKING
                ? '#7fd8ff'
                : animState === ROBOT_STATES.WAITING_MEASUREMENTS
                  ? '#6cebd6'
                  : rawVoiceState === 'muted'
                    ? '#6fa0a8'
                    : '#76f7eb';

    const eyeY = 162;
    const eyeSpread = 138;
    const isMuted = rawVoiceState === 'muted';
    const isThinking = animState === ROBOT_STATES.THINKING;
    const isEmergency = animState === ROBOT_STATES.EMERGENCY;
    const isHappy =
      animState === ROBOT_STATES.GREETING ||
      animState === ROBOT_STATES.PRESENTING_RESULTS ||
      examStep === 'complete';

    // Warm friendly cheek glow
    if (!isEmergency) {
      ctx.save();
      ctx.fillStyle = isHappy ? 'rgba(94, 240, 215, 0.16)' : 'rgba(94, 240, 215, 0.08)';
      for (const dir of [-1, 1]) {
        ctx.beginPath();
        ctx.ellipse(W * 0.5 + dir * 204, 220, 38, 17, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Expressive eyebrows
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.lineCap = 'round';
    ctx.lineWidth = 10;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 12;
    for (const dir of [-1, 1]) {
      const cx = W * 0.5 + dir * eyeSpread;
      const browY = isEmergency
        ? 92
        : isThinking
          ? 88 + (dir === 1 ? -7 : 5)
          : isHappy
            ? 80
            : 89;
      const tilt = isEmergency
        ? dir * -11
        : isThinking
          ? dir * -10
          : animState === ROBOT_STATES.LISTENING || animState === ROBOT_STATES.INTERRUPTED
            ? dir * 6
            : 0;
      ctx.beginPath();
      ctx.moveTo(cx - 40, browY - tilt * 0.45);
      ctx.quadraticCurveTo(cx, browY - 10, cx + 40, browY + tilt * 0.45);
      ctx.stroke();
    }
    ctx.restore();

    // Expressive digital eyes with irises, pupils, and catchlights
    for (const dir of [-1, 1]) {
      const cx = W * 0.5 + dir * eyeSpread;
      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = isMuted ? 4 : 20;

      if (isMuted) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 10;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 6, 38, Math.PI * 0.15, Math.PI * 0.85, false);
        ctx.stroke();
      } else if (isHappy && blink > 0.4 && animState !== ROBOT_STATES.SPEAKING) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 12;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 18, 40, Math.PI * 1.14, Math.PI * 1.86, false);
        ctx.stroke();
      } else {
        const openH = Math.max(6, 50 * blink);
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.ellipse(cx, eyeY, 40, openH, 0, 0, Math.PI * 2);
        ctx.fill();

        if (openH > 18) {
          const gx = gazeX * 11;
          const gy = gazeY * 8;
          ctx.shadowBlur = 0;
          ctx.fillStyle = isEmergency ? '#2d0c12' : '#093444';
          ctx.beginPath();
          ctx.ellipse(cx + gx, eyeY + gy, 19, Math.min(22, openH * 0.62), 0, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(cx + gx - 7, eyeY + gy - 7, 6.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(cx + gx + 6, eyeY + gy + 5, 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // Audio-driven mouth / state expression
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 16;
    ctx.lineCap = 'round';
    const my = 276;

    if ((animState === ROBOT_STATES.SPEAKING || animState === ROBOT_STATES.EMERGENCY) && mouthOpen > 0.035) {
      const w = 52 + mouthOpen * 26;
      const h = 10 + mouthOpen * 32;
      ctx.beginPath();
      ctx.ellipse(W * 0.5, my, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = isEmergency ? '#2b0b11' : '#0b3847';
      ctx.beginPath();
      ctx.ellipse(W * 0.5, my + 3, w * 0.66, Math.max(3, h * 0.54), 0, 0, Math.PI * 2);
      ctx.fill();
    } else if (isThinking || animState === ROBOT_STATES.CONNECTION_RECOVERY) {
      for (let i = -1; i <= 1; i++) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 5.0 - i * 0.9);
        ctx.globalAlpha = 0.4 + 0.6 * pulse;
        ctx.beginPath();
        ctx.arc(W * 0.5 + i * 30, my, 6.5 + pulse * 3.2, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (isEmergency) {
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(W * 0.5 - 46, my + 4);
      ctx.quadraticCurveTo(W * 0.5, my - 8, W * 0.5 + 46, my + 4);
      ctx.stroke();
    } else {
      const smileDepth = isMuted ? 6 : isHappy ? 26 : animState === ROBOT_STATES.LISTENING ? 18 : 20;
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(W * 0.5 - 52, my - 3);
      ctx.quadraticCurveTo(W * 0.5, my + smileDepth, W * 0.5 + 52, my - 3);
      ctx.stroke();
    }
    ctx.restore();

    texture.needsUpdate = true;
  }

  return { texture, draw };
}

export function mountRobotScene(container) {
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
    return {
      setState() {},
      setAnimationState() {},
      setExamStep() {},
      setSpeechLevelSource() {},
      setVisible() {},
      getPerformanceStats: () => ({ tier: 'fallback', avgFrameMs: 0, framesRendered: 0, state: ROBOT_STATES.IDLE, active: false }),
      dispose() {},
    };
  }

  renderer.setPixelRatio(renderTier.maxDpr);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.16;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  container.appendChild(renderer.domElement);
  container.dataset.renderer = 'webgl';
  container.dataset.renderTier = renderTier.tier;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 40);
  camera.position.set(0, 1.92, 6.7);
  camera.lookAt(0, 1.62, 0);

  // Calm studio 3-point healthcare lighting
  scene.add(new THREE.HemisphereLight(0xf6ffff, 0x5c848d, 2.15));
  for (const [color, power, pos] of [
    [0xffffff, 2.85, [3.6, 6.5, 5.8]],
    [0x76e8df, 2.15, [-4.2, 3.2, 2.2]],
    [0xbce0ff, 2.45, [0, 4.8, -5.2]],
  ]) {
    const light = new THREE.DirectionalLight(color, power);
    light.position.set(...pos);
    scene.add(light);
  }

  const ceramic = new THREE.MeshPhysicalMaterial({
    color: 0xf7fbfb,
    roughness: 0.17,
    metalness: 0.1,
    clearcoat: 0.9,
    clearcoatRoughness: 0.12,
  });
  const satinSilver = new THREE.MeshStandardMaterial({ color: 0x89b1b8, roughness: 0.28, metalness: 0.58 });
  const deepNavy = new THREE.MeshPhysicalMaterial({
    color: 0x0b2230,
    roughness: 0.12,
    metalness: 0.22,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
  });
  const tealAccent = new THREE.MeshStandardMaterial({ color: 0x0a7478, roughness: 0.26, metalness: 0.28 });
  const glowMat = new THREE.MeshBasicMaterial({ color: 0x7efcf0 });
  const statusRingMat = new THREE.MeshBasicMaterial({ color: 0x22c8a8, transparent: true, opacity: 0.72 });
  const jointMat = new THREE.MeshStandardMaterial({ color: 0x204252, roughness: 0.34, metalness: 0.48 });

  const faceCanvas = createFaceCanvas();
  const visorScreenMat = new THREE.MeshBasicMaterial({ map: faceCanvas.texture });

  const geometries = new Set();
  const materials = new Set([
    ceramic, satinSilver, deepNavy, tealAccent, glowMat, statusRingMat, jointMat, visorScreenMat,
  ]);
  const segs = renderTier.tier === 'low' ? 24 : 44;
  const mesh = (parent, geo, mat, pos, scale = [1, 1, 1], rot = [0, 0, 0]) => {
    geometries.add(geo);
    const m = new THREE.Mesh(geo, mat);
    m.position.set(...pos);
    m.scale.set(...scale);
    m.rotation.set(...rot);
    parent.add(m);
    return m;
  };

  const body = new THREE.Group();
  scene.add(body);

  // Sculpted Yaraani companion torso + calm hover ring
  mesh(body, new THREE.SphereGeometry(1, segs, 30), ceramic, [0, 1.18, 0], [0.64, 0.82, 0.44]);
  mesh(body, new THREE.CylinderGeometry(0.42, 0.26, 0.36, segs), satinSilver, [0, 0.48, 0]);
  mesh(body, new THREE.TorusGeometry(0.36, 0.036, 14, segs), statusRingMat, [0, 0.30, 0], [1, 1, 1], [Math.PI / 2, 0, 0]);

  // Chest medical emblem with state-reactive halo
  mesh(body, new THREE.CylinderGeometry(0.24, 0.24, 0.04, 32), deepNavy, [0, 1.32, 0.435], [1, 1, 1], [Math.PI / 2, 0, 0]);
  mesh(body, new THREE.TorusGeometry(0.22, 0.022, 12, 32), statusRingMat, [0, 1.32, 0.458]);
  mesh(body, new THREE.BoxGeometry(0.18, 0.055, 0.02), glowMat, [0, 1.32, 0.465]);
  mesh(body, new THREE.BoxGeometry(0.055, 0.18, 0.02), glowMat, [0, 1.32, 0.465]);

  // Neck collar
  mesh(body, new THREE.CylinderGeometry(0.17, 0.21, 0.22, 24), satinSilver, [0, 1.98, 0]);

  // Sculpted head + curved high-DPI digital visor
  const head = new THREE.Group();
  head.position.set(0, 2.12, 0);
  body.add(head);
  mesh(head, new THREE.SphereGeometry(1, segs, 32), ceramic, [0, 0.46, 0], [0.88, 0.66, 0.66]);
  mesh(head, new THREE.SphereGeometry(1, segs, 30, Math.PI * 0.16, Math.PI * 0.68, Math.PI * 0.24, Math.PI * 0.50), deepNavy, [0, 0.46, 0.03], [0.89, 0.65, 0.67]);
  const visorGeo = new THREE.SphereGeometry(1, segs, 30, Math.PI * 0.20, Math.PI * 0.60, Math.PI * 0.27, Math.PI * 0.44);
  mesh(head, visorGeo, visorScreenMat, [0, 0.46, 0.048], [0.895, 0.652, 0.675]);

  // Acoustic headset ear cups with subtle glow rings
  for (const s of [-1, 1]) {
    mesh(head, new THREE.CylinderGeometry(0.20, 0.22, 0.11, 24), satinSilver, [s * 0.87, 0.46, 0.01], [1, 1, 1], [0, 0, Math.PI / 2]);
    mesh(head, new THREE.TorusGeometry(0.16, 0.022, 12, 28), statusRingMat, [s * 0.92, 0.46, 0.01], [1, 1, 1], [0, Math.PI / 2, 0]);
    mesh(head, new THREE.CylinderGeometry(0.13, 0.13, 0.06, 20), tealAccent, [s * 0.93, 0.46, 0.01], [1, 1, 1], [0, 0, Math.PI / 2]);
  }

  // Articulated arms (shoulders, elbows, forearms, sculpted palms)
  const arms = [-1, 1].map((s) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(s * 0.69, 1.66, 0.02);
    body.add(shoulder);
    mesh(shoulder, new THREE.SphereGeometry(0.17, 20, 16), jointMat, [0, 0, 0]);
    mesh(shoulder, new THREE.CapsuleGeometry(0.145, 0.36, 8, 20), ceramic, [0, -0.30, 0], [1, 1, 1.06]);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.58, 0);
    shoulder.add(elbow);
    mesh(elbow, new THREE.SphereGeometry(0.13, 20, 16), satinSilver, [0, 0, 0]);
    mesh(elbow, new THREE.CapsuleGeometry(0.125, 0.28, 8, 20), ceramic, [0, -0.24, 0.02], [1, 1, 1.08]);

    const hand = new THREE.Group();
    hand.position.set(0, -0.47, 0.04);
    elbow.add(hand);
    mesh(hand, new THREE.SphereGeometry(1, 20, 16), ceramic, [0, -0.04, 0], [0.13, 0.15, 0.075]);
    mesh(hand, new THREE.CapsuleGeometry(0.036, 0.09, 6, 12), ceramic, [s * -0.10, -0.02, 0.03], [1, 1, 1], [0, 0, s * 0.45]);
    return { shoulder, elbow, hand };
  });

  // Ground reflection ellipse
  const shadowMat = new THREE.MeshBasicMaterial({ color: 0x0d4c54, transparent: true, opacity: 0.11, depthWrite: false });
  materials.add(shadowMat);
  for (let i = 0; i < 4; i++) {
    mesh(scene, new THREE.CircleGeometry(1, 36), shadowMat, [0, 0.02 + i * 0.001, 0], [0.72 + i * 0.14, 0.32 + i * 0.06, 1], [-Math.PI / 2, 0, 0]);
  }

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
    const k = instant ? 1 : 1 - Math.exp(-7.5 * d);

    // Subtle breathing / hover levitation
    body.position.y = motion * 0.042 * Math.sin(t * 1.8);

    // State-reactive halo & chest emblem color
    const hex = haloHexForState(animState);
    statusRingMat.color.setHex(hex);
    glowMat.color.setHex(animState === ROBOT_STATES.EMERGENCY ? 0xff9d95 : 0x7efcf0);
    statusRingMat.opacity =
      animState === ROBOT_STATES.SPEAKING
        ? 0.65 + 0.3 * smoothLevel
        : animState === ROBOT_STATES.EMERGENCY
          ? 0.72 + 0.25 * Math.sin(t * 5.2)
          : 0.58 + 0.15 * Math.sin(t * 2.2);

    // Head pose
    const hp = headPoses[animState] ?? headPoses[ROBOT_STATES.IDLE];
    head.rotation.z = THREE.MathUtils.lerp(head.rotation.z, hp[0] + motion * 0.025 * Math.sin(t * 1.25), k);
    head.rotation.y = THREE.MathUtils.lerp(head.rotation.y, hp[1] + motion * 0.04 * Math.sin(t * 0.8), k);
    head.rotation.x = THREE.MathUtils.lerp(head.rotation.x, hp[2] + motion * 0.018 * Math.sin(t * 1.6), k);

    // Organic blinking
    if (motion && t >= nextBlinkAt) {
      blinkUntil = t + 0.14;
      nextBlinkAt = t + 2.7 + Math.random() * 2.9;
    }
    const blink = t < blinkUntil ? 0.12 : 1.0;

    // Gaze
    const targetGazeX =
      animState === ROBOT_STATES.THINKING || animState === ROBOT_STATES.CONNECTION_RECOVERY
        ? 0.5 * Math.sin(t * 0.9)
        : animState === ROBOT_STATES.PRESENTING_RESULTS
          ? 0.5
          : motion * 0.22 * Math.sin(t * 0.55);
    const targetGazeY =
      animState === ROBOT_STATES.THINKING
        ? -0.42
        : animState === ROBOT_STATES.WAITING_MEASUREMENTS
          ? 0.32
          : 0;
    gazeX = THREE.MathUtils.lerp(gazeX, targetGazeX, k * 0.85);
    gazeY = THREE.MathUtils.lerp(gazeY, targetGazeY, k * 0.85);

    // Audio-driven mouth level (real Web Audio RMS only)
    const rawLevel =
      (animState === ROBOT_STATES.SPEAKING || animState === ROBOT_STATES.EMERGENCY) && motion
        ? THREE.MathUtils.clamp(readSpeechLevel(), 0, 1)
        : 0;
    smoothLevel = THREE.MathUtils.lerp(smoothLevel, rawLevel, instant ? 1 : 1 - Math.exp(-18 * d));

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

    // Restrained, purposeful arm gestures per interaction state
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? -1 : 1; // left=-1, right=+1
      const a = arms[i];
      let shZ = s * 0.18;
      let shX = 0;
      let elX = -0.14;

      if (animState === ROBOT_STATES.EMERGENCY) {
        shZ = s * 0.26; shX = -0.25; elX = -0.52;
      } else if (animState === ROBOT_STATES.PRESENTING_RESULTS && i === 1) {
        shZ = 0.96; shX = -0.16; elX = -0.74;
      } else if (animState === ROBOT_STATES.GREETING && i === 1 && motion) {
        shZ = 1.34 + 0.16 * Math.sin(t * 5.6); shX = -0.20; elX = -0.92;
      } else if (animState === ROBOT_STATES.GUIDING_EXAM) {
        shZ = s * 0.38; shX = -0.32 + motion * 0.06 * Math.sin(t * 2.4); elX = -0.58;
      } else if (animState === ROBOT_STATES.WAITING_MEASUREMENTS) {
        if (examStep === 'temperature' && i === 1) {
          shZ = 0.52; shX = -0.58; elX = -0.44;
        } else {
          shZ = s * 0.30; shX = -0.34; elX = -0.78;
        }
      } else if (animState === ROBOT_STATES.INTERRUPTED) {
        shZ = s * 0.24; shX = -0.16; elX = -0.36;
      } else if (animState === ROBOT_STATES.SPEAKING) {
        shZ = s * (0.24 + motion * (0.08 + 0.12 * smoothLevel) * Math.sin(t * 3.0 + i * 1.4));
        shX = -0.10 - motion * 0.10 * smoothLevel;
        elX = -0.24 - motion * 0.16 * Math.abs(Math.sin(t * 2.6 + i));
      } else if (animState === ROBOT_STATES.LISTENING) {
        shZ = s * 0.21; shX = -0.09; elX = -0.22;
      } else if (animState === ROBOT_STATES.THINKING) {
        shZ = s * 0.20; shX = i === 1 ? -0.42 : -0.06; elX = i === 1 ? -0.90 : -0.16;
      } else if (animState === ROBOT_STATES.CONNECTION_RECOVERY) {
        shZ = s * 0.22; shX = -0.14; elX = -0.30;
      }

      a.shoulder.rotation.z = THREE.MathUtils.lerp(a.shoulder.rotation.z, shZ, k);
      a.shoulder.rotation.x = THREE.MathUtils.lerp(a.shoulder.rotation.x, shX, k);
      a.elbow.rotation.x = THREE.MathUtils.lerp(a.elbow.rotation.x, elX, k);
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
    camera.position.z = camera.aspect < 0.85 ? 8.1 : 6.7;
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
        container.dataset.robotState = animState;
        if (reduced.matches && visible && !disposed) renderPose(performance.now(), true);
      }
    },
    setAnimationState(nextAnim, rawVoice = null) {
      if (rawVoice !== null) rawVoiceState = rawVoice;
      const resolved = nextAnim || ROBOT_STATES.IDLE;
      if (resolved !== animState) {
        animState = resolved;
        container.dataset.robotState = animState;
        if (reduced.matches && visible && !disposed) renderPose(performance.now(), true);
      }
    },
    setExamStep(stepKey) {
      examStep = stepKey || null;
    },
    setSpeechLevelSource(read) {
      readSpeechLevel = read;
    },
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      if (!visible) {
        cancelAnimationFrame(raf);
        raf = 0;
      } else {
        resume();
      }
    },
    getPerformanceStats() {
      return {
        tier: renderTier.tier,
        maxDpr: renderTier.maxDpr,
        framesRendered,
        avgFrameMs: framesRendered > 0 ? Number((totalFrameWorkMs / framesRendered).toFixed(2)) : 0,
        state: animState,
        active: raf !== 0,
        reducedMotion: reduced.matches,
      };
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      raf = 0;
      observer.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      if (typeof reduced.removeEventListener === 'function') {
        reduced.removeEventListener('change', onReducedChange);
      }
      faceCanvas.texture.dispose();
      geometries.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

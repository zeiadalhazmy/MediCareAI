// MediCareAI Expressive 3D Medical Assistant Avatar (Local Three.js, zero remote resources).
// Implements IRobotAvatar: { setState, setExamStep, setSpeechLevelSource, setVisible, dispose }.
import * as THREE from '../vendor/three.module.min.js';

function createFaceCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;

  function draw({ state, examStep, blink, gazeX, gazeY, mouthOpen, happy, t }) {
    if (!ctx) return;
    ctx.clearRect(0, 0, 512, 256);

    // Deep glossy medical-visor gradient backdrop
    const bg = ctx.createRadialGradient(256, 118, 20, 256, 128, 250);
    bg.addColorStop(0, '#0e3646');
    bg.addColorStop(1, '#061a24');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 256);

    // Subtle soft ambient glow behind eyes matching interaction state
    const accent =
      state === 'listening' || state === 'user_speaking'
        ? '#3ef2c6'
        : state === 'processing' || state === 'thinking' || state === 'transcribing'
          ? '#7ed8ff'
          : state === 'confirming'
            ? '#ffd36b'
            : state === 'muted' || state === 'inactive'
              ? '#6ea0a8'
              : '#79fff0';

    const eyeY = 108;
    const eyeSpread = 92;
    const isMuted = state === 'muted' || state === 'inactive';
    const isThinking = state === 'processing' || state === 'thinking' || state === 'transcribing';
    const isHappy = happy || examStep === 'complete' || examStep === 'greeting';

    // Soft blush accents for warm human-friendly medical companion look
    ctx.save();
    ctx.fillStyle = isHappy ? 'rgba(94, 240, 215, 0.16)' : 'rgba(94, 240, 215, 0.08)';
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(256 + dir * 136, 146, 26, 12, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Eyebrows
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.lineCap = 'round';
    ctx.lineWidth = 7;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 10;
    for (const dir of [-1, 1]) {
      const cx = 256 + dir * eyeSpread;
      const browY = isThinking ? 58 + (dir === 1 ? -5 : 4) : isHappy ? 54 : 60;
      const tilt = isThinking ? dir * -8 : state === 'listening' ? dir * 4 : 0;
      ctx.beginPath();
      ctx.moveTo(cx - 28, browY - tilt * 0.4);
      ctx.quadraticCurveTo(cx, browY - 7, cx + 28, browY + tilt * 0.4);
      ctx.stroke();
    }
    ctx.restore();

    // Expressive eyes with irises, pupils, specular highlights, and happy crescent arcs
    for (const dir of [-1, 1]) {
      const cx = 256 + dir * eyeSpread;
      ctx.save();
      ctx.shadowColor = accent;
      ctx.shadowBlur = isMuted ? 4 : 16;

      if (isMuted) {
        // Calm resting closed-eye arcs
        ctx.strokeStyle = accent;
        ctx.lineWidth = 7;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 4, 26, Math.PI * 0.15, Math.PI * 0.85, false);
        ctx.stroke();
      } else if (isHappy && blink > 0.4 && state !== 'speaking') {
        // Warm smiling crescent eyes
        ctx.strokeStyle = accent;
        ctx.lineWidth = 9;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, eyeY + 12, 28, Math.PI * 1.15, Math.PI * 1.85, false);
        ctx.stroke();
      } else {
        const openH = Math.max(4, 34 * blink);
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.ellipse(cx, eyeY, 27, openH, 0, 0, Math.PI * 2);
        ctx.fill();

        if (openH > 12) {
          // Deep iris + pupil with organic gaze offset
          const gx = gazeX * 7;
          const gy = gazeY * 5;
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#093444';
          ctx.beginPath();
          ctx.ellipse(cx + gx, eyeY + gy, 13, Math.min(15, openH * 0.62), 0, 0, Math.PI * 2);
          ctx.fill();

          // Specular eye catchlight
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(cx + gx - 5, eyeY + gy - 5, 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.beginPath();
          ctx.arc(cx + gx + 4, eyeY + gy + 3, 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // Smooth audio-driven mouth (morphed curve -> open luminous mouth / gentle wave)
    ctx.save();
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 14;
    ctx.lineCap = 'round';
    const my = 184;
    if (state === 'speaking' && mouthOpen > 0.04) {
      const w = 36 + mouthOpen * 16;
      const h = 7 + mouthOpen * 22;
      ctx.beginPath();
      ctx.ellipse(256, my, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#0b3847';
      ctx.beginPath();
      ctx.ellipse(256, my + 2, w * 0.68, Math.max(2, h * 0.56), 0, 0, Math.PI * 2);
      ctx.fill();
    } else if (isThinking) {
      // Subtle animated thinking dots
      for (let i = -1; i <= 1; i++) {
        const pulse = 0.5 + 0.5 * Math.sin(t * 5.2 - i * 0.9);
        ctx.globalAlpha = 0.4 + 0.6 * pulse;
        ctx.beginPath();
        ctx.arc(256 + i * 20, my, 4.5 + pulse * 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      const smileDepth = isMuted ? 4 : isHappy ? 18 : state === 'listening' ? 12 : 14;
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(220, my - 2);
      ctx.quadraticCurveTo(256, my + smileDepth, 292, my - 2);
      ctx.stroke();
    }
    ctx.restore();

    texture.needsUpdate = true;
  }

  return { texture, draw };
}

export function mountRobotScene(container) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch {
    container.dataset.renderer = 'unavailable';
    return { setState() {}, setExamStep() {}, setSpeechLevelSource() {}, setVisible() {}, dispose() {} };
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.18;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  container.appendChild(renderer.domElement);
  container.dataset.renderer = 'webgl';

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 40);
  camera.position.set(0, 1.92, 6.7);
  camera.lookAt(0, 1.62, 0);

  // Studio-grade 3-point medical lighting
  scene.add(new THREE.HemisphereLight(0xf2ffff, 0x628b92, 2.1));
  for (const [color, power, pos] of [
    [0xffffff, 2.9, [3.6, 6.5, 5.8]],
    [0x7aeae2, 2.2, [-4.2, 3.2, 2.2]],
    [0xbce0ff, 2.6, [0, 4.8, -5.2]],
  ]) {
    const light = new THREE.DirectionalLight(color, power);
    light.position.set(...pos);
    scene.add(light);
  }

  const ceramic = new THREE.MeshPhysicalMaterial({
    color: 0xf4fbfb,
    roughness: 0.18,
    metalness: 0.12,
    clearcoat: 0.9,
    clearcoatRoughness: 0.12,
  });
  const satinSilver = new THREE.MeshStandardMaterial({ color: 0x89b3b8, roughness: 0.28, metalness: 0.62 });
  const deepSlate = new THREE.MeshPhysicalMaterial({
    color: 0x092431,
    roughness: 0.12,
    metalness: 0.25,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
  });
  const tealAccent = new THREE.MeshStandardMaterial({ color: 0x00938f, roughness: 0.28, metalness: 0.32 });
  const glowMat = new THREE.MeshBasicMaterial({ color: 0x7efcf0 });
  const statusRingMat = new THREE.MeshBasicMaterial({ color: 0x34d8b5, transparent: true, opacity: 0.72 });
  const jointMat = new THREE.MeshStandardMaterial({ color: 0x264854, roughness: 0.36, metalness: 0.5 });

  const faceCanvas = createFaceCanvas();
  const visorScreenMat = new THREE.MeshBasicMaterial({ map: faceCanvas.texture });

  const geometries = new Set();
  const materials = new Set([
    ceramic, satinSilver, deepSlate, tealAccent, glowMat, statusRingMat, jointMat, visorScreenMat,
  ]);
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

  // Sleek sculpted medical-assistant torso & hovering hover-ring base (modern Eve/Baymax-inspired silhouette)
  mesh(body, new THREE.SphereGeometry(1, 44, 32), ceramic, [0, 1.18, 0], [0.64, 0.82, 0.44]);
  mesh(body, new THREE.CylinderGeometry(0.42, 0.26, 0.36, 36), satinSilver, [0, 0.48, 0]);
  mesh(body, new THREE.TorusGeometry(0.36, 0.036, 16, 48), statusRingMat, [0, 0.30, 0], [1, 1, 1], [Math.PI / 2, 0, 0]);

  // Chest medical emblem (pulsing halo + crisp cross cleanly in front of torso)
  mesh(body, new THREE.CylinderGeometry(0.24, 0.24, 0.04, 36), deepSlate, [0, 1.32, 0.435], [1, 1, 1], [Math.PI / 2, 0, 0]);
  mesh(body, new THREE.TorusGeometry(0.22, 0.022, 12, 36), statusRingMat, [0, 1.32, 0.458]);
  mesh(body, new THREE.BoxGeometry(0.18, 0.055, 0.02), glowMat, [0, 1.32, 0.465]);
  mesh(body, new THREE.BoxGeometry(0.055, 0.18, 0.02), glowMat, [0, 1.32, 0.465]);

  // Neck collar
  mesh(body, new THREE.CylinderGeometry(0.17, 0.21, 0.22, 28), satinSilver, [0, 1.98, 0]);

  // Expressive sculpted head + curved high-DPI visor screen (centered at phi = PI/2 -> +Z front)
  const head = new THREE.Group();
  head.position.set(0, 2.12, 0);
  body.add(head);
  mesh(head, new THREE.SphereGeometry(1, 48, 36), ceramic, [0, 0.46, 0], [0.88, 0.66, 0.66]);
  // Visor bezel facing +Z
  mesh(head, new THREE.SphereGeometry(1, 44, 32, Math.PI * 0.16, Math.PI * 0.68, Math.PI * 0.24, Math.PI * 0.50), deepSlate, [0, 0.46, 0.03], [0.89, 0.65, 0.67]);
  // Curved face screen mapped directly onto front (+Z) hemisphere patch (u=0 left -> u=1 right)
  const visorGeo = new THREE.SphereGeometry(1, 44, 32, Math.PI * 0.20, Math.PI * 0.60, Math.PI * 0.27, Math.PI * 0.44);
  mesh(head, visorGeo, visorScreenMat, [0, 0.46, 0.048], [0.895, 0.652, 0.675]);

  // Acoustic headset ear cups with subtle glow rings
  for (const s of [-1, 1]) {
    mesh(head, new THREE.CylinderGeometry(0.20, 0.22, 0.11, 28), satinSilver, [s * 0.87, 0.46, 0.01], [1, 1, 1], [0, 0, Math.PI / 2]);
    mesh(head, new THREE.TorusGeometry(0.16, 0.022, 12, 32), statusRingMat, [s * 0.92, 0.46, 0.01], [1, 1, 1], [0, Math.PI / 2, 0]);
    mesh(head, new THREE.CylinderGeometry(0.13, 0.13, 0.06, 24), tealAccent, [s * 0.93, 0.46, 0.01], [1, 1, 1], [0, 0, Math.PI / 2]);
  }

  // Articulated arms with shoulders, elbows, forearms, and graceful sculpted hands
  const arms = [-1, 1].map((s) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(s * 0.69, 1.66, 0.02);
    body.add(shoulder);
    mesh(shoulder, new THREE.SphereGeometry(0.17, 24, 20), jointMat, [0, 0, 0]);
    mesh(shoulder, new THREE.CapsuleGeometry(0.145, 0.36, 10, 24), ceramic, [0, -0.30, 0], [1, 1, 1.06]);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.58, 0);
    shoulder.add(elbow);
    mesh(elbow, new THREE.SphereGeometry(0.13, 24, 20), satinSilver, [0, 0, 0]);
    mesh(elbow, new THREE.CapsuleGeometry(0.125, 0.28, 10, 24), ceramic, [0, -0.24, 0.02], [1, 1, 1.08]);

    const hand = new THREE.Group();
    hand.position.set(0, -0.47, 0.04);
    elbow.add(hand);
    mesh(hand, new THREE.SphereGeometry(1, 24, 20), ceramic, [0, -0.04, 0], [0.13, 0.15, 0.075]);
    mesh(hand, new THREE.CapsuleGeometry(0.036, 0.09, 6, 12), ceramic, [s * -0.10, -0.02, 0.03], [1, 1, 1], [0, 0, s * 0.45]);
    return { shoulder, elbow, hand };
  });

  // Soft floor reflection shadow
  const shadowMat = new THREE.MeshBasicMaterial({ color: 0x16555c, transparent: true, opacity: 0.12, depthWrite: false });
  materials.add(shadowMat);
  for (let i = 0; i < 4; i++) {
    mesh(scene, new THREE.CircleGeometry(1, 48), shadowMat, [0, 0.02 + i * 0.001, 0], [0.72 + i * 0.14, 0.32 + i * 0.06, 1], [-Math.PI / 2, 0, 0]);
  }

  let readSpeechLevel = () => 0;
  let state = 'inactive';
  let examStep = null; // null | 'greeting' | 'presence' | 'temperature' | 'pulse' | 'complete'
  let presented = false;
  let visible = true;
  let raf = 0;
  let disposed = false;
  let last = 0;
  let smoothLevel = 0;
  let nextBlinkAt = 2.4;
  let blinkUntil = 0;
  let gazeX = 0, gazeY = 0;

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const headPoses = {
    inactive: [0, 0, 0],
    ready: [0, 0, 0],
    listening: [-0.07, 0.09, 0.04],
    user_speaking: [-0.09, 0.10, 0.06],
    transcribing: [0.06, -0.10, -0.04],
    processing: [0.08, -0.14, -0.06],
    thinking: [0.08, -0.14, -0.06],
    speaking: [0.01, 0.03, 0.02],
    confirming: [0.05, 0.04, 0.04],
    muted: [-0.04, 0, -0.10],
  };

  function size() {
    if (disposed || !visible) return;
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.position.z = camera.aspect < 0.85 ? 8.1 : 6.7;
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
  }
  const observer = new ResizeObserver(size);
  observer.observe(container);

  function frame(ms) {
    if (disposed || !visible || document.hidden) { raf = 0; return; }
    const t = ms / 1000;
    const motion = reduced.matches ? 0 : 1;
    const d = last ? Math.min(0.1, (ms - last) / 1000) : 0.016;
    last = ms;
    const k = 1 - Math.exp(-7.5 * d);

    // Gentle hover levitation
    body.position.y = motion * 0.045 * Math.sin(t * 1.9);

    // Status halo color
    const haloHex =
      state === 'listening' || state === 'user_speaking'
        ? 0x22e3b0
        : state === 'processing' || state === 'thinking' || state === 'transcribing'
          ? 0x5cc9ff
          : state === 'confirming'
            ? 0xffc857
            : state === 'muted' || state === 'inactive'
              ? 0x6f949a
              : 0x16b8a2;
    statusRingMat.color.setHex(haloHex);
    statusRingMat.opacity = state === 'speaking' ? 0.65 + 0.3 * smoothLevel : 0.58 + 0.16 * Math.sin(t * 2.4);

    // Organic head pose
    const hp = headPoses[state] ?? headPoses.ready;
    head.rotation.z = THREE.MathUtils.lerp(head.rotation.z, hp[0] + motion * 0.028 * Math.sin(t * 1.3), k);
    head.rotation.y = THREE.MathUtils.lerp(head.rotation.y, hp[1] + motion * 0.045 * Math.sin(t * 0.85), k);
    head.rotation.x = THREE.MathUtils.lerp(head.rotation.x, hp[2] + motion * 0.02 * Math.sin(t * 1.7), k);

    // Natural randomized blinking
    if (motion && t >= nextBlinkAt) {
      blinkUntil = t + 0.14;
      nextBlinkAt = t + 2.6 + Math.random() * 2.8;
    }
    const blink = t < blinkUntil ? 0.12 : 1.0;

    // Smooth organic eye gaze
    const targetGazeX =
      state === 'processing' || state === 'thinking' ? 0.55 * Math.sin(t * 0.9) :
      presented ? 0.55 :
      motion * 0.25 * Math.sin(t * 0.6);
    const targetGazeY =
      state === 'processing' || state === 'thinking' ? -0.45 :
      examStep === 'pulse' ? 0.35 :
      0;
    gazeX = THREE.MathUtils.lerp(gazeX, targetGazeX, k * 0.8);
    gazeY = THREE.MathUtils.lerp(gazeY, targetGazeY, k * 0.8);

    // Smooth audio-driven mouth amplitude
    const rawLevel = state === 'speaking' && motion ? THREE.MathUtils.clamp(readSpeechLevel(), 0, 1) : 0;
    smoothLevel = THREE.MathUtils.lerp(smoothLevel, rawLevel, 1 - Math.exp(-18 * d));

    faceCanvas.draw({
      state,
      examStep,
      blink,
      gazeX,
      gazeY,
      mouthOpen: smoothLevel,
      happy: presented || state === 'ready',
      t,
    });

    // Measurement-specific & conversational arm gestures
    for (let i = 0; i < 2; i++) {
      const s = i === 0 ? -1 : 1; // i=0 left, i=1 right
      const a = arms[i];
      let shZ = s * 0.18;
      let shX = 0;
      let elX = -0.14;

      if (presented && i === 1) {
        // Proudly present floating formatted results card
        shZ = 1.02; shX = -0.18; elX = -0.78;
      } else if (examStep === 'greeting' && i === 1 && motion) {
        // Welcoming right-hand wave
        shZ = 1.38 + 0.18 * Math.sin(t * 6.2); shX = -0.22; elX = -0.95;
      } else if (examStep === 'presence') {
        // Warm open-palm beckoning toward IR sensor
        shZ = s * 0.42; shX = -0.35 + motion * 0.08 * Math.sin(t * 2.6); elX = -0.62;
      } else if (examStep === 'temperature' && i === 1) {
        // Forward guiding palm toward thermal sensor
        shZ = 0.56; shX = -0.62; elX = -0.45;
      } else if (examStep === 'pulse') {
        // Calm steady hold-still two-hand gesture
        shZ = s * 0.32; shX = -0.38; elX = -0.82;
      } else if (state === 'speaking') {
        shZ = s * (0.26 + motion * (0.10 + 0.14 * smoothLevel) * Math.sin(t * 3.2 + i * 1.4));
        shX = -0.12 - motion * 0.12 * smoothLevel;
        elX = -0.28 - motion * 0.18 * Math.abs(Math.sin(t * 2.8 + i));
      } else if (state === 'listening' || state === 'user_speaking') {
        shZ = s * 0.22; shX = -0.10; elX = -0.24;
      } else if (state === 'processing' || state === 'thinking') {
        shZ = s * 0.20; shX = i === 1 ? -0.45 : -0.06; elX = i === 1 ? -0.95 : -0.18;
      }

      a.shoulder.rotation.z = THREE.MathUtils.lerp(a.shoulder.rotation.z, shZ, k);
      a.shoulder.rotation.x = THREE.MathUtils.lerp(a.shoulder.rotation.x, shX, k);
      a.elbow.rotation.x = THREE.MathUtils.lerp(a.elbow.rotation.x, elX, k);
    }

    renderer.render(scene, camera);
    raf = requestAnimationFrame(frame);
  }

  function resume() {
    if (visible && !disposed && !document.hidden && !raf) {
      last = 0;
      size();
      raf = requestAnimationFrame(frame);
    }
  }
  function visibility() {
    if (document.hidden) { cancelAnimationFrame(raf); raf = 0; }
    else resume();
  }
  document.addEventListener('visibilitychange', visibility);
  resume();

  return {
    setState(next, showResult = false) { state = next; presented = showResult; },
    setExamStep(stepKey) { examStep = stepKey || null; },
    setSpeechLevelSource(read) { readSpeechLevel = read; },
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      if (!visible) { cancelAnimationFrame(raf); raf = 0; }
      else resume();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      faceCanvas.texture.dispose();
      geometries.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

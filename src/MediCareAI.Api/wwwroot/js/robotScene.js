// Original articulated, procedural 3D character. No remote resources.
import * as THREE from '../vendor/three.module.min.js';

export function mountRobotScene(container) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch {
    container.dataset.renderer = 'unavailable';
    return { setState() {}, setSpeechLevelSource() {}, setVisible() {}, dispose() {} };
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.6));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.25;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  container.appendChild(renderer.domElement);
  container.dataset.renderer = 'webgl';
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 40);
  camera.position.set(0, 2.15, 8.5);
  camera.lookAt(0, 1.72, 0);
  scene.add(new THREE.HemisphereLight(0xe8feff, 0x73969b, 2.4));
  for (const [color, power, position] of [[0xffffff, 3.4, [4, 7, 6]], [0x8ae4df, 2.6, [-4, 3, 1]], [0xb7d7ff, 3, [0, 5, -5]]]) {
    const light = new THREE.DirectionalLight(color, power);
    light.position.set(...position); scene.add(light);
  }
  const body = new THREE.Group(); scene.add(body);
  const ceramic = new THREE.MeshPhysicalMaterial({ color: 0xe9f4f4, roughness: .25, metalness: .24, clearcoat: .75, clearcoatRoughness: .18 });
  const chrome = new THREE.MeshStandardMaterial({ color: 0x6c9fa3, roughness: .29, metalness: .65 });
  const dark = new THREE.MeshPhysicalMaterial({ color: 0x0a2836, roughness: .14, metalness: .28, clearcoat: 1, clearcoatRoughness: .08 });
  const teal = new THREE.MeshStandardMaterial({ color: 0x008c89, roughness: .32, metalness: .36 });
  const glow = new THREE.MeshBasicMaterial({ color: 0xa4fff1 });
  const joints = new THREE.MeshStandardMaterial({ color: 0x284a55, roughness: .4, metalness: .45 });
  const geometries = new Set(), materials = new Set([ceramic, chrome, dark, teal, glow, joints]);
  function mesh(parent, geo, material, position, scale = [1, 1, 1]) {
    geometries.add(geo);
    const m = new THREE.Mesh(geo, material); m.position.set(...position); m.scale.set(...scale); parent.add(m); return m;
  }
  function ball(parent, p, scale, mat = ceramic) {
    return mesh(parent, new THREE.SphereGeometry(1, 36, 24), mat, p, scale);
  }
  function box(parent, p, scale, mat) {
    return mesh(parent, new THREE.BoxGeometry(1, 1, 1), mat, p, scale);
  }
  function capsule(parent, p, r, length, mat, scale = [1,1,1]) {
    return mesh(parent, new THREE.CapsuleGeometry(r, length, 8, 24), mat, p, scale);
  }
  // Sculpted torso, waist and heart emblem.
  ball(body, [0,1.29,0], [.70,.79,.43]);
  ball(body, [0,.76,.01], [.49,.35,.36], chrome);
  ball(body, [0,1.39,.374], [.36,.39,.075], dark);
  ball(body, [0,1.42,.44], [.255,.275,.035], teal);
  box(body, [0,1.42,.48], [.24,.071,.025], glow);
  box(body, [0,1.42,.48], [.071,.24,.025], glow);
  capsule(body, [0,2.01,0], .22,.17,chrome);
  const head = new THREE.Group(); head.position.set(0,2.08,0); body.add(head);
  ball(head, [0,.56,0], [.97,.69,.63]);
  ball(head, [0,.55,.40], [.85,.54,.29], chrome);
  ball(head, [0,.55,.45], [.79,.49,.29], dark);
  // Curved surface inset: real face geometry placed in front of visor.
  const eyes = [-1,1].map(s => ball(head,[s*.30,.64,.697],[.105,.15,.036],glow));
  const eyebrows = [-1,1].map(s=>ball(head,[s*.30,.86,.676],[.116,.025,.025],glow));
  const mouth = ball(head,[0,.34,.736],[.145,.035,.024],glow);
  const smilePath = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-.14,.365,.721), new THREE.Vector3(-.07,.315,.735),
    new THREE.Vector3(.07,.315,.735), new THREE.Vector3(.14,.365,.721)
  ]);
  const smile = mesh(head,new THREE.TubeGeometry(smilePath,24,.017,8,false),glow,[0,0,0]);
  mouth.visible = false;
  const ears = [-1,1].map(s=>{
    ball(head,[s*.94,.56,0],[.13,.28,.23],chrome);
    return ball(head,[s*1.00,.56,.025],[.074,.18,.19],teal);
  });
  const arms = [-1,1].map(s=>{
    const shoulder = new THREE.Group(); shoulder.position.set(s*.66,1.75,0);body.add(shoulder);
    ball(shoulder,[0,0,0],[.225,.225,.225],joints);
    capsule(shoulder,[0,-.35,0],.19,.43,ceramic,[1,1,1.09]);
    const elbow=new THREE.Group();elbow.position.set(0,-.69,0);shoulder.add(elbow);
    ball(elbow,[0,0,0],[.158,.158,.158],chrome);
    capsule(elbow,[0,-.27,0],.155,.30,ceramic,[1,1,1.14]);
    const palm=ball(elbow,[0,-.54,.018],[.166,.19,.095],ceramic);
    for(let i=0;i<3;i++)capsule(elbow,[(i-1)*.087,-.69,.028],.04,.09,ceramic);
    ball(elbow,[s*.155,-.54,.02],[.055,.097,.058],ceramic);
    return {shoulder,elbow,palm};
  });
  for(const s of [-1,1]) {
    capsule(body,[s*.31,.47,0],.19,.35,ceramic,[1,1,1.13]);
    ball(body,[s*.31,.12,.115],[.29,.145,.35],ceramic);
    ball(body,[s*.31,.04,.12],[.28,.06,.34],chrome);
  }
  const shadowMat = new THREE.MeshBasicMaterial({ color:0x24575c, transparent:true, opacity:.11, depthWrite:false });materials.add(shadowMat);
  for(let i=0;i<6;i++){
    const sh=mesh(scene,new THREE.CircleGeometry(1,56),shadowMat,[0,-.06+i*.0005,0],[1.05+i*.13,.51+i*.06,1]);sh.rotation.x=-Math.PI/2;
  }
  let readSpeechLevel=()=>0;
  let state='inactive', presented=false, visible=true, raf=0, disposed=false, last=0;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const pose = { inactive:[0,0,0], ready:[0,0,0], listening:[-.08,.10,0], processing:[.09,-.15,0], speaking:[0,.03,0], confirming:[.07,0,0], muted:[0,0,0] };
  function size(){
    if(disposed || !visible)return;
    const w=container.clientWidth,h=container.clientHeight;if(!w||!h)return;
    renderer.setSize(w,h,false);camera.aspect=w/h;
    camera.position.z=camera.aspect<.85?10:8.5;camera.updateProjectionMatrix();
    renderer.render(scene,camera);
  }
  const observer=new ResizeObserver(size);observer.observe(container);
  function frame(ms){
    if(disposed||!visible||document.hidden){raf=0;return}
    const t=ms/1000, motion=reduced.matches?0:1, d=last?Math.min(0.1,(ms-last)/1000):.016;last=ms;
    const k=1-Math.exp(-8*d);
    const p=pose[state]??pose.inactive;
    body.position.y=motion*.032*Math.sin(t*2);
    head.rotation.z=THREE.MathUtils.lerp(head.rotation.z,p[0]+motion*.025*Math.sin(t*1.4),k);
    head.rotation.y=THREE.MathUtils.lerp(head.rotation.y,p[1]+motion*.04*Math.sin(t*.9),k);
    const blink=motion&&Math.sin(t*.83)>.996?.08:1;
    eyes.forEach(e=>{e.scale.y=THREE.MathUtils.lerp(e.scale.y,(state==='muted'?.083:.15)*blink,k)});
    eyebrows.forEach((b,i)=>{b.rotation.z=state==='processing'?(i===0?-.18:.18):0});
    mouth.visible = ['speaking','processing','confirming'].includes(state);
    smile.visible = !mouth.visible;
    const level=state==='speaking'&&motion?THREE.MathUtils.clamp(readSpeechLevel(),0,1):0;
    mouth.scale.y=THREE.MathUtils.lerp(mouth.scale.y,state==='speaking'?.012+.11*level:state==='processing'?.018:.035,k);
    mouth.scale.x=THREE.MathUtils.lerp(mouth.scale.x,state==='speaking'?.145-.055*level:.145,k);
    for(let i=0;i<2;i++){
      const s=i===0?-1:1, a=arms[i], display=presented&&i===1;
      const target=s*(display?1.12:state==='speaking'?.28+motion*.12*Math.sin(t*3+i):.20);
      a.shoulder.rotation.z=THREE.MathUtils.lerp(a.shoulder.rotation.z,target,k);
      a.elbow.rotation.x=THREE.MathUtils.lerp(a.elbow.rotation.x,display?-.85:state==='speaking'?-.23+motion*.11*Math.sin(t*3):-.09,k);
    }
    renderer.render(scene,camera);raf=requestAnimationFrame(frame);
  }
  function resume(){if(visible&&!disposed&&!document.hidden&&!raf){last=0;size();raf=requestAnimationFrame(frame)}}
  function visibility(){if(document.hidden){cancelAnimationFrame(raf);raf=0}else resume()}
  document.addEventListener('visibilitychange',visibility);
  resume();
  return {
    setState(next,showResult=false){state=next;presented=showResult},
    setSpeechLevelSource(read){readSpeechLevel=read},
    setVisible(next){if(visible===next)return;visible=next;if(!visible){cancelAnimationFrame(raf);raf=0}else resume()},
    dispose(){disposed=true;cancelAnimationFrame(raf);observer.disconnect();document.removeEventListener('visibilitychange',visibility);geometries.forEach(g=>g.dispose());materials.forEach(m=>m.dispose());renderer.dispose();renderer.domElement.remove()}
  };
}

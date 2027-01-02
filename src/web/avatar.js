import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { applyMouth } from './visemes.ts';
import { createMotionLayer } from './pose.js';

export async function mount(stage, signal, mouth) {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.6));
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
  camera.position.set(0, 0.68, 3);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.68, 0.07);
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.minPolarAngle = 1.28;
  controls.maxPolarAngle = 1.78;
  controls.minZoom = 0.8;
  controls.maxZoom = 2.4;
  controls.update();
  stage.replaceChildren(renderer.domElement);
  let observer;
  const dispose = () => {
    renderer.setAnimationLoop(null);
    observer?.disconnect();
    controls.dispose();
    scene.traverse(mesh => {
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      mesh.material.map?.source?.data?.close?.();
      mesh.material.map?.dispose();
      mesh.material.dispose();
      mesh.skeleton?.dispose();
    });
    renderer.dispose();
    renderer.domElement.remove();
  };
  signal.addEventListener('abort', dispose, { once: true });
  const result = await fetch('/wakaba.glb', { signal });
  if (!result.ok) throw new Error('Model unavailable');
  const gltf = await new GLTFLoader().parseAsync(await result.arrayBuffer(), '');
  scene.add(gltf.scene);
  if (signal.aborted) return dispose();

  const faces = [];
  gltf.scene.traverse(obj => {
    if (obj.isMesh) obj.frustumCulled = false;
    if (obj.morphTargetDictionary?.A !== undefined) faces.push(obj);
  });
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const idle = THREE.AnimationClip.findByName(gltf.animations, 'Idle');
  if (idle) mixer.clipAction(idle).play();
  const jump = THREE.AnimationClip.findByName(gltf.animations, 'Jump');
  const walk = THREE.AnimationClip.findByName(gltf.animations, 'Walk');
  const motion = createMotionLayer(gltf.scene, faces, jump, walk);

  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    const height = h < 460 ? 0.59 : 0.75;
    const y = 1.055 - height / 2;
    camera.position.y += y - controls.target.y;
    controls.target.y = y;
    renderer.setSize(w, h, false);
    camera.top = height / 2;
    camera.bottom = -camera.top;
    camera.right = height * w / h / 2;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
  }
  resize();
  observer = new ResizeObserver(resize);
  observer.observe(stage);
  let last = 0;
  renderer.setAnimationLoop(now => {
    if (!stage.clientWidth || now - last < 1000 / 32) return;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    motion.restore();
    mixer.update(dt);
    applyMouth(faces, mouth(dt));
    motion.apply(now);
    controls.update();
    renderer.render(scene, camera);
  });
  return motion.play;
}

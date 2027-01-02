import { Euler, Quaternion } from 'three';

// Track samples are equally spaced *inside* the duration. The implicit end
// points are the current Idle pose, even when tracks have different lengths.
export function sample(values, progress) {
  if (progress <= 0 || progress >= 1) return 0;
  const t = progress * (values.length + 1);
  const i = Math.floor(t);
  const u = t - i;
  const from = values[i - 1] ?? 0, to = values[i] ?? 0;
  return (from + (to - from) * u * u * (3 - 2 * u)) / 100;
}

const rad = Math.PI / 180;
function rotation(x, y, z) {
  return new Quaternion().setFromEuler(new Euler(x * rad, y * rad, z * rad, 'ZXY'));
}

export function createMotionLayer(root, faces) {
  let current, start;
  const bones = new Map();
  root.traverse(node => bones.set(node.name, node));
  const rotations = new Map(), weights = [];

  function edit(name) {
    const q = bones.get(name)?.quaternion;
    if (q && !rotations.has(q)) rotations.set(q, q.clone());
    return q;
  }
  function rotate(name, x, y, z) {
    if (x || y || z) edit(name)?.multiply(rotation(x, y, z));
  }

  function arm(side, sign, raise, swing, spread, fist) {
    const lift = 1 - (1 - Math.max(0, raise)) ** 2;
    const width = Math.abs(spread);
    if (!lift && !width && !fist) return;
    // Upper arms aim in chest space. Remove the animated shoulder rotation
    // so that the elbow bends forward and both palms can face the viewer.
    const shoulder = bones.get(side + 'Shoulder');
    function aim(upper, lower, hand, amount) {
      if (!shoulder) return;
      edit(side + 'UpperArm')?.slerp(shoulder.quaternion.clone().invert().multiply(upper), amount);
      edit(side + 'LowerArm')?.slerp(lower, amount);
      edit(side + 'Hand')?.slerp(hand, amount);
    }
    if (lift) aim(rotation(30, -sign * 88, -sign * 76),
      rotation(66 - 18 * swing, -sign * 26, 0), rotation(0, -sign * 30, sign * 16 * swing), lift);
    if (spread > 0) aim(rotation(18, -sign * 40, -sign * (98 - 38 * lift)),
      rotation(15, -sign * 10, 0), rotation(0, -sign * 38, 0), width);
    if (spread < 0) aim(rotation(36, -sign * 2, -sign * 170),
      rotation(115, sign * 20, 0), rotation(0, -sign * 13, 0), width);

    const open = Math.max(lift, width);
    for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
      for (const [joint, curl] of [['Proximal', 68], ['Intermediate', 85], ['Distal', 55]]) {
        const q = edit(side + finger + joint);
        q?.slerp(rotation(-3, 0, 0), open);
        if (fist > 0) q?.slerp(rotation(-curl, 0, 0), fist);
      }
    }
    if (fist > 0) {
      edit(side + 'ThumbProximal')?.slerp(rotation(-48, sign * 28, -sign * 18), fist);
      rotate(side + 'ThumbIntermediate', -30 * fist, 0, 0);
    }
  }

  function expression(pose) {
    // Happy already closes the eyes. Summing a full Idle blink or a wink
    // on top pushes the eyelids through the face on Wakaba's GLB.
    const moods = ['Happy', 'Sad', 'Angry', 'Surprised'];
    const total = moods.reduce((sum, name) => sum + Math.max(0, pose[name] || 0), 0);
    const remaining = Math.max(0, 1 - total);
    const wink = Math.max(0, pose.Wink_L || 0, pose.Wink_R || 0);
    if (!total && !wink && !pose.Blink) return;
    for (const { morphTargetDictionary: slots, morphTargetInfluences: values } of faces) {
      function set(name, value) {
        const slot = slots[name];
        if (slot === undefined || value === values[slot]) return;
        weights.push([values, slot, values[slot]]);
        values[slot] = value;
      }
      for (const name of moods) {
        if (pose[name] > 0) set(name, pose[name] / Math.max(1, total));
      }
      for (const name of ['Wink_L', 'Wink_R']) {
        if (pose[name] > 0) set(name, pose[name] * remaining);
      }
      const blink = Math.max(values[slots.Blink] ?? 0, pose.Blink || 0);
      set('Blink', blink * remaining * (1 - wink));
    }
  }

  return {
    play(motion, now = performance.now()) {
      current = motion;
      start = now;
    },
    // Three's mixer can skip unchanged tracks. Restore the exact base pose
    // before advancing Idle so additive rotations never accumulate.
    restore() {
      for (const [q, base] of rotations) q.copy(base);
      rotations.clear();
      for (const [values, slot, base] of weights) values[slot] = base;
      weights.length = 0;
    },
    apply(now) {
      if (!current) return;
      const progress = (now - start) / current.durationMs;
      if (progress >= 1) { current = undefined; return; }
      const pose = Object.create(null);
      for (const { part, values } of current.tracks) pose[part] = sample(values, progress);
      const { nod = 0, turn = 0, tilt = 0, bow = 0, lean = 0, twist = 0, ears = 0, tail = 0 } = pose;
      const pitch = bow > 0 ? bow * 26 : bow * 9;
      rotate('Spine', pitch * .6, twist * 12, -lean * 8);
      rotate('Chest', pitch * .4, twist * 10, -lean * 5);
      rotate('Neck', nod * 8, turn * 12, -tilt * 7);
      rotate('Head', nod * 14, turn * 22, -tilt * 14);
      rotate('Ear_L_01', 0, 0, ears * 19);
      rotate('Ear_R_01', 0, 0, -ears * 19);
      rotate('Tail_01', 0, 0, -tail * 32);
      arm('Left', 1, pose.raiseL || 0, pose.swingL || 0, pose.spreadL || 0, pose.fistL || 0);
      arm('Right', -1, pose.raiseR || 0, pose.swingR || 0, pose.spreadR || 0, pose.fistR || 0);
      expression({
        Happy: pose.happy, Sad: pose.sad, Angry: pose.angry, Surprised: pose.surprised,
        Wink_L: pose.winkL, Wink_R: pose.winkR, Blink: pose.closeEyes,
      });
    },
  };
}

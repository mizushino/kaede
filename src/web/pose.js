import { Euler, Quaternion, Vector3 } from 'three';
import { choreography, ease } from './timing.js';

const rad = Math.PI / 180;
function rotation(x, y, z) {
  return new Quaternion().setFromEuler(new Euler(x * rad, y * rad, z * rad, 'ZXY'));
}

export function createMotionLayer(root, faces, jumpClip, walkClip) {
  const timeline = choreography();
  const bones = new Map();
  root.traverse(node => bones.set(node.name, node));
  const transforms = new Map(), weights = [];

  function save(value) {
    if (value && !transforms.has(value)) transforms.set(value, value.clone());
    return value;
  }
  function edit(name) { return save(bones.get(name)?.quaternion); }
  function rotate(name, x, y, z) {
    if (x || y || z) edit(name)?.multiply(rotation(x, y, z));
  }

  // Sample authored body tracks over Idle; the face stays independent.
  function bind(clip) {
    const bindings = [];
    for (const track of clip?.tracks ?? []) {
      const [name, key] = track.name.split('.');
      if (!['position', 'quaternion', 'scale'].includes(key)) continue;
      const target = bones.get(name)?.[key];
      if (target) bindings.push({ target, sample: track.createInterpolant(), value: target.clone() });
    }
    if (!bindings.length) return;
    return (phase, weight) => {
      for (const { target, sample, value } of bindings) {
        value.fromArray(sample.evaluate(phase * clip.duration));
        if (target.isQuaternion) save(target).slerp(value, weight);
        else save(target).lerp(value, weight);
      }
    };
  }
  const jump = bind(jumpClip), walk = bind(walkClip);
  function leap(phase) {
    if (jump) jump(phase, ease(phase / .12) * ease((1 - phase) / .16));
    else {
      const t = (phase - .3) / .3;
      save(root.position).y += Math.max(0, .18 * 4 * t * (1 - t));
    }
  }

  function stride(phase, dx, dz) {
    const weight = ease(phase / .24) * ease((1 - phase) / .24);
    const cycles = Math.max(1, Math.round(Math.hypot(dx, dz) / .41));
    const t = phase * cycles % 1;
    walk?.(dz < 0 ? 1 - t : t, weight * Math.min(1, Math.hypot(dx, dz) / .32));
    // Angle the body into a side step without turning away to back up.
    const yaw = Math.atan2(dx, Math.abs(dz)) * weight;
    save(root.quaternion).multiply(rotation(0, yaw / rad * .75, 0));
    rotate('Head', 0, -yaw / rad * .3, 0);
  }

  function place({ x, z }) {
    if (!x && !z) return;
    // Orthographic projection has no depth falloff. Apply it to the model
    // around the horizon while keeping the camera and orbit target unchanged.
    const size = 1 / (1 - .45 * z);
    save(root.scale).multiplyScalar(size);
    const p = save(root.position);
    p.x = (p.x + x) * size;
    p.y = p.y * size + .66 * (1 - size);
    p.z = p.z * size + z;
  }

  function liftLeg(side, amount) {
    if (!amount) return;
    const up = Math.max(0, amount), back = Math.max(0, -amount);
    rotate(side + 'UpperLeg', -34 * up + 7 * back, 0, 0);
    rotate(side + 'LowerLeg', 55 * up + 50 * back, 0, 0);
    rotate(side + 'Foot', -5 * up - 12 * back, 0, 0);
    rotate('Skirt_Front_' + side[0] + '_01', 24 * up, 0, 0);
  }

  const pivot = new Vector3();
  function lowerBody(move, phase, pose) {
    const jumping = move?.startsWith('jump');
    const spin = move?.endsWith('L') ? 1 : move?.endsWith('R') ? -1 : 0;
    if (jumping) leap(phase);
    // Transfer weight onto the supporting foot as the other knee lifts.
    const step = spin && !jumping ? Math.sin(Math.PI * phase) ** 2 : 0;
    const left = (pose.legL || 0) * (1 - step) + (spin > 0 ? .8 * step : 0);
    const right = (pose.legR || 0) * (1 - step) + (spin < 0 ? .8 * step : 0);
    liftLeg('Left', left);
    liftLeg('Right', right);
    const shift = Math.abs(right) - Math.abs(left);
    const hips = bones.get('Hips');
    if (shift && hips) {
      save(hips.position).x += .038 * shift;
      for (const side of ['Left', 'Right']) rotate(side + 'UpperLeg', 0, 0, 5 * shift);
    }
    if (!spin) return;
    // Rotate around the planted boot, or the body's centre while airborne.
    // Interpolate the angle itself: slerp would take the zero-degree shortcut.
    const foot = bones.get(spin > 0 ? 'RightFoot' : 'LeftFoot');
    if (jumping || !foot) pivot.set(0, 0, .074);
    else root.worldToLocal(foot.getWorldPosition(pivot));
    const turn = jumping ? ease((phase - .28) / .31) : ease((phase - .08) / .84);
    const yaw = rotation(0, spin * 360 * turn, 0);
    save(root.position).add(pivot).sub(pivot.applyQuaternion(yaw));
    save(root.quaternion).multiply(yaw);
    const follow = spin * Math.sin(turn * 2 * Math.PI);
    rotate('Chest', 0, 10 * follow, 0);
    rotate('Tail_01', 0, 0, 24 * follow);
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
    play: timeline.play,
    // Three's mixer can skip unchanged tracks. Restore the exact base pose
    // before advancing Idle so additive rotations never accumulate.
    restore() {
      for (const [value, base] of transforms) value.copy(base);
      transforms.clear();
      for (const [values, slot, base] of weights) values[slot] = base;
      weights.length = 0;
    },
    apply(now) {
      const { pose, position, move, phase, dx, dz } = timeline.frame(now);
      if (dx || dz) stride(phase, dx, dz);
      lowerBody(move, phase, pose);
      place(position);
      if (!Object.keys(pose).length) return;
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

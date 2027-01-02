import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bone, Group, Quaternion } from 'three';
import { parsePerformance, type Motion } from '../src/web/motion.js';
import { createMotionLayer, sample } from '../src/web/pose.js';

const motion: Motion = {
  durationMs: 2000,
  tracks: [
    { part: 'raiseR', values: [95, 95, 95] },
    { part: 'swingR', values: [60, -60, 60] },
    { part: 'tilt', values: [0, 0, 40] },
    { part: 'happy', values: [75] },
  ],
};

test('Web motion parsing bounds the pose and never reads control data aloud', () => {
  const speech = '[cheerful] やっほー！';
  const parse = (data: unknown) => parsePerformance(JSON.stringify({ reply: speech, motion: data }));
  assert.deepEqual(parse(motion), { speech, motion });
  for (const invalid of [
    null, { ...motion, durationMs: 6001 }, { ...motion, durationMs: 0 }, { ...motion, tracks: [] },
    { ...motion, tracks: [...motion.tracks, ...motion.tracks] },
    ...[
      { part: 'Head.quaternion', values: [1] }, { part: '__proto__', values: [1] },
      { part: 'tilt', values: [-101] }, { part: 'tilt', values: [101] },
      { part: 'bow', values: ['1'] }, { part: 'bow', values: Array(17).fill(5) },
      { part: 'turn', values: [25], script: 'unexpected' },
    ].map(track => ({ ...motion, tracks: [track] })),
  ]) assert.deepEqual(parse(invalid), { speech });
  assert.equal(parse({ durationMs: 600, tracks: [{ part: 'nod', values: Array(9).fill(30) }] }).motion?.durationMs, 1000);
});

test('Web gestures use independent keyframes with eased transitions to and from Idle', () => {
  const values = [60, -60, 60];
  assert.equal(sample(values, 0), 0);
  assert.equal(sample(values, .25), .6);
  assert.equal(sample(values, .5), -.6);
  assert.equal(sample(values, .75), .6);
  assert.equal(sample(values, 1), 0);
  assert.ok(sample(values, .0625) > 0 && sample(values, .0625) < .15);
  assert.equal(sample([70], .5), .7);
  assert.equal(sample([0, 0, 40], .5), 0);
});

test('Web gestures animate the requested side, preserve lip sync and leave no pose on stop or completion', () => {
  const root = new Group();
  function bone(name: string, parent: Group | Bone = root) {
    const joint = new Bone();
    joint.name = name;
    parent.add(joint);
    return joint;
  }
  const head = bone('Head');
  head.rotation.y = .11;
  const idleHead = head.quaternion.clone();
  const right = bone('RightUpperArm', bone('RightShoulder'));
  const forearm = bone('RightLowerArm', right);
  const left = bone('LeftUpperArm', bone('LeftShoulder'));
  const face = { morphTargetDictionary: { A: 0, Happy: 1, Blink: 2 }, morphTargetInfluences: [.72, .1, .4] };
  const layer = createMotionLayer(root, [face]);
  const frame = (ms: number) => { layer.restore(); layer.apply(ms); };
  layer.play(motion, 200);
  frame(700);
  const first = forearm.quaternion.clone();
  assert.ok(right.quaternion.angleTo(new Quaternion()) > .1);
  assert.ok(left.quaternion.equals(new Quaternion()));
  assert.ok(head.quaternion.equals(idleHead));
  frame(1200);
  assert.ok(forearm.quaternion.angleTo(first) > .1);
  assert.deepEqual(face.morphTargetInfluences, [.72, .75, .1]);
  frame(1700);
  const tilted = head.quaternion.clone();
  assert.ok(tilted.angleTo(idleHead) > 5 * Math.PI / 180);
  frame(1700);
  assert.ok(head.quaternion.equals(tilted));
  frame(2200);
  assert.ok(head.quaternion.equals(idleHead));
  assert.ok(right.quaternion.equals(new Quaternion()));
  assert.deepEqual(face.morphTargetInfluences, [.72, .1, .4]);

  layer.play(motion, 3000);
  frame(4000);
  layer.play(undefined);
  frame(4016);
  assert.ok(forearm.quaternion.equals(new Quaternion()));
  assert.deepEqual(face.morphTargetInfluences, [.72, .1, .4]);
});

test('Web facial poses share the eyelid range with Idle blinks and preserve the speech vowels', () => {
  const face = {
    morphTargetDictionary: { Blink: 0, Happy: 1, Wink_L: 2, I: 3 },
    morphTargetInfluences: [1, 0, 0, .65],
  };
  const layer = createMotionLayer(new Group(), [face]);
  layer.play({ durationMs: 1000, tracks: [
    { part: 'happy', values: [60] }, { part: 'winkL', values: [50] },
  ] }, 0);
  layer.apply(500);
  assert.deepEqual(face.morphTargetInfluences, [.2, .6, .2, .65]);
  layer.restore();
  assert.deepEqual(face.morphTargetInfluences, [1, 0, 0, .65]);
});

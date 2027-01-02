import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, Bone, Group, Quaternion, VectorKeyframeTrack } from 'three';
import { parsePerformance, type Motion } from '../src/web/motion.js';
import { createMotionLayer } from '../src/web/pose.js';
import { choreography, sample } from '../src/web/timing.js';

const motion: Motion = {
  durationMs: 1500, moves: [], release: 'timed', holdMs: 0, returnMs: 500,
  tracks: [
    { part: 'raiseR', values: [95, 95, 95] },
    { part: 'swingR', values: [60, -60, 60] },
    { part: 'tilt', values: [0, 0, 40] },
    { part: 'happy', values: [75, 75, 75] },
  ],
};

test('Web motion parsing bounds the pose and never reads control data aloud', () => {
  const speech = '[cheerful] やっほー！';
  const parse = (data: unknown) => parsePerformance(JSON.stringify({ reply: speech, motion: data }));
  assert.deepEqual(parse(motion), { speech, motion });
  for (const invalid of [
    null, { ...motion, durationMs: 12001 }, { ...motion, durationMs: 0 }, { ...motion, moves: ['script'] },
    { ...motion, holdMs: -1 }, { ...motion, release: 'auto' }, { ...motion, returnMs: 0 },
    { ...motion, tracks: [...motion.tracks, ...motion.tracks] },
    ...[
      { part: 'Head.quaternion', values: [1] }, { part: '__proto__', values: [1] },
      { part: 'tilt', values: [-101] }, { part: 'tilt', values: [101] },
      { part: 'bow', values: ['1'] }, { part: 'bow', values: Array(17).fill(5) },
      { part: 'turn', values: [25], script: 'unexpected' },
    ].map(track => ({ ...motion, tracks: [track] })),
  ]) assert.deepEqual(parse(invalid), { speech });
  assert.equal(parse({ ...motion, durationMs: 600, tracks: [{ part: 'nod', values: Array(9).fill(30) }] }).motion?.durationMs, 900);
});

test('Web gestures use independent keyframes and keep their final values until release', () => {
  const values = [60, -60, 60];
  assert.equal(sample(values, 0), 0);
  assert.equal(sample(values, 1 / 3), .6);
  assert.equal(sample(values, 2 / 3), -.6);
  assert.equal(sample(values, 1), .6);
  assert.ok(sample(values, .0625) > 0 && sample(values, .0625) < .15);
  assert.equal(sample([70], .5), .35);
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
  layer.play({ ...motion, durationMs: 500, tracks: [
    { part: 'happy', values: [60] }, { part: 'winkL', values: [50] },
  ] }, 0);
  layer.apply(500);
  assert.deepEqual(face.morphTargetInfluences, [.2, .6, .2, .65]);
  layer.restore();
  assert.deepEqual(face.morphTargetInfluences, [1, 0, 0, .65]);
});

test('A held pose survives later turns until the model decides to return; release uses its chosen duration', () => {
  const player = choreography();
  const hold = { ...motion, release: 'hold', tracks: [{ part: 'raiseR', values: [80] }] };
  player.play(hold, 0);
  assert.equal(player.frame(60000).pose.raiseR, .8);
  player.play({ ...hold, tracks: [] }, 61000);
  assert.equal(player.frame(90000).pose.raiseR, .8);
  player.play({ ...motion, tracks: [], returnMs: 1800 }, 90000);
  assert.equal(player.frame(90000).pose.raiseR, .8);
  assert.equal(player.frame(90900).pose.raiseR, .4);
  assert.deepEqual(player.frame(91800).pose, {});
});

test('An afterSpeech release waits for both playback and the last key, then holds and fades', () => {
  const player = choreography();
  const voice = new AbortController();
  const data = { ...motion, release: 'afterSpeech', holdMs: 1200, returnMs: 1000 };
  player.play(data, 0, voice.signal);
  assert.equal(player.frame(5000).pose.tilt, .4);
  voice.abort();
  assert.equal(player.frame(5100).pose.tilt, .4);
  assert.equal(player.frame(6300).pose.tilt, .4);
  assert.equal(player.frame(6800).pose.tilt, .2);
  assert.deepEqual(player.frame(7300).pose, {});
  player.play(data, 0); // Text-only response
  assert.equal(player.frame(2700).pose.tilt, .4);
  assert.deepEqual(player.frame(3700).pose, {});
});

test('New turns blend from the displayed pose, including while returning', () => {
  const player = choreography();
  player.play(motion, 0);
  const before = player.frame(1750).pose;
  player.play({ ...motion, tracks: [{ part: 'tilt', values: [-40] }] }, 1750);
  assert.deepEqual(player.frame(1750).pose, before);
  assert.equal(player.frame(3250).pose.tilt, -.4);
  player.play(undefined);
  assert.deepEqual(player.frame(3300).pose, {});
});

test('A jump samples the authored GLB track and lands before the next gesture begins', () => {
  const root = new Group();
  const hips = new Bone();
  hips.name = 'Hips';
  hips.position.y = .5;
  root.add(hips);
  const jump = new AnimationClip('Jump', 1.6, [
    new VectorKeyframeTrack('Hips.position', [0, .7, 1.6], [0, .5, 0, 0, .7, 0, 0, .5, 0]),
  ]);
  const layer = createMotionLayer(root, [], jump);
  const { motion: data } = parsePerformance(JSON.stringify({
    reply: 'いくよ', motion: { ...motion, moves: ['jumpSpinL'], durationMs: 400, tracks: [], release: 'hold' },
  }));
  assert.equal(data?.durationMs, 1600);
  layer.play(data, 0);
  layer.apply(700);
  assert.ok(hips.position.y > .69);
  assert.ok(root.quaternion.angleTo(new Quaternion()) > 3);
  layer.play(motion, 700);
  layer.restore();
  layer.apply(800);
  assert.ok(hips.position.y > .65);
  layer.restore();
  layer.apply(1600);
  assert.equal(hips.position.y, .5);
  assert.ok(root.quaternion.equals(new Quaternion()));
  assert.ok(root.position.length() === 0);
});

test('A ground spin lifts the free leg, turns through the back, then finishes facing forward', () => {
  for (const direction of ['L', 'R']) {
    const root = new Group();
    const knee = new Bone();
    knee.name = direction === 'L' ? 'LeftLowerLeg' : 'RightLowerLeg';
    root.add(knee);
    const layer = createMotionLayer(root, []);
    layer.play({ ...motion, release: 'hold', tracks: [], moves: ['spin' + direction] }, 0);
    layer.apply(450);
    assert.equal(Math.sign(root.quaternion.y), direction === 'L' ? 1 : -1);
    layer.restore();
    layer.apply(750);
    assert.ok(root.quaternion.angleTo(new Quaternion()) > 3);
    assert.ok(knee.quaternion.angleTo(new Quaternion()) > .5);
    layer.restore();
    layer.apply(1500);
    assert.ok(root.quaternion.equals(new Quaternion()));
    assert.ok(knee.quaternion.equals(new Quaternion()));
    assert.equal(root.position.length(), 0);
  }
});

test('Steps are relative to the current place and independent of pose release, jumps and turns', () => {
  const player = choreography();
  const step = { ...motion, tracks: [], durationMs: 1000, moves: ['back'] };
  player.play(step, 0);
  const halfway = player.frame(500).position.z;
  const behind = player.frame(4000).position;
  assert.ok(behind.z < halfway && halfway < 0);
  player.play({ ...step, durationMs: 2000, moves: ['back', 'left'] }, 4000);
  const side = player.frame(7000).position;
  assert.equal(side.z, behind.z * 2);
  assert.ok(side.x > 0);
  player.play({ ...motion, durationMs: 1800, moves: ['jumpSpinR'] }, 7000);
  assert.deepEqual(player.frame(7700).position, side);
  assert.deepEqual(player.frame(12000).position, side);
  player.play({ ...step, moves: ['home'] }, 12000);
  assert.deepEqual(player.frame(15000).position, { x: 0, z: 0 });
});

test('The model steps back in a fixed view; displacement does not accumulate per frame', () => {
  const root = new Group();
  const knee = new Bone();
  knee.name = 'LeftLowerLeg';
  root.add(knee);
  const walk = new AnimationClip('Walk', 1, [
    new VectorKeyframeTrack('LeftLowerLeg.position', [0, .5, 1], [0, 0, 0, 0, .08, 0, 0, 0, 0]),
  ]);
  const layer = createMotionLayer(root, [], undefined, walk);
  const frame = (ms: number) => { layer.restore(); layer.apply(ms); };
  layer.play({ ...motion, durationMs: 1000, moves: ['back'], tracks: [] }, 0);
  frame(500);
  assert.ok(knee.position.y > 0);
  frame(2000);
  const settled = root.position.clone();
  assert.ok(settled.z < 0 && root.scale.x < 1);
  frame(8000);
  assert.ok(root.position.equals(settled));
  assert.equal(knee.position.y, 0);
  layer.play({ ...motion, moves: ['forward'], tracks: [] }, 8000);
  frame(11000);
  assert.equal(root.position.length(), 0);
  assert.equal(root.scale.x, 1);
  layer.play({ ...motion, moves: ['right'] }, 11000);
  frame(13000);
  assert.ok(root.position.x < 0);
  layer.play(undefined);
  frame(13001);
  assert.equal(root.position.length(), 0);
});

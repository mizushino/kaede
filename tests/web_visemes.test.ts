import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyMouth, VowelMeter, vowels } from '../src/web/visemes.js';

// Relative band energies (dB) from an independent Irodori voice2 utterance
// 「お、え、う、い、あ」. Populate the spectrum at equal loudness to make
// sure the pose follows articulation, not just gain or playback order.
const samples = {
  A: [-12, -44, -16, -47, -17, -1, -16, -9, -21, -40, -40, -43, -45, -39, -37],
  I: [0, -15, -25, -33, -37, -50, -39, -43, -46, -49, -46, -42, -34, -20, -27],
  U: [-2, -4, -41, -27, -36, -31, -30, -24, -35, -42, -49, -45, -44, -33, -48],
  E: [-11, -41, 0, -44, -31, -37, -47, -42, -38, -44, -39, -28, -37, -42, -35],
  O: [-10, -41, -1, -37, -14, -23, -38, -40, -49, -49, -49, -50, -50, -49, -48],
};

function spectrum(vowel: keyof typeof samples, rate = 48000, size = 2048, gain = -22) {
  const bins = new Float32Array(size / 2).fill(-Infinity);
  const centers = [225, 425, 575, 725, 900, 1100, 1325, 1575, 1825, 2075, 2350, 2650, 2950, 3300, 3750];
  const offset = gain - 10 * Math.log10(samples[vowel].reduce((sum, db) => sum + 10 ** (db / 10), 0));
  centers.forEach((hz, i) => { bins[Math.round(hz * size / rate)] = samples[vowel][i] + offset; });
  return bins;
}

for (const [rate, size] of [[44100, 2048], [48000, 2048], [96000, 4096]]) {
  test('Web drives all five vowels from the audio spectrum at ' + rate + ' Hz', () => {
    const meter = new VowelMeter(rate, size);
    for (const vowel of [...vowels, ...vowels.toReversed()]) {
      const db = spectrum(vowel, rate, size);
      for (let i = 0; i < 6; i++) meter.update(db, 1 / 30);
      const pose = meter.pose;
      assert.equal(vowels[pose.indexOf(Math.max(...pose))], vowel);
      assert.ok(pose[vowels.indexOf(vowel)] > 0.6);
      assert.ok(pose.every(v => v >= 0) && pose.reduce((sum, v) => sum + v, 0) <= 1.00001);
    }
  });
}

test('Web blends mouth shapes across short transients and closes on silence', () => {
  const meter = new VowelMeter(48000, 2048);
  const silent = new Float32Array(1024).fill(-Infinity);
  for (let i = 0; i < 10; i++) meter.update(spectrum('A'), 1 / 30);
  const mix = meter.update(spectrum('I'), 1 / 30);
  assert.ok(mix[0] > mix[1] && mix[1] > 0);
  for (let i = 0; i < 6; i++) meter.update(silent, 1 / 30);
  assert.ok(meter.pose.every(v => v === 0));
  assert.ok(meter.update(spectrum('A', 48000, 2048, -60), 1 / 30).every(v => v === 0));
});

test('Web updates each face by morph name without touching eyelids or keeping stale mouth weights', () => {
  const full = { morphTargetDictionary: { Blink: 0, O: 1, I: 2, A: 3, U: 4, E: 5 }, morphTargetInfluences: [0.5, 0, 0, 0, 0, 0] };
  const partial = { morphTargetDictionary: { I: 0, O: 1 }, morphTargetInfluences: [0, 0] };
  applyMouth([full, partial], new Float32Array([0, 0.25, 0, 0, 0.75]));
  assert.deepEqual(full.morphTargetInfluences, [0.5, 0.75, 0.25, 0, 0, 0]);
  assert.deepEqual(partial.morphTargetInfluences, [0.25, 0.75]);
  applyMouth([full, partial], new Float32Array(5));
  assert.deepEqual(full.morphTargetInfluences, [0.5, 0, 0, 0, 0, 0]);
  assert.deepEqual(partial.morphTargetInfluences, [0, 0]);
});

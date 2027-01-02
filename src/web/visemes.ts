// The order here is also the row order of the acoustic classifier. Resolve
// morph names separately on each mesh, since GLB target indices can differ.
export const vowels = ['A', 'I', 'U', 'E', 'O'] as const;

// Linear discriminants for Wakaba's Irodori voice2. Each row contains
// log-band-power coefficients and a bias. See scripts/wakaba-vowels.py.
const edges = [100, 350, 500, 650, 800, 1000, 1200, 1450, 1700, 1950, 2200, 2500, 2800, 3100, 3500, 4000];
const weights = [
  [-0.203, -0.313, -0.224, 0.119, -0.013, -0.095, 0.002, 0.204, -0.11, -0.4, -0.293, -0.285, 0.132, 0.135, -0.372, -28.474],
  [-0.112, -0.105, -0.136, 0.002, -0.296, -0.663, -0.473, -0.128, -0.398, -0.374, -0.421, -0.321, 0.483, 0.36, -0.171, -60.303],
  [-0.084, -0.191, -0.055, 0.082, -0.215, -0.535, -0.384, -0.238, -0.247, 0.049, -0.324, -0.153, 0.249, 0.081, -0.609, -45.91],
  [-0.24, -0.245, 0.061, 0.228, -0.305, -0.446, -0.3, -0.259, -0.378, -0.335, -0.215, 0.444, 0.194, -0.05, -0.301, -31.731],
  [-0.176, -0.22, 0.03, 0.342, -0.05, -0.137, -0.309, -0.113, -0.211, -0.417, -0.237, -0.33, 0.114, -0.026, -0.3, -37.413],
];

export class VowelMeter {
  private readonly bins: number[];
  private readonly bands = new Float32Array(edges.length - 1);
  private readonly scores = new Float32Array(vowels.length);
  readonly pose = new Float32Array(vowels.length);

  constructor(sampleRate: number, fftSize: number) {
    this.bins = edges.map(hz => Math.ceil(hz * fftSize / sampleRate));
  }

  // The analyser taps only the audio being played, never mic or queued PCM.
  // Relative spectral power selects the shape, while volume sets its size.
  update(db: Float32Array, dt: number) {
    const { bands, bins, scores, pose } = this;
    let power = 0;
    for (let i = 0; i < bands.length; i++) {
      let energy = 0;
      for (let j = bins[i]; j < bins[i + 1]; j++) energy += 10 ** (db[j] / 10);
      power += energy;
      bands[i] = energy;
    }
    // Positive-frequency energy of the analyser's Blackman window.
    const rms = Math.sqrt(power / 0.1523);
    const opening = Math.min(1, Math.sqrt(Math.max(0, (rms - 0.012) * 7.5)));
    if (opening > 0) {
      for (let i = 0; i < bands.length; i++) bands[i] = 10 * Math.log10(bands[i] / power + 1e-5);
      let best = -Infinity;
      for (let i = 0; i < vowels.length; i++) {
        const row = weights[i];
        let score = row[bands.length];
        for (let j = 0; j < bands.length; j++) score += row[j] * bands[j];
        scores[i] = score;
        best = Math.max(best, score);
      }
      let sum = 0;
      for (let i = 0; i < scores.length; i++) sum += scores[i] = Math.exp(scores[i] - best);
      for (let i = 0; i < scores.length; i++) scores[i] *= opening / sum;
    } else scores.fill(0);

    // Blend across phoneme boundaries but close quickly in pauses.
    const mix = 1 - Math.exp(-dt * (opening ? 15 : 45));
    for (let i = 0; i < pose.length; i++) {
      pose[i] += mix * (scores[i] - pose[i]);
      if (pose[i] < 0.001) pose[i] = 0;
    }
    return pose;
  }
}

interface Face {
  morphTargetDictionary: Record<string, number>;
  morphTargetInfluences: number[];
}

export function applyMouth(faces: Face[], pose: Float32Array) {
  for (const { morphTargetDictionary: slots, morphTargetInfluences: values } of faces) {
    for (let i = 0; i < vowels.length; i++) {
      const slot = slots[vowels[i]];
      if (slot !== undefined) values[slot] = pose[i];
    }
    if (slots.Smile !== undefined) values[slots.Smile] = 0.12;
  }
}

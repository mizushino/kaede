"""Recalculate src/web/visemes.ts weights with NumPy, no microphone input.

Run .voice/venv/bin/python scripts/wakaba-vowels.py DIR with 48 kHz mono
PCM16LE A.pcm through O.pcm from the configured Irodori speaker. For voice2,
synthesize each of these samples with [calm] and seed 42, in AIUEO order.

あー、かあ、さあ、ただ、なあ、はあ、まあ、やあ、ららら、わあ。
いー、きい、しぃ、ちい、にい、ひい、みい、りり、いい。
うー、くう、すう、つう、ぬう、ふう、むう、ゆう、るる、うう。
えー、けえ、せえ、てえ、ねえ、へえ、めえ、れれ、ええ。
おー、こう、そう、とう、のう、ほお、もう、よう、ろろ、おお。
"""
import json
from pathlib import Path
import sys

import numpy as np

EDGES = [100, 350, 500, 650, 800, 1000, 1200, 1450, 1700, 1950, 2200, 2500, 2800, 3100, 3500, 4000]
FFT_SIZE = 2048


def examples(file):
    audio = np.fromfile(file, dtype="<i2") / 32768
    frames = np.lib.stride_tricks.sliding_window_view(audio, FFT_SIZE)[::480]
    power = abs(np.fft.rfft(frames * np.blackman(FFT_SIZE), axis=1) / FFT_SIZE) ** 2
    hz = np.fft.rfftfreq(FFT_SIZE, 1 / 48000)
    bands = np.stack([power[:, (hz >= lo) & (hz < hi)].sum(axis=1)
                      for lo, hi in zip(EDGES, EDGES[1:])], axis=1)
    total = bands.sum(axis=1, keepdims=True)
    voiced = total[:, 0] > 0.1523 * 10 ** (-27 / 10)
    if voiced.sum() < 10:
        raise ValueError(f"Not enough voiced samples in {file}")
    return 10 * np.log10(bands[voiced] / total[voiced] + 1e-5)


def calibrate(directory):
    samples = [examples(directory / (key + ".pcm")) for key in "AIUEO"]
    centers = np.array([np.median(sample, axis=0) for sample in samples])
    residual = np.concatenate([x - c for x, c in zip(samples, centers)])
    covariance = np.cov(residual.T) + 7 * np.eye(centers.shape[1])
    weights = np.linalg.solve(covariance, centers.T).T
    bias = -0.5 * (weights * centers).sum(axis=1)
    return np.column_stack((weights, bias)).round(3).tolist()


if __name__ == "__main__":
    print(json.dumps(calibrate(Path(sys.argv[1]))))

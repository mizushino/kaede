"""Local Japanese recognition for complete 16 kHz mono PCM16LE utterances."""

import os
import sys
from pathlib import Path

import numpy as np


class ASR:
    def __init__(self, root: Path):
        os.environ["ORT_DISABLE_TELEMETRY"] = "1"
        sys.path.insert(0, str(root / "Haas-ASR"))
        try:
            from ondevice.onnx.run import OnnxTranscriber
        finally:
            sys.path.pop(0)

        self.model = OnnxTranscriber(root / "Haas-ja-v1.5-int8", provider="cpu")
        # Load the lazy encoder before accepting a Discord call.
        self.model.transcribe(np.zeros(3200, dtype=np.float32), mode="intended")

    def transcribe(self, pcm: bytes) -> str:
        audio = np.frombuffer(pcm, dtype="<i2")
        if not audio.any():
            return ""
        samples = audio.astype(np.float32) / 32768.0
        return self.model.transcribe(samples, mode="intended").strip()

"""Local Japanese recognition for 16 kHz mono PCM16LE utterances."""

import copy
import os
import sys
from pathlib import Path

import numpy as np


MAX_PCM_BYTES = 21 * 32000
MAX_STREAMS = 16


class ASR:
    def __init__(self, root: Path):
        os.environ["ORT_DISABLE_TELEMETRY"] = "1"
        sys.path.insert(0, str(root / "Haas-ASR"))
        try:
            from ondevice.onnx.run import OnnxTranscriber
        finally:
            sys.path.pop(0)

        self.model = OnnxTranscriber(root / "Haas-ja-v1.5-int8", provider="cpu")
        self._streams = {}
        self._stream_ready = None
        # Load the lazy encoder before accepting a Discord call.
        self.model.transcribe(np.zeros(3200, dtype=np.float32), mode="intended")

    def transcribe(self, pcm: bytes) -> str:
        audio = np.frombuffer(pcm, dtype="<i2")
        if not audio.any():
            return ""
        samples = audio.astype(np.float32) / 32768.0
        return self.model.transcribe(samples, mode="intended").strip()

    def _new_stream(self):
        # The pinned v1.5 model supports seven-frame chunks, but the bundled
        # runner's constructor only offers one or two. Update its derived
        # sample counts too. Three chunks of history keep CPU work real-time.
        session = self.model.make_stream_session(mode="intended", right=8)
        session.chunk = 7
        session.chunk_samples = session.chunk * session.per_frame
        session.left = 21
        session.left_samples = session.left * session.per_frame
        return session

    def stream_ready(self) -> bool:
        if self._stream_ready is None:
            # Older installations have only the offline encoder. Exercise the
            # actual graph, since the shared config alone advertises both.
            try:
                stream = self._new_stream()
                stream.push(np.zeros(3200, dtype=np.float32))
                stream.flush()
                self._stream_ready = True
            except Exception:
                self._stream_ready = False
        return self._stream_ready

    def cancel(self, key: str) -> None:
        self._streams.pop(key, None)

    def stream(self, key: str, pcm: bytes, final: bool, *, preview: bool = False) -> str | None:
        # Remove the state while processing so a failure never leaves behind
        # a partially consumed utterance. Only non-final pushes put it back.
        state = self._streams.pop(key, None)
        if state is None:
            if not pcm or len(self._streams) >= MAX_STREAMS or not self.stream_ready():
                raise ValueError("Cannot open recognition stream")
            state = self._new_stream(), 0, False, None
        session, size, audible, cached = state
        size += len(pcm)
        if size > MAX_PCM_BYTES:
            raise ValueError("Utterance too long")
        if pcm:
            cached = None
            audio = np.frombuffer(pcm, dtype="<i2")
            audible = audible or audio.any()
            session.push(audio.astype(np.float32) / 32768.0)
        if final:
            text = cached if cached is not None else session.flush()
            return text.strip() if audible else ""
        advanced = False
        while session.ready():
            session.step()
            advanced = True
        if preview and cached is None:
            # Flush only a snapshot during a possible pause. Share the
            # ONNX runtime and read-only weights, never mutable decoder state.
            weights = self.model._native_dec
            shared = {id(self.model): self.model, id(weights): weights}
            snapshot = copy.deepcopy(session, shared)
            # Pad the snapshot to avoid clipping final syllables. This adds
            # context for the encoder without extending the silence timer
            # or advancing the actual stream.
            padding = np.zeros(4480, dtype=np.float32)  # 280 ms at 16 kHz
            snapshot.right_samples += padding.size
            snapshot.push(padding)
            cached = snapshot.flush()
        self._streams[key] = session, size, audible, cached
        if preview:
            return cached.strip() if audible else ""
        # Only the live decoder has seen real continuation audio. A flushed
        # snapshot may invent an ending in the middle of a short pause.
        if advanced and audible:
            return session.text.strip()
        return None

"""Local speech worker. Each request has one line of UTF-8 JSON in each direction."""
import base64
import json
import os
import sys
from pathlib import Path


def stereo_pcm(samples):
    """Qwen's 24 kHz mono floats to Discord's 48 kHz interleaved stereo s16le."""
    import numpy as np

    mono = np.asarray(samples, dtype=np.float32)
    if mono.ndim != 1 or not 0 < mono.size <= 30 * 24000 or not np.isfinite(mono).all():
        raise ValueError("Invalid synthesized audio")
    up = np.empty(mono.size * 2, dtype=np.float32)
    up[::2] = mono
    up[1:-1:2] = (mono[:-1] + mono[1:]) * 0.5
    up[-1] = mono[-1]
    return (np.clip(up, -1, 1) * 32767).astype("<i2").repeat(2).tobytes()


def decode_pcm(data, *, allow_empty=False):
    from asr import MAX_PCM_BYTES

    if not isinstance(data, str) or len(data) > ((MAX_PCM_BYTES + 2) // 3) * 4:
        raise ValueError("Invalid audio")
    pcm = base64.b64decode(data, validate=True)
    if (not allow_empty and not pcm) or len(pcm) > MAX_PCM_BYTES or len(pcm) % 2:
        raise ValueError("Invalid audio")
    return pcm


def respond(request, asr, tts):
    op = request["op"]
    if op == "ready":
        return "ready"
    if op == "asr_stream_ready":
        return "ready" if asr.stream_ready() else "unavailable"
    if op in ("asr_push", "asr_preview", "asr_finish", "asr_cancel"):
        key = request["id"]
        if not isinstance(key, str) or not 0 < len(key) <= 64:
            raise ValueError("Invalid stream ID")
        if op == "asr_cancel":
            asr.cancel(key)
            return "ok"
        final = op == "asr_finish"
        try:
            pcm = decode_pcm(request["data"], allow_empty=op != "asr_push")
        except Exception:
            asr.cancel(key)
            raise
        result = asr.stream(key, pcm, final, preview=op == "asr_preview")
        return result[:1000] if final else "ok"
    data = request["data"]
    if op == "asr":
        return asr.transcribe(decode_pcm(data)).strip()[:1000]
    if op == "tts" and tts is not None and isinstance(data, str) and 0 < len(data) <= 100:
        return base64.b64encode(stereo_pcm(tts.synthesize(data))).decode("ascii")
    raise ValueError("Invalid request")


def main():
    # Keep even native library diagnostics off the protocol pipe.
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)
    here = Path(__file__).resolve().parent
    sys.path.insert(0, str(here))
    from asr import ASR

    root = here.parent / ".voice"
    asr = ASR(root)
    tts = None
    if "--asr-only" not in sys.argv[1:]:
        from tts import TTS
        tts = TTS(root)
    for line in sys.stdin.buffer:
        try:
            result = respond(json.loads(line), asr, tts)
        except Exception:
            # Do not echo user speech, generated text or library diagnostics.
            result = None
        print(json.dumps(result, ensure_ascii=False), file=out, flush=True)
        del line, result


if __name__ == "__main__":
    main()

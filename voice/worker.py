"""Local recognition worker. Each request has one line of UTF-8 JSON in each direction."""
import base64
import json
import os
import sys
from pathlib import Path


def decode_pcm(data, *, allow_empty=False):
    from asr import MAX_PCM_BYTES

    if not isinstance(data, str) or len(data) > ((MAX_PCM_BYTES + 2) // 3) * 4:
        raise ValueError("Invalid audio")
    pcm = base64.b64decode(data, validate=True)
    if (not allow_empty and not pcm) or len(pcm) > MAX_PCM_BYTES or len(pcm) % 2:
        raise ValueError("Invalid audio")
    return pcm


def respond(request, asr):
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
        if op == "asr_push":
            return "partial:" + result[:1000] if result else "ok"
        return result[:1000]
    data = request["data"]
    if op == "asr":
        return asr.transcribe(decode_pcm(data)).strip()[:1000]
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
    for line in sys.stdin.buffer:
        try:
            result = respond(json.loads(line), asr)
        except Exception:
            # Do not echo user speech or library diagnostics.
            result = None
        print(json.dumps(result, ensure_ascii=False), file=out, flush=True)
        del line, result


if __name__ == "__main__":
    main()

"""Resident CPU Qwen3-TTS 1.7B VoiceDesign engine. No audio files or HTTP."""

import ctypes as c
import os
import weakref
from pathlib import Path

import numpy as np


# Keep the voice description separate from the text to be read aloud.
VOICE_DESCRIPTION = Path(__file__).with_name("description.txt").read_text(encoding="utf-8").strip()


# Public C structs in qwentts.cpp/src/qwen.h, ABI 6 (pinned in setup-tts.sh).
class _Init(c.Structure):
    _fields_ = [
        ("abi_version", c.c_int), ("talker_path", c.c_char_p), ("codec_path", c.c_char_p),
        ("use_fa", c.c_bool), ("clamp_fp16", c.c_bool), ("max_batch", c.c_int),
        ("codec_chunk_sec", c.c_float), ("device", c.c_char_p),
    ]


class _Params(c.Structure):
    _fields_ = [
        ("abi_version", c.c_int), ("text", c.c_char_p), ("lang", c.c_char_p),
        ("instruct", c.c_char_p), ("speaker", c.c_char_p), ("ref_audio_24k", c.c_void_p),
        ("ref_n_samples", c.c_int), ("ref_text", c.c_char_p), ("seed", c.c_int64),
        ("max_new_tokens", c.c_int), ("temperature", c.c_float), ("top_k", c.c_int),
        ("top_p", c.c_float), ("repetition_penalty", c.c_float),
        ("subtalker_temperature", c.c_float), ("subtalker_top_k", c.c_int),
        ("subtalker_top_p", c.c_float), ("dump_dir", c.c_char_p),
        ("cancel", c.c_void_p), ("cancel_user_data", c.c_void_p),
        ("on_chunk", c.c_void_p), ("on_chunk_user_data", c.c_void_p),
        ("ref_spk_emb", c.c_void_p), ("ref_spk_dim", c.c_int),
        ("ref_codes", c.c_void_p), ("ref_T", c.c_int),
    ]


class _Audio(c.Structure):
    _fields_ = [
        ("samples", c.POINTER(c.c_float)), ("n_samples", c.c_int),
        ("sample_rate", c.c_int), ("channels", c.c_int),
    ]


class TTS:
    def __init__(self, root: Path):
        folder = root / "tts"
        lib = self.lib = c.CDLL(str(folder / "build/libqwen.so"))
        lib.qt_init.argtypes = [c.POINTER(_Init)]
        lib.qt_init.restype = c.c_void_p
        lib.qt_free.argtypes = [c.c_void_p]
        lib.qt_free.restype = None
        lib.qt_model_type.argtypes = [c.c_void_p]
        lib.qt_model_type.restype = c.c_char_p
        lib.qt_tts_default_params.argtypes = [c.POINTER(_Params)]
        lib.qt_tts_default_params.restype = None
        lib.qt_synthesize.argtypes = [c.c_void_p, c.POINTER(_Params), c.POINTER(_Audio)]
        lib.qt_audio_free.argtypes = [c.POINTER(_Audio)]
        lib.qt_audio_free.restype = None

        config = _Init(abi_version=6, device=b"CPU",
                       talker_path=os.fsencode(folder / "qwen-talker-1.7b-voicedesign-Q4_K_M.gguf"),
                       codec_path=os.fsencode(folder / "qwen-tokenizer-12hz-Q8_0.gguf"))
        self.ctx = lib.qt_init(config)
        if not self.ctx:
            raise RuntimeError("Could not initialize Qwen3-TTS VoiceDesign")
        weakref.finalize(self, lib.qt_free, self.ctx)
        if lib.qt_model_type(self.ctx) != b"voice_design":
            raise RuntimeError("Expected a Qwen3-TTS VoiceDesign model")

    def synthesize(self, text: str) -> np.ndarray:
        if not text.strip() or "\0" in text:
            raise ValueError("Invalid speech text")
        params = _Params()
        self.lib.qt_tts_default_params(params)
        params.lang = b"japanese"
        params.instruct = VOICE_DESCRIPTION.encode("utf-8")
        params.seed = 42  # Make repeated lines reproducible on the same backend.
        params.text = text.encode("utf-8")
        params.max_new_tokens = 250  # 20 seconds at 12.5 frames/sec, even if EOS never arrives
        audio = _Audio()
        try:
            if self.lib.qt_synthesize(self.ctx, params, audio):
                raise RuntimeError("Qwen3-TTS synthesis failed")
            if audio.sample_rate != 24_000 or audio.channels != 1 or not 0 < audio.n_samples <= 480_000:
                raise ValueError("Invalid Qwen3-TTS audio")
            return np.ctypeslib.as_array(audio.samples, shape=(audio.n_samples,)).copy()
        finally:
            self.lib.qt_audio_free(audio)

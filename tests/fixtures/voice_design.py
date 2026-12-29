"""Exercise the real TTS adapter without installing NumPy, qwentts.cpp or weights."""
import sys
from pathlib import Path
from unittest import TestCase
from unittest.mock import Mock, patch

voice = Path(__file__).resolve().parents[2] / "voice"
sys.path.insert(0, str(voice))
sys.modules["numpy"] = Mock()
from tts import TTS


def synthesize(ctx, params, audio):
    assert params.lang == b"japanese"
    assert params.speaker is None
    assert params.text.decode() == "おかえり！"
    assert params.instruct and any("ぁ" <= char <= "ん" for char in params.instruct.decode())
    assert params.text not in params.instruct
    audio.channels = audio.n_samples = 1
    audio.sample_rate = 24000
    return 0


with patch("ctypes.CDLL") as load:
    lib = load.return_value
    lib.qt_model_type.return_value = b"voice_design"
    lib.qt_synthesize.side_effect = synthesize
    tts = TTS(Path(".voice"))
    model = Path(lib.qt_init.call_args.args[0].talker_path.decode())
    assert model == Path(".voice/tts/qwen-talker-1.7b-voicedesign-Q4_K_M.gguf")
    assert model.name in (voice / "setup-tts.sh").read_text()
    tts.synthesize("おかえり！")
    lib.qt_synthesize.assert_called_once()

    lib.qt_model_type.return_value = b"custom_voice"
    with TestCase().assertRaises((ValueError, RuntimeError)):
        TTS(Path(".voice"))

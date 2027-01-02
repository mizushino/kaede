"""Exercise the speech protocol and stream isolation without NumPy or model files."""
import base64
import sys
from pathlib import Path
from unittest import TestCase
from unittest.mock import MagicMock, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice"))
np = sys.modules["numpy"] = MagicMock()
np.frombuffer.side_effect = lambda data, dtype: MagicMock(**{"any.return_value": any(data)})
runner = sys.modules["ondevice.onnx.run"] = Mock()
from asr import ASR, MAX_PCM_BYTES, MAX_STREAMS
from worker import respond


def call(op, key="a", pcm=b"\x01\x00"):
    return respond({"op": op, "id": key, "data": base64.b64encode(pcm).decode()}, asr)


model = runner.OnnxTranscriber.return_value
model.transcribe.return_value = " offline "
warm, a, b = [Mock(per_frame=1280) for _ in range(3)]
model.make_stream_session.side_effect = [warm, a, b]
asr = ASR(Path("."))
assert call("ready") == "ready"
assert call("asr_stream_ready") == call("asr_stream_ready") == "ready"
warm.flush.assert_called_once()
assert (warm.chunk, warm.chunk_samples, warm.left, warm.left_samples) == (7, 8960, 21, 26880)
model.make_stream_session.assert_called_with(mode="intended", right=8)
a.ready.side_effect = [True, True, False, False]
a.text = " 最初。続き "
b.ready.return_value = False
a.flush.return_value = " 最後まで "
b.flush.return_value = "別の発話"
assert call("asr_push") == "partial:最初。続き"
assert a.step.call_count == 2
a.flush.assert_not_called()
assert call("asr_push", "b") == call("asr_push") == "ok"
assert call("asr_finish", "b") == "別の発話"
assert call("asr_finish", pcm=b"") == "最後まで"
assert a.push.call_count == b.push.call_count == 2
a.flush.assert_called_once()
b.flush.assert_called_once()
assert not asr._streams

flushed = []


class PreviewSession:
    per_frame = 1280
    right_samples = 8 * per_frame

    def __init__(self):
        self.model = model
        self.weights = model._native_dec
        self.pushes = 0
        self.done = False

    def push(self, samples):
        assert not self.done
        # The preview's artificial end padding is not a real speech packet.
        if samples is not np.zeros.return_value:
            self.pushes += 1

    def ready(self):
        return False

    def flush(self):
        assert not self.done
        assert self.model is model and self.weights is model._native_dec
        self.done = True
        flushed.append(self.pushes)
        return f" {self.pushes} "


# A confirmed pause reuses the preview. Both a push and a final packet
# after a preview must continue the unflushed original stream.
model.make_stream_session.side_effect = lambda **kwargs: PreviewSession()
assert call("asr_push") == "ok"
assert call("asr_preview", pcm=b"") == "1"
np.zeros.assert_called_with(4480, dtype=np.float32)
assert call("asr_preview", pcm=b"") == "1"
assert call("asr_finish", pcm=b"") == "1"
assert flushed == [1]
assert call("asr_preview") == "1"
assert call("asr_push") == "ok"
assert call("asr_finish", pcm=b"") == "2"
assert call("asr_push") == "ok"
assert call("asr_preview") == "2"
assert call("asr_finish") == "3"
assert flushed == [1, 1, 2, 2, 3]
assert call("asr_preview", pcm=bytes(32)) == ""
assert call("asr_preview") == "2"
assert call("asr_cancel") == "ok"
assert not asr._streams

# Cancellation, malformed audio, and decoder errors must free the slot.
model.make_stream_session.side_effect = None
session = model.make_stream_session.return_value
session.per_frame = 1280
session.right_samples = 8 * session.per_frame
session.ready.return_value = False
assert call("asr_push") == call("asr_cancel") == call("asr_cancel") == "ok"
session.flush.assert_not_called()
assert not asr._streams
raises = TestCase().assertRaises
for invalid in (b"", b"x", bytes(MAX_PCM_BYTES + 2)):
    call("asr_push")
    with raises(ValueError):
        call("asr_push", pcm=invalid)
    assert not asr._streams
call("asr_push")
with raises(ValueError):
    call("asr_finish", pcm=bytes(MAX_PCM_BYTES))
assert not asr._streams
session.flush.side_effect = RuntimeError()
for op in ("asr_finish", "asr_preview"):
    call("asr_push")
    with raises(RuntimeError):
        call(op, pcm=b"")
    assert not asr._streams
session.flush.side_effect = None
session.flush.return_value = " あ" + "い" * 1000
assert call("asr_preview") == "あ" + "い" * 999
assert call("asr_cancel") == "ok"
session.flush.return_value = "word"
assert call("asr_finish", pcm=bytes(32)) == ""
for index in range(MAX_STREAMS):
    call("asr_push", str(index))
with raises(ValueError):
    call("asr_push", "overflow")
assert call("asr_finish", "0", b"") == "word"
assert call("asr_push", "next") == "ok"

# A missing streaming graph is detected by a real warm-up, even if the
# runner accepts the configuration and creates a stream.
session.flush.side_effect = FileNotFoundError()
asr = ASR(Path("."))
assert call("asr_stream_ready") == "unavailable"
assert call("ready") == "ready"
assert call("asr") == "offline"
assert call("asr", pcm=bytes(32)) == ""

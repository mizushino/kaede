"""Python 3.10 以上で音声 API の基本動作を確認する。音声はメモリ内だけで扱う。"""

import argparse
import http.client
import io
import ipaddress
import json
import os
import wave
from contextlib import closing
from urllib.parse import urlsplit


TTS = "qwen3-tts-1.7b-voicedesign"
ASR = "haas-ja-v1.5"
MAX_FRAMES = 24_000 * 20


def check(ok, message):
    if not ok:
        raise SystemExit("失敗　" + message)


def silence_form():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, 16_000, 0, "NONE", "NONE"))
        wav.writeframes(bytes(32_000))
    boundary = "VoiceApiSmokeBoundary"
    parts = []
    for name, value in (("model", ASR), ("language", "ja"), ("response_format", "json")):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                  'filename="silence.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode())
    parts.extend((buf.getvalue(), f"\r\n--{boundary}--\r\n".encode()))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def main():
    parser = argparse.ArgumentParser(
        description="VOICE_API_BASE_URL（例 https://voice.example/v1）と VOICE_API_KEY を環境変数で指定してください。"
    )
    parser.add_argument("--pcm", action="store_true", help="ヘッダーなし PCM の合成も確認する")
    parser.add_argument("--asr", action="store_true", help="Haas の無音認識も確認する")
    args = parser.parse_args()
    url = urlsplit(os.environ.get("VOICE_API_BASE_URL", ""))
    key = os.environ.get("VOICE_API_KEY", "")
    check(url.hostname and url.username is None and url.path == "/v1" and not url.query and not url.fragment,
          "VOICE_API_BASE_URL はホスト名と /v1 を含む URL で指定してください")
    check(key and key.isascii() and key.isprintable() and " " not in key, "VOICE_API_KEY を確認してください")
    try:
        local = ipaddress.ip_address(url.hostname).is_loopback
    except ValueError:
        local = url.hostname == "localhost"
    check(url.scheme == "https" or (url.scheme == "http" and local), "外部接続には HTTPS が必要です")
    # 直接接続し、環境変数のプロキシやリダイレクト先にはキーを送らない。
    connect = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection

    def request(path, body=None, *, auth=True, status=200, mime="application/json"):
        headers = {"Authorization": f"Bearer {key}"} if auth else {}
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
            body = json.dumps(body, ensure_ascii=False).encode()
        elif body is not None:
            body, headers["Content-Type"] = body
        timeout = 180 if path == "/v1/audio/speech" else 45
        with closing(connect(url.hostname, url.port, timeout=timeout)) as client:
            client.request("POST" if body is not None else "GET", path, body, headers)
            with client.getresponse() as res:
                check(res.status == status, f"{path} は HTTP {res.status}（期待値 {status}）")
                check(res.getheader("X-Request-Id", "").strip(), f"{path} の X-Request-Id がありません")
                check(res.getheader("Cache-Control", "").lower() == "no-store", f"{path} の Cache-Control が不正です")
                if status == 401:
                    check(res.getheader("WWW-Authenticate") == "Bearer", f"{path} の認証方式が不正です")
                check(res.headers.get_content_type() == mime, f"{path} の Content-Type が不正です")
                limit = MAX_FRAMES * 2 + 65_536
                data = res.read(limit + 1)
                check(len(data) <= limit, f"{path} の応答が大きすぎます")
                return json.loads(data) if mime == "application/json" else data

    check(request("/healthz", auth=False)["status"] == "ok", "プロセスの稼働状態")
    request("/v1/models", auth=False, status=401)
    check(request("/readyz")["status"] == "ready", "推論の準備状態")
    models = {m["id"] for m in request("/v1/models")["data"]}
    check(TTS in models, "VoiceDesign がモデル一覧にありません")
    print("OK　稼働状態・認証・モデル一覧")

    path = "/v1/audio/speech"
    params = {
        "model": TTS, "voice": "custom", "response_format": "wav",
        "input": "こんにちは、今日はいい天気ですね。",
        "instruction": "柔らかい中音域の声で、自然な日本語の標準語を穏やかに話してください。",
    }
    for case, invalid in (
        ("input が空白", {**params, "input": "  "}),
        ("instruction が未指定", {k: v for k, v in params.items() if k != "instruction"}),
        ("instruction が空白", {**params, "instruction": "  "}),
        ("voice が未対応", {**params, "voice": "unsupported"}),
    ):
        error = request(path, invalid, status=400)
        check(error["error"]["code"] == "invalid_request", f"{case}の場合のエラーコード")
    audio = request(path, params, mime="audio/wav")
    check(audio[36:40] == b"data" and int.from_bytes(audio[4:8], "little") == len(audio) - 8
          and int.from_bytes(audio[40:44], "little") == len(audio) - 44, "WAV ヘッダーとデータ長")
    with wave.open(io.BytesIO(audio), "rb") as wav:
        check(wav.getparams()[:3] == (1, 2, 24_000) and wav.getcomptype() == "NONE", "WAV の音声形式")
        frames = wav.getnframes()
        check(0 < frames <= MAX_FRAMES, "WAV の長さ")
        samples = wav.readframes(frames)
        check(len(samples) == frames * 2 and any(samples), "WAV の欠損または無音")
    print("OK　入力検証・WAV 合成")

    if args.pcm:
        raw = request(path, {**params, "response_format": "pcm"}, mime="audio/pcm")
        check(0 < len(raw) <= MAX_FRAMES * 2 and len(raw) % 2 == 0 and any(raw)
              and not raw.startswith((b"RIFF", b"OggS", b"ID3", b"fLaC")), "PCM の長さ・無音・ヘッダー")
        print("OK　PCM 合成")
    if args.asr:
        check(ASR in models, "Haas がモデル一覧にありません")
        result = request("/v1/audio/transcriptions", silence_form())
        check(result["text"] == "", "無音時の認識結果")
        print("OK　Haas 無音認識")


if __name__ == "__main__":
    try:
        main()
    except (EOFError, OSError, http.client.HTTPException, ValueError, KeyError, TypeError, wave.Error) as err:
        # 例外の本文には認証情報や応答の一部が含まれる可能性がある。
        raise SystemExit(f"失敗　接続設定または応答を確認してください（{type(err).__name__}）") from None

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


TTS = "irodori-tts"
TTS_SMALL = "irodori-tts-v5-small"
ASR = "haas-ja-v1.5"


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
        description="VOICE_API_BASE_URL（例 https://voice.example/v1）と必要に応じて VOICE_API_KEY を指定してください。"
    )
    parser.add_argument("--voice", choices=["custom", "voice1", "voice2", "voice3"], default="custom",
                        help="声の説明文（custom）またはサーバーの登録音声を使う")
    parser.add_argument("--asr", action="store_true", help="Haas の無音認識も確認する")
    args = parser.parse_args()
    url = urlsplit(os.environ.get("VOICE_API_BASE_URL", ""))
    key = os.environ.get("VOICE_API_KEY", "")
    check(url.hostname and url.username is None and url.path == "/v1" and not url.query and not url.fragment,
          "VOICE_API_BASE_URL はホスト名と /v1 を含む URL で指定してください")
    check(key.isascii() and key.isprintable() and " " not in key, "VOICE_API_KEY を確認してください")
    try:
        local = ipaddress.ip_address(url.hostname).is_loopback
    except ValueError:
        local = url.hostname == "localhost"
    check(url.scheme == "https" or (url.scheme == "http" and local), "外部接続には HTTPS が必要です")
    # 直接接続し、環境変数のプロキシやリダイレクト先にはキーを送らない。
    connect = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection

    def request(path, body=None, *, pcm_rate=None):
        mime = "audio/pcm" if pcm_rate else "application/json"
        headers = {"Accept": mime}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
            body = json.dumps(body, ensure_ascii=False).encode()
        elif body is not None:
            body, headers["Content-Type"] = body
        timeout = 180 if path == "/v1/audio/speech" else 45
        with closing(connect(url.hostname, url.port, timeout=timeout)) as client:
            client.request("POST" if body is not None else "GET", path, body, headers)
            with client.getresponse() as res:
                check(res.status == 200, f"{path} は HTTP {res.status}（期待値 200）")
                check(res.headers.get_content_type() == mime, f"{path} の Content-Type が不正です")
                if pcm_rate:
                    rate = res.getheader("X-Sample-Rate") or res.headers.get_param("rate")
                    check(rate is None or rate == str(pcm_rate), "PCM のサンプルレートが不正です")
                limit = pcm_rate * 2 * 30 if pcm_rate else 16_384
                data = res.read(limit + 1)
                check(len(data) <= limit, f"{path} の応答が大きすぎます")
                length = res.getheader("Content-Length")
                check(length is None or len(data) == int(length), f"{path} の応答が欠けています")
                return json.loads(data) if mime == "application/json" else data

    models = {m["id"] for m in request("/v1/models")["data"]}
    check(TTS in models or TTS_SMALL in models, "モデル一覧に irodori-tts または irodori-tts-v5-small が必要です")
    model, rate = (TTS, 48_000) if TTS in models else (TTS_SMALL, 24_000)
    print(f"OK　Irodori-TTS モデル一覧（{model} を使用）")

    params = {
        "model": model, "voice": args.voice, "language": "ja", "seed": 42,
        "input": "[calm] こんにちは、今日はいい天気ですね。",
        "response_format": "pcm",
    }
    if model == TTS:
        params["sample_rate"] = rate
    if args.voice == "custom":
        caption = "柔らかく澄んだ中音域の声。自然な日本語の標準語。"
        if model == TTS:
            params.update(voice="none", voice_caption=caption)
        else:
            params["instruction"] = caption
    raw = request("/v1/audio/speech", params, pcm_rate=rate)
    check(len(raw) % 2 == 0 and any(raw) and not raw.startswith((b"RIFF", b"OggS", b"ID3", b"fLaC")),
          "PCM の長さ・無音・ヘッダー")
    print(f"OK　PCM 合成（{args.voice}、{rate // 1000} kHz 換算で {len(raw) / (2 * rate):.2f} 秒）")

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

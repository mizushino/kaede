# kaede から Irodori-TTS v5 の外部 API を使う

**ボットのホストで合成する場合、HTTP サーバーは不要です。** リポジトリのルートで[選択したモデルの準備](../../README.md#ローカル音声合成モデルを選ぶ)を行い、ボイスチャットを有効にして `VOICE_API_BASE_URL` を未設定にします。Linux x86_64 では Vulkan、[Jetson Orin](../../README.md#jetson-orin-での音声合成) では CUDA（実験的対応）を試し、GPU を使えない場合は CPU で合成します。[ローカル合成の準備と確認方法](../../README.md#ボイスチャット)も参照してください。

以下は合成を別プロセスや別ホストに任せる場合の手順です。ボットのホストでは `npm run voice:setup -- --asr-only` で音声認識を準備します。ボットは返事の本文と声の指定を合成サーバーへ送ります。通話参加者の音声はボットのホストで認識します。

## サーバーの準備

- [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server#installation) を使う場合は、v5-Small と既定のモデル名 `irodori-tts` を使います。公式の起動例では接続先は `http://127.0.0.1:8088/v1` です。声を説明文で指定する場合は `IRODORI_ALLOW_NO_REF_VOICE=true` にします。v5-Small-MF は声の説明文に対応していません。
- [irodori-cpu v0.2.1 の serve](https://github.com/nyosegawa/irodori-cpu/blob/v0.2.1/docs/serve.md) を使う場合は、モデルの別名として `irodori-tts` を登録します。次の例ではリポジトリのルートからローカル合成の既定と同じ v5-Small PDD2 を起動します。接続先は `http://127.0.0.1:8080/v1` です。

```bash
bash voice/setup-irodori.sh
.voice/irodori/irodori-cpu serve .voice/irodori/Irodori-TTS-1.3B-PDD-2step-v5-Q8_0.gguf \
  --model-alias irodori-tts=irodori-tts-v5-pdd2 --codec-decoder w384-48k
```

認証を使う場合は専用キーを設定し、ボットの `VOICE_API_KEY` にはキー本体だけを保存します。ボットは両方のリクエストに `Authorization: Bearer <キー>` を付けます。別ホストへ公開する場合は HTTPS と認証を使い、接続元を制限してください。本文、声の説明、音声、認証情報をログに残さないようにします。

## ボットが使う API

独自のサーバーを実装する場合も、次の 2 経路と [OpenAPI 定義](openapi.yaml) を参照してください。OpenAPI は kaede の送受信範囲を記載しています。

1. `GET /v1/models` で HTTP 200 の JSON を返します。ボットは `data` 配列の `id` に `irodori-tts` があれば優先し、なければ `irodori-tts-v5-small` を選びます。モデル一覧の取得だけでは合成の成功までは確認できません。
2. `POST /v1/audio/speech` で UTF-8 の JSON を受け取り、HTTP 200、`Content-Type: audio/pcm` で、ヘッダーなしの符号付き 16 bit リトルエンディアン、モノラル PCM を返します。ボットは 24 kHz の音声を 48 kHz に変換します。

| モデル ID | `custom` で送る声の指定 | `sample_rate` | 応答のサンプルレート |
| --- | --- | --- | --- |
| `irodori-tts` | `voice: "none"` と `voice_caption` | `48000` | 48 kHz |
| `irodori-tts-v5-small` | `voice: "custom"` と `instruction` | 省略 | 24 kHz |

```json
{
  "model": "irodori-tts",
  "voice": "none",
  "voice_caption": "柔らかく澄んだ中音域の声。自然な日本語の標準語。",
  "input": "[calm] こんにちは、今日はいい天気ですね。",
  "language": "ja",
  "seed": 42,
  "response_format": "pcm",
  "sample_rate": 48000
}
```

- ボットの `custom` は [voice/description.txt](../../voice/description.txt) の内容を使います。声の説明文（1〜500 文字）と `seed` は JSON の最上位に渡します。
- `voice1`、`voice2`、`voice3` はあらかじめサーバーに登録した名前を `voice` に指定し、声の説明文を省きます。使う声だけを登録してください。
- ボットは句点（`。` または `｡`）で区切り、先頭の文が 5 文字以下（タグ・句読点・空白などを除く）なら次の 1 文もまとめてリクエストします。2 文をまとめるのは `input` が[発話タグ](https://github.com/Aratako/Irodori-TTS/blob/main/docs/inference.md#tags)込みで 100 文字以内に収まる場合だけです。1 文で上限を超える場合も分割します。文字数は Unicode コードポイント単位です。irodori-cpu の HTTP API に `voice: "none"` で直接送る場合は 1 文ずつにします。
- ボットが受け取れる音声は 1 回につき最大 30 秒（48 kHz で 2,880,000 バイト、24 kHz で 1,440,000 バイト）です。空、奇数バイト、完全な無音、不正なサンプルレートの応答は再生しません。モデル一覧の取得期限は 45 秒、合成リクエストは 180 秒です。

## 疎通確認

このフォルダで Python 3.10 以上を使って実行します。[smoke.py](smoke.py) は標準ライブラリだけを使い、モデル一覧と定型文の PCM 合成を確認します。認証を使う場合は `VOICE_API_KEY` も環境変数で渡してください。HTTP はループバック接続に限ります。

```bash
export VOICE_API_BASE_URL='http://127.0.0.1:8080/v1'
python3 smoke.py
# 登録音声を使う場合
python3 smoke.py --voice voice1
```

次にリポジトリのルートで `npm run setup -- wakaba` を実行し、対象ボットの URL と声を設定します。`npm run voice:check -- wakaba` で、その設定を使った合成・Opus 変換・音声認識を確認できます。

## 任意拡張　日本語音声認識

独自サーバーで別のアプリ向けに [Haas-ja-v1.5](https://huggingface.co/third-intelligence/Haas-ja-v1.5-ONNX) を提供する場合は、モデル一覧に `haas-ja-v1.5` を追加します。kaede はこの経路を使いません。

`POST /v1/audio/transcriptions` は `multipart/form-data` で、本文全体の上限は 1 MiB です。`model=haas-ja-v1.5` と `file`（16 kHz、モノラル、PCM16LE の WAV、最大 20 秒）を指定します。`language=ja` と `response_format=json` は省略できます。成功時は `{"text":"こんにちは"}`、無音時は `{"text":""}` を返します。`python3 smoke.py --asr` で合成と無音認識を確認できます。

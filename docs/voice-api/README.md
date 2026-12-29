# 日本語音声 API サーバー実装仕様書

**v1.0.0　実装担当 AI への依頼**

別ホストで動く汎用の日本語音声合成サーバーを実装してください。**音声合成は `voice: "custom"` のみ**です。呼び出し元がリクエストごとに `instruction` で声質と話し方を指定し、`input` で読み上げる本文を渡します。このフォルダだけで実装を開始できます。

Qwen3-TTS VoiceDesign で実際に発話させ、テストと起動手順まで仕上げてください。日本語音声認識は別機能です。追加の依頼があった場合だけ、後述の Haas の拡張を実装してください。

| 成果物 | 完了条件 |
| --- | --- |
| サーバー本体 | 本書の必須 4 経路と [openapi.yaml](openapi.yaml) に準拠。実モデルを常駐させる |
| 再現可能な起動環境 | 固定した依存関係、Dockerfile と起動例、秘密値を含まない `.env.example`、モデル取得・キャッシュ・更新手順 |
| テストと結果 | 自動テスト、実モデルに対する [smoke.py](smoke.py) の実行結果、試聴用 WAV、処理時間と実行環境の記録 |
| 利用者向け README | 起動・停止、キー設定、TLS 終端、疎通確認、他アプリからの利用例、障害時の対処 |

HTTP の名前・型・必須項目は OpenAPI、音声変換・運用・受入条件は本書に従ってください。実装言語は自由です。Python と FastAPI を使う場合も、標準の入力エラー応答を本仕様の HTTP 400 と JSON にそろえてください。

## 1. 構成と責務

~~~text
クライアント → POST /v1/audio/speech → Qwen3-TTS 1.7B VoiceDesign
                 instruction           → instruct（声質と話し方）
                 input                 → text（読み上げる本文）
クライアント ← WAV / PCM / MP3       ← 合成された音声
~~~

- モデルは常駐させます。サーバーに話者の登録や声のプリセットは不要です。声を再利用するときは呼び出し元が同じ `instruction` を毎回送ります。
- 各リクエストは独立しています。過去の指示を引き継いだり、既定の説明文を合成時に追加したりしません。指示の欠落時は推論前に拒否します。
- モデル取得後の通常運転では、指定された声の説明や本文を外部サービスへ転送せず、サーバー内で音声を生成します。

## 2. まず動かすリクエスト

クライアントの `VOICE_API_BASE_URL` は `https://ホスト名[:ポート]/v1` です。追加のパスと末尾のスラッシュは付けません。サンプルのホスト名は置き換えてください。以下では `VOICE_API_KEY` が環境変数に設定済みとします。

~~~bash
export VOICE_API_BASE_URL='https://voice.example/v1'
curl --fail --silent --show-error --max-time 180 \
  -H "Authorization: Bearer ${VOICE_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"model":"qwen3-tts-1.7b-voicedesign","voice":"custom","instruction":"柔らかく明るい声で、友達に話しかけるように自然なテンポで話してください。","input":"こんにちは。今日は何をしましょうか？","response_format":"wav"}' \
  "${VOICE_API_BASE_URL}/audio/speech" --output speech.wav
~~~

成功時はそのまま再生できる WAV ファイルが得られます。サーバーの公開 URL は上の例では `https://voice.example/v1/audio/speech` です。待ち受けの推奨値は `127.0.0.1:8000` です。コンテナでは内部ポートをリバースプロキシから到達できるようにしてください。

## 3. HTTP 契約

[OpenAI の合成 API](https://developers.openai.com/api/reference/resources/audio/subresources/speech/methods/create)、[モデル一覧](https://developers.openai.com/api/reference/resources/models/methods/list)と同じパスを使います。声の説明にはこの API 独自の **単数形の `instruction`** を使います。クライアントはこのフィールドを JSON に含めてください。

| メソッドとパス | 認証 | 成功時 | 実装 |
| --- | --- | --- | --- |
| `GET /healthz` | 不要 | 200 `{"status":"ok"}`。プロセスが応答可能 | 必須 |
| `GET /readyz` | 必要 | 200 `{"status":"ready"}`。有効なモデルがロード・初回推論済み | 必須 |
| `GET /v1/models` | 必要 | 200。利用可能なモデルの一覧 | 必須 |
| `POST /v1/audio/speech` | 必要 | 200。合成済みの音声バイナリ | 必須 |
| `POST /v1/audio/transcriptions` | 必要 | 200。認識結果の JSON | 任意 |

認証には `Authorization: Bearer <このサービス専用のキー>` を使います。すべての応答にサーバーが生成した `X-Request-Id` と `Cache-Control: no-store` を付けます。エラーも対象です。JSON は UTF-8。認証を入力検証や推論より先に行い、起動中の未準備状態でも認証は省略しません。ロード中は `/healthz` は 200、`/readyz`、モデル一覧、推論は 503 とします。ヘルスチェックのたびに音声を生成しません。

モデル一覧の例です。`created` はサーバー側でモデルを登録した時点の Unix 秒です。拡張が有効な場合だけ、同じ形で `haas-ja-v1.5` を追加します。

~~~json
{"object":"list","data":[{"id":"qwen3-tts-1.7b-voicedesign","object":"model","created":1798761600,"owned_by":"local"}]}
~~~

## 4. 音声合成の入力

`POST /v1/audio/speech` は `Content-Type: application/json` のオブジェクトを 1 個受け取ります。本文全体は最大 16 KiB。未定義のフィールド、重複キー、明示的な null、型違いを拒否します。文字数は Unicode コードポイント単位です。本文と指示は空白だけの値、NUL、単独サロゲートを拒否します。文字を黙って切り詰めないでください。

| フィールド | 必須 | 値と挙動 |
| --- | --- | --- |
| `model` | はい | `qwen3-tts-1.7b-voicedesign` |
| `voice` | はい | 文字列 `custom` のみ。大文字・小文字を区別する |
| `instruction` | はい | 日本語で記述した声質や話し方。1〜500 文字。リクエストごとに必ず指定する |
| `input` | はい | 実際に読み上げる文字列。1〜100 文字 |
| `response_format` | いいえ | `mp3`（既定）、`wav`、`pcm` |
| `language` | いいえ | `ja`（既定）のみ。モデル呼び出し時に `Japanese` に変換 |
| `seed` | いいえ | 0〜2147483647 の整数。既定 42。並列リクエストが互いの乱数状態に影響しないようにする |
| `speed` | いいえ | 数値 1.0 のみ。ほかの値は 400 |
| `stream_format` | いいえ | `audio` のみ。v1 は合成完了後にバイナリを返す。SSE は対象外 |

### リクエスト例

案内用の声に切り替える場合も同じエンドポイントを使います。`instruction` は声を指定するためのフィールドです。次の例で実際に読み上げるのは「まもなく受付を開始します。」だけです。

~~~json
{
  "model": "qwen3-tts-1.7b-voicedesign",
  "voice": "custom",
  "instruction": "落ち着いた低めの声。自然な日本語で、ゆっくり丁寧に案内してください。",
  "input": "まもなく受付を開始します。",
  "response_format": "wav"
}
~~~

### モデルへの対応

[Qwen3-TTS-12Hz-1.7B-VoiceDesign](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign) を使います。[公式の呼び出し例](https://github.com/QwenLM/Qwen3-TTS#voice-design)に沿って、API の `input` は `text` に、`instruction` はそのまま `instruct` に渡してください。固定話者の `speaker` や参照音声を設定しません。起動時にモデル種別を確認し、別種のモデルでは準備完了にしません。

~~~python
# 概念例。model は起動時にロード済み。seed はバックエンドの乱数制御で適用する。
wavs, sample_rate = model.generate_voice_design(
    text=request.input, language="Japanese", instruct=request.instruction
)
~~~

GPU では公式実装を使用できます。現在の CPU 版に合わせる場合は [qwentts.cpp](https://github.com/ServeurpersoCom/qwentts.cpp/tree/f7e9ad57e01b2fb6a3f55785d683e09a19cc0153) と [GGUF の固定リビジョン](https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/tree/b7ee2e8c7459c3bea99da23e3d178125a7d1713c) を参照してください。CPU 版は `lang=japanese`、`model_type=voice_design`、`max_new_tokens=250` です。両バックエンドの実装は求めません。

| CPU 版のファイル | SHA-256 |
| --- | --- |
| `qwen-talker-1.7b-voicedesign-Q4_K_M.gguf` | `7605ed0cc5e72059f27468c27f70c070e05d1cc0c7b1c76bfb9cba717a59eee3` |
| `qwen-tokenizer-12hz-Q8_0.gguf` | `1883beeed99348fc35e23dd225e9082f93f6f8c109330a33d935baa8acdbfd94` |

同じ説明とシードでも、文章や推論環境によって声質や抑揚は変わります。波形の完全一致を合格条件にしません。

## 5. 音声出力とクライアント側の処理

成功時の本文は音声そのものです。Base64、JSON、ファイル配布 URL は使いません。音声は全形式で **24,000 Hz、モノラル**。合成元の波形は 1〜480,000 サンプル（最大 20 秒）です。非有限値・空・完全な無音は合成失敗とし、上限超過や生成上限での打ち切りを検知したらエラーにしてください。出力を確定してから 200 を返します。

| 形式 | Content-Type | 本文 |
| --- | --- | --- |
| `wav` | `audio/wav` | RIFF/WAVE、非圧縮の符号付き 16 bit リトルエンディアン PCM。形式コード 1、標準 44 バイトヘッダー、実データと一致する長さ |
| `pcm` | `audio/pcm` | 同じ PCM の生データ。ヘッダーなし、偶数バイト、最大 960,000 バイト |
| `mp3` | `audio/mpeg` | MP3 ファイル。96 kbps 推奨。エンコーダーのパディングを許容 |

浮動小数点波形は範囲を −1〜1 に収めてから 32767 倍し、ゼロ方向に丸めて符号付き 16 bit にします。

クライアントは成功ステータス、Content-Type、本文サイズを確認してから再生します。エラー JSON は再生せず、キャンセル後に届いた音声は破棄します。生の PCM を使う場合は `response_format: "pcm"` を明示します。1 秒が 48,000 バイトです。再生機器に合わせたリサンプリングやチャンネル変換はクライアントが行います。

## 6. 失敗時の契約

`instruction` が未指定、空文字列、空白のみの場合は HTTP 400 で `param` を `instruction` にします。`voice` の未指定や `custom` 以外の値も HTTP 400 で `param` を `voice` にします。いずれも `code` は `invalid_request` です。

エラーは `application/json` で返します。`message` は利用者向けの短い説明、`param` は対象フィールド名または null です。呼び出し側は `code` で分岐します。

~~~json
{"error":{"message":"声質と話し方を指定してください。","type":"invalid_request_error","param":"instruction","code":"invalid_request"}}
~~~

| HTTP | error.code | error.type | 条件 |
| --- | --- | --- | --- |
| 400 | `invalid_request` | `invalid_request_error` | 不正 JSON、空白入力、文字数超過、未対応の声・形式、壊れた WAV など |
| 400 | `audio_too_long` | `invalid_request_error` | 出力上限での打ち切りや規定時間超過。本文を短くする |
| 401 | `invalid_api_key` | `authentication_error` | キーなし・不一致。`WWW-Authenticate: Bearer` を付ける |
| 404 | `model_not_found` | `invalid_request_error` | 選択した経路では使えないモデル ID |
| 404 | `endpoint_not_found` | `invalid_request_error` | 未提供の経路。音声認識が無効な場合を含む |
| 405 | `method_not_allowed` | `invalid_request_error` | 未対応のメソッド |
| 413 | `payload_too_large` | `invalid_request_error` | 本文のバイト数超過 |
| 415 | `unsupported_media_type` | `invalid_request_error` | リクエストまたはファイルの Content-Type が未対応 |
| 429 | `queue_full` | `rate_limit_error` | 待ち行列満杯または受付制限 |
| 500 | `inference_error` | `server_error` | 推論、音声変換、その他の内部処理の失敗 |
| 503 | `not_ready` | `server_error` | ロード中、ワーカー復旧中、停止処理中 |
| 504 | `timeout` | `server_error` | 待ち時間を含む処理期限超過 |

429 と 503 には `Retry-After` を正の整数秒で返します。音声会話では自動再試行による古い返事の再生を避けてください。

## 7. 運用と遅延

- 推論担当プロセスごとにモデルを 1 回だけ読み込み、初回推論を済ませます。既定は同時推論 1 件、待ち 3 件、先着順。待ち行列で 30 秒を超えた要求は 504 とし、推論に入れません。HTTP 応答処理から推論を分離し、推論中もヘルスチェックに応答してください。
- サーバー側の要求全体の期限は合成 170 秒、認識 40 秒。クライアントの期限はそれぞれ 180 秒、45 秒です。プロキシが先に切断しないようにします。切断時は待ち行列から除去し、実行中は中断を試みます。中断できない場合は結果を破棄し、実処理が終わるまで同じ実行枠を再利用しません。
- 初期設定例は `VOICE_API_KEY`（必須）、`ENABLE_ASR=false`、`MAX_CONCURRENCY=1`、`MAX_QUEUE=3` です。キー未設定なら起動を失敗させます。異なるホスト間では HTTPS を使い、必要な送信元だけに公開します。開発環境の平文 HTTP はループバックに限定します。[OWASP の REST API 指針](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html)を参照してください。
- 認証情報はヘッダーに限定し、本文、音声、認識結果、声の指示、認証キー、例外中の入力値をサーバーやプロキシのログ・一時ファイルに残しません。ボディーの上限は分割転送時にも適用します。利用者が指定した URL やファイルパスから音声を取得しません。
- ログに残す項目はリクエスト ID、経路、ステータス、モデル ID、待ち時間、推論時間、音声秒数、総所要時間などです。サーバーの CPU/GPU、実装、精度、初回起動時間を報告してください。ウォームアップ後の同じ例文で 10 回測定し、中央値・最大値と実時間係数（合成処理秒数 ÷ 出力音声秒数）を示してください。実時間係数 1 未満を目標にし、実測できなければ未測定と明記してください。
- v1 では通常の HTTP 応答を優先します。将来ストリーミングを追加する場合は、モデルからの逐次出力とクライアントの逐次再生を別途設計し、最初の再生可能な音声が届くまでの時間を計測してください。

## 8. 任意の拡張　日本語音声認識

`ENABLE_ASR=true` の場合に限り、[音声認識 API](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)と同じパスに [Haas-ja-v1.5](https://huggingface.co/third-intelligence/Haas-ja-v1.5-ONNX) を追加します。CPU での実装例は ONNX INT8、`mode=intended` です。無効時は依存ライブラリや重みを要求せず、認証済みの呼び出しに 404 を返します。

`POST /v1/audio/transcriptions` は `multipart/form-data` で本文全体が最大 1 MiB。以下の各フィールドは 1 回まで。未定義のフィールドを拒否します。

| フィールド | 条件 |
| --- | --- |
| `model` | 必須。`haas-ja-v1.5` |
| `file` | 必須。`audio/wav` の RIFF/WAVE、16 kHz、モノラル、非圧縮 PCM16LE。1〜320,000 サンプル、最大 20 秒 |
| `language` | 省略時 `ja`。`ja` のみ |
| `response_format` | 省略時 `json`。`json` のみ |

ヘッダーと実データ長を検証し、正しくない形式や 0 サンプルを 400 とします。クライアントは手元の 16 kHz PCM を WAV に包んで送ります。成功応答は `{"text":"こんにちは"}`、無音や発話なしは 200 `{"text":""}` です。拡張を有効にすると利用者の発話が別ホストへ送られるため、利用者への案内と参加者ごとの同意範囲を確認してください。

~~~bash
curl --fail --silent --show-error --max-time 45 \
  -H "Authorization: Bearer ${VOICE_API_KEY}" \
  -F 'model=haas-ja-v1.5' -F 'language=ja' \
  -F 'file=@input-16k-mono.wav;type=audio/wav' \
  "${VOICE_API_BASE_URL}/audio/transcriptions"
~~~

## 9. 受入試験

このフォルダから Python 3.10 以上で実行します。標準ライブラリだけを使います。キーは安全な方法で環境変数へ渡してください。

~~~bash
export VOICE_API_BASE_URL='http://127.0.0.1:8000/v1'
python3 smoke.py --pcm
# 音声認識も実装した場合
python3 smoke.py --pcm --asr
~~~

同梱テストは稼働確認、認証、モデル一覧、本文や声の指定に関する入力エラー、WAV 合成と指定した拡張を確認します。**次の項目は実装側で追加検証してください。**

- 同じ `input` に「落ち着いた低い声でゆっくり話す」と「明るく高めの声で軽快に話す」を別々に指定する。モデルの `instruct` が各 `instruction` と一致し、`text` が `input` だけであることを確認する。並列実行時にも指示が混ざらないこと。
- 声の指定が成功した直後でも、`instruction` の未指定・空文字・空白のみ・501 文字、`voice` の未指定・`custom` 以外をそれぞれ推論前に 400 で拒否する。500 文字の有効な指示は受理する。
- 同じ本文を異なる指示で実際に合成し、説明を読み上げないこと、日本語の読み、声質と話し方の違いを試聴する。保存するのは依頼者向けのテスト用サンプルに限る。
- 省略時の MP3 をデコードできること。既知の波形で PCM の符号、サンプルレート、バイト順を検証し、1 秒で 48,000 バイトになること。
- 100 文字と 101 文字、誤ったキー、未対応モデル、過大リクエスト、キュー満杯、タイムアウトを検証する。強制した障害で期待どおりの HTTP ステータスと JSON が返ること。
- 待ち中・推論中の切断後も次の要求に正しい音声が返ること。処理中もヘルスチェックが通り、秘密値や会話内容がログにないこと。
- 認識を実装した場合は有声、無音、破損 WAV、誤ったレート、上限超過を検証する。認識を無効にした構成でも TTS が動作すること。

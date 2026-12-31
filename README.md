# 🍁 Kaede

Kaede は Discord のチャンネルやフォーラムのスレッドで使える AI チャットボットです。会話中にモデルを切り替えたり、よく使う依頼をコマンドにしたり、決まった時刻にタスクを実行したりできます。

任意の学習機能 **GROWTH** を有効にすると、ボットはサーバー内のテキストや音声の会話から手順を学びます。[検証に合格した手順](#自分の学習を管理する)は、同じボットが参加する全サーバーで、誰への回答にも役立てます。**学習や成長の報告はコマンドで求めたときだけ**表示します。

| やりたいこと | 読むところ |
| --- | --- |
| 初めてボットを動かす | [セットアップ](#セットアップ) · [プロバイダー別の設定](#プロバイダー別の設定) |
| Discord から操作する | [スラッシュコマンド](#スラッシュコマンド) · [ボイスチャット](#ボイスチャット) · [自分の学習を管理する](#自分の学習を管理する) · [成長を管理する](#成長を管理する) |
| 返信先や使える機能を調整する | [会話と権限の設定](#会話と権限の設定) · [プロンプトとツールの拡張](#プロンプトとツールの拡張) |
| 学習を設定する | [GROWTH の設定](#growth-の設定) · [実行上限と再試行](#実行上限と再試行) · [AI 利用量と推定費用](#ai-利用量と推定費用) · [ワークスペースの自己改修](#ワークスペースの自己改修) |
| ボットを運用する | [対話設定・バックアップ](docs/management.md) · [複数ボットと常駐運用](#複数ボットと常駐運用) · [トラブルシューティング](#トラブルシューティング) · [開発](#開発) |

## セットアップ

### 1. 実行環境を用意する

[Node.js 24](https://nodejs.org/ja/download) と Git を用意します。Linux では x86_64 または aarch64、`/usr/bin/python3`（標準ライブラリのみ）、[Landlock](https://docs.kernel.org/userspace-api/landlock.html) ABI 3 以上が必要です。成長機能を使う場合は Linux を選んでください。

```sh
git clone https://github.com/mizushino/kaede.git
cd kaede
npm ci
```

### 2. Discord の準備とプロバイダーの選択

1. [Discord Developer Portal](https://discord.com/developers/applications) で **新しいアプリケーション** を作成し、**Bot** で **Message Content Intent** を有効にします。
2. **Bot → Token** でトークンを取得し、次の初期設定で入力できるようにします。チャットや Git にトークンや API キーを載せないでください。
3. **OAuth2** で `bot` と `applications.commands` を選びます。チャンネルの閲覧・送信・履歴の閲覧、ファイルの添付、リアクションの追加を許可します。スレッド内でも送信する場合はその権限も追加し、生成した URL からサーバーに招待します。
4. 下表から AI プロバイダーを選びます。対話画面で必要な項目を指定できます。

| `AGENT_PROVIDER` | 認証とオプション |
| --- | --- |
| `codex`（新規作成時の既定） | [Codex](#codex) |
| `claude` | [Claude](#claude) |
| `antigravity` | [Antigravity CLI](#antigravity-cli) |
| `copilot` | [GitHub Copilot](#github-copilot) |
| `acp` | [汎用 ACP](#汎用-acp) |

### 3. 対話形式でボットを作成する

Kaede のルートで次のコマンドを実行します。

```sh
npm run setup
```

初めてボットを作成するときは、最初にボット名を入力します。ここでは `sakura` とします。登録済みのボットがある場合は、メニューから「新しい Bot を作成」または変更したいボットを選びます。

端末では **↑ ↓ で選び、Enter で確定**します。選択中に ← を押すと前の質問に戻ります。入力中も `:back` で前に戻り、Ctrl+C または `:cancel` で中止できます。

`npm run setup -- sakura` のように名前を直接指定することもできます。登録済みなら再設定に進みます。未登録なら新規作成の確認で「はい」を選んで続行します。既定の「いいえ」のまま Enter を押すと中止します。

新規作成で既定の Codex と CLI 認証を使う場合、[基本設定は 4 区分、計 11 問](docs/management.md#対話例)です。AI、Discord、会話スタイル、機能の順に進みます。[モデル名](docs/management.md#ai-とモデルの選択)や性格は一覧から選べます。候補にないモデル名は「その他（手入力）」で指定できます。

新規作成時に Discord Bot トークンを入力すると、Discord API でアプリの所有者を確認し、**Bot 管理者に自動登録します**。チーム所有のアプリではチームの所有者を登録します。トークンやキーの入力は表示されません。

既定ではメンションと返信に応答し、会話履歴をサーバー内で共有します。ツールの承認は手動で、ボイスチャットと成長は無効です。

**最後の確認画面では「保存する」を選んで Enter を押します。既定の「中止する」のまま確定すると保存されません。** 基本設定を変更するには「項目を選んで修正する」、推論レベルや回答言語、ローカル Git などを変更するには「[詳細設定を編集する](docs/management.md#保存前の確認と詳細設定)」を選びます。編集後は確認画面に戻ります。

**新規作成ではワークスペース専用のローカル Git 履歴が既定で有効です。** 保存時に `workspace/sakura/` の[初期ファイル](docs/management.md#保存先と起動)（既定で 5 件）をコミットします。GitHub への接続や送信は行いません。性格や回答形式には公開できる内容だけを書いてください。認証情報と管理設定は `.kaede/sakura/` に分けて保存します。

### 4. 診断して起動する

```sh
npm run login -- sakura  # CLI 認証の場合のみ
npm run doctor -- sakura
AGENT=sakura npm start
```

[専用ホームでのログイン](#linux-での-cli-ログイン)はボットごとに行います。`doctor` はオフラインで設定と実行環境を確認します。起動後は Discord で `/stats` を実行し、ボットにメンションを付けて話しかけてください。

### 設定変更とバックアップ

| 操作 | コマンド |
| --- | --- |
| 登録済みボットを一覧表示 | `npm run list` |
| 変更する項目を選んで再設定（保存後に手動で再起動） | `npm run setup -- sakura` |
| 認証情報を含む設定とワークスペースを保存 | `npm run backup -- sakura` |
| 最新の保存分を復元 | `npm run restore -- sakura` |

**バックアップ・復元の前に対象を停止**してください。バックアップは平文で、ログイン用ホームや学習データを含みません。[管理ガイド](docs/management.md)に対話例、復元対象と対象外をまとめています。

## スラッシュコマンド

Discord で `/` を入力し、Kaede のコマンドを選びます。表の `<引数>` は必須、`[引数]` は任意です。記号自体は入力しません。

`/restart`、`/function`、`/schedule` は `BOT_ADMIN_IDS` に登録したユーザー専用です。未設定の場合は使用できません。`/watch` と単独メッセージの `!watch mention` などは、登録がある場合は同じ管理者、未設定時はチャンネル管理権限を持つユーザーが使えます。GROWTH の管理者は `GROWTH_ADMIN_IDS` で指定します。Bot・Webhook の投稿は会話や設定変更の対象外です。

### 会話とモデル

| コマンド | 動作 |
| --- | --- |
| `/stats [days]` | 日本時間の今日を含む直近 1〜90 日（既定 7 日）の利用統計と応答モードを本人だけに表示。長い内訳は `stats.txt` で添付 |
| `/context` | 会話開始後に現在のコンテキスト使用量を確認 |
| `/scope [mode]` | [会話履歴の共有範囲](#応答モードと会話履歴)を本人だけに表示。Bot 管理者は `server`、`channel`、`global`、`default` に変更可能 |
| `/clear` | 現在の会話セッションをリセット。GROWTH の記憶は保持 |
| `/model list` | 選択中のプロバイダーで利用できるモデルを一覧表示 |
| `/model get` | 現在のモデルと推論レベルを確認 |
| `/model set [model_id] [effort]` | モデルや推論レベルを変更。`/model set effort:high` で現在のモデルのまま推論レベルだけを変更。選択肢は `low`、`medium`、`high`、`xhigh` |
| `/restart [env]` | PM2 管理時は再起動し、`env` でボットを切り替え可能。通常起動時はプロセスを終了 |

### ボイスチャット

ボットごとに有効化できます。**通常のボイスチャンネルで誰か1人が `/voice join` を実行すると、途中参加者を含む通話参加者の声を自動で認識します。** Bot と、以前の停止設定が残っている人は除きます。ステージチャンネルや DM には対応していません。

開始時の案内は `/voice join` を実行した本人だけに表示します。通話チャットには投稿しません。通話開始後に新しい人が入ったときは、通話チャットに文字起こし・AI への送信・履歴の扱いと停止方法を案内します。途中参加時に投稿できなければ、新しい参加者の自動認識を見送ります。

**管理者が `/voice leave` を実行すると、ボットがそのサーバーの通話から退出し、参加者全員の音声認識と読み上げが終了します。** 自分の声を送信したくないときは、Discord でマイクをミュートするか通話から退出してください。

**声で話しかけると音声だけで、テキストで話しかけるとテキストだけで返事をします。** 音声の返事は通話の参加者全員に聞こえます。音声の合成や再生に失敗した場合も、返事やエラーをチャットには投稿しません。処理状況は `/voice status` で確認できます。

**TTS サーバーがなくても、ボットのホストで Irodori-TTS v5 を使えます。** 音声合成 API の URL が未設定なら、最初の `/voice join` でローカルの音声認識と音声合成を起動し、最後の通話が終わると両方を停止します。HTTP の待ち受けポートは不要です。

ローカル音声合成は Linux x86_64 では Vulkan、[Jetson Orin](#jetson-orin-での音声合成) では CUDA（実験的対応）を試します。利用できる GPU 版がない場合は CPU を使います。GPU での起動や合成に失敗すると、CPU で 1 回再試行し、以降は CPU を使います。すべての通話が終わった後、次の通話開始時に再び GPU を試します。音声認識は CPU で処理します。

ボットごとに [Irodori-TTS v5 の外部 API](docs/voice-api/README.md) を指定すると、その接続先を優先します。音声認識は常にボットのホストの CPU で行います。

| コマンド | 動作 |
| --- | --- |
| `/voice join` | 今いる通話にボットを呼び、参加者の音声認識を開始。自分の音声認識がオフなら再開します。入室時の自動読み上げはありません |
| `/voice leave` | このサーバーの通話からボットを退出させる。`BOT_ADMIN_IDS` の管理者専用。未設定ならサーバー管理権限が必要 |
| `/voice status` | 現在の声と音量を本人だけに表示。ローカル合成の起動後は GPU・CPU のどちらを使用中か、通話中は自分の受信・音声認識・AI の応答・合成・再生の進み具合とエラーも表示 |
| `/voice set <voice>` | このサーバーで使う声を `voice1`、`voice2`、`voice3`、`custom` から選択。外部音声合成 API 専用。権限は `/voice leave` と同じ |
| `/voice volume <percent>` | このサーバーの読み上げ音量を 1〜100% の整数で設定。ローカル合成・外部 API の両方に対応。権限は `/voice leave` と同じ |
| `/voice history [page]` | GROWTH に保存された自分の発話・返事と振り返り状況を、新しい順に本人だけに表示。退出後も通話先のチャットから確認可能 |

声と音量は通話に入る前でも変更・確認できます。設定はサーバーごとに保存され、再起動後も有効です。

- `/voice set voice:voice3` を実行すると、次の返事から `voice3` で話します。読み上げ中の返事の声は変わりません。ボットの既定の声を選ぶと `CONFIG_DIR/voices.json` の上書きを解除できます。
- `/voice volume percent:70` でボットの読み上げ音量を 70% に下げます。再生中でも変更でき、参加者全員に反映されます。`/voice volume percent:100` で元の音量に戻り、`CONFIG_DIR/volumes.json` の上書きを解除できます。自分にだけ大きく聞こえるときは、Discord でボットの個別音量を下げてください。

1 サーバーにつき同時に 1 チャンネルで使えます。移動・退出するとその人の受信は止まり、音声認識の対象者がいなくなるか 10 分間発話がないとボットも退出します。同時に受信できるのは最大 8 人分です。発話は約 0.4 秒の無音または最長 20 秒で区切ります。音声認識の順番待ちは直近 3 件までで、30 秒を超えて待っている発話はスキップします。

**ボットが話している途中でも話しかけられます。** 話しかけただけでは読み上げは止まりません。ボットが確認の質問を読み始めたら、選択肢の読み上げ中でも声で答えられます。ボットの声がマイクに入る場合は、ヘッドホンを使うか、Discord のエコー除去を有効にしてください。

Copilot に独自のモデル接続先（`COPILOT_PROVIDER_BASE_URL`）を設定している場合、ボットが通話に参加するか本人が `/voice join` で認識を再開すると、最初の返事を早めるために会話履歴を同じ接続先で先読みします。現在の共有範囲の会話を一時的に複製し、出力上限を 1 トークンに設定して処理後に複製を削除します。入室時の読み上げや学習記録の追加はありません。先読み中に発話やチャットが届くと、先読みを中断して会話を優先します。効果は接続先のプロンプトキャッシュに依存し、先読みの入力にも利用料金がかかる場合があります。

音声は話者ごとにローカルでストリーミング認識します。無音が約 0.12 秒続くと先に認識結果を計算し、発話の区切りまでに話が続いたらその結果を破棄して認識を続けます。会話用 AI には確定した結果だけを渡します。ストリーミング用のモデルがない場合や処理が追いつかない場合は、発話全体を一括認識します。

Copilot が音声の依頼を処理中に、同じ通話で同じ人が続けて話すと、確定した発話を [Steering](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/steering-and-queueing) で処理中のセッションに送ります。たとえば「明日の天気は？」に「やっぱり今日」と続けると、次にモデルを呼ぶときに訂正が届きます。すでに始まったツールの実行は続きます。処理の終了に間に合わなかった発話は、Copilot が次のターンで扱います。

別の人の発話やテキストが先に並んでいる場合、確認や承認の回答待ち、モデルや会話設定の変更時は通常の順番で処理します。確認質問への回答はその質問に直接渡します。Copilot 以外のプロバイダーでは、従来どおり発話を順番に処理します。

音声では、短い発話も含めて AI が会話の流れから返事の必要性を判断します。相づちや独り言などで返事を見送ったことも `/voice status` で確認できます。

AI は発話の内容に応じて、読み上げの割り込み、順番待ち、停止を選びます。相づちなどで AI が返事を見送った場合は、今の読み上げが続きます。

| 発話の例 | AI の操作 | 読み上げの動作 |
| --- | --- | --- |
| 「やっぱり今日の天気を教えて」 | `send_message`（既定） | 合成・再生中の返事と待機中の続きを取り消し、新しい返事ができ次第読み上げます。 |
| 「そのあとで明日の分も教えて」 | `send_message` に `interrupt: false` を指定 | 先に受け付けた音声がすべて終わってから、続けて読み上げます。 |
| 「ちょっと待って」「もういいよ」 | `stop_speaking()` | 新しい返事をせずに、同じ通話の合成・再生中と待機中の音声を止めます。聞き取りは続きます。 |

停止のタイミングは AI が発話を受け取ってツールを呼んだときです。実行中の作業やツールの処理は続きます。

**管理者の準備**

1. Linux で通常のセットアップに加え、Python 3.10 以上と venv、Bash、curl、sha256sum、tar、gzip を用意します。セットアップ時に `python3` のバージョンに応じて NumPy と ONNX Runtime の対応版を自動で選びます。ローカル合成は x86_64 または arm64、glibc 2.34 以上に対応します。通話の開始には対象チャンネルの「チャンネルを見る」「接続」「発言」権限が必要です。途中参加時の案内や承認依頼には「メッセージを送信」を許可し、履歴の参照やリアクションにも必要な権限を付けてください。
2. ローカル合成には `npm run voice:setup` を実行します。認識・合成用のファイルを共有の `.voice/` に取得し、定型文で動作を確認します。新規導入時の目安は約 2.6 GiB です。x86_64 では CPU 版と Vulkan 版の両方を取得します。GPU を使うにはホストに Vulkan ドライバーと `libvulkan.so.1` が必要です。外部 API だけを使うホストでは `npm run voice:setup -- --asr-only` で認識だけを準備できます。
3. `npm run setup -- wakaba` の「変更する項目」で「ボイスチャット」を選び、ローカル合成（`local`）、外部 API（`api`）、無効（`off`）のいずれかを選びます。`VOICE_ENABLED` は `"1"` で有効、`"0"` または未設定で無効です。
4. 外部 API を使う場合は `https://voice.example/v1` のように末尾が `/v1` の URL を指定し、必要なら次の非表示の入力欄に音声 API 専用キーを入力します。先頭の `Bearer ` はボットが付けます。HTTP ではキーと返答本文が暗号化されないため HTTPS を推奨します。ローカル合成に戻すと、保存済みの URL、キー、外部 API の声の設定が削除されます。
5. 外部合成では接続先の API が対応する声を選びます。`custom`（初期値）は声の説明文を使い、`voice1`、`voice2`、`voice3` はサーバーの登録音声を使います。ここで選んだ声はボットの既定値として `policy.json` の `VOICE_API_VOICE` に保存します。
6. 保存後は `npm run doctor -- wakaba` でオフライン診断、`npm run voice:check -- wakaba` で実際の設定による定型文の合成・Opus 変換・認識を確認します。接続できてからボットを再起動します。

URL は `.kaede/wakaba/policy.json` の `VOICE_API_BASE_URL`、キーは `.kaede/wakaba/.env` の `VOICE_API_KEY` に保存されます。管理用バックアップにもキーが含まれます。接続先を変更すると以前のキーは削除されます。API 接続に失敗したときの自動切り替えはありません。

**旧版からの移行**　ローカル合成を使っていたホストでは `npm run voice:setup` を再実行してからボットを再起動してください。GPU 用の追加設定は不要です。旧モデルの保存先 `.voice/tts/` は参照せず、自動削除もしません。外部 API が [API 仕様](docs/voice-api/openapi.yaml) に対応し、`GET /v1/models` に `irodori-tts`（優先）または `irodori-tts-v5-small` がある場合は、そのまま使えます。

**Irodori-TTS v5 で感情や間を付ける**

ローカル合成でも外部 API でも、通話での返事と聞き返しにだけ AI が[発話タグ](https://github.com/Aratako/Irodori-TTS/blob/main/docs/inference.md#tags)を付けます。次の例のように、セリフに短い英語の自由タグと必要な範囲タグを挿入し、絵文字を除いて音声合成に渡します。

```text
[shy] 今日は<emphasis>本当に</emphasis>ありがとう。[pause] <whisper>ここだけの話だけど、すごく嬉しかったんだ。</whisper>
```

範囲タグは `whisper`、`emphasis`、`soft`、`fast`、`slow`、`stress`、`forceful` の 7 種類です。先頭の自由タグがないときは `[calm]` を補います。長文を分割するときは各部分に先頭タグを付け、区切りをまたぐ範囲タグを閉じて開き直します。通常のチャットにはこの指示を付けません。GROWTH の音声履歴にはタグを除いたセリフを保存します。

**音声と会話データの扱い**

- [Haas-ja-v1.5 の公式 ONNX INT8 版](https://huggingface.co/third-intelligence/Haas-ja-v1.5-ONNX) で日本語を認識します。ローカル合成では GPU 版の [speech.cpp v0.20.3](https://github.com/nyosegawa/speech.cpp/releases/tag/v0.20.3) と CPU 版の [irodori-cpu v0.2.1](https://github.com/nyosegawa/irodori-cpu/releases/tag/v0.2.1) が、同じ [Irodori-TTS v5-Small の 4 ステップ蒸留版](https://huggingface.co/dena-ai/Irodori-TTS-v5-Small-PDD-4step) の [GGUF ファイル（Q8_0）](https://huggingface.co/sakasegawa/Irodori-TTS-v5-Small-PDD-4step-GGUF) を使います。合成と認識は別プロセスで動き、読み上げを中断しても聞き取りは続きます。
- 合成言語は日本語です。ローカル合成と外部 API の `custom` は [voice/description.txt](voice/description.txt) の声の説明文をボット間で共有します。外部合成では返答本文を `POST /v1/audio/speech` に送ります。`custom` では `irodori-tts` に `voice: "none"` と `voice_caption`、`irodori-tts-v5-small` に `voice: "custom"` と `instruction` を送ります。登録音声では説明文を送信しません。
- ボットは音声ファイルを保存しません。利用者の音声は合成 API には送りません。発話の文字起こしは Discord に自動投稿せず、通常のチャットと同じ AI・履歴・学習処理に渡します。GROWTH が有効なら発話と返信も学習対象です。プロバイダー側の保存や利用料金は契約に従います。
- GROWTH は認識した発話と再生に成功した返事を、発話者ごとの学習記録に保存します。途中の返事や、聞き返しに対する本人の回答も会話順に残します。操作の承認や、URL・トークンなどを検出した内容は対象外です。AI による振り返りを有効にすると、保存内容が設定先の AI に送られます。
- 旧版で自分の音声認識を停止した人は、本人がそのサーバーで `/voice join` を実行するまで対象外です。以前の設定ファイル `CONFIG_DIR/voice-opt-outs.json` を読み込めないときは通話の開始を見送ります。現在の `/voice leave` では個人の停止設定を作成しません。
- `/voice history` は実行したボイスチャンネルの履歴を表示します。通常のテキストチャンネルで実行すると、今いる通話の履歴を表示します。「振り返り済み」には、確認した結果、新しい手順を採用しなかった会話も含みます。通話先のチャットで `/growth forget` を実行すると、そのチャンネルの自分の音声履歴とテキストを含む学習データが削除されます。
- 音声とテキストは `/scope` で確認できる範囲で会話を共有します。`server` では同じサーバーでチャットの続きを声で話せます。`channel` では通話先のボイスチャンネル内のチャットと共有します。`/voice join` を実行した場所は問いません。退出後も続きから会話できます。`/watch` はテキストへの反応だけを制御します。
- 音声でもチャットと同じツール、スキル、権限設定を使います。発話の認識結果に基づき操作が行われるため、自動承認の設定を確認してください。
- 会話中の聞き返し（`ask_user`）も音声だけで行います。話しかけた本人が声で答えてください。安全のために必要な操作の承認や実行確認には、従来どおりチャットのリアクションで回答してください。
- 読み上げでは URL、コードブロック、メンションなどを省き、長い返事を短く区切ります。音声の返事にファイルは添付できません。ファイルやコードが必要な場合はテキストで依頼してください。
- ローカル合成でも外部 API でも、タグを含めて 1 回の合成が 100 文字以内になるように区切ります。

**返事が聞こえないとき** は、`/voice status` で自分の音声認識がオンになっていることを確認してから話しかけ、1 秒ほど間を空けてください。呼びかけの言葉は不要です。自分の音声認識がオフの場合は、自分で `/voice join` を実行してください。ボットの再起動後は、誰か1人がもう一度ボットを呼んでください。

- `/voice status` で音声の受信から再生までの進み具合とエラーを確認します。再生済みならボットの発言権限と Discord の出力先、ボットの個別音量やミュートを確認します。
- ボットに音声が届かず、話しても自分のアイコンに緑の枠が出ないときは、マイクのミュートと「音声・ビデオ」の入力デバイス、入力モードを確認します。PC では [Discord のマイクテスト](https://support.discord.com/hc/ja/articles/360020641332) で声が返ることを確認し、「テストを中止」を押してから通話で話してください。テスト中の声は通話に送られません。
- ほかの人には聞こえる場合でも、ステレオの左右が逆相だとモノラル変換で声が消えることがあります。ボットは打ち消しを検出すると片側の音声を使います。Discord から無音フレームだけが届いた場合と、音声パケットを読み取れなかった場合は、`/voice status` で区別できます。
- 管理者はログの `[Voice]` で通話ごとの処理段階を確認できます。通話終了時の `[Voice] ASR` には認識方式ごとの件数と、発話の区切りから認識結果を受け取るまでの待ち時間（順番待ちを含む平均・最大）を記録します。音声・発話本文・参加者の ID はこのログに含めません。話者情報だけ届いている場合は、ボット側の UDP 通信も確認してください。[Discord の音声配信設定](https://docs.discord.com/developers/topics/voice-connections#media-sink-wants)を使い、音声認識を有効にしている人の音声をリクエストします。

**応答が遅いとき** は `npm run voice:check -- wakaba` で対象ボットの合成と一括認識の時間を計測できます。ボット名を省いた `npm run voice:check` はローカル合成を使います。ローカル合成で GPU と CPU のどちらが選ばれたかは、計測結果や `npm run doctor -- wakaba` の診断結果で確認できます。CPU によっては短い一文でも合成に十数秒以上かかります。実際の通話では会話用 AI の待ち時間も加わります。

`npm run voice:check -- --asr-only` でストリーミング認識が使えるか確認できます。以前の認識モデルを使用中なら `npm run voice:setup -- --asr-only` を再実行し、ボットを再起動してください。

#### Jetson Orin での音声合成

1 台で Kaede と Irodori を動かす場合は、最初に次のコマンドで Linux の隔離機能を確認してください。Kaede 本体と音声ワーカーの両方に **Landlock ABI 3 以上**が必要です。

```bash
python3 -c 'import ctypes as c; print("Landlock ABI", c.CDLL(None, use_errno=True).syscall(444, 0, 0, 1), "errno", c.get_errno())'
```

ABI が 3 未満のときはセットアップを続行できません。`-1 errno 38` は実行環境で Landlock のシステムコールが使えない状態です。[JetPack 7.2.2](https://developer.nvidia.com/embedded/jetpack/downloads/archive-7.2.2) の Jetson Linux 39.2.2 標準カーネルは Landlock を組み込んでいます。移行する場合は、[Orin Nano の公式手順](https://docs.nvidia.com/jetson/orin-nano-devkit/user-guide/latest/setup_bsp.html)を確認し、既存のデータをバックアップしてください。新しい環境でも上のコマンドで確認してください。

Jetson Orin（Tegra234）では [JetPack に対応した CUDA 開発環境](https://docs.nvidia.com/jetson/orin-nano-devkit/user-guide/latest/setup_cuda.html)（`nvcc`、cuBLAS 開発ファイル）、CMake 3.20 以上、C++17 コンパイラー、Make を用意します。通常のセットアップで [speech.cpp v0.20.3](https://github.com/nyosegawa/speech.cpp/blob/v0.20.3/docs/install.md) と対応する ggml を取得し、Orin 向けに CUDA 版をビルドします。上流でも CUDA 版は未検証です。初回はメモリ消費を抑えるため並列数 1 でビルドし、次回から生成した実行ファイルを再利用します。

```bash
npm run voice:setup
.voice/irodori/cuda/speech devices
npm run voice:check
```

`devices` の `CUDA0` はデバイスの検出結果です。実際の合成に GPU が使われた場合は `voice:check` に「ローカル GPU」と表示されます。「ローカル CPU」の場合はセットアップ時の警告、GPU のデバイス権限、空きメモリを確認してください。Bot の設定で合成先に「ローカル」を選び、変更後は Bot を再起動します。

### チャンネルごとの応答

| コマンド | 動作 |
| --- | --- |
| `/watch all` | すべての通常メッセージに反応 |
| `/watch mention` | ボットへのメンションと返信に反応 |
| `/watch keyword [keywords]` | メンションと返信に加え、キーワードを含む投稿に反応。例として `/watch keyword keywords:かえで,Kaede` |
| `/watch off` | メンションと返信を含めて自動応答を停止。スラッシュコマンドは利用可能 |
| `/watch reset` | このチャンネルの上書きを解除し、ボットの既定値に戻す |

### スケジュールと関数

| コマンド | 動作 |
| --- | --- |
| `/schedule add <cron> <channel> <prompt> [description]` | 指定チャンネルで依頼を定期実行。毎朝 9 時なら `cron` に `0 9 * * *` を指定（日本時間） |
| `/schedule list` | 登録したタスクと ID を確認 |
| `/schedule remove <id>` | 指定したタスクを削除 |
| `/function list` | インストール済みの関数を一覧表示 |
| `/function info <name>` | ファイル名を指定してソースを表示（先頭 1,800 文字まで） |
| `/function delete <name>` | 指定した関数ファイルを削除 |

`ENABLE_SCHEDULE_TOOLS=0` で `/schedule`、`ENABLE_FUNCTION_TOOLS=0` で `/function` と、それぞれに対応する AI 管理ツールを無効にできます。どちらも既定は有効です。スケジュール管理を無効にしても登録済みの有効な予約は実行されます。[独自のコマンド](#カスタムプロンプト)も追加できます。

### 自分の学習を管理する

[GROWTH を有効にしたボット](#growth-の設定)では、最初の依頼から自動で学習を始めます。参加登録や手順の承認は不要です。`/growth` はサーバー内のチャンネルとスレッドで使えます。**操作結果は実行した本人だけに表示されます。**

**教えた手順の共有範囲**

たとえば、サーバー A で「今後は天気を箇条書きで」と教えると、サーバー B で別の人が同じボットに「明日の天気は？」と聞いたときにも、その希望を考慮します。同じサーバーの別のチャンネルやスレッド、通話でも同様です。DM や別のボットには引き継ぎません。

話題と希望が明確な短い依頼はその場で検証し、合格すれば次の関連する質問から参照します。追加の AI 呼び出しや `/growth run` は不要です。質問、複数の希望を含む長文、Discord 操作の検証が必要な依頼などは通常の振り返りに回します。早めに振り返る場合は教えたチャンネルで `/growth run` を使ってください。振り返りで採用した手順も同じ範囲で参照します。

手順の確認・保管・取り消し・削除は、**教えた本人が元のチャンネルやスレッドで**行います。反映を止めるには `/growth memory` で対象の ID を確認し、`/growth memory action:archive id:対象のID` で保管します。ほかの人が教えた手順は自分の一覧には表示されません。

| コマンド | このチャンネルでの自分の学習 |
| --- | --- |
| `/growth run` | 未処理のやり取りを今すぐ振り返る |
| `/growth status` | 直近の成長日記と採用した手順の効果を確認 |
| `/growth rollback` | 最後に採用した会話の手順を取り消す |
| `/growth memory [action] [id] [page]` | 手順と ID を一覧表示。`archive` で保管、`restore` で検証して復元 |
| `/growth compare [enabled]` | 手順を使う場合と使わない場合の比較設定を確認。`true` で有効化、`false` で無効化 |
| `/growth recover` | 学習ファイルが破損したときに手順と例題を複製から復旧 |
| `/growth forget` | このチャンネルでの自分の学習データと手順の複製を削除。次の対象依頼から新たに記録 |

**会話から手順を覚える例**

1. 同じチャンネルで「合計 1 2」「合計 2 3」と依頼します。
2. 定期処理を待つか、`/growth run` を実行します。`/growth memory` で採用された手順を確認できます。
3. 「合計 5 8」のように数値を変えて試し、回答に 👍 や 👎 を付けて評価します。

### 成長を管理する

`GROWTH_ADMIN_IDS` に登録した Discord ユーザーが、ボットの全サーバーを対象に以下の管理操作を行えます。Discord のサーバー管理者にも ID の登録が必要です。未設定なら管理用 CLI を使います。管理者も `/growth status` や `/growth memory` で確認できるのは、実行したチャンネルでの自分の記録だけです。

| コマンド | 管理用 CLI | 動作 |
| --- | --- | --- |
| `/growth progress` | `npm run growth -- progress` | 4 週間の計画、未解決の課題、自己改修レビュー、実験、集計日記を確認 |
| `/growth monthly [month]` | `npm run growth -- monthly` | 会話、評価、トークン、推定費用の月間集計を表示 |
| `/growth dashboard [month]` | `npm run --silent growth -- dashboard > growth.html` | 月間集計と日別の内訳を Discord で本人だけに Markdown 表示。CLI ではオフライン用 HTML を保存 |
| `/growth doctor` | `npm run growth -- doctor` | 設定、空き容量、DB、実験・コミットの残り枠を診断。自己改修が有効なら Git と隔離テスト環境も確認 |
| `/growth pause` | `npm run growth -- pause` | 振り返りや実験を停止し、進行中の推論結果を破棄 |
| `/growth resume` | `npm run growth -- resume` | 再開し、次回の処理で未処理分を再試行 |

対象月は `YYYY-MM` 形式で、既定は当月です。例として `/growth monthly month:2026-04` と `npm run growth -- monthly 2026-04` は同じ月を集計します。

`/growth pause` の状態は再起動後も続きます。通常会話、学習対象のやり取りの記録、採用済み手順の検索と本人による管理は継続します。完了済みのコミットは取り消しません。

## 会話と権限の設定

### 応答モードと会話履歴

`RESPONSE_MODE` は `mention`（既定）、`all`、`keyword`、`off` から選びます。[`/watch`](#チャンネルごとの応答) で変更したチャンネルでは `CONFIG_DIR/watch.json` の設定が優先されます。

```dotenv
RESPONSE_MODE=keyword
RESPONSE_KEYWORDS=かえで,Kaede
SESSION_SCOPE=server
```

キーワードはカンマ区切りで、大文字と小文字を区別せず部分一致で判定します。`/watch keyword` でキーワードを省略すると `RESPONSE_KEYWORDS` が使われます。

サーバー内で `/scope` を実行すると、現在の共有範囲を確認できます。`BOT_ADMIN_IDS` に登録した人は、次の操作でそのサーバーの設定を変更できます。

| コマンド | テキストと音声で共有する会話履歴 |
| --- | --- |
| `/scope mode:server` | 同じサーバーの全チャンネル・スレッドで一つの履歴を使う（既定） |
| `/scope mode:channel` | チャンネル・スレッドごとに分け、その中の全員で共有する |
| `/scope mode:global` | 同じ Bot で `global` を選んだサーバー全体で一つの履歴を使う |
| `/scope mode:default` | そのサーバーの指定を解除し、Bot の `SESSION_SCOPE` に戻す |

たとえばサーバー A と B で会話を続けるには、両方で `/scope mode:global` を実行します。すべてのサーバーで共通にするには、Bot の設定を `SESSION_SCOPE=global` にします。個別の指定があるサーバーではそちらが優先されます。DM と定期実行は共有対象外です。

**非公開チャンネルや通話で話した内容も、同じ履歴を使う人への返答や通話の読み上げに含まれることがあります。** `global` では別のサーバーにも伝わる可能性があります。参加サーバーが後から増えると、それまでの `global` の会話も文脈に入ります。共有を解除しても、過去の発言は元の範囲に残ります。

変更は次の依頼から有効です。処理中や順番待ちの依頼は元の範囲で処理します。設定は `CONFIG_DIR/session-scopes.json` に保存され、再起動後も有効です。範囲ごとの履歴は移動・統合せず、元の範囲に戻すとその会話を再開できます。以前の GROWTH の個人セッションも共有履歴には取り込みません。

GROWTH の有無にかかわらず会話の共有範囲は同じです。学習記録と `/voice history` は引き続きチャンネル・利用者別です。[採用した手順](#記録と削除)は同じ Bot の全サーバー・全利用者の記録から検索します。

`/clear` と `/model set` は現在の共有範囲全体に適用されます。DM では本人、`channel` では `/watch` と同じ権限の人、`server` と `global` では Bot 管理者だけが変更できます。モデルや推論レベルの変更は以降の新しい依頼に適用されます。

`/model set` では `model_id` と `effort` の少なくとも一方を指定してください。`model_id` だけを指定すると推論レベルの個別指定は解除されます。`effort` は Copilot、Claude、Codex の対応モデルで使えます。現在の Antigravity と汎用 ACP には推論レベルを渡していません。

`/clear` の処理中に届いた同じセッション宛ての依頼は、処理が終わるまで待機します。失敗すると元の会話が残ることがあります。Codex、Antigravity、汎用 ACP では、Kaede が再開に使う ID を削除します。プロバイダー側の保存履歴は別途管理してください。再開時に通信障害が起きても、履歴の自動削除は行いません。

履歴を共有する場合も、通常の返信先は受信チャンネルに固定します。[管理者用の Discord REST API](#自作関数から-discord-rest-api-を呼ぶ) は他のチャンネルも操作できます。テキストでの確認質問には、依頼者本人が同じチャンネルやスレッドに回答をそのまま投稿できます。たとえば地域を聞かれたら「東京」と送ってください。同じボットから複数の質問が届いている場合は、答えたい質問に直接返信してください。選択肢のリアクションも使えます。[音声での聞き返し](#ボイスチャット)には声で答えてください。回答を新しい会話や学習対象として重複処理しません。定期実行や単体 MCP など依頼者を特定できない場合は確認質問を開始しません。

通常の投稿では、本文と一緒にチャンネル ID（`channelId`）、投稿 ID（`messageId`）、Discord のユーザー名（`username`）とユーザー ID（`userId`）を AI プロバイダーに渡します。Discord の返信には元の投稿 ID（`replyToMessageId`）も付きます。カスタムコマンドでは実行者のユーザー名と ID を渡します。定期実行や未送信の下書きにはユーザー ID を付けません。

音声での依頼では、`send_message` は読み上げを受け付けるとすぐに `{ success: true, channelId, voiceQueued: true, messagesSent: 0, messageIds: [] }` を返します。`voiceQueued` は受付を示し、再生結果は `/voice status` で確認できます。中断した返事は再生済みの返事として学習履歴に記録しません。添付（`imagePath`）は使えません。Discord の投稿 ID は発行されず、`/stats` の送信メッセージ数（`↑sent`）にも加算しません。

`interrupt` は音声用の省略可能な真偽値です。省略時と `true` は割り込み、`false` は順番待ちです。`stop_speaking()` は音声での依頼にだけ使えます。引数は不要で、音声を停止した場合は `{ success: true, stopped: true }`、すでに読み上げが終わっている場合は `{ success: true, stopped: false }` を返します。

テキストでの依頼では、`send_message` の入力の `messageId` は返信先です。送信成功時には、ボット自身の `username` と `userId`、送信先の `channelId`、実際に送った先頭の投稿の `messageId` と全件の `messageIds`（送信順）を JSON で返します。自分の返信を編集するときはこの送信結果を使います。過去の投稿を `get_messages` で探す場合は `isSelf` が `true` の投稿から本文を照合します。[編集の実行には管理者権限が必要です。](#自作関数から-discord-rest-api-を呼ぶ)

どのプロバイダーでも、チャットへの長文の投稿は 2,000 文字以内に分割し、先頭だけに返信先、末尾だけに画像を付けます。送信数は Discord の受領確認ごとに加算します。一部だけ届いた場合やツール実行後の中断時には、自動再実行を止めて操作の重複を防ぎます。

Copilot が通常のテキスト会話でツールを使わずに返答を終えた場合は、同じ会話の中で一度だけ `send_message` の実行を促します。音声で返事を見送ったときや、送信中・送信済み・保留中・送信失敗の場合は対象外です。

添付ファイルは 1 メッセージ合計 32 MiB まで、取得時間は合計 30 秒までです。後続の依頼を待つ間は下書きと添付を保持し、後続の添付を取得できなくても元の返信を再検討します。処理後に削除し、異常終了などで残った `kaede-incoming-<UUID>_*` 形式の受信ファイルは起動時と 1 時間ごとに確認して 24 時間経過後に削除します。

### ツールの承認

`PERMISSION_AUTO_APPROVE` は、プロバイダーから Kaede に届く承認要求の扱いを決めます。確認が必要な場合は Discord の ✅ / ❌ で回答します。待ち時間は `USER_RESPONSE_TIMEOUT_MS` で指定し、既定は 300,000 ミリ秒です。

Copilot は確認質問と承認の回答を待つ間、応答タイマー（`COPILOT_TURN_TIMEOUT_MS`、既定 10 分）を止めます。すべての回答待ちが終わると残り時間から再開し、依頼を中断すると未回答の質問も取り消します。

| 設定 | 動作 |
| --- | --- |
| 未設定、`*`、`all` | すべて自動承認 |
| `PERMISSION_AUTO_APPROVE=` | すべて確認 |
| `PERMISSION_AUTO_APPROVE=shell,write` | シェル実行と書き込みだけ自動承認し、他は確認 |

`BOT_ADMIN_IDS` に Discord ユーザー ID をカンマ区切りで指定すると、承認リアクションは管理者だけが行えます。未設定なら Bot 以外のユーザーが回答できます。[Codex](#codex) など各プロバイダーの独自の承認設定も確認してください。

スラッシュコマンドの権限制限は AI ツールの利用者制限とは別です。会話経由の関数管理やスケジュール管理を許可しない場合は `ENABLE_FUNCTION_TOOLS=0` や `ENABLE_SCHEDULE_TOOLS=0` を設定してください。

### ファイルの分離

管理対象のボットは次の配置で動きます。`workspace/sakura/` 全体が編集対象です。

| 保存先 | 用途 |
| --- | --- |
| `workspace/sakura/` | `WORKSPACE_DIR`。会話設定、指示、関数、スキル、資料、テスト、専用 Git 履歴 |
| `.kaede/sakura/` | `CONFIG_DIR`。管理設定 `policy.json`、認証用 `.env`、チャンネル上書き、スケジュール |
| `.kaede/sakura/home/` | ボット専用の CLI ログイン先 |
| `.kaede/sakura/memory/` | チャンネル・利用者別の学習記録 |
| `.kaede/sakura/growth-control/` | 利用量、集計、提案と実験の管理 DB |
| `.kaede/sakura/tmp/` | `TEMPORARY_DIR`。添付ファイルなどの一時データ |

この README の `KEY=value` 表記は設定名と値を示します。管理対象のボットは `setup` から変更できます。手動編集する場合は、`policy.json` に `{"RESPONSE_MODE":"mention","GROWTH_ENABLED":"0"}` のように値を文字列で指定します。トークンやキーは `.kaede/sakura/.env` に保存します。`config.json` で権限・送信先・実行上限は変更できません。

Linux では起動時に Landlock で読み書きを制限し、適用できない場合は停止します。ボット間で保存先を共有したり、別のボットのディレクトリを内包したりしないでください。

- 通常会話用の AI プロセスには、自分のワークスペース、一時領域、対象 CLI の認証とキャッシュ用の領域を割り当てます。GROWTH の推論用プロセスには専用の一時領域を使います。どちらも Discord トークン、管理設定、個人の学習ファイル、GitHub CLI のログイン先に直接アクセスできません。
- AI プロセスは実行に必要なライブラリや Kaede 本体を読み取れます。利用するプロバイダー自身の認証は使えます。ネットワークや Docker ソケットへのアクセスは別途制限してください。管理者用 CLI は通常の OS 権限で動きます。
- ローカル合成で Vulkan 版または Jetson Orin 用 CUDA 版を使える環境では、ボット本体と GPU 合成プロセスに、GPU の検出と計算に必要なデバイスへのアクセスを許可します。音声認識と CPU 合成のプロセスにはこの許可を付けません。
- Linux 以外では通常会話での OS レベルの分離が働きません。GROWTH と追加関数の実行には Linux が必要です。

## プロバイダー別の設定

`AGENT_PROVIDER` で接続先、`AGENT_MODEL` で起動時のモデルを選びます。`setup` で新規作成するときの既定は Codex です。既存のボットで `AGENT_PROVIDER` が未設定の場合は、引き続き Copilot を使います。各 SDK は [package.json](package.json) の `optionalDependencies` に含まれ、使用するプロバイダーの SDK を起動時に読み込みます。Antigravity と汎用 ACP の CLI は別途用意します。

### Linux での CLI ログイン

`npm run login -- Bot名` を実行すると、設定したプロバイダーの CLI が起動します。ブラウザで承認し、コードの入力を求められたら同じ端末に貼り付けてください。コードやログイン用 URL はチャットで共有しないでください。

```sh
npm run login -- kaede
npm run doctor -- kaede
```

- 保存先は `.kaede/kaede/home/` です。コマンドがボットごとに作成し、ログイン中だけ `HOME` などを切り替えます。設定済みの `AGENT` を使う場合は `npm run login` だけで実行できます。
- Claude、Codex、GitHub Copilot、Antigravity に対応します。SSH 接続時は Codex のデバイス認証と Antigravity のブラウザを自動で開かないモードを選びます。
- API キーや独自の接続先を設定済みの場合、CLI ログインは不要です。認証方式は `npm run setup -- kaede` で変更します。汎用 ACP は接続先の CLI の認証手順に従ってください。
- ログインには標準の CLI を使用します。実行ファイルの上書き設定はボット実行時に適用されます。`doctor` は保存先を確認します。認証の有効性は実際の応答で確認してください。

### GitHub Copilot

`AGENT_PROVIDER=copilot` では、CLI ログインか、Copilot Chat と Copilot Requests を利用できる [GitHub トークン](https://github.com/settings/personal-access-tokens/new)を `GITHUB_TOKEN` に設定する方法を選べます。

CLI 認証には `copilot` コマンドが必要です。見つからない場合は [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) をインストールしてください。

**独自のモデル接続先を使う場合（BYOK）** は `GITHUB_TOKEN` を空にし、`COPILOT_PROVIDER_BASE_URL` と `AGENT_MODEL` を指定します。ローカルの Ollama への接続例です。

```dotenv
COPILOT_PROVIDER_BASE_URL=http://localhost:11434/v1
COPILOT_PROVIDER_TYPE=openai
AGENT_MODEL=llama3
```

| 設定 | 用途 |
| --- | --- |
| `COPILOT_PROVIDER_TYPE` | `openai`（既定）、`azure`、`anthropic` |
| `COPILOT_PROVIDER_API_KEY` | 接続先が認証を要求する場合の API キー |
| `COPILOT_TURN_TIMEOUT_MS` | Copilot の 1 回の処理を待つ時間。既定は 600,000 ミリ秒（10 分）。`policy.json` に `"COPILOT_TURN_TIMEOUT_MS": "900000"` を設定して再起動すると 15 分になります。質問や承認の回答待ちは含みません |
| `COPILOT_MAX_CONTEXT_WINDOW_TOKENS` | 入出力の合計上限 |
| `COPILOT_MAX_PROMPT_TOKENS` | 入力上限。履歴圧縮の判断で優先される値 |
| `COPILOT_BACKGROUND_COMPACTION_THRESHOLD` | バックグラウンドで圧縮を開始する使用率（0〜1） |
| `COPILOT_BUFFER_EXHAUSTION_THRESHOLD` | 圧縮の完了を待つ使用率（0〜1） |

入力上限は合計上限以下にします。たとえば合計 262,144、入力 245,760 にすると出力用に 16,384 トークン残ります。両方を指定して入力上限が合計を超えると、セッションの作成を中止します。

### Claude

`AGENT_PROVIDER=claude` では `ANTHROPIC_API_KEY` を設定するか、`npm run login -- kaede` で Claude Code にログインします。

| 設定 | 用途 |
| --- | --- |
| `AGENT_MODEL` | モデル名。例として `sonnet`、`opus` |
| `AGENT_REASONING_EFFORT` | `low`、`medium`、`high`、`xhigh` |
| `AUTO_COMPACT_THRESHOLD` | 自動圧縮を開始する使用率。`0.7` で 70% |
| `CLAUDE_COMMAND` / `CLAUDE_ARGS` | Claude Code の実行ファイルと追加引数。既定で SDK 同梱の実行ファイルを選択 |
| `CLAUDE_PERMISSION_MODE` | `default`（既定）、`acceptEdits`、`plan`、`dontAsk`、`auto`。`bypassPermissions` は無効 |
| `CLAUDE_ALLOWED_TOOLS` / `CLAUDE_DISALLOWED_TOOLS` | 自動許可するツールと禁止するツールをそれぞれカンマ区切りで指定 |

### Codex

`AGENT_PROVIDER=codex` では `CODEX_API_KEY` を設定するか、`npm run login -- sakura` で Codex CLI にログインします。

| 設定 | 用途 |
| --- | --- |
| `CODEX_MODELS` | `setup` と `/model list` のモデル候補をカンマ区切りで上書き |
| `AGENT_REASONING_EFFORT` | `minimal`、`low`、`medium`、`high`、`xhigh` |
| `CODEX_BASE_URL` / `CODEX_PATH` | OpenAI 互換の接続先と Codex 実行ファイルのパス |
| `CODEX_SANDBOX_MODE` | `workspace-write`（既定）または `read-only` |
| `CODEX_APPROVAL_POLICY` | `never`（既定）または `on-failure` |
| `CODEX_NETWORK_DISABLED` / `CODEX_WEB_SEARCH_DISABLED` | それぞれ非空の値でネットワーク、組み込みウェブ検索を無効化。`0` も非空なので、解除するには空にする |
| `CODEX_AUTO_COMPACT_TOKEN_LIMIT` | 自動圧縮のしきい値をトークン数で指定 |
| `CODEX_CONFIG_JSON` | CLI の追加設定を JSON で指定 |

Codex の承認要求は Discord で処理できません。`on-request` と `untrusted` は入力待ちを避けるため `never` に切り替わります。`PERMISSION_AUTO_APPROVE=*` または `all` の場合も `never` です。書き込みを抑えるには `CODEX_SANDBOX_MODE=read-only` を指定します。

### Antigravity CLI

`AGENT_PROVIDER=antigravity` では [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) の `agy acp` をワークスペースで起動します。`agy acp --help` を確認し、`npm run login -- Bot名` でログインします。初回は `AGENT_MODEL` と `ANTIGRAVITY_APPROVAL_MODE` を空にできます。

- `ANTIGRAVITY_COMMAND` で実行ファイルを指定します。未指定時は `.kaede/bin/agy`、次に `PATH` 上の `agy` を探します。Linux で専用の場所に置いた場合は絶対パスを指定してください。
- `ANTIGRAVITY_ARGS` に追加引数をスペース区切りで渡します。`acp` は自動で付きます。
- `ANTIGRAVITY_APPROVAL_MODE` で CLI のセッションモードを選びます。Kaede に届いた承認要求には `PERMISSION_AUTO_APPROVE` も適用されます。

### 汎用 ACP

`AGENT_PROVIDER=acp` で Agent Client Protocol 対応の CLI を接続します。`ACP_COMMAND` に実行ファイルのパスを指定し、使う CLI の認証を済ませます。

| 設定 | 用途 |
| --- | --- |
| `ACP_ARGS` | スペース区切りの引数。既定は `--acp` |
| `ACP_NAME` / `ACP_DISPLAY_NAME` / `ACP_ICON` | 識別名、表示名、アイコン。既定は `acp`、`ACP`、🤖 |
| `ACP_STATE_SUBDIR` | `TEMPORARY_DIR` 内の状態保存先。既定は `acp-sessions` |
| `ACP_APPROVAL_MODE` / `ACP_PROMPT_HEADING` | 初期セッションモード（既定は `default`）と承認時の見出し |
| `ACP_CONTEXT_WINDOW` | コンテキスト長。既定は 1,048,576 トークン |
| `ACP_AUTH_ERROR_MATCH` | 認証エラーを判定する部分文字列。既定は `authentication` |
| `ACP_ENV_<NAME>` | CLI に渡す追加の環境変数。`ACP_ENV_API_KEY` は `API_KEY` として渡す |

## GROWTH の設定

成長機能は既定で無効です。`npm run setup -- sakura` の「成長」で[利用レベル](docs/management.md#成長)を選び、保存後にボットを再起動します。成長機能の管理者の初期値は Bot 管理者と同じです。管理者や AI の接続先、実行時刻などを変えるには詳細設定を開きます。設定名には引き続き `GROWTH_` を使います。

```dotenv
GROWTH_ENABLED=1
GROWTH_ADMIN_IDS=
```

管理操作を Discord から行う場合は `GROWTH_ADMIN_IDS` に管理者の Discord ユーザー ID をカンマ区切りで指定します。ボットが応答する全サーバーのチャンネルとスレッドで、[学習対象のやり取り](#記録と削除)を自動で記録します。

**有効化や AI の送信先変更の前に、管理者から利用者へ記録の範囲、保存期間、送信先と、手順が全サーバーで使われることを知らせてください。** 管理者以外の人が教えた手順も回答に影響します。組織ごとに学習内容を分けたい場合は、それぞれ別のボットを使ってください。

**GROWTH の定期処理はチャンネルや DM に成長報告を投稿しません。** 成長日記と集計結果は [`/growth` または CLI](#成長を管理する) から確認します。運用上のエラーはログに残ります。

### 処理を選ぶ

| 設定と既定値 | 動作 |
| --- | --- |
| `GROWTH_CRON="0 3 * * *"` | 毎日午前 3 時に振り返りを実行。`off` で定期処理を止め、記録・検索と手動の振り返りを継続 |
| `GROWTH_TIMEZONE=Asia/Tokyo` | 定期処理、日別集計、実験・コミットの上限を適用するタイムゾーン |
| `GROWTH_REFLECT_WITH_AI=1` | 記録したやり取りを AI で振り返る。`0` でローカルのルールだけを使い、自主練習も停止 |
| `GROWTH_CURIOSITY_ENABLED=1` | 似た依頼の共通手順を探し、週間目標と 4 週間の計画を立てる |
| `GROWTH_TRAINING_ENABLED=1` | 好奇心と AI 振り返りが有効なら、会話がない日も 1 日 1 回自主練習 |
| `GROWTH_SOURCE_ENABLED=0` | `1` で[ワークスペースの変更案](#ワークスペースの自己改修)を定期作成。専用の Git 履歴が必要 |

定期処理が重なった回はスキップします。`GROWTH_ENABLED=0` に戻して再起動すると、ボットの学習と定期処理が停止し、`/growth` の登録も外れます。管理者が明示的に実行する CLI は独立して動きます。

### AI の接続先と送信内容

既定では通常会話の `AGENT_PROVIDER` と認証を使います。振り返りごとに別のセッションを作成し、Discord の送信ツールは渡しません。モデルは起動時の `AGENT_MODEL`、空ならプロバイダーの既定値を使います。会話中の `/model set` は反映されません。

| 目的 | 設定 |
| --- | --- |
| 通常会話と同じ設定を使う | `GROWTH_MODEL`、`GROWTH_CHAT_URL`、`GROWTH_API_KEY` を空にする |
| 同じ認証でモデルを変える | `GROWTH_MODEL` だけを指定する |
| 別の AI を使う | `GROWTH_CHAT_URL` に Chat Completions 互換の完全な URL、`GROWTH_MODEL` または `AGENT_MODEL` にモデル名を指定。認証が必要なら `GROWTH_API_KEY` を設定 |

専用 URL に通常会話の認証情報は送りません。失敗時に別の接続先へ自動で再送することもありません。

- **会話の振り返り**では未処理の質問・返信・訂正の本文、評価、手順などを送ります。ローカル処理から AI に切り替えた場合や接続先を変えた場合も、保存済みの未処理分を新しい送信先で自動処理します。
- **自己改修**ではコミット済みのテキスト、集計件数、整理候補、実験の教訓、目標などを送ります。自己改修を有効にすると、`GROWTH_REFLECT_WITH_AI=0` でも AI を呼び出します。

### 記録と削除

応答対象の投稿と音声での依頼、対応を確認できた返信、実行失敗、本人による 👍・👎 と返信での訂正を記録します。DM、他ボットの発言、応答対象外の投稿や他人による評価は対象外です。URL やトークンなどを検出した入力を除外しますが、完全な検出は保証できません。**機密情報を扱う場合、テキストの自動応答は `/watch off` で止めてください。通話では、管理者が `/voice leave` でボットを退出させたことを確認してから話してください。**

学習用の会話本文を文字数で切り詰めることはありません。経験、手順、日記、会話の集計は日数や件数で自動削除しません。データが増えるため、管理者は保存先のアクセス権と空き容量を定期的に確認してください。

| データ | 保存先と保持範囲 |
| --- | --- |
| 個人の経験と成長日記 | `CONFIG_DIR/memory/<bot ID>/<channel ID>/<user ID>.json` にチャンネル・利用者別に保存 |
| 会話の手順と例題 | 本人の学習ファイルに保存。隣に `.memory` の複製を保存 |
| ボット全体の集計日記と日別集計 | `CONFIG_DIR/growth-control/local.sqlite` に保存。会話本文や個人 ID、管理者の目標原文を含まない |
| 実験と計画 | 同じ DB に直近 200 件の実験履歴、利用量、計画を保存 |

GROWTH が別の人やチャンネルの学習記録を参照するときは、話題に合う手順と今回の入力での計算結果を AI に渡します。個人の学習ファイルから元の会話履歴、音声履歴、例題、成長日記を渡すことはありません。通常の会話履歴は [`/scope` の設定](#応答モードと会話履歴)に従って共有します。手順を教えた人の権限は引き継ぎません。Discord 操作には依頼者本人の権限と通常の承認設定が適用されます。

**非公開のチャンネルや通話で教えた内容も、元の場所を閲覧できない人や別のサーバーの人への回答に反映されることがあります。** 共有範囲の指定は表現によって検出できないため、公開できない内容を手順として教えないでください。

次の手順は、教えた本人が元のチャンネルで依頼したときだけ参照します。

- 「このチャンネルだけ」「ここだけ」「私だけ」などの指定を検出した手順
- 過去の回答や訂正をそのまま引用した手順
- 複製から復旧し、元のやり取りが残っていない手順

`/growth forget` は削除したいチャンネルやスレッドごとに実行します。本人の学習ファイルと複製が消え、その記録の手順は全サーバーで検索対象から外れます。次の対象依頼から新しく記録します。共有の会話履歴は残ります。履歴のリセットには、それぞれの共有範囲で `/clear` を使います。Discord の投稿、通常のログ、外部サービスの履歴、バックアップは別管理です。

定期処理では、届いたばかりの依頼は回答を最大 5 分待ってから振り返りの対象にします。失敗が判明した依頼と手動の `/growth run` はすぐに処理できます。後から返信や失敗が届けば、その依頼を再検討します。👎 の取り消しや 👍 への変更は、まだ開始していない自己改修に反映します。すでに実行した処理は取り消しません。

### 手順の自動採用と停止

1. 未処理の経験は件数を問わず振り返りの対象です。[実行時間の上限](#実行上限と再試行)に達した場合は残りを次回に持ち越します。過去の例題や無関係な挨拶で提案を検証し、安全検査と再現テストを通った新しい手順を自動採用します。
2. 検索語の長さ、評価、最終使用日をもとに、回答に使う手順を最大 3 件選びます。同じ検索語の組み合わせで新版を採用すると旧版を停止します。取り消した手順の再採用を防ぐために、その内容のハッシュを記録します。
3. 天気・価格など時間に依存する手順は 7 日、その他は 90 日で利用を一時停止し、次の振り返りで自動再検証します。訂正や低評価で停止した手順は自動再開しません。次の振り返りで別の手順を学習できます。
4. このチャンネルで自分が教えた最新の手順を単独で使った別々の回答に、自分の 👎 が 2 件以上付き、👍 より多くなると手順を直前の状態に戻します。共有の会話履歴は維持します。手動で取り消す場合は `/growth rollback` を使います。別の人やチャンネルから参照した手順への評価は、元の学習記録を変更しません。

### 効果の見方

`/growth status` では、このチャンネルでの自分の依頼について、採用前に検索語が一致した場合と採用後に手順を使った場合を比較します。ここでの習得が 0 件でも、ほかの人やチャンネルから学んだ手順を回答に使うことがあります。`/growth compare enabled:true` を選ぶと、手順が 1 件だけ一致した場合に約 20% の確率で利用を見送り、両条件の結果を比較できます。既定は無効です。

| 指標 | 計算方法 |
| --- | --- |
| 応答成功率 | 結果が分かる依頼のうち、失敗の記録がない割合 |
| 好評率 | 評価された回答のうち、👍 が付いた割合 |
| 訂正率 | 結果が分かる依頼のうち、本人の訂正があった割合 |

比較の片方が 5 件未満なら参考値と表示します。質問の難しさや履歴も影響します。月間集計には定期処理で読めた経験が入り、再実行や評価の変更で重複加算しません。手順を 1 件だけ使った回答への評価が月に 5 件以上あるときは、好評の見込みと実測値も比較します。

### 目標と自主練習

管理者が `GROWTH_OBJECTIVES` に書いた目標を優先します。好奇心が有効な場合は、直近 7 日間の実行失敗率、訂正率、低評価率から改善したい項目を選び、翌週に変化を振り返ります。4 週間で原因の特定、解決方法の比較、別の入力での確認、効果の振り返りを進めます。

`/growth progress` では、回答や処理の失敗、不確かな回答、訂正、対応できなかった依頼、低評価、繰り返す作業を課題別に確認できます。記録した経験から 1 依頼あたり最大 1 件を推定し、定期処理のたびに集計し直します。集計には定型の分類と件数、優先度に基づく方針だけを残します。後から付けた評価や `/growth forget` も次回の集計に反映されます。

自主調査では発生回数と影響の大きさに対し、実装や保守にかかる手間を分類ごとの目安で見積もります。関連する手順があれば先に見直します。新しい道具は、繰り返しの需要があり、既存の道具で代替できないと判断した場合に比較対象に加えます。

課題は調査、実装と比較、採用待ち、採用後の観察を経て見直します。採用前に同じ課題が 2 件以上あり、観察期間と必要件数を満たしたうえで採用後の発生がなくなれば、解決済みとして扱います。再発時は新しい分だけを数えます。変更を復元したときは、その変更による解決判定も解除します。管理者目標の変更や解除は次回処理から反映し、古い計画は終了します。

自主練習では実際の会話やファイルを使わず、訂正の反映、意図の確認、回答形式、文脈の引き継ぎ、不確かな情報の説明、依頼範囲を守れるかを 18 問で確認します。練習結果は件数の上限なく保存します。結果はこの問題セットでの成績です。モデルの重みは変更しません。

[`growth/keywords.json`](templates/default/growth/keywords.json) で手順を使うきっかけ、[`procedures.json`](templates/default/growth/procedures.json) で手順の説明、[`interests.json`](templates/default/growth/interests.json) で関心のある話題と優先度を編集できます。管理者の目標や実際に起きた問題を優先し、それらがない週に興味と保守を交互に扱います。採用済みの手順は編集時に書き換わりません。

Discord 用の手順を学習対象にするには、`growth/keywords.json` に `reaction`（リアクション）、`edit`（自分の投稿の編集）を登録します。`lurk` は閲覧だけを依頼されたときの会話方針です。GROWTH はリアクションと編集の新しい手順を採用する前に、現在の関数を架空の投稿で検証します。関数が壊れていれば採用を保留し、修正後の振り返りで再検証します。実際の操作の失敗が記録された事例は、その操作の成功例に使いません。

`growth/interests.json` の任意項目で、改善方針と振り返りを設定できます。省略した項目に[初期値](templates/default/growth/interests.json)を使います。

```json
{
  "exploration": ["documentation", "combine"],
  "evaluation": "speed",
  "strategy": "reuse",
  "questions": { "context": { "impact": 5, "effort": 2, "upkeep": 1 } },
  "review": { "days": 7, "minSamples": 5, "metric": "balanced" },
  "cooldownDays": 14
}
```

- `exploration` には `simplify`（整理）、`documentation`（資料）、`coverage`（検証）、`combine`（機能の組み合わせ）から重複なしで 1〜4 件を指定します。一巡するまでは未選択の中から選びます。採用後に効果のあった探索を優先し、同条件なら試行数の少ない課題を優先します。重複する関心事は最も高い優先度にまとめます。
- `strategy` は `balanced`（既定）か `reuse` です。`reuse` は自主探索で新規の関数ファイルを増やさず、既存の手順や機能を見直します。`questions` は影響 `impact`、実装の手間 `effort`、保守の負担 `upkeep` を各 1〜5 で指定します。
- `review` は採用確認後の観察期間 `days`（1〜21 日）、採用前後に必要な件数 `minSamples`（5〜100 件）、評価指標 `metric` を指定します。`balanced` は比較可能な指標を総合し、`accuracy` は訂正率、`usefulness` は低評価率、`reliability` は対象関数の失敗率を使います。データがなければ加点しません。
- `cooldownDays`（7〜56 日）は提案を見送った探索や効果のなかった探索を休む期間です。新たな失敗や訂正、管理者の指定は優先します。`evaluation` は合格案の比較に `smallest`（既定）か `speed` を指定できます。管理者の `GROWTH_EVALUATION` が優先され、合格条件、権限、実行上限、自動復元の基準は変更できません。

`growth/exercises/*.json` を有効にすると、追加教材を 1 日最大 12 問、別の実験枠で採点します。点数は参考値です。標準の 18 問や自動採用の合格条件には影響しません。

<details>
<summary>練習の判定と実験枠</summary>

- 17 問以上正解すると応用に進み、応用で 12 問未満なら基礎に戻ります。
- 苦手な項目で別の手順を試し、その項目で正解数が増えて 3 問すべてに正解し、他の正解も維持できた場合に採用します。後日同じ項目で 2 問以上外すと停止します。
- 自主練習で採用した手順は最長 7 日間、関連する質問にだけ使います。専用 URL や起動時と異なるモデルでの練習結果は会話に反映しません。
- `npm run growth -- train` でも実行できます。1 回に実験 1 枠を使い、通常は AI を 2 回呼び出します。満点なら 2 回目を省きます。

</details>

### 実行上限と再試行

定期処理と GROWTH の変更用 CLI は、ボットごとに実験とコミットの 1 日の枠を共有します。残りの枠は `/growth doctor`、実験履歴は `npm run growth -- history` で確認できます。Discord からの振り返りにも実行時間と再試行の上限が適用されます。

| 設定と既定値 | 上限 |
| --- | --- |
| `GROWTH_MAX_RETRIES=2` | AI や検証環境の一時障害、学習提案の形式不備に対する追加試行回数。間隔を延ばして再試行 |
| `GROWTH_MAX_RUNTIME_MINUTES=30` | 1 回の処理時間（分）。期限後は新しい実験やコミットを開始しない |
| `GROWTH_MAX_EXPERIMENTS=6` | 1 日に検証する候補数。自動退避と自主練習も含む |
| `GROWTH_MAX_COMMITS_PER_DAY=3` | 1 日のコミット数。復元も含む |

AI の学習提案に形式の誤りや存在しない会話への参照があると、振り返りは同じ AI に提案を求め直します。通信障害と合わせて上限に達した場合、対象の会話は未処理のまま残ります。同じチャンネルで `/growth run` を実行すると再試行できます。

ワークスペースの改善に使う集計結果は、処理が成功するまで保持します。一時障害が起きた場合や実行上限に達した場合は次回に持ち越します。`/growth forget` で元の経験を削除すると、その経験の未処理分も削除されます。テストに不合格だった場合はその場で自動再試行しません。

### AI 利用量と推定費用

**GROWTH は AI の呼び出し回数、入力サイズ、トークン数、料金に日次上限を設けません。**利用する AI の入力制限や料金体系は引き続き適用されます。

`/growth monthly` で GROWTH の月間利用量を確認できます。通常会話の利用量は含みません。呼び出し回数には失敗や再試行も含みます。AI が返すトークン数を記録し、応答にトークン数が含まれない場合は入出力のバイト数から推計します。失敗して利用量も応答も取得できなかった場合は「トークン未計測」と表示します。

推定費用も表示するには、`GROWTH_INPUT_USD_PER_MILLION` と `GROWTH_OUTPUT_USD_PER_MILLION` に、入力と出力それぞれの 100 万トークンあたりの米ドル単価を指定してください。使用量不明の呼び出しや単価に含まれない料金があるため、実際の請求額とは異なる場合があります。

## ワークスペースの自己改修

自己改修の対象は **ボット自身の `WORKSPACE_DIR` 全体**です。関数、スキル、プロンプト、設定、説明書などを作成・編集できます。Kaede 本体は変更対象外です。

| 操作 | 対象 | 結果 |
| --- | --- | --- |
| Discord の `/growth run` | 実行したチャンネルでの本人の会話 | 新しい手順を検証し、合格したものを自動採用。共有対象の手順はボット全体で参照 |
| CLI の `npm run growth -- run` | コミット済みのワークスペース | 集計件数をゼロとして変更案の作成を 1 回試す |
| `GROWTH_SOURCE_ENABLED=1` での定期処理 | ワークスペースと会話の集計 | 失敗、訂正、低評価を優先して変更案を作成 |

### 1. ワークスペース専用の Git 履歴を作る

`npm run setup` でボット `sakura` を新規作成すると、既定で `workspace/sakura/` にローカルの Git 履歴を作成します。履歴がない既存ワークスペースでは、`npm run setup -- sakura` の詳細設定でローカル Git を有効にするか、Kaede のルートから次を一度だけ実行します。

```sh
export AGENT=sakura
npm run growth -- init local
git -C workspace/sakura status --short
```

既存のワークスペースで後から Git を有効にした場合は、空のコミットから始まります。**AI に渡せるファイルだけ**を選び、ステージした内容を確認してからコミットしてください。個人情報、認証情報、会話記録、添付ファイルは含めないでください。ファイル名や本文の検査だけでは完全には検出できません。

```sh
git -C workspace/sakura add -- AGENTS.md config.json personality.md
git -C workspace/sakura diff --cached
git -C workspace/sakura commit -m "ワークスペースの初期登録"
```

初期登録済みなら、次のコマンドで 1 回試し、変更案を確認できます。

```sh
export AGENT=sakura
npm run growth -- run
git -C workspace/sakura diff main...growth/sakura
```

### 2. 変更案を確認して採用する

既定では変更案を `growth/<AGENT_NAME>` にコミットし、稼働中の `main` とステージは維持します。採用前に差分とテストを確認してください。最新の自動変更を取り消す場合は `npm run growth -- revert` を使います。

採用する場合はワークスペースで `main` をチェックアウトしていることを確認し、次を実行します。両ブランチが分岐した場合は自動処理が止まります。

```sh
git -C workspace/sakura merge --ff-only growth/sakura
```

定期処理を使うときは初期化後に `GROWTH_ENABLED=1` と `GROWTH_SOURCE_ENABLED=1` を設定し、ボットを再起動します。改修目標は `GROWTH_SOURCE_OBJECTIVE`、空なら `GROWTH_OBJECTIVES` で指定します。新しい問題がない場合、好奇心による自主探索はワークスペースごとに 7 日に 1 回までです。

`setup`、`npm run doctor -- ボット名`、`/growth doctor` では、自己改修の対象ファイル数と未追跡・未コミットの件数を確認できます。対象が 0 件ならワークスペースで `git status --short` を確認し、AI に渡してよいファイルだけを選んでコミットしてください。

### 3. 検証と比較の条件を決める

- シンボリックリンク、別リポジトリ、Git 管理領域、認証ファイル、GitHub Actions のワークフローなどは対象外です。AI に渡すテキストは 1 ファイル 96,000 バイト、合計 384,000 バイトまでです。
- Git の差分と JSON の構文を検査します。JS・TS は追加した回帰テストで変更前に問題が再現し、変更後に解決することと、前後のテスト一式の成功を確認します。
- Docker は不要です。テストにはボットと同じ Node.js（24 以上）、Linux の [Landlock](https://docs.kernel.org/userspace-api/landlock.html) と [seccomp](https://man7.org/linux/man-pages/man3/seccomp_rule_add.3.html)（`libseccomp.so.2`）を使います。`/growth doctor` で「自己改修の隔離テスト環境」にチェックが付くことを確認できます。
- 検査用のコピーを読み取り専用にし、ボットの環境変数を引き継がない別プロセスで実行します。[Node.js の権限制限](https://nodejs.org/api/permissions.html)と OS の制限を併用し、外部通信や子プロセスの起動を禁止します。テスト一式は同じプロセスで実行し、依存関係の追加インストールは行いません。隔離できなければその検証を中止します。
- `GROWTH_CANDIDATES=3`（上限 5）で同じ課題に対する候補数を指定します。各案を別々のコピーで検証し、共通の回帰テストとテスト一式を通った案から選びます。
- `GROWTH_EVALUATION=smallest` は置換前後の合計バイト数、`speed` は隔離プロセスの起動を含む検証時間を優先します。テストのない文書は差分サイズで比較します。
- `npm run growth -- history` で失敗理由、教訓、検証時間を確認できます。失敗した案でもテストを修正すれば再検証できます。悪化して取り消した変更はテストを変えても再採用しません。自動復元を優先した回は新しい改善材料を次回に持ち越します。実験履歴には操作の分類と変更案のハッシュなどを残し、会話やコード本文、エラーログは保存しません。

### 自動採用と復元

**ワークスペース変更の自動採用は既定で無効**（`GROWTH_AUTO_APPLY=0`）です。有効にする場合は `GROWTH_ACCEPTANCE_JSON` でファイルごとの合格条件を指定します。条件は AI の入力やコミットには含めません。機密情報は書かないでください。

<details>
<summary>自動採用の設定例と適用条件</summary>

```dotenv
GROWTH_AUTO_APPLY=1
GROWTH_ACCEPTANCE_JSON='{"functions/counter.ts":{"name":"sum","cases":[{"args":[2,4],"expected":6},{"args":[0,3],"expected":3},{"args":[10,-1],"expected":9}]},"docs/guide.md":{"required":["集計は週単位です。"]}}'
```

- 関数は `functions/` 直下の既存の JS・MJS・TS が対象です。引数を変えずに数値式を返す単一の名前付き関数に限ります。異なる入力を最低 3 組用意し、管理者のテストが変更前に失敗し変更後に全件成功する案を選びます。
- 文書は `docs/` 直下の既存の Markdown・テキストが対象です。指定した平文の行だけを末尾に追加できます。人格やルールを設定するファイルは自動採用しません。
- 追跡ファイルに未コミットの変更がなく、未採用の案もなく、`main` から直接作成した検証済みコミットだけを早送りします。条件に合わない案はレビュー用ブランチに残します。
- 復元用にコミット 1 枠を確保できない場合はレビュー待ちにします。採用後にファイルを再照合し、関数は実ファイルのコピーでも再テストします。不合格なら作業中の変更がないことを確認して復元します。確認中に停止した場合は次の定期実行で未確認の変更を復元します。

</details>

**採用後の自動復元**（既定は `GROWTH_AUTO_ROLLBACK=1`）は `GROWTH_SOURCE_ENABLED=1` の定期処理で判定します。停止するには `GROWTH_AUTO_ROLLBACK=0` を指定します。依頼時点の `main` のコミットごとに集計し、次の条件をすべて満たすと親の内容に戻す新しいコミットを作ります。

1. 変更前後にそれぞれ `GROWTH_ROLLBACK_MIN_SAMPLES=20` 件以上の観測がある（下限 10 件）。
2. 失敗率、訂正率、低評価率のいずれかが `GROWTH_ROLLBACK_DROP_PERCENT=20` ポイント以上悪化し、変更後に該当する事象が 4 件以上ある（下限 10 ポイント）。
3. ボットが記録した自動変更で、`main` と提案ブランチの先頭が一致し、親も記録と一致する。追跡ファイルに未コミットの作業がなく、未採用の提案もない。

通信障害は復元判断から除外します。関数を変更したときは、学習対象の単独の依頼でその関数を実行した場合に限り、相対パスのハッシュと成否を経験に記録します。関数の引数や返り値はこの記録に含めません。失敗率は対象関数を使った依頼、訂正率は対応する返信、低評価率は評価が付いた返信を分母にします。他の関数の失敗に伴う低評価を、正常な関数や文書の復元理由にしません。

復元は履歴を残し、`main` を早送りします。プロセスの再起動は行いません。自動復元や `npm run growth -- revert` で取り消した記録済みの変更は、再採用を防ぐため識別情報を実験履歴の 200 件とは別に保持します。

自己改修の定期処理では、現在の `main` がボットの記録した変更と一致するときに、採用前後の指標と変更後の関数の利用状況を確認します。`/growth progress` で最新の判定と日付を確認できます。標本が足りなければ観察を続け、長期間使われていない関数はアーカイブ候補として表示します。この判定だけでファイルを移動することはありません。

### 継続調査とファイル整理

自己改修と好奇心を有効にすると、複数日にわたる調査と実装を進めます。`GROWTH_PROJECTS_ENABLED=0` で停止できます。採用を検出してから既定で 7 日後に効果を確認し、別の版に変わった場合やデータ不足の場合は判定を保留します。

<details>
<summary>調査に使う資料と外部 URL の制限</summary>

コミット済みの `docs/` と `knowledge/` の Markdown・テキスト、内蔵の手順を使います。調査と実装は別の日に行い、資料を再確認して会話手順、説明書、新しいツールを提案します。新しいツールは `functions/` 直下に置き、ハンドラーとツールの構造を検査します。

`GROWTH_RESEARCH_URL` が空なら外部資料を取得しません。指定すると公開文書 1 件の抜粋を GROWTH の AI に送ります。許可するのは `https://raw.githubusercontent.com/` 上の `discord/discord-api-docs` または `nodejs/node` の、単一のブランチ名・タグ・コミットに続く `doc/`、`docs/`、`developers/` 以下の `.md` と `.mdx` です。リダイレクト、認証、利用者の会話による検索には対応しません。

</details>

`npm run growth -- maintenance` で重複した関数、未使用候補、古い知識や説明書、退避済みファイルを確認します。`GROWTH_STALE_DAYS=90` 日以上更新がなく、Kaede 経由の利用記録もない関数は未使用候補です。直接実行した関数は記録されないため、退避前に確認してください。

```sh
npm run growth -- archive functions/old.ts
npm run growth -- restore functions/old.ts
```

退避先は `.growth-archive/<元の相対パス>.archived` です。どちらも移動案を作り、採用まで稼働ファイルを維持します。自主探索での退避案は内容が同一で古く、他のファイルに名前の参照が見当たらず、移動前後のテストに通った関数に限ります。

### 非公開リポジトリへの送信

GitHub との連携は任意です。`gh` で認証し、`GROWTH_REPOSITORY=所有者/リポジトリ名` を設定します。自動送信する場合はボット専用ホームの `.config/gh` でも認証を確認してください。

| コマンド | 動作 |
| --- | --- |
| `npm run growth -- connect private` | 専用の非公開リポジトリを新規作成して接続 |
| `npm run growth -- connect existing` | 書き込み可能な既存の非公開リポジトリに接続。Fork は対象外 |
| `npm run growth -- push` | 接続先に提案ブランチを送信。`GROWTH_PUSH=1` が必要 |

**送信前に全コミット履歴を確認してください。** `GROWTH_PUSH=1` にするとコミット後の自動送信も有効になります。送信先の ID、非公開設定、書き込み権限を毎回確認します。失敗してもローカルのコミットは残ります。

## プロンプトとツールの拡張

### ボットの話し方とルール

5 種類のプロバイダーで共通のファイルを使います。設定は通常の会話ごとに読み込みます。コマンド登録は起動時です。

| ワークスペース内のファイル | 内容 |
| --- | --- |
| [`config.json`](templates/default/config.json) | 回答言語 `language`（`auto` で相手に合わせる）、回答形式 `replyStyle`、任意の `clarification`（`ask` で先に質問、`suggest` で軽微な不明点に仮定を示して回答） |
| [`AGENTS.md`](templates/default/AGENTS.md) | 会話の基本方針、ワークスペースの使い方、学習用の資料の編集方法 |
| [`personality.md`](templates/default/personality.md) | 性格、口調、表現の好み |
| `prompts/chat.md`（任意） | 基本方針と分けて管理したい追加指示がある場合に作成 |
| [`prompts/schedules/`](templates/default/prompts/schedules/) | 定期タスク管理を有効にしたときに作成。`/schedule add` の `prompt` に `@template:daily` と入力すると、実行時に `daily.md` を読み込む |

通常会話では、Kaede は `AGENTS.md` の `## 会話の方針` から次の同じ階層以上の見出しまでを使います。常に反映したい指示はこの節か `prompts/chat.md` に書いてください。設定や機能を変更するときは `AGENTS.md` の説明を参照するようボットに伝えます。この見出しがない場合、通常会話には `AGENTS.md` の本文を含めません。

Copilot と Codex は指示の重複を避けるため、通常会話では SDK によるプロジェクト指示ファイルの自動読み込みを既定で無効にしています。`.github/copilot-instructions.md` などの指示も会話で使う場合は、必要な部分を `prompts/chat.md` に書いてください。

ボイスチャットを有効にした Copilot では、会話設定と音声の応答ルールをセッションのシステム指示にまとめます。`config.json`、`personality.md`、`AGENTS.md` の会話方針、`prompts/chat.md` は引き続き入力ごとに読みます。使う指示が変わると、次の発話やチャットを処理する直前に同じ ID でセッションを再開します。会話履歴は残り、ボットの再起動や `/clear` は不要です。変更直後の最初の返事は、再開や入力の再処理で時間がかかることがあります。

上の会話設定と指示は各 16 KiB まで、定期タスクの本文は 64 KiB までです。

`npm run doctor -- sakura` は通常会話と同じ条件でファイルを検査します。管理対象の `config.json` や `personality.md` が壊れていたら、`npm run setup -- sakura` で再設定できます。読み取れる設定項目は引き継ぎ、JSON の構文エラーやサイズ超過時は初期値を使います。保存時に原本を `.kaede/.backups/sakura/repair-<時刻>/` に退避します。`AGENTS.md` と `prompts/chat.md` は警告を確認して個別に修正してください。

### カスタムプロンプト

`.github/prompts/`、`prompts/`、`prompts/commands/` の順にワークスペース内の `*.prompt.md` を読み込みます。同名なら後のファイルを優先します。組み込みコマンドと同じ名前は無効化中も予約されています。

初期テンプレートには [`prompts/commands/summary.prompt.md`](templates/default/prompts/commands/summary.prompt.md) が含まれ、`/summary [args]` で要約を依頼できます。以下のように内容を変えて再起動します。

```md
---
name: summary
description: 文章を3行に要約する
argument-hint: 要約したい文章
---

追加された文章を、重要な点から順に日本語で3行にまとめてください。
```

`name` を省略するとファイル名から `.prompt.md` を除いた部分がコマンド名になります。`description` はコマンドの説明、`argument-hint` は引数の説明です。`args` の内容は本文の後ろに追加して AI に渡します。`model` を指定した場合はその依頼だけで指定モデルを使います。

### AI が呼び出せるツール

| 用途 | ツール |
| --- | --- |
| メッセージの送信、履歴の取得、チャンネル一覧、質問 | `send_message`、`get_messages`、`get_channels`、`ask_user` |
| 通話で読み上げだけを停止 | `stop_speaking` |
| 定期タスクの登録、一覧、削除 | `add_schedule`、`list_schedules`、`remove_schedule` |
| 関数の一覧、読み取り、作成・更新、削除、模擬検証、実行 | `list_funcs`、`read_func`、`write_func`、`delete_func`、`verify_func`、`run_func` |

Copilot は SDK のツールを使い、Claude、Codex、Antigravity、汎用 ACP は同梱の MCP サーバーからローカル接続でボットに操作を依頼します。セッションごとの認証を使い、Discord トークンはボット側で管理します。各 SDK や CLI の組み込みツールは、そのプロバイダーの権限設定に従います。

「毎朝 9 時にニュースをまとめて」のように会話から定期実行を依頼できます。登録内容は `CONFIG_DIR/schedules.json` に保存され、再起動時に復元されます。

### 関数を追加する

ワークスペース内の `functions/`に、独立した ESM の `.ts`、`.js`、`.mjs` ファイルを置きます。次の例は、文字列の前後の空白を取り除く `trim_text` ツールを定義します。

```ts
import { z } from 'zod';

export const name = 'text';
export const description = '文字列を整える';

export function createTools(_ctx: unknown) {
  const parameters = z.object({ input: z.string() });
  return [{
    name: 'trim_text',
    description: '文字列の前後の空白を取り除く',
    parameters,
    handler: async (args: unknown) => ({ result: parameters.parse(args).input.trim() }),
  }];
}
```

`write_func` で作成した関数は `run_func` から呼び出せます。Copilot はセッション開始時に関数を登録します。`createTools` に渡すオブジェクトは空です。パラメーターには Zod または JSON Schema を使えます。TypeScript は型を削除して実行できる構文を使ってください。

ファイルは 256 KiB までです。Linux で関数の読み込みと実行をそれぞれ別プロセスに分離し、定義の確認は 3 秒、実行は 10 秒で打ち切ります。ボットの環境変数やワークスペース内の他のファイルは利用できません。ネットワーク通信は遮断していないので、引数に秘密を含めず、導入するコードを確認してください。

### 自作関数を検証する

`verify_func` に架空の引数と期待値を渡すと、隔離ワーカーでハンドラーを実行し、出力が一致するか確認できます。通常の関数は `expected: { result: 値 }`、Discord 操作は `expected: { discord: リクエスト }` を使います。例として、[投稿編集の関数](examples/discord_api.ts) を `functions/discord_api.ts` に置いた場合は次の引数で検証できます。

```json
{
  "filename": "discord_api.ts",
  "tool": "edit_own_message",
  "args": { "channelId": "123", "messageId": "456", "content": "訂正" },
  "expected": {
    "discord": {
      "method": "PATCH",
      "path": "/channels/123/messages/456",
      "body": { "content": "訂正", "allowed_mentions": { "parse": [] } }
    }
  }
}
```

成功時は `{ verified: true, simulated: true }` を返します。ボットの Discord クライアントには送信しません。実際の投稿の存在や操作権限は確認できません。検証ではハンドラー自体が動くので、外部通信などの副作用があるコードは事前に確認してください。

`write_func` で `reaction.ts` の `add_reaction` と `remove_reaction`、または `edit.ts` の `edit_message` か `edit_own_message` を保存する際は、自動で送信先・操作・内容を照合します。`.js` と `.mjs` にも対応します。検証失敗時は以前のファイルを保持します。学習対象に登録した関数は `npm run doctor -- ボット名` や `/growth doctor` で再検証できます。

### 自作関数から Discord REST API を呼ぶ

ツール定義に `discord: 'api'` を指定すると、ハンドラーが返したリクエストをボット本体が実行します。Bot 認証で利用できる [Discord REST API](https://docs.discord.com/developers/reference#authentication) の任意のパスを指定できます。エンドポイントごとのコア改修は不要です。利用できる操作は Discord 側の Bot 権限に従います。ユーザーの OAuth2 認証や Gateway 接続は提供しません。

**実行できる人** は `BOT_ADMIN_IDS` に登録された依頼者です。未設定時は Discord アプリの所有者（チームの場合はチーム所有者）に限ります。Discord から受信した依頼者 ID を使います。定期実行や単体 MCP では使えません。関数ツール全体は `ENABLE_FUNCTION_TOOLS=0` で無効にできます。

管理者の依頼では、別チャンネルへの投稿、メッセージの削除、ロールの変更なども Bot の権限で実行できます。共有ワークスペースの関数は実行前に内容を確認してください。動作確認には読み取り専用の操作やモックを使ってください。

たとえば「このサーバーのロール一覧を取得するスキルを作って」と依頼できます。[examples/discord_api.ts](examples/discord_api.ts) にロール取得と投稿編集の例があります。

```ts
export function createTools() {
  return [{
    name: 'get_bot_profile',
    description: 'ログイン中の Bot のプロフィールを取得します。',
    discord: 'api',
    parameters: { type: 'object', properties: {} },
    handler: () => ({ method: 'GET', path: '/users/@me' }),
  }];
}
```

| ハンドラーの戻り値 | 指定方法 |
|---|---|
| `method` と `path`（必須） | `GET`、`POST`、`PUT`、`PATCH`、`DELETE` と、`/channels/123/messages` のようなパス。ホスト名、`/api/v10`、クエリ文字列は含めません |
| `query` | `{ limit: 5, before: '456' }` のようなオブジェクト。文字列、数値、真偽値を使えます。配列は同名のパラメーターを繰り返します |
| `body` | JSON 本文。ロールの一括更新などでは配列も使えます。GET では省略します |
| `reason` | 監査ログに記録する変更理由 |
| `files` | `[{ name: 'hello.txt', data: 'aGk=', contentType: 'text/plain' }]` のように Base64 で渡します。任意のフォーム名は `key` で指定できます。`appendToFormData: true` で本文の各項目を個別のフォーム値にできます。ワーカー出力全体の上限は 256 KiB です |

1 回の関数実行で 1 件のリクエストを指定できます。Bot 本体が認証とレート制限を管理します。任意の URL、ヘッダー、認証情報、ローカルファイルのパスを通信設定として渡すことはできません。

成功時は `{ success: true, status, data }` が呼び出し元に返ります。本文が空なら `data` は `null`、バイナリなら `{ base64, contentType }` です。本文が 256 KiB を超えるか読み取れない場合は `data: null, truncated: true` を返します。必要なら取得件数を減らしてください。Webhook トークンなどの認証用フィールドは伏せます。GET は回答に必要な情報の取得として扱い、更新系の操作は成功後に追加の返信なしで終了できます。

既存の `discord: 'edit_message'` も同じ管理者権限で使えます。ハンドラーから `{ channelId, messageId, content }` を返すと、依頼を受けたチャンネルで Bot 自身の投稿本文を編集します。`result` も返した場合は、編集成功後にその値を呼び出し元へ返します。

### ボットにリアクション用の関数を作らせる

「この投稿に 🎉 を付けて。必要なら関数を作って、返信は絵文字だけで」と依頼できます。関数ツールが有効なら、ボットは自分のワークスペースにある関数を再利用し、足りない機能を `write_func` で作って `run_func` で実行できます。リアクション用の関数は各ボットが必要に応じて用意します。

関数のツール定義に `discord: 'add_reaction'`（追加）または `discord: 'remove_reaction'`（自分の分を取り消す）を指定します。ハンドラーは `{ channelId, messageId, emoji }` を返します。絵文字は Unicode の絵文字1つ、または `<:wave:123456789012345678>` などのカスタム絵文字です。実装例は [examples/reaction.ts](examples/reaction.ts) にあります。

この 2 種類の操作は一般ユーザーも利用できます。ボット本体が対象と操作を確認し、ログイン済みの Discord クライアントで実行します。処理中の依頼と同じチャンネルまたはスレッドに限り、関数の呼び出し1回につき1件操作できます。単体 MCP からは実行できません。自作関数の `fetch` にトークンは付きません。

Discord が操作を受け付けると、呼び出し元に `{ success: true }` を返します。ハンドラーが `result` も返した場合は、その値を成功時に返します。リアクションだけで応答を終えられ、送信メッセージ数には加算しません。

## 複数ボットと常駐運用

### ボットの切り替え

`AGENT` に `npm run list` で確認したボット名を指定します。`AGENT=sakura` では `.kaede/sakura/policy.json` と `.kaede/sakura/.env` を読み込み、`workspace/sakura/` を使用します。シェルや別のボットの認証情報は引き継ぎません。

```sh
AGENT=sakura npm start
AGENT=sakura npm run growth -- doctor
```

### PM2 で常駐させる

同梱の [ecosystem.config.cjs](ecosystem.config.cjs) は `AGENT=kaede` で起動します。`npm run setup -- kaede` で作成するか、設定の `env.AGENT` を作成済みのボット名に変更してください。複数起動する場合は `apps` に名前と `AGENT` の異なる定義を追加します。

`/restart` は同じボットを再起動します。`/restart env:sakura` で一時的に対象を切り替えます。監督プロセスが管理者と対象を再確認し、30 秒で 3 回まで再起動します。PM2 から再起動すると `env.AGENT` の指定に戻ります。

```sh
npm install -g pm2
pm2 startup
pm2 start ecosystem.config.cjs
pm2 save
pm2 logs kaede
```

[PM2](https://pm2.keymetrics.io/) の `startup` が追加のコマンドを表示した場合は、その案内に従ってください。

## トラブルシューティング

| 症状 | 確認すること |
| --- | --- |
| 起動時に隔離設定で止まる | Node.js 24、Linux の Landlock、`/usr/bin/python3`、保存先を確認。Kaede 本体のルートや `src/`、シンボリックリンクを作業先に指定しない |
| ログイン済みなのに認証できない | 対象の Bot 名を確認し、`npm run login -- sakura` で[ログインし直す](#linux-での-cli-ログイン) |
| メッセージに返信しない | Message Content Intent、チャンネルの閲覧・送信権限、`/stats` の `Watch`、`/watch` の上書きを確認 |
| コマンドが表示されない | 起動ログで `Successfully registered` を確認。`Slash command registration rate limited` が出たら、再起動せず自動再試行を待つ。`/function` と `/schedule` は[機能ごとの設定](#スケジュールと関数)も確認 |
| `/growth` が表示されない | 起動中のボットの管理設定で `GROWTH_ENABLED=1` を確認して再起動。初期化に失敗した場合は `GROWTH_CHAT_URL` と `CONFIG_DIR` を確認 |
| 振り返りが進まない | 該当チャンネルの学習記録を `/growth status` で確認。管理者は `/growth doctor` で停止状態、定期設定、空き容量を確認 |

### 学習データを復旧する

個人の学習ファイルが破損した場合は、該当チャンネルで `/growth recover` を実行すると手順と例題を復旧できます。利用中だった手順は再現テストに合格すると自動で利用を再開します。複製には会話履歴全体や送信待ちデータは含まれません。

ボット全体の管理 DB は、定期処理の終了時に 1 日 1 回、検査したスナップショットを `CONFIG_DIR/growth-control/local.sqlite.backup` に保存します。`npm run growth -- backup` でも更新できます。同一ディスクの破損や紛失には別途備えてください。

1. DB が破損したら `npm run growth -- pause` を実行し、ボットと他の CLI を終了します。
2. `npm run growth -- recover-db` を実行します。正常な DB は上書きせず、破損ファイルは別名で残します。
3. `npm run growth -- doctor` で状態を確認し、`npm run growth -- resume` を実行してボットを起動します。復旧当日は実験・コミット枠の二重使用を防ぐため、新たな実験やコミットを停止します。

## 開発

```sh
npm test
npx tsc --noEmit
```

| 実装 | 役割 |
| --- | --- |
| [src/index.ts](src/index.ts) · [src/core/isolation.ts](src/core/isolation.ts) · [scripts/restrict-writes.py](scripts/restrict-writes.py) | 起動とファイルアクセスの制限 |
| [src/cli/](src/cli/) · [templates/default/](templates/default/) | 対話設定、診断、バックアップと復元、起動監視、初期ファイル |
| [src/security/](src/security/) | 管理者判定、AI プロセスと関数の分離、添付ファイル検査 |
| [src/discord/](src/discord/) · [src/discord/commands/](src/discord/commands/) | Discord メッセージの受信、スラッシュコマンドの登録と処理 |
| [src/discord/voice/](src/discord/voice/) · [voice/](voice/) | 通話への参加、話者ごとの発話処理、音声モデルのセットアップと推論 |
| [src/core/](src/core/) · [src/providers/](src/providers/) | セッション、スケジューラー、ツール、各 AI プロバイダー |
| [src/mcp/](src/mcp/) | ボットと SDK の間のツール呼び出し。単独起動は `npm run --silent mcp` |
| [src/growth/](src/growth/) · [src/cli/growth-command.ts](src/cli/growth-command.ts) | 学習、比較実験、ワークスペースの改修、管理用 CLI |
| [tests/](tests/) | テストと検証用データ |

# 🍁 Kaede

Kaede は Discord のチャンネルやフォーラムのスレッドで使える AI チャットボットです。会話中にモデルを切り替えたり、よく使う依頼をコマンドにしたり、決まった時刻にタスクを実行したりできます。

任意の学習機能 **GROWTH** を有効にすると、参加者は自分のやり取りから提案された手順を確認し、次の会話で使うかどうかを選べます。**学習や成長の報告はコマンドで求めたときだけ**表示します。

| やりたいこと | 読むところ |
| --- | --- |
| 初めてボットを動かす | [セットアップ](#セットアップ) · [プロバイダー別の設定](#プロバイダー別の設定) |
| Discord から操作する | [スラッシュコマンド](#スラッシュコマンド) · [学習に参加する](#学習に参加する) · [成長を管理する](#成長を管理する) |
| 返信先や使える機能を調整する | [会話と権限の設定](#会話と権限の設定) · [プロンプトとツールの拡張](#プロンプトとツールの拡張) |
| 学習を設定する | [GROWTH の設定](#growth-の設定) · [実行予算と再試行](#実行予算と再試行) · [ワークスペースの自己改修](#ワークスペースの自己改修) |
| ボットを運用する | [複数ボットと常駐運用](#複数ボットと常駐運用) · [トラブルシューティング](#トラブルシューティング) · [開発](#開発) |

## セットアップ

### 1. 実行環境を用意する

[Node.js 24](https://nodejs.org/ja/download) と Git を用意します。Linux では x86_64 または aarch64、`/usr/bin/python3`（標準ライブラリのみ）、[Landlock](https://docs.kernel.org/userspace-api/landlock.html) ABI 3 以上が必要です。GROWTH を使う場合は Linux を選んでください。

```sh
git clone https://github.com/mizushino/kaede.git
cd kaede
npm ci
```

### 2. プロバイダーを選ぶ

使うプロバイダーの設定例を **1 つだけ** `.env` にコピーします。既存の `.env` がある場合は、必要な項目を編集してください。

| `AGENT_PROVIDER` | 設定例 | 認証とオプション |
| --- | --- | --- |
| `copilot`（既定） | [examples/.env.example.copilot](examples/.env.example.copilot) | [GitHub Copilot](#github-copilot) |
| `claude` | [examples/.env.example.claude](examples/.env.example.claude) | [Claude](#claude) |
| `codex` | [examples/.env.example.codex](examples/.env.example.codex) | [Codex](#codex) |
| `antigravity` | [examples/.env.example.antigravity](examples/.env.example.antigravity) | [Antigravity CLI](#antigravity-cli) |
| `acp` | [examples/.env.example.acp](examples/.env.example.acp) | [汎用 ACP](#汎用-acp) |

GitHub Copilot を使う例です。

```sh
cp examples/.env.example.copilot .env
```

`.env` の `AGENT_NAME` と `AGENT_MODEL` を確認し、上の表から選んだプロバイダーの認証を済ませます。Linux で CLI を使う場合は、先に[ボット専用のホームを準備](#linux-での-cli-ログイン)してください。API キーを使う場合は対象ボットの環境ファイルに設定します。

### 3. Discord にボットを追加する

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作成し、**Bot** で **Message Content Intent** を有効にします。
2. Bot トークンを取得し、`.env` の `DISCORD_BOT_TOKEN` に設定します。トークンや API キーを Git に登録したり、チャットに貼り付けたりしないでください。
3. **OAuth2** で `bot` と `applications.commands` を選び、サーバーへのインストール用 URL を作成します。
4. 利用するチャンネルの閲覧、メッセージの送信、履歴の閲覧、ファイルの添付、リアクションの追加を許可します。スレッドで使う場合はスレッド内の送信も許可し、生成した URL からボットを追加します。

### 4. 返信と操作の範囲を決めて起動する

既定では全メッセージが応答対象で、Kaede に届く操作の承認要求を自動承認します。最初はテスト用チャンネルで、メンションや返信に絞って試せます。次の例では操作の承認も手動にします。プロバイダーごとの違いは[会話と権限の設定](#会話と権限の設定)を参照してください。

```dotenv
RESPONSE_MODE=mention
PERMISSION_AUTO_APPROVE=
```

```sh
npm start
```

Discord で `/stats` を実行し、現在のモデルと `Watch` の値を確認します。続いてボットにメンションを付けて話しかけ、返信が届けば準備完了です。GROWTH は[別途有効にします](#growth-の設定)。

## スラッシュコマンド

Discord で `/` を入力し、Kaede のコマンドを選びます。表の `<引数>` は必須、`[引数]` は任意です。記号自体は入力しません。

### 会話とモデル

| コマンド | 動作 |
| --- | --- |
| `/stats [days]` | 日別・モデル別の利用統計と、このチャンネルの応答モードを表示。1〜90 日、既定は 7 日 |
| `/context` | 会話開始後に現在のコンテキスト使用量を確認 |
| `/clear` | 現在の会話セッションをリセット。GROWTH の記憶は保持 |
| `/model list` | 選択中のプロバイダーで利用できるモデルを一覧表示 |
| `/model get` | 現在のモデルと推論レベルを確認 |
| `/model set <model_id> [effort]` | モデルを切り替え。推論レベルは `low`、`medium`、`high`、`xhigh` から選択 |
| `/restart [env]` | プロセスを終了。自動再起動には PM2 などが必要。`env` での設定切り替えは PM2 管理時のみ |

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

`ENABLE_SCHEDULE_TOOLS=0` で `/schedule`、`ENABLE_FUNCTION_TOOLS=0` で `/function` と、それぞれに対応する AI 管理ツールを無効にできます。どちらも既定は有効です。[独自のコマンド](#カスタムプロンプト)も追加できます。

### 学習に参加する

`/growth` は [GROWTH を有効にしたボット](#growth-の設定)で使えます。対象はサーバー内のチャンネルとスレッドです。DM では使えません。**操作結果は実行した本人だけに表示されます。**

| コマンド | このチャンネルでの自分の学習 |
| --- | --- |
| `/growth join` | 会話の抜粋と評価の記録に同意して参加。AI 振り返りが有効な場合はその送信にも同意 |
| `/growth run` | 自分の最近のやり取りを今すぐ振り返る |
| `/growth status` | 成長日記、提案、採用した手順の効果を確認 |
| `/growth approve` | 検証済みの提案を今後の会話に採用 |
| `/growth reject` | 確認待ちの提案を却下 |
| `/growth rollback` | 最後に採用した会話の手順を取り消す |
| `/growth memory [action] [id] [page]` | 手順と ID を一覧表示。`pin` で固定、`unpin` で固定解除、`archive` で保管、`restore` で再承認して復元 |
| `/growth recheck [page] [id]` | 要確認の手順を一覧表示。内容を確認した後、`id` を指定して再承認 |
| `/growth compare [enabled]` | 手順を使う場合と使わない場合の比較設定を確認。`true` で参加、`false` で解除 |
| `/growth recover` | 学習ファイルが破損したときに手順を停止状態で復旧。再確認後に利用可能 |
| `/growth forget` | このチャンネルでの自分の学習データと手順の複製を削除して参加を終了 |

**会話から手順を覚える例**

1. `/growth join` の後で「合計 1 2」「合計 2 3」と依頼し、`/growth run` を実行します。
2. 提案があれば `/growth status` で検索語や試算を確認し、`/growth approve` で採用します。
3. 「合計 5 8」のように数値を変えて試し、回答に 👍 や 👎 を付けて評価します。

### 成長を管理する

`GROWTH_ADMIN_IDS` に登録した Discord ユーザーが、ボットの全サーバーを対象に操作できます。Discord のサーバー管理者にも ID の登録が必要です。未設定なら管理用 CLI を使います。

| コマンド | 管理用 CLI | 動作 |
| --- | --- | --- |
| `/growth progress` | `npm run growth -- progress` | 4 週間の計画、実験、集計日記、Issue 候補を確認 |
| `/growth monthly [month]` | `npm run growth -- monthly` | 会話、評価、トークン、推定費用の月間集計を表示 |
| `/growth dashboard [month]` | `npm run --silent growth -- dashboard > growth.html` | 日別の集計をオフライン用 HTML で取得 |
| `/growth doctor` | `npm run growth -- doctor` | 設定、空き容量、DB、予算、必要に応じて Git と Docker を診断 |
| `/growth pause` | `npm run growth -- pause` | 振り返りや実験を停止し、進行中の推論結果を破棄 |
| `/growth resume` | `npm run growth -- resume` | 再開し、次回の処理で未処理分を再試行 |

対象月は `YYYY-MM` 形式で、既定は当月です。例として `/growth monthly month:2026-04` と `npm run growth -- monthly 2026-04` は同じ月を集計します。

`/growth pause` の状態は再起動後も続きます。通常会話、参加済みの経験の記録、採用済み手順の検索と本人による管理は継続します。完了済みのコミットや送信済みの Issue は取り消しません。

## 会話と権限の設定

### 応答モードと会話履歴

`RESPONSE_MODE` でボット全体の応答モードを `all`（既定）、`mention`、`keyword`、`off` から選びます。[`/watch`](#チャンネルごとの応答) で変更したチャンネルでは `CONFIG_DIR/watch.json` の設定が優先されます。

```dotenv
RESPONSE_MODE=keyword
RESPONSE_KEYWORDS=かえで,Kaede
SESSION_SCOPE=channel
```

キーワードはカンマ区切りで、大文字と小文字を区別せず部分一致で判定します。`/watch keyword` でキーワードを省略すると `RESPONSE_KEYWORDS` が使われます。

| `SESSION_SCOPE` | 通常会話の履歴を共有する範囲 |
| --- | --- |
| `channel`（既定） | 同じチャンネルまたはスレッド |
| `server` | 同じサーバーの全チャンネル。別のチャンネルで話した内容も文脈に入るため、閲覧権限の違いに注意 |

GROWTH 参加者には、参加したチャンネルごとに本人専用のセッションを用意します。`SESSION_SCOPE` にかかわらず適用されます。

### ツールの承認

`PERMISSION_AUTO_APPROVE` は、プロバイダーから Kaede に届く承認要求の扱いを決めます。確認が必要な場合は Discord の ✅ / ❌ で回答します。待ち時間は `USER_RESPONSE_TIMEOUT_MS` で指定し、既定は 300,000 ミリ秒です。

| 設定 | 動作 |
| --- | --- |
| 未設定、`*`、`all` | すべて自動承認 |
| `PERMISSION_AUTO_APPROVE=` | すべて確認 |
| `PERMISSION_AUTO_APPROVE=shell,write` | シェル実行と書き込みだけ自動承認し、他は確認 |

[Codex](#codex) には別の承認設定があります。スラッシュコマンドの利用範囲は Discord 側でも管理してください。特に `/restart`、`/function`、`/schedule` はボットの運用に影響します。

### ファイルの分離

| 保存先 | 既定値 | 用途 |
| --- | --- | --- |
| `WORKSPACE_DIR` | `./workspace` | ボットの作業ファイル、スキル、プロンプト、説明書 |
| `FUNCTIONS_DIR` | `WORKSPACE_DIR/functions` | 追加する関数。必ずワークスペース内に配置 |
| `CONFIG_DIR` | `.kaede/<AGENT_NAME>` | 応答設定、スケジュール、学習データ、専用ホーム |
| `TEMPORARY_DIR` | `.kaede/<AGENT_NAME>/tmp` | 添付ファイルなどの一時データ |

Linux では `npm start` 時に Landlock を使い、ボット、シェル、MCP、関数、子プロセスの読み書きを制限します。制限を設定できない場合は起動を中止します。Linux 以外では通常会話のツール側の検査のみが働き、GROWTH を有効にすると起動できません。

- 書き込み先は自分のワークスペース、設定・状態、一時保存先です。Kaede 本体、依存パッケージ、選んだ環境ファイル、必要なシステム資源などは読み取りを許可します。
- 他のボットの環境ファイルや記憶、共有ホーム、システムの一時領域は読み取り対象から外します。ボット間で保存先を共有したり、別のボットのディレクトリを内包したりしないでください。
- 同じボットの認証情報、ネットワーク、外部サービス、Docker ソケットへのアクセスはこの制限で防げません。ボットごとに専用の OS ユーザーを用意し、信頼できないコードに Docker の管理権限を渡さないでください。管理者が初期化や接続に使う CLI は通常の OS 権限で動きます。

## プロバイダー別の設定

`AGENT_PROVIDER` で接続先、`AGENT_MODEL` で起動時のモデルを選びます。各 SDK は [package.json](package.json) の `optionalDependencies` に含まれ、使用するプロバイダーの SDK を起動時に読み込みます。Antigravity と汎用 ACP の CLI は別途用意します。

### Linux での CLI ログイン

以下のログイン例は Linux 向けです。Linux のボットは `CONFIG_DIR/home` を `HOME` として使います。共有ホームにある認証はコピーされません。CLI ログインを使う場合は、Kaede のルートで次の 2 行を実行し、**同じシェルで**選んだプロバイダーのログイン手順に進みます。GROWTH が無効でも保存先を確認できます。

```sh
BOT_HOME="$(npm run --silent growth -- home)"
mkdir -p "$BOT_HOME"
```

名前付きの環境ファイルを使う場合は、先に `export AGENT=sakura` のように対象を選びます。[複数ボットと常駐運用](#複数ボットと常駐運用)も参照してください。

### GitHub Copilot

`AGENT_PROVIDER=copilot` では、CLI ログインか、Copilot Chat と Copilot Requests を利用できる [GitHub トークン](https://github.com/settings/personal-access-tokens/new)を `GITHUB_TOKEN` に設定する方法を選べます。

```sh
HOME="$BOT_HOME" npx @github/copilot login
```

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
| `COPILOT_MAX_CONTEXT_WINDOW_TOKENS` | 入出力の合計上限 |
| `COPILOT_MAX_PROMPT_TOKENS` | 入力上限。履歴圧縮の判断で優先される値 |
| `COPILOT_BACKGROUND_COMPACTION_THRESHOLD` | バックグラウンドで圧縮を開始する使用率（0〜1） |
| `COPILOT_BUFFER_EXHAUSTION_THRESHOLD` | 圧縮の完了を待つ使用率（0〜1） |

入力上限は合計上限以下にします。たとえば合計 262,144、入力 245,760 にすると出力用に 16,384 トークン残ります。両方を指定して入力上限が合計を超えると、セッションの作成を中止します。

### Claude

`AGENT_PROVIDER=claude` では `ANTHROPIC_API_KEY` を設定するか、Claude Code を起動してログインします。

```sh
HOME="$BOT_HOME" CLAUDE_CONFIG_DIR="$BOT_HOME/.claude" npx claude
```

| 設定 | 用途 |
| --- | --- |
| `AGENT_MODEL` | モデル名。例として `sonnet`、`opus` |
| `AGENT_REASONING_EFFORT` | `low`、`medium`、`high`、`xhigh` |
| `AUTO_COMPACT_THRESHOLD` | 自動圧縮を開始する使用率。`0.7` で 70% |
| `CLAUDE_COMMAND` / `CLAUDE_ARGS` | Claude Code の実行ファイルと追加引数。既定で SDK 同梱の実行ファイルを選択 |
| `CLAUDE_PERMISSION_MODE` | `default`（既定）、`acceptEdits`、`plan`、`dontAsk`、`auto`。`bypassPermissions` は無効 |
| `CLAUDE_ALLOWED_TOOLS` / `CLAUDE_DISALLOWED_TOOLS` | 自動許可するツールと禁止するツールをそれぞれカンマ区切りで指定 |

### Codex

`AGENT_PROVIDER=codex` では `CODEX_API_KEY` を設定するか、Codex CLI でログインします。

```sh
HOME="$BOT_HOME" CODEX_HOME="$BOT_HOME/.codex" npx codex login
```

| 設定 | 用途 |
| --- | --- |
| `CODEX_MODELS` | `/model list` の候補をカンマ区切りで上書き |
| `AGENT_REASONING_EFFORT` | `minimal`、`low`、`medium`、`high`、`xhigh` |
| `CODEX_BASE_URL` / `CODEX_PATH` | OpenAI 互換の接続先と Codex 実行ファイルのパス |
| `CODEX_SANDBOX_MODE` | `workspace-write`（既定）または `read-only` |
| `CODEX_APPROVAL_POLICY` | `never`（既定）または `on-failure` |
| `CODEX_NETWORK_DISABLED` / `CODEX_WEB_SEARCH_DISABLED` | それぞれ非空の値でネットワーク、組み込みウェブ検索を無効化。`0` も非空なので、解除するには空にする |
| `CODEX_AUTO_COMPACT_TOKEN_LIMIT` | 自動圧縮のしきい値をトークン数で指定 |
| `CODEX_CONFIG_JSON` | CLI の追加設定を JSON で指定 |

Codex の承認要求は Discord で処理できません。`on-request` と `untrusted` は入力待ちを避けるため `never` に切り替わります。`PERMISSION_AUTO_APPROVE=*` または `all` の場合も `never` です。書き込みを抑えるには `CODEX_SANDBOX_MODE=read-only` を指定します。

### Antigravity CLI

`AGENT_PROVIDER=antigravity` では [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) の `agy acp` をワークスペースで起動します。`agy acp --help` を確認し、`HOME="$BOT_HOME" agy` でログインします。初回は `AGENT_MODEL` と `ANTIGRAVITY_APPROVAL_MODE` を空にできます。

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

GROWTH は既定で無効です。学習を始めるには、対象ボットの `.env` または `.env.<名前>` で次の値を設定し、プロセスを再起動します。

```dotenv
GROWTH_ENABLED=1
GROWTH_ADMIN_IDS=
```

管理操作を Discord から行う場合は `GROWTH_ADMIN_IDS` に管理者の Discord ユーザー ID をカンマ区切りで指定します。チャンネルの指定は不要です。ボットが応答するすべてのサーバーで、[本人が参加したチャンネルとスレッド](#学習に参加する)が記録対象になります。

**GROWTH の定期処理はチャンネルや DM に成長報告を投稿しません。** 成長日記と集計結果は [`/growth` または CLI](#成長を管理する) から確認します。運用上のエラーはログに残ります。

### 処理を選ぶ

| 設定と既定値 | 動作 |
| --- | --- |
| `GROWTH_CRON="0 3 * * *"` | 毎日午前 3 時に振り返りを実行。`off` で定期処理を止め、記録・検索と手動の振り返りを継続 |
| `GROWTH_TIMEZONE=Asia/Tokyo` | 定期処理と日次予算のタイムゾーン |
| `GROWTH_REFLECT_WITH_AI=1` | 会話の抜粋を AI で振り返る。`0` でローカルのルールだけを使い、自主練習も停止 |
| `GROWTH_CURIOSITY_ENABLED=1` | 似た依頼の共通手順を探し、週間目標と 4 週間の計画を立てる |
| `GROWTH_TRAINING_ENABLED=1` | 好奇心と AI 振り返りが有効なら、会話がない日も 1 日 1 回自主練習 |
| `GROWTH_SOURCE_ENABLED=0` | `1` で[ワークスペースの変更案](#ワークスペースの自己改修)を定期作成。専用の Git 履歴が必要 |
| `GROWTH_ISSUES_ENABLED=0` | `1` で [Kaede 本体への依頼候補](#kaede-本体への改善依頼)を選定。公開には手動操作が必要 |

定期処理が重なった回はスキップします。`GROWTH_ENABLED=0` に戻して再起動すると、ボットの学習と定期処理が停止し、`/growth` の登録も外れます。管理者が明示的に実行する CLI は独立して動きます。

### AI の接続先と送信内容

既定では通常会話の `AGENT_PROVIDER` と認証を使います。振り返りごとに別のセッションを作成し、Discord の送信ツールは渡しません。モデルは起動時の `AGENT_MODEL`、空ならプロバイダーの既定値を使います。会話中の `/model set` は反映されません。

| 目的 | 設定 |
| --- | --- |
| 通常会話と同じ設定を使う | `GROWTH_MODEL`、`GROWTH_CHAT_URL`、`GROWTH_API_KEY` を空にする |
| 同じ認証でモデルを変える | `GROWTH_MODEL` だけを指定する |
| 別の AI を使う | `GROWTH_CHAT_URL` に Chat Completions 互換の完全な URL、`GROWTH_MODEL` または `AGENT_MODEL` にモデル名を指定。認証が必要なら `GROWTH_API_KEY` を設定 |

専用 URL に通常会話の認証情報は送りません。失敗時に別の接続先へ自動で再送することもありません。

- **会話の振り返り**では質問・返信・訂正の抜粋、評価、手順を送ります。ローカル処理から AI に移行した場合や送信先が変わった場合は、本人が改めて `/growth join` を実行する必要があります。
- **自己改修**ではコミット済みのテキスト、集計件数、整理候補、実験の教訓、目標などを送ります。**Issue 候補の選定**には集計件数を使います。両機能は `GROWTH_REFLECT_WITH_AI=0` でも有効にすると AI を呼び出します。

### 記録と削除

参加後は応答対象の投稿、対応を確認できた返信、実行失敗、本人による 👍・👎 と返信での訂正を記録します。DM、他ボットの発言、応答対象外の投稿や他人による評価は対象外です。URL やトークンなどを検出した入力を除外しますが、完全な検出は保証できません。**機密情報を扱うチャンネルでは学習に参加しないでください。**

| データ | 保存先と保持範囲 |
| --- | --- |
| 個人の経験 | `CONFIG_DIR/growth/<bot ID>/<channel ID>/<user ID>.json` に抜粋ごとに最大 320 文字、直近 30 日・最大 100 件 |
| 会話の手順と例題 | 本人の学習ファイルに利用中 24 件、保管 96 件まで。隣に `.memory` の複製を保存 |
| 日記 | 本人分は直近 30 件。ボット全体の集計は直近 28 回で、会話本文や個人 ID、管理者の目標原文を含まない |
| 集計と実験 | `CONFIG_DIR/growth-control/local.sqlite` に匿名の日別集計を約 395 日、実験履歴を直近 200 件、予算や計画も保存 |

期限切れの経験は読み込み時に除外し、次の保存時または定期処理で削除します。`/growth forget` は参加したチャンネルごとに実行してください。匿名の集計、Discord の投稿、通常のログ、外部サービスの履歴は別管理です。

### 手順の採用と再確認

1. 直近 30 件から、要望、訂正、失敗や繰り返しの依頼を探し、手順を提案します。過去の例題で検索できるか、無関係な挨拶で誤作動しないかなどを確認します。テストの点数は手順の動作を示すため、回答内容の正しさは本人が判断します。
2. 承認後は検索語の長さ、評価、最終使用日をもとに、関連する手順を最大 3 件使います。同じ検索語の組み合わせで新版を承認すると旧版を停止します。却下・取り消し済みの内容は直近 100 件の指紋を使って再提案を抑えます。
3. 天気・価格など時間に依存する手順は 7 日、その他は 90 日で検索から外します。返信で訂正された場合も参照した手順を停止します。`/growth recheck` で 4 件ずつ確認し、正しいものを `/growth recheck id:手順のID` で再承認します。
4. 最新の手順を単独で使った別々の回答に本人の 👎 が 2 件以上付き、👍 より多くなると直前の状態に戻し、セッションを新しくします。手動で取り消す場合は `/growth rollback` を使います。

利用枠が埋まると、固定していない手順の停止状態、評価、最終使用日を見て保管に移します。保管枠を超えると古いものから削除します。固定しても期限と安全検査は適用されます。

### 効果の見方

`/growth status` では採用前に検索語が一致した依頼と、採用後に手順を使った依頼を比較します。`/growth compare enabled:true` を選ぶと、手順が 1 件だけ一致した場合に約 20% の確率で利用を見送り、両条件の結果を比較できます。既定は無効です。

| 指標 | 計算方法 |
| --- | --- |
| 応答成功率 | 結果が分かる依頼のうち、失敗の記録がない割合 |
| 好評率 | 評価された回答のうち、👍 が付いた割合 |
| 訂正率 | 結果が分かる依頼のうち、本人の訂正があった割合 |

比較の片方が 5 件未満なら参考値と表示します。質問の難しさや履歴も影響します。月間集計には定期処理で読めた経験が入り、再実行や評価の変更で重複加算しません。手順を 1 件だけ使った回答への評価が月に 5 件以上あるときは、好評の見込みと実測値も比較します。

### 目標と自主練習

管理者が `GROWTH_OBJECTIVES` に書いた目標を優先します。好奇心が有効な場合は、直近 7 日間の実行失敗率、訂正率、低評価率から改善したい項目を選び、翌週に変化を振り返ります。4 週間で原因の特定、解決方法の比較、別の入力での確認、効果の振り返りを進めます。

自主練習では実際の会話やファイルを使わず、訂正の反映、意図の確認、回答形式、文脈の引き継ぎ、不確かな情報の説明、依頼範囲を守れるかを 18 問で確認します。結果はこの問題セットでの成績です。モデルの重みは変更しません。

<details>
<summary>練習の判定と予算</summary>

- 17 問以上正解すると応用に進み、応用で 12 問未満なら基礎に戻ります。
- 苦手な項目で別の手順を試し、その項目で正解数が増えて 3 問すべてに正解し、他の正解も維持できた場合に採用します。後日同じ項目で 2 問以上外すと停止します。
- 採用した手順は最長 7 日間、参加者の関連する質問にだけ使います。専用 URL や起動時と異なるモデルでの練習結果は会話に反映しません。
- `npm run growth -- train` でも実行できます。1 回に実験 1 枠と通常 2 回の AI 呼び出しを使い、満点なら 2 回目を省きます。再試行分も予算に含めます。

</details>

### 実行予算と再試行

定期処理、Discord からの振り返り、GROWTH の変更用 CLI は、ボットごとに同じ日次予算を使います。通常会話の使用量は含みません。残りの予算は `/growth doctor`、実験と消費の履歴は `npm run growth -- history` で確認できます。

| 設定と既定値 | 上限 |
| --- | --- |
| `GROWTH_MAX_RETRIES=2` | AI や検証環境の一時障害時の追加試行回数。間隔を延ばして再試行 |
| `GROWTH_MAX_RUNTIME_MINUTES=30` | 1 回の処理時間（分）。期限後は新しい実験やコミットを開始しない |
| `GROWTH_MAX_AI_CALLS=50` | 1 日の AI 呼び出し回数。失敗分を含む |
| `GROWTH_MAX_INPUT_BYTES=2000000` | 1 日に送信する指示文と入力 JSON の合計バイト数 |
| `GROWTH_MAX_EXPERIMENTS=6` | 1 日に検証する候補数。自動退避と自主練習も含む |
| `GROWTH_MAX_COMMITS_PER_DAY=3` | 1 日のコミット数。復元も含む |

ワークスペース改善と Issue 候補の未処理分は別々に記録し、成功した処理だけを完了にします。一時障害や予算切れの場合は次回に持ち越します。未処理分にも元の経験の保持期限、件数上限、`/growth forget` が適用されます。テスト不合格や Issue 投稿はその場で自動再試行しません。

<details>
<summary>トークン数と推定費用にも上限を設ける</summary>

`GROWTH_MAX_TOKENS` に 1 日の入出力合計を指定します。`GROWTH_INPUT_USD_PER_MILLION` と `GROWTH_OUTPUT_USD_PER_MILLION` に 100 万トークンあたりの米ドル単価をそれぞれ正の値で指定すると、`GROWTH_MAX_COST_USD` で 1 日の推定料金を制限できます。空欄なら追加の上限はありません。

呼び出し前に入力の UTF-8 バイト数の半分と `GROWTH_OUTPUT_RESERVE=2048` トークンを確保します。利用量が分かれば実測で精算し、不明なら入出力のバイト数から推計します。応答がなければ予約を残します。超過時は結果を採用せず、後続の呼び出しを止めます。実際の出力や別料金などにより請求額が上限を超えることがあります。

</details>

## ワークスペースの自己改修

自己改修の対象は **ボット自身の `WORKSPACE_DIR` 全体**です。関数、スキル、プロンプト、設定、説明書などを作成・編集できます。Kaede 本体の履歴はコピーせず、本体への変更は [GitHub Issue で依頼](#kaede-本体への改善依頼)します。

| 操作 | 対象 | 結果 |
| --- | --- | --- |
| Discord の `/growth run` | 実行者の会話 | 自分用の手順を提案 |
| CLI の `npm run growth -- run` | コミット済みのワークスペース | 集計件数をゼロとして変更案の作成を 1 回試す |
| `GROWTH_SOURCE_ENABLED=1` での定期処理 | ワークスペースと会話の集計 | 失敗、訂正、低評価を優先して変更案を作成 |

### 1. ワークスペース専用の Git 履歴を作る

以下は `.env.sakura` に `AGENT_NAME=sakura`、`WORKSPACE_DIR=./workspace-sakura` を設定した例です。Kaede のルートで一度だけ初期化します。すでに Git リポジトリがある場合は中止します。

```sh
export AGENT=sakura
npm run growth -- init local
git -C workspace-sakura status --short
```

初期化時には空のコミットを作ります。**AI に渡せるファイルだけ**を選んで登録してください。個人情報、認証情報、会話記録、添付ファイルは含めないでください。ファイル名や本文の検査だけでは完全には検出できません。

```sh
# AGENTS.md と functions/ がある場合の例
git -C workspace-sakura add -- AGENTS.md functions
git -C workspace-sakura diff --cached
```

内容を確認したらコミットし、手動で 1 回試します。

```sh
git -C workspace-sakura commit -m "ワークスペースの初期登録"
npm run growth -- run
git -C workspace-sakura diff main...growth/sakura
```

### 2. 変更案を確認して採用する

既定では変更案を `growth/<AGENT_NAME>` にコミットし、稼働中の `main` とステージは維持します。関数は採用後にボットの権限で動くため、差分とテストを確認してください。最新の自動変更を取り消す場合は `npm run growth -- revert` を使います。

採用する場合はワークスペースで `main` をチェックアウトしていることを確認し、次を実行します。両ブランチが分岐した場合は自動処理が止まります。

```sh
git -C workspace-sakura merge --ff-only growth/sakura
```

定期処理を使うときは初期化後に `GROWTH_ENABLED=1` と `GROWTH_SOURCE_ENABLED=1` を設定し、ボットを再起動します。改修目標は `GROWTH_SOURCE_OBJECTIVE`、空なら `GROWTH_OBJECTIVES` で指定します。新しい問題がない場合、好奇心による自主探索はワークスペースごとに 7 日に 1 回までです。

### 3. 検証と比較の条件を決める

- シンボリックリンク、別リポジトリ、Git 管理領域、認証ファイル、GitHub Actions のワークフローなどは対象外です。AI に渡すテキストは 1 ファイル 96,000 バイト、合計 384,000 バイトまでです。
- Git の差分と JSON の構文を検査します。JS・TS は追加した回帰テストで変更前に問題が再現し、変更後に解決することと、前後のテスト一式の成功を確認します。検証には Docker とローカルの `node:24-bookworm` イメージが必要です。コンテナはネットワークを無効にし、検査用ファイルだけを読み取り専用で渡します。依存関係の追加インストールは行いません。
- `GROWTH_CANDIDATES=3`（上限 5）で同じ課題に対する候補数を指定します。各案を別々のコピーで検証し、共通の回帰テストとテスト一式を通った案から選びます。
- `GROWTH_EVALUATION=smallest` は置換前後の合計バイト数、`speed` はコンテナ起動を含む検証時間を優先します。テストのない文書は差分サイズで比較します。
- `npm run growth -- history` で失敗理由、教訓、検証時間を確認できます。同じ版で失敗した案や悪化して復元した案の再適用を抑えます。実験履歴には操作の分類と変更案のハッシュなどを残し、会話やコード本文、エラーログは保存しません。

### 自動採用と復元

**自動採用は既定で無効**（`GROWTH_AUTO_APPLY=0`）です。有効にする場合は `GROWTH_ACCEPTANCE_JSON` でファイルごとの合格条件を指定します。条件は AI の入力やコミットには含めません。機密情報は書かないでください。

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

復元は履歴を残し、`main` を早送りします。プロセスの再起動は行いません。

### 継続調査とファイル整理

自己改修と好奇心を有効にすると、複数日にわたる調査と実装を進めます。`GROWTH_PROJECTS_ENABLED=0` で停止できます。提案の手動採用を検出してから 7 日後に効果を確認し、別の版に変わった場合やデータ不足の場合は判定を保留します。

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

### Kaede 本体への改善依頼

依頼先は [mizushino/kaede の公開 Issue](https://github.com/mizushino/kaede/issues) に固定されています。ワークスペースの GitHub 連携は不要です。`GROWTH_ISSUES_ENABLED=1` の場合、AI は依頼、低評価、訂正、失敗の合計件数から依頼の種類を選びます。候補は `/growth progress` で確認できます。

**件名と本文は[定型文](src/core/growth/issues.ts)だけを使います。** 会話、ログ、個人名、各種 ID、ファイル、集計値、AI の自由記述は転記しません。定型文を追加するときも個人情報や実データが含まれていないか確認してください。

```sh
npm run growth -- issue
npm run growth -- issue diagnostics
```

1 行目は種類の一覧、2 行目は投稿内容のプレビューです。**公開する場合のみ** `npm run growth -- issue diagnostics --send` を実行します。投稿者の GitHub アカウントは公開されます。専用アカウントで対象リポジトリの Issues にだけ書き込み権限を付け、`GROWTH_ISSUE_TOKEN` をワークスペース外で管理してください。

終了済みを含め、同じ件名の Issue があれば再投稿しません。最大 2,000 件の重複確認を完了できない場合も送信を中止します。

## プロンプトとツールの拡張

### ボットの話し方とルール

ワークスペースの `AGENTS.md` に、口調、回答の長さ、確認してほしい操作などを書きます。Copilot、Claude、Codex で読み込むファイルを明示するには `AGENTS_MD_PATH=./workspace/AGENTS.md` を指定します。チャットから作成を依頼することもできます。

> AGENTS.md を作ってください。普段は日本語で簡潔に答え、ファイルを削除する前には確認してください。

### カスタムプロンプト

`WORKSPACE_DIR/.github/prompts/` と `WORKSPACE_DIR/prompts/` の `*.prompt.md` が起動時にスラッシュコマンドとして登録されます。同名の場合は後者が優先されます。`PROMPTS_DIR` を指定すると、そのディレクトリだけを使います。

たとえば `workspace/prompts/summary.prompt.md` を作成してボットを再起動すると、`/summary [args]` で要約を依頼できます。

```md
---
name: summary
description: 文章を3行に要約する
argument-hint: 要約したい文章
---

追加された文章を、重要な点から順に日本語で3行にまとめてください。
```

`name` を省略するとファイル名から `.prompt.md` を除いた部分がコマンド名になります。`description` はコマンドの説明、`argument-hint` は引数の説明です。`args` の内容は本文の後ろに追加して AI に渡します。

### AI が呼び出せるツール

| 用途 | ツール |
| --- | --- |
| メッセージの送信、履歴の取得、チャンネル一覧 | `send_message`、`get_messages`、`get_channels` |
| 定期タスクの登録、一覧、削除 | `add_schedule`、`list_schedules`、`remove_schedule` |
| 関数の一覧、読み取り、作成・更新、削除、実行 | `list_funcs`、`read_func`、`write_func`、`delete_func`、`run_func` |

Copilot は SDK のツールを使い、Claude、Codex、Antigravity、汎用 ACP は同梱の MCP サーバー経由で Discord を操作します。各 SDK や CLI の組み込みツールも、そのプロバイダーの権限設定に従います。

「毎朝 9 時にニュースをまとめて」のように会話から定期実行を依頼できます。登録内容は `CONFIG_DIR/schedules.json` に保存され、再起動時に復元されます。

### 関数を追加する

`FUNCTIONS_DIR` に `.ts`、`.js`、`.mjs` のいずれかで保存します。次の例は、文字列の前後の空白を取り除く `trim_text` ツールを定義します。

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

関数はセッション開始時に読み込まれます。`write_func` で作成した関数は `run_func` ですぐに呼び出せます。ボットの権限で実行されるため、導入前にコードを確認してください。

## 複数ボットと常駐運用

### 環境ファイルの切り替え

起動時に `.env.defaults` があれば読み込み、次に `.env` または `AGENT` で指定した `.env.<名前>` を読み込みます。同じキーは後から読み込んだファイルの値で上書きします。ファイルの値はシェルから渡した環境変数よりも優先されます。

```sh
AGENT=sakura npm start
AGENT=sakura npm run growth -- doctor
```

`AGENT` は設定ファイルの選択に使い、`AGENT_NAME` は状態の保存先や提案ブランチの識別に使います。ボットごとに Discord トークン、`AGENT_NAME`、[保存先](#ファイルの分離)を分けてください。たとえば `.env.sakura` では次のように設定します。

```dotenv
AGENT_NAME=sakura
WORKSPACE_DIR=./workspace-sakura
```

### PM2 で常駐させる

同梱の [ecosystem.config.cjs](ecosystem.config.cjs) は `AGENT=kaede` で起動するため、`.env.kaede` を用意するか、設定の `env.AGENT` を変更します。複数のボットを起動する場合は `apps` に名前と `AGENT` の異なる定義を追加します。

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
| ログイン済みなのに認証できない | 対象の `AGENT` を確認し、[ボット専用ホーム](#linux-での-cli-ログイン)でログインし直す |
| メッセージに返信しない | Message Content Intent、チャンネルの閲覧・送信権限、`/stats` の `Watch`、`/watch` の上書きを確認 |
| コマンドが表示されない | 起動ログで `Successfully registered` を確認。`/function` と `/schedule` は[機能ごとの設定](#スケジュールと関数)も確認 |
| `/growth` が表示されない | 起動中のボットの環境ファイルで `GROWTH_ENABLED=1` を確認して再起動。初期化に失敗した場合は `GROWTH_CHAT_URL` と `CONFIG_DIR` を確認 |
| 振り返りが進まない | 該当チャンネルでの参加状態を `/growth status` で確認。管理者は `/growth doctor` で停止状態、定期設定、空き容量、残り予算を確認 |

### 学習データを復旧する

個人の学習ファイルが破損した場合は、本人が `/growth recover` で手順と例題を復旧し、`/growth recheck` で再確認します。複製には会話履歴全体、送信待ちデータ、AI 利用の同意は含まれません。AI での振り返りを再開するには、再度 `/growth join` で同意してください。

ボット全体の管理 DB は、定期処理の終了時に 1 日 1 回、検査したスナップショットを `CONFIG_DIR/growth-control/local.sqlite.backup` に保存します。`npm run growth -- backup` でも更新できます。同一ディスクの破損や紛失には別途備えてください。

1. DB が破損したら `npm run growth -- pause` を実行し、ボットと他の CLI を終了します。
2. `npm run growth -- recover-db` を実行します。正常な DB は上書きせず、破損ファイルは別名で残します。
3. `npm run growth -- doctor` で状態を確認し、`npm run growth -- resume` を実行してボットを起動します。予算の二重使用を防ぐため、復旧当日は新たな予算消費が停止します。

## 開発

```sh
npm test
npx tsc --noEmit
```

| 実装 | 役割 |
| --- | --- |
| [src/index.ts](src/index.ts) · [src/core/isolation.ts](src/core/isolation.ts) · [scripts/restrict-writes.py](scripts/restrict-writes.py) | 起動とファイルアクセスの制限 |
| [src/discord/bot.ts](src/discord/bot.ts) · [src/discord/growth.ts](src/discord/growth.ts) | Discord イベント、スラッシュコマンドの登録と処理 |
| [src/core/](src/core/) · [src/providers/](src/providers/) | セッション、スケジューラー、ツール、各 AI プロバイダー |
| [src/mcp/server.ts](src/mcp/server.ts) | Discord 操作用の MCP サーバー（`npm run mcp`） |
| [src/core/growth/](src/core/growth/) · [src/growth-command.ts](src/growth-command.ts) | 学習、比較実験、ワークスペースの改修、管理用 CLI |
| [tests/](tests/) | テストと検証用データ |

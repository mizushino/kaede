# 🍁 Kaede

GitHub Copilot SDK / Claude Agent SDK / Codex SDK / Antigravity CLI (ACP) / 汎用 ACP を利用した Discord AI エージェント。チャンネルやフォーラムスレッドで AI アシスタントと対話できます。

## ✨ 特徴

- 🎯 **Discord 徹底連携**: 画像認識、ステータス表示、リアクション承認、カスタムプロンプトコマンドなど、Discord の機能をフル活用した対話が可能です。
- 🧩 **自律的な拡張性**: ボット自身が自らツールを作成・実装する「関数システム」を搭載し、必要な機能を会話から追加できます。
- 📅 **スケジュール機能**: cron ベースのスケジューラを内蔵し、定期的なニュース巡回や定型タスクを自動で走らせられます。
- 🔁 **マルチ SDK 対応**: Copilot SDK / Claude Agent SDK / Codex SDK / Antigravity CLI (ACP) / 汎用 ACP から、用途に応じたエージェントを選択できます。
- 🔀 **動的モデル切り替え**: `/model` コマンドで、対話中でも利用するモデルをワンタッチで切り替えられます。
- 🔐 **柔軟な権限管理**: 操作種別ごとの自動承認や、Discord リアクションによる対話的な承認をきめ細かく制御できます。
- 🌐 **マルチスコープ対応**: チャンネル単位／サーバー単位でセッションを使い分け、目的に応じた会話空間を構築できます。
- ⚡ **高効率メッセージング**: イベント駆動型のキューイングで、複数メッセージを取りこぼしなく順序通りに処理します。

## 🚀 セットアップ

### 1. Node.js のインストール

Linuxのボット起動には Node.js 24、`/usr/bin/python3` と [Landlock](https://docs.kernel.org/userspace-api/landlock.html) ABI 3 以上が使える x86_64 または aarch64 環境を用意してください。Python は標準ライブラリだけを使います。

👉 https://nodejs.org/ja/download

### 2. リポジトリのクローン

```sh
git clone https://github.com/mizushino/kaede.git
cd kaede
```

### 3. 依存パッケージのインストール

```sh
npm install
```

> 各 Provider の SDK は `optionalDependencies` として定義されています。Antigravity CLI（`agy`）や汎用 ACP で使う CLI は別途インストールしてください。
>
> 必要な SDK だけインストールしたい場合は、`npm install --omit=optional` の後に使う SDK だけ個別にインストールしてください。
>
> ```sh
> npm install --omit=optional
> npm install @github/copilot-sdk        # Copilot を使う場合
> # npm install @anthropic-ai/claude-agent-sdk @anthropic-ai/claude-code  # Claude を使う場合
> # npm install @openai/codex-sdk        # Codex を使う場合
> # npm install @agentclientprotocol/sdk@^2.16.1  # Antigravity CLI または汎用 ACP を使う場合
> ```

### 4. 環境変数の設定

#### Copilot を使用する場合
```sh
cp ./examples/.env.example.copilot .env
```

#### Claude を使用する場合
```sh
cp ./examples/.env.example.claude .env
```

#### Codex を使用する場合
```sh
cp ./examples/.env.example.codex .env
```

#### Antigravity CLI を使用する場合

```sh
cp ./examples/.env.example.antigravity .env
```

### 5. AI Provider の認証設定

利用する Providerに応じて認証情報を設定します。詳細は下記の [🤖 AI Provider](#-ai-provider) セクションを参照してください。

### 6. Discord Bot の作成

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリケーションを作成

**Bot 設定:**

2. 左メニューの **Bot** へ移動
3. **Message Content Intent** を **ON** にする
4. トークンをリセットして取得
5. 取得したトークンを `.env` の `DISCORD_BOT_TOKEN` に設定

**OAuth2 設定:**

6. 左メニューの **OAuth2** へ移動
7. スコープ → **bot** にチェック
8. テキスト権限（以下が必須）:
   - メッセージを送る
   - ファイルを添付
   - メッセージ履歴を読む
   - リアクションを付ける
9. 連携タイプ → **ギルドのインストール**
10. 生成された URL へアクセスして Bot をサーバーに追加

### 7. 起動

```sh
npm start
```

## 🤖 AI Provider

Kaede は **GitHub Copilot SDK**、**Claude Agent SDK**、**Codex SDK**、**Antigravity CLI (ACP)**、**汎用 ACP**（環境変数だけで任意の ACP 対応 CLI を接続）の 5 つの AI Provider に対応しています。`AGENT_PROVIDER` 環境変数で切り替えます。

| `AGENT_PROVIDER` | 実行方式 |
|------------------|----------|
| `copilot`（デフォルト） | GitHub Copilot SDK |
| `claude` | Claude Agent SDK (`claude`) |
| `codex` | OpenAI Codex SDK (`codex`) |
| `antigravity` | Antigravity CLI（`agy acp`） |
| `acp` | 任意の ACP CLI（`ACP_COMMAND` で指定） |

### 切り替え方法

```sh
# .env で指定
AGENT_PROVIDER=claude

# または環境変数で直接
AGENT_PROVIDER=claude AGENT_MODEL=sonnet npm start
```

#### マルチエージェント（`.env.<name>` の読み込み）

`AGENT` 環境変数で `.env.<name>` を読み込めます。エージェントごとに `WORKSPACE_DIR` を分けることでプラグインやファイルを隔離できます。`TEMPORARY_DIR` を省略した場合は `.kaede/<AGENT_NAME>/tmp/` を使います。

```bash
AGENT=kaede npm start   # .env.kaede を読み込んで起動
```

#### AIツールを無効化する

トークン消費を抑えたい場合は、AIツールを無効化できます。どちらも既定は有効です。

| 環境変数 | 説明 |
|----------|------|
| `ENABLE_FUNCTION_TOOLS` | `0` / `false` で `list_funcs` / `read_func` / `write_func` / `delete_func` / `run_func` を無効にします |
| `ENABLE_SCHEDULE_TOOLS` | `0` / `false` で `add_schedule` / `list_schedules` / `remove_schedule` を無効にします |

```sh
ENABLE_FUNCTION_TOOLS=0
ENABLE_SCHEDULE_TOOLS=0
```

#### 通常会話と自己改修の書き込み範囲

Linuxでは `npm start` で起動した通常会話、シェル、MCP、関数と子プロセスにLandlockの読み書き制限を適用します。制限を設定できない場合は起動を中止します。Linux以外では通常会話のツール側の検査のみ適用し、GROWTH を有効にした起動を拒否します。

- ボットごとに固有の `AGENT_NAME`、`WORKSPACE_DIR`、`CONFIG_DIR`、`TEMPORARY_DIR` を使います。`FUNCTIONS_DIR` はワークスペース内に置きます。これらのディレクトリを他のボットと共有したり、他のボットのディレクトリを内包させたりしないでください。
- 読み書き可能なディレクトリは自分のワークスペース、設定・状態、一時保存先です。Kaedeのプログラム、依存パッケージ、選択したボットの環境ファイル、起動に必要なシステム資源などには読み取りを許可します。他のボットの環境ファイルや記憶、共有ホーム、システム全体の一時領域には読み取りを許可しません。起動時に引き継ぐ環境変数をボットの設定と選択したプロバイダーに絞ります。
- **CLIログインを使う場合の移行**　ボットの `HOME` を `CONFIG_DIR/home`（既定は `.kaede/<AGENT_NAME>/home`）に分離しました。例として `AGENT=sakura npm run growth -- home` で保存先を確認できます。各CLIはこのホームでログインしてください。Codex はその下の `.codex`、Claude は `.claude`、GitHub CLI は `.config/gh` を使用します。通常会話とGROWTHは同じボットの認証を使います。共有ホームの認証はコピーしません。
- この制限は、同一ボットが使用する認証情報、ネットワーク、外部サービスやDockerソケットへのアクセスを遮断しません。各ボットには専用のOSユーザーと必要最小限の権限を使い、信頼できないコードにホストのDocker管理権限を渡さないでください。管理者の初期化・接続等のCLIは通常の権限で実行されます。

#### 自己成長モード

ボットが応答する全サーバーのチャンネルとスレッドで利用できます。既定では無効です。対象の `.env.<name>` に次の設定を追加し、そのプロセスを起動します。各ボットには固有の `AGENT_NAME` と別々の作業ディレクトリを使ってください。

```sh
GROWTH_ENABLED=1
```

**成長の報告はコマンドを実行したときだけ表示します。** Discordでは実行者にだけ表示します。以前の `GROWTH_REPORT_CHANNEL_ID` は無視します。定期実行でチャンネルやDMに投稿したり、成長レポートをログに流したりすることはありません。障害の運用ログは残ります。

チャンネルの指定は不要です。参加者の会話を毎日午前3時（日本時間）にチャンネルごとに振り返ります。定期実行中に次の時刻を迎えた場合は、その回をスキップします。

| 任意設定 | 動作 |
|---|---|
| `GROWTH_CRON="0 3 * * *"` | node-cron 形式で実行時刻を指定します。`off` にすると記録と検索は継続し、振り返りは `/growth run` だけになります。 |
| `GROWTH_TIMEZONE=Asia/Tokyo` | 定期実行のタイムゾーンを指定します。 |
| `GROWTH_OBJECTIVES` | AIによる振り返りとワークスペース保守の重点を指定します。 |
| `GROWTH_CURIOSITY_ENABLED=1` | 既定で有効。失敗のない依頼の共通点を探します。ワークスペースの自主探索には `GROWTH_SOURCE_ENABLED=1` も必要です。 |
| `GROWTH_SOURCE_ENABLED=1` | 夜間にワークスペースの変更案を1件まで作ります。事前に下記の初期化が必要です。 |
| `GROWTH_ISSUES_ENABLED=1` | 夜間にKaede本体への依頼候補を選びます。公開投稿はCLIで明示的に送信した場合に限ります。 |

`GROWTH_ENABLED=0` でボットの学習と定期処理を停止します。管理者が明示的に実行するCLIは別に動作します。

1. **記録と検索**　学習に参加したいチャンネルやスレッドごとに `/growth join` を実行します。参加、記憶、評価、削除はチャンネルとユーザーごとに独立しています。DM、ボットの発言、`/watch` で応答対象外になったメッセージは記録しません。参加後は `SESSION_SCOPE` にかかわらず専用セッションに切り替わります。通常の応答対象メッセージ、返信、実行失敗、本人が返信に付けた👍・👎、返信での訂正を記録します。返信先が特定できない回答や他の人からの評価は紐付けません。
2. **振り返り**　夜間または `/growth run` で直近30件から改善目標と教訓を作ります。既定では通常会話と同じプロバイダーで、訂正、明示的な希望、失敗、評価、繰り返しの依頼を分析します。成長日記には集計、目標、練習成績、診断の警告、変更結果とKaedeへの依頼状況を載せ、参加したチャンネルで `/growth status` を実行すると本人の詳細を表示します。
3. **手順の習得**　例として「合計 1 2」を2回依頼し、`/growth run` で検索語、手順、試算を確認します。`/growth approve` で採用すると「合計 5 8」でも計算結果を会話に渡します。見送る場合は `/growth reject` を使います。採用済みの教訓は一致する検索語の長さ、評価と最終使用日を基に最大3件を利用します。
4. **評価と復元**　以前の例題で手順が検索できるか、挨拶などで誤作動しないか、合計・平均の固定問題が解けるかを変更前後で比較します。表示する点数は手順のテスト結果です。回答全体の正しさは人が確認します。最新の手順を単独で使った別々の回答に本人の👎が2件以上付き、👍より多くなると直前の状態に自動復元します。`/growth rollback` でも最後の採用を取り消せます。復元時はセッションを新しくします。

学習データは `CONFIG_DIR/growth/<bot ID>/<channel ID>/<user ID>.json` に保存します。経験は各抜粋320文字、最大100件、30日分です。期限切れは読み込み時に除外し、次回保存時または夜間処理で削除します。URLやトークンなどの一部を検出した入力は記録しません。完全な伏字化は保証しないため、機密情報を扱うチャンネルでは有効にしないでください。採用した手順と例題は利用枠24件と保管枠96件、日記は直近30件を保管します。`/clear` はセッションだけを初期化します。`/growth forget` は本人の学習ファイルを削除して参加を終了します。Discordの投稿、通常のログ、外部サービスの履歴は別管理です。

#### 手順の効果と記憶の管理

- `/growth compare enabled:true` を指定すると、自分の会話で1件だけ一致した手順を約20%の確率で使わずに回答します。両条件の返信が集まると `/growth status` に応答成功率、好評率、訂正率と母数を表示します。任意参加で、既定は無効です。`enabled:false` で解除できます。質問の難しさや会話履歴にも左右される参考値です。
- `/growth memory` で本人の手順IDを表示します。`action` と `id` で固定・固定解除・保管・再承認して復元を選びます。利用枠が満杯になると、固定されていない手順から停止状態、低評価、最終利用時期を考慮して保管します。保管枠を超えた場合は古い保管分から削除します。固定は有効期限や安全検査を免除しません。
- 既知の指示の上書きや認証情報を引き出す表現は記録対象から外します。却下・取り消した手順の指紋を直近100件保存し、同じ内容の再提案を抑えます。単純な整数式の誤りを検査しますが、事実の真偽を一般的に判定することはできません。

#### 教訓の再確認

時間に依存する表現を含む手順（天気、最新情報、価格など）は7日、その他は90日で検索から外します。返信で訂正された場合も、その回答で参照した手順を一時停止します。検索語の組み合わせが同じ手順を新たに承認すると旧版は停止し、新版を取り消すと有効な旧版を再び利用できます。人格、安全規則や権限の上書きを促す既知の表現は検証で拒否します。

- `/growth recheck` で自分の要確認一覧を表示します。4件ずつ、続きは `page` にページ番号を指定します。
- 本人が内容を確認し、正しい場合だけ `/growth recheck id:手順のID` で1件を再承認します。再現テストに合格すると有効期間と評価を更新します。事実の正しさは自動認定しません。

#### 停止と診断

`GROWTH_ADMIN_IDS` に管理者のDiscordユーザーIDをカンマ区切りで設定すると、以下の操作をそのボットの全サーバーに対して行えます。空の場合はCLIで操作します。サーバー管理者権限だけでは操作できません。

| Discord | CLI | 動作 |
|---|---|---|
| `/growth pause` | `npm run growth -- pause` | 自動処理と手動の振り返り、実験を停止。進行中の推論を中断し、遅れて届いた結果を破棄 |
| `/growth resume` | `npm run growth -- resume` | 処理を再開。次の実行から未処理の経験を再試行 |
| `/growth doctor` | `npm run growth -- doctor` | スケジュール、空き容量、DB、予算、ソース変更時のGitとDockerを確認 |
| `/growth progress` | `npm run growth -- progress` | 4週間の計画、開発状況、最近の確認テストと集計日記を確認 |
| `/growth monthly` | `npm run growth -- monthly` | 月間の会話、評価、トークン、推定費用を確認 |
| `/growth dashboard` | `npm run --silent growth -- dashboard > growth.html` | 日別の会話集計をオフラインで開けるHTMLとして取得 |

月間レポートとダッシュボードは `month` に `YYYY-MM` を指定できます。CLIではコマンドの後に対象月を渡します。省略時は当月です。会話の数字は定期処理で読み込めた経験を対象とし、再実行や評価の変更で重複加算しません。利用者ごとの保存上限を超えた経験は含められません。過去の匿名の日別集計は最大395日程度残ります。評価の予測には各手順の使用時点の好評見込みを使い、単独で使った手順への評価が5件以上ある月だけ実測と比較します。返信内容の正答率は推定しません。

停止状態は再起動後も残ります。通常会話、参加済みの経験記録、採用済みの個人手順の検索と本人による管理は続きます。完了済みのコミットや送信済みの依頼は取り消しません。定期処理では1日1回、診断の警告を成長日記に載せます。集計日記は直近28回を保存し、会話本文、個人のID、管理者の目標原文を含めません。

#### 破損時の復旧

- 手順と保管分を本人の学習ファイルの隣に `.memory` として複製します。例題は含みますが、会話履歴全体や送信待ちデータ、AI利用の同意は複製しません。破損時に本人が `/growth recover` を使うと、手順を停止状態で復旧します。再確認後に利用できます。`/growth forget` は複製も削除します。
- 定期処理の終了時に1日1回、実行予算、長期計画、実験履歴などのSQLiteスナップショットを検査して `CONFIG_DIR/growth-control/local.sqlite.backup` に保存します。`npm run growth -- backup` でも更新できます。同一ディスクの破損や紛失への対策は別途必要です。
- DBが破損した場合は `npm run growth -- pause` で停止し、ボットと他のCLIを終了してから `npm run growth -- recover-db` を実行します。正常なDBは上書きしません。破損ファイルは別名で残します。復旧後に状態を確認して `npm run growth -- resume` を実行してください。消費記録が巻き戻る可能性があるため復旧当日の新規予算消費を停止します。

#### 会話がない日の自主練習

`GROWTH_TRAINING_ENABLED=1`（既定）、好奇心とAI振り返りが有効な場合、定期処理の最後に1日1回練習します。`npm run growth -- train` でも同じ予算で試せます。不要なら `GROWTH_TRAINING_ENABLED=0` を設定します。1回につき実験1枠、AI呼び出しは通常2回分が必要で、満点時は2回目を省きます。一時障害による再試行も予算を使います。

訂正の反映、意図の確認、指定された形式、文脈の引き継ぎ、不確かな説明、依頼範囲について、固定問題と入力を変えた例題を使います。会話やファイルは使いません。解答はローカルで照合し、18問中17問以上の正解で次回は応用問題、応用で12問未満なら基礎に戻ります。点数はこの小さな課題セットでの参考値です。

確認テストで取りこぼしが多かった項目で、あらかじめ定義した別の手順を試します。その分野で正解が増えて3問とも正解し、全分野で以前の正解を落とさなかった場合だけ採用します。後日の同分野で2問以上外した手順は停止します。採用後は最長7日間、参加者の関連する質問でのみ補助情報に使います。専用URLや起動時と異なるモデルでの成績は会話に反映しません。プロバイダーのモデルの重みは変更しません。

#### 好奇心による提案と採用後の測定

「合計 1 2」と「合計 2 3」のように、異なる入力に共通する作業から再利用できる手順を探します。ローカル処理でも利用できます。手順のテストと本人の承認はこれまでと同じです。

夜間は依頼、失敗、訂正、低評価をそれぞれ1つの依頼につき1回だけ集計します。後日届いた評価や訂正も新たな項目として拾います。集計済みの印は再起動後も保持します。導入前の印のない記録は初回に一度集計されます。新たな失敗、訂正、低評価があればその改善を優先します。それ以外はワークスペースごとに7日に1回まで、週間目標に応じて自主探索します。提案がなかった回も間隔を空けます。自主探索だけで公開Issueを投稿することはありません。

- `/growth status` では最近の採用手順について、採用前に検索語が一致した依頼と、採用後にその手順を参照した依頼を比較します。
- 夜間の成長日記では、依頼時にワークスペースでチェックアウトされていた `main` のコミットごとに集計し、直前に使われた別の版と現在の版を比較します。未採用の変更案は対象外です。手作業のコミットも含み、未コミットの変更やプロセスの再起動は検出しません。
- 応答成功率は返信または失敗を確認できた依頼のうち失敗記録がない割合、好評率は評価のうち👍の割合、訂正率は結果を確認できた依頼のうち訂正があった割合です。保存期間内の記録から再計算し、分母と分子を表示します。片方が5件未満なら参考値と表示します。依頼内容や利用者の違いも影響するため、変更の効果を断定する指標ではありません。自動復元には下記の追加条件を設けています。

#### 再試行と実行予算

ワークスペース改善とIssue候補には、利用者の学習ファイルにそれぞれ未処理の件数を保存します。成功した処理だけを完了にし、一時障害や予算切れの場合は次の定期実行に持ち越します。後から届いた評価は次回に反映します。未処理分も元の経験の保存期間、件数上限、`/growth forget` に従います。自主探索の7日間は処理成功時から数えます。

| 設定と既定値 | 適用範囲 |
|---|---|
| `GROWTH_MAX_RETRIES=2` | AI呼び出しや検証環境の一時障害時の追加試行回数。待ち時間を延ばして再試行します。テストの不合格やIssue投稿はその場で自動再送しません。 |
| `GROWTH_MAX_RUNTIME_MINUTES=30` | 1回の処理の制限時間。外部呼び出しの待ち時間を制限し、期限後に新しい実験やコミットを開始しません。 |
| `GROWTH_MAX_AI_CALLS=50` | 1日のAI呼び出し回数。失敗した呼び出しも含みます。 |
| `GROWTH_MAX_INPUT_BYTES=2000000` | 1日にAIに渡す指示文と入力JSONの合計バイト数。出力トークンや請求金額の上限ではありません。 |
| `GROWTH_MAX_EXPERIMENTS=6` | 1日に検証する候補数。自動退避と自主練習の検証も含みます。 |
| `GROWTH_MAX_COMMITS_PER_DAY=3` | 1日のコミット作成の上限。復元も含みます。 |

任意の `GROWTH_MAX_TOKENS` は1日の入出力合計です。費用を見る場合は `GROWTH_INPUT_USD_PER_MILLION` と `GROWTH_OUTPUT_USD_PER_MILLION` に利用先の100万トークンごとの米ドル単価を指定します。両方を正の値にすると `GROWTH_MAX_COST_USD` で日次の推定料金を制限できます。空欄では追加の上限を設けません。

呼び出し前に入力のUTF-8バイト数の半分と `GROWTH_OUTPUT_RESERVE=2048` トークン分を確保します。プロバイダーから利用量を取得できた場合はその値で精算し、不明な場合は入出力のバイト数から推計します。応答がない場合は予約を残します。超過した結果は採用せず、後続の呼び出しを止めます。実際の出力やキャッシュ、別料金などにより請求額は上限を超えることがあります。

日次予算は `GROWTH_TIMEZONE` の日付単位です。夜間処理、Discordの手動振り返り、GROWTHの変更用CLIで共有します。事前に消費枠を確保するため、失敗した試行も消費します。通常会話の利用量は含みません。ボット固有の `CONFIG_DIR/growth-control/local.sqlite` に使用量や実験履歴を保存します。

#### 週間目標と比較実験

直近7日の実行失敗率、訂正率、低評価率を比較し、改善の余地が大きい項目を次の目標にします。目立った問題がなければ、共通化、説明の更新、テストの拡充、機能の組み合わせから試行の少ないものを選びます。7日後に参考指標の変化を成長日記に載せ、次の目標を決めます。管理者の目標は優先し、変更された場合は次回の目標選定に反映します。

好奇心が有効な場合、4週間の目標も保持し、原因の特定、解決方法の比較、別の入力での確認、効果の振り返りへと週ごとに重点を移します。新しい観測を含む5件以上の週次指標が2回続けて改善しない場合や、直近7日間で有効な実験が直近3件連続して失敗した場合は、課題を絞って別の方法を試すよう促します。検証環境の障害は実験の連続失敗に数えません。

同じファイルの同じ課題に対して最大 `GROWTH_CANDIDATES=3` 案（設定上限5）を一度に求めます。JS・TSは各案の回帰テストをまとめ、変更前に問題が再現することを確認し、各案を個別の検証用コピーで比較します。すべての回帰テストとテスト一式を通った案だけを選びます。`GROWTH_EVALUATION=smallest` では置換前後の合計バイト数、`speed` では検証の経過時間を優先します。時間にはコンテナ起動等も含みます。テストなしの説明書などは差分サイズで比較します。

`npm run growth -- history` で直近の試行、失敗理由と教訓、検証時間、日別使用量を確認できます。直近200件の実験を保持し、同一の版で失敗した変更案や、悪化して復元した案の再適用を抑えます。実験記憶には操作分類と変更案のハッシュなどを使い、会話やコード本文、エラーログは記録しません。

#### 日をまたぐ調査と開発

`GROWTH_SOURCE_ENABLED=1` と好奇心が有効なときに動作します。`GROWTH_PROJECTS_ENABLED=0` で停止できます。管理者の目標を優先し、未確認という返信や同じ依頼の繰り返し、訂正、失敗、評価の集計から課題を決めます。調査と実装を別の日に行い、資料を再確認してから会話手順、説明書、新しい道具の変更案を作ります。道具は `functions/` 直下に提案し、ハンドラーのテストとツールの構造検査を通します。手動採用を待ち、対象コミットの採用を検出してから7日後に採用前後の状況を振り返ります。別の版に変わった場合やデータ不足の場合は効果の判定を保留します。

調査にはコミット済みの `docs/` と `knowledge/` のMarkdown・テキストと内蔵の手順を使います。`GROWTH_RESEARCH_URL` に管理者が公開文書のURLを設定すると、追加で1文書を読み、抜粋をGROWTHのAIへ送ります。許可するURLは `https://raw.githubusercontent.com/` の `discord/discord-api-docs` または `nodejs/node` の単一のブランチ名・タグ・コミットに続く `doc/`、`docs/`、`developers/` 以下の `.md` と `.mdx` に限ります。リダイレクト、認証、利用者の会話による検索には対応しません。空欄なら外部資料を取得しません。

#### 条件付きの自動採用

既定は `GROWTH_AUTO_APPLY=0` です。次の例では管理者がファイルごとに独立した正解を設定しています。正解データはモデルの入力にもワークスペースのコミットにも加えません。機密情報は書かないでください。

```sh
GROWTH_AUTO_APPLY=1
GROWTH_ACCEPTANCE_JSON='{"functions/counter.ts":{"name":"sum","cases":[{"args":[2,4],"expected":6},{"args":[0,3],"expected":3},{"args":[10,-1],"expected":9}]},"docs/guide.md":{"required":["集計は週単位です。"]}}'
```

- 関数は `functions/` 直下の既存のJS・MJS・TSファイルで、引数を変えず数値式だけを返す単一の名前付き関数に限定します。回帰テストも許可された形式に限定し、異なる入力を最低3組用意します。共通テストを通過した案を評価順に調べ、管理者のテストが変更前に失敗し変更後に全件成功する案を選びます。
- 文書は `docs/` 直下の既存のMarkdown・テキストに限り、管理者が指定した平文の行だけを末尾に足せます。人格やルールを設定するファイルは自動採用しません。
- 作業中の追跡ファイルや未採用の変更がなく、`main` から直接作成した検証済みコミットだけを早送りします。対象外や条件未達の案はレビュー用ブランチに残し、危険な操作や保護対象への変更は提案段階で拒否します。静的検査や少数のテストでは安全性と正確性のすべてを保証できません。

自動採用時は復元用にコミット1枠を事前に確保し、余裕がなければレビュー待ちにします。採用したファイルを読み直して検証済みの内容と照合し、関数は実ファイルのコピーで管理者のテストを再実行します。不合格時には、作業中の変更がないことを確認して直前の版へ復元します。確認中に停止した場合は次の定期実行で未確認の変更を復元します。

#### 採用後の自動復元

`GROWTH_SOURCE_ENABLED=1` の定期実行で、`GROWTH_AUTO_ROLLBACK=1`（既定）の場合に判定します。変更前後の各版で `GROWTH_ROLLBACK_MIN_SAMPLES=20` 件以上が必要です。失敗率、訂正率、低評価率のいずれかが `GROWTH_ROLLBACK_DROP_PERCENT=20` ポイント以上悪化し、変更後に該当事象が4件以上あれば復元対象です。低評価率の分母は評価済みの回答です。最低件数と悪化幅の下限はそれぞれ10件、10ポイントです。

対象はこのボットが生成を記録した自動変更で、現在のmainと提案ブランチの先頭が一致し、親コミットも記録に一致する場合に限ります。追跡ファイルに未コミットの作業がある場合や、未採用の提案がある場合は保留します。復元は親の内容を持つ新しいコミットを作り、mainを早送りで更新します。履歴の消去やプロセス再起動は行いません。`GROWTH_AUTO_ROLLBACK=0` で停止できます。

#### ワークスペースの整理

`npm run growth -- maintenance` で内容が同一の関数、未使用候補、古い知識や説明書、退避済みファイルを表示します。`GROWTH_STALE_DAYS=90` 日以上更新がなく、Kaede経由の利用記録もない関数を未使用候補とします。利用記録には関数パスのハッシュと更新日時を使います。直接実行した関数などは記録されません。

共通化を目標にした自主探索では、内容が同一で古く、他のファイルに名前の参照が見当たらない関数に限り、テスト前後の成功を確認して退避案を作ります。その他の候補はAIが見直しや説明更新を検討します。管理者による退避・復元案の作成例を示します。

```sh
npm run growth -- archive functions/old.ts
npm run growth -- restore functions/old.ts
```

退避先は `.growth-archive/<元の相対パス>.archived` です。手動の退避・復元はファイル移動の提案だけを行います。未採用の間は稼働ファイルを変更しません。

#### AIによる振り返りとソース変更

振り返り、ワークスペースの修正案生成、Issue候補の選択は、既定で通常会話の `AGENT_PROVIDER` と認証を使います。Claude・Codex のログインやAPIキー、Copilot のログイン・GitHubトークン・BYOK、Antigravity・汎用ACPのCLI設定を利用できます。GROWTH用のキーは不要です。会話とは別のセッションを毎回作り、Discordの送信ツールは渡しません。モデルは起動時の `AGENT_MODEL` を使います。空ならプロバイダーの既定値を使い、会話中の `/model set` は反映しません。

| 使い方 | 設定 |
|---|---|
| 通常会話と同じ認証・モデル | 以下のモデル、URL、キーの3項目を空にする |
| 同じ認証でモデルを変更 | `GROWTH_MODEL` だけ指定する |
| 別のAIへ切り替え | `GROWTH_CHAT_URL` にChat Completions互換の完全なURLを指定し、必要に応じて `GROWTH_MODEL` と `GROWTH_API_KEY` を設定する |

専用URLには通常会話の認証情報を送りません。どちらの方式でも失敗時に別の接続先へ自動で再送しません。

```sh
GROWTH_REFLECT_WITH_AI=1
GROWTH_MODEL=
GROWTH_CHAT_URL=
GROWTH_API_KEY=
GROWTH_SOURCE_ENABLED=0
GROWTH_SOURCE_OBJECTIVE="ワークスペースの関数や使い方の説明を改善する"
GROWTH_REPOSITORY=
GROWTH_PUSH=0
```

- `GROWTH_REFLECT_WITH_AI=1` で、参加者の質問・返信・訂正の抜粋、評価と手順を指定先に送ります。既定は `1` です。以前の設定で `0` を指定している場合はローカルのルールによる振り返りを続けます。ローカルからAIに移行した場合やプロバイダー・専用URLの送信先が変わった場合は、改めて `/growth join` を実行した参加者だけが対象です。
- `GROWTH_SOURCE_ENABLED=1` で夜間にボットごとに1回、コミット済みのワークスペースのテキスト、集計件数、整理候補、実験の教訓、週間目標と管理者の目標をAIに渡します。目標は `GROWTH_SOURCE_OBJECTIVE`、空なら `GROWTH_OBJECTIVES` を使います。会話の振り返りをローカルに限定しても、変更案とIssue候補の生成にはAIを使います。

#### ワークスペース全体の自己改善

ボットごとに異なる `WORKSPACE_DIR` と `AGENT_NAME` を設定します。スキル、関数、プロンプト、設定、説明書など、ワークスペース全体でファイルの新規作成と編集ができます。Kaede本体のソースや履歴はコピーしません。以前の `CONFIG_DIR/source/` の履歴や接続先は引き継ぎません。

以下は `.env.sakura` に `WORKSPACE_DIR=./workspace-sakura`、`AGENT_NAME=sakura` を設定した例です。Kaedeのルートで一度だけ初期化します。既存のGitリポジトリでは初期化を中止します。

```sh
export AGENT=sakura
npm run growth -- init local
git -C workspace-sakura status --short
# AIに渡せるファイルを確認して登録する例
git -C workspace-sakura add -- AGENTS.md functions
git -C workspace-sakura commit -m "ワークスペースの初期登録"
npm run growth -- run
git -C workspace-sakura diff main...growth/sakura
```

- 初期状態は空の履歴です。未追跡ファイルや未コミットの作業を自動で取り込みません。秘密情報、個人情報、会話記録、添付ファイルを登録しないでください。ファイル名と本文の検査だけで全ての機密情報を検出することはできません。
- `npm run growth -- run` は集計件数をゼロにして1回試します。シンボリックリンク、別リポジトリ、Git管理領域、認証ファイルやGitHub Actionsのワークフローなどは対象外です。AIへの入力はテキスト1件96,000バイト、合計384,000バイトまでです。
- Gitの差分とJSONの構文を検査します。JS・TSの変更では、追加テストが変更前に失敗し、変更後に成功することと前後のテスト一式の成功を確認します。Dockerとローカルの `node:24-bookworm` イメージが必要です。ネットワークを無効にし、検査用ファイルだけを読み取り専用で渡します。依存関係はインストールしません。検証できなければコミットしません。
- 変更案は `growth/<AGENT_NAME>` に積み重なります。既定では稼働中のファイルとステージは変わりません。最新の自動変更は `npm run growth -- revert` で取り消せます。採用時は内容と安全性を確認し、ワークスペースのmainで `git -C workspace-sakura merge --ff-only growth/sakura` を実行します。両ブランチが分岐した場合は自動処理を停止します。採用後の関数はボットの権限で動くため、実行前にレビューしてください。

**任意のGitHub連携**　`gh` で認証し、`GROWTH_REPOSITORY=所有者/リポジトリ名` を設定します。`npm run growth -- connect private` で専用の非公開リポジトリを作成するか、`npm run growth -- connect existing` で既存の非公開リポジトリに接続します。Forkは接続できません。送信するとコミット履歴も共有されるため、事前に全履歴を確認してください。`GROWTH_PUSH=1` でコミット後の自動送信と `npm run growth -- push` が有効になります。送信先のID、非公開設定、書き込み権限を毎回確認します。送信に失敗してもローカルのコミットは残ります。

#### Kaede本体への改善依頼

依頼先は [mizushino/kaede の公開Issue](https://github.com/mizushino/kaede/issues) に固定しています。ワークスペースのGitHub連携は不要です。AIは依頼、低評価、訂正、失敗の合計件数だけから依頼の種類を選びます。件名と本文はコード内の定型文だけで作ります。会話、ログ、個人名、各種ID、ファイル、集計値、AIの自由記述は転記しません。

```sh
npm run growth -- issue                      # 種類を一覧表示
npm run growth -- issue diagnostics          # 件名と本文を確認
npm run growth -- issue diagnostics --send   # この定型文を公開投稿
```

- `GROWTH_ISSUES_ENABLED=1` で定期実行時に依頼候補を保存し、管理者が `/growth progress` で確認できます。旧設定 `GROWTH_ISSUE_AUTO_SUBMIT` は無視します。送信は明示的な `issue ... --send` だけです。
- 投稿時だけ `GROWTH_ISSUE_TOKEN` が必要です。**投稿者のGitHubアカウントは公開されます。** 専用アカウントを使い、対象リポジトリのIssuesだけに書き込み権限を付与してください。認証情報はワークスペース外で管理します。
- 同じ件名のIssueがあれば終了済みでも再投稿しません。重複確認は最大2,000件で、確認できなければ送信を中止します。依頼の種類を追加するときは `src/core/growth/issues.ts` の定型文を個人情報や実データが入っていないかレビューしてください。

#### 応答モード（誰に反応するかを絞る）

すべてのメッセージに反応させずに、メンション・名前呼びかけ時だけ動かしたい場合に使います。

| 環境変数 | 説明 |
|----------|------|
| `RESPONSE_MODE` | `all`（既定: 全メッセージ） / `mention`（@メンション・リプライのみ） / `keyword`（メンション or キーワード一致） / `off`（通常メッセージへ反応しない） |
| `RESPONSE_KEYWORDS` | カンマ区切り、大文字小文字無視の部分一致。`keyword` モードで使うキーワード |

`/watch` スラッシュコマンドでチャンネルごとに上書きでき、`.kaede/<agent>/watch.json` に保存されます。`keyword` モードではチャンネルごとのキーワード上書きも設定できます。`mention` / `keyword` モードでも、自分への @メンションやリプライには常に反応します。`off` は通常メッセージ・メンション・リプライすべてを無視しますが、スラッシュコマンドは引き続き利用できます。

---

### 🐙 GitHub Copilot（`AGENT_PROVIDER=copilot`）

#### 認証

以下のいずれかの方法で認証します:

**方法 A: `npx copilot login`（推奨）**

Copilot CLI を起動して OAuth デバイスフローでログインします。トークンは OS のクレデンシャルストア（無ければ `~/.copilot/`）に保存されます。

```sh
npx copilot login
```

**方法 B: Personal Access Token**

[GitHub Personal Access Tokens](https://github.com/settings/personal-access-tokens/new) で新しいトークンを作成し、以下の権限を付与してください:

- **Copilot Chat**
- **Copilot Requests**

生成したトークンを `.env` の `GITHUB_TOKEN` に設定します。

#### BYOK（Bring Your Own Key）

GitHub Copilot の代わりに、任意のモデルプロバイダー（OpenAI, Azure OpenAI, Anthropic, Ollama など）を使用できます。`.env` に以下の環境変数を設定してください:

| 環境変数 | 必須 | 説明 |
|----------|------|------|
| `AGENT_MODEL` | ✅ | 使用するモデル識別子 |
| `COPILOT_PROVIDER_BASE_URL` | ✅ | モデルプロバイダーの API エンドポイント |
| `COPILOT_PROVIDER_TYPE` | - | プロバイダーの種類: `openai`（デフォルト）, `azure`, `anthropic` |
| `COPILOT_PROVIDER_API_KEY` | - | プロバイダーの API キー（Ollama などローカルプロバイダーには不要） |
| `COPILOT_MAX_CONTEXT_WINDOW_TOKENS` | - | 入力と出力を合わせたコンテキスト長の上書き値 |
| `COPILOT_MAX_PROMPT_TOKENS` | - | 入力（プロンプト）トークン上限の上書き値 |
| `COPILOT_BACKGROUND_COMPACTION_THRESHOLD` | - | バックグラウンド compaction を開始する使用率（0〜1） |
| `COPILOT_BUFFER_EXHAUSTION_THRESHOLD` | - | compaction 完了待ちに入る使用率（0〜1） |

**設定例（OpenAI）:**

```sh
COPILOT_PROVIDER_BASE_URL=https://api.openai.com/v1
COPILOT_PROVIDER_TYPE=openai
COPILOT_PROVIDER_API_KEY=sk-...
AGENT_MODEL=gpt-4o
```

**設定例（ローカル Ollama）:**

```sh
COPILOT_PROVIDER_BASE_URL=http://localhost:11434/v1
AGENT_MODEL=llama3
```

**エージェントごとにコンテキスト長を明示したい場合（例: `.env.yotsuba`）:**

```sh
AGENT_MODEL=Qwen3.6-27B
COPILOT_MAX_CONTEXT_WINDOW_TOKENS=262144
COPILOT_MAX_PROMPT_TOKENS=245760
```

`COPILOT_MAX_PROMPT_TOKENS` は `COPILOT_MAX_CONTEXT_WINDOW_TOKENS` 以下に設定してください。入力上限には、モデルの最大出力分の余白を残すことを推奨します。両方を設定した状態で入力上限がコンテキスト長を超えている場合は、設定エラーとしてセッション作成を中止します。

各項目が未指定の場合は、その項目について SDK / ランタイム側の既定値を使用します。Copilot SDK は履歴圧縮の上限として入力トークン上限を優先するため、コンテキスト長を拡張して実際に利用したい場合は入力トークン上限も明示してください。

> **Note:** BYOK 使用時は `GITHUB_TOKEN` を設定しなくても動作します。`GITHUB_TOKEN` を設定した場合は GitHub 認証が優先されます。

---

### 🟣 Claude Agent（`AGENT_PROVIDER=claude`）

#### 認証

以下のいずれかの方法で認証します:

**方法 A: Claude Code でログイン済み**

Claude Code をインストールして起動し、ログインを済ませておけば、Claude Agent SDK は同じ認証情報を再利用します。

```sh
npx claude   # 起動して画面の指示に従いログイン
```

**方法 B: API キー**

Anthropic Console で発行した API キーを `.env` の `ANTHROPIC_API_KEY` に設定します。

```sh
ANTHROPIC_API_KEY=sk-ant-...
```

#### Claude 関連の環境変数

| 環境変数 | 説明 |
|----------|------|
| `AGENT_MODEL` | 使用するモデル（例: `sonnet`, `opus`） |
| `AGENT_REASONING_EFFORT` | Claude の思考レベル（`low` / `medium` / `high` / `xhigh`）。SDK の `effort` オプションへ渡されます |
| `CLAUDE_COMMAND` | Claude Code 実行ファイルのパスまたはコマンド（既定: SDK 同梱の glibc/musl native binary を自動選択） |
| `CLAUDE_ARGS` | Claude Agent SDK から Claude Code に追加する引数 |
| `CLAUDE_PERMISSION_MODE` | Claude Agent SDK の permission mode（既定は `default`）。`bypassPermissions` は無効です。 |
| `CLAUDE_ALLOWED_TOOLS` | Claude Agent SDK に渡す auto-allow ツール一覧（カンマ区切り） |
| `CLAUDE_DISALLOWED_TOOLS` | Claude Agent SDK で禁止するツール一覧（カンマ区切り、既定で `AskUserQuestion` を含む） |

---

### 🟢 Codex Agent（`AGENT_PROVIDER=codex`）

#### 認証

OpenAI Codex CLI を `npx codex login` で認証済みであれば、Codex SDK は同じ認証情報を再利用します。`CODEX_API_KEY` を `.env` に設定して直接認証することもできます。

#### Codex 関連の環境変数

| 環境変数 | 説明 |
|----------|------|
| `AGENT_MODEL` | 使用するモデル（例: `gpt-5.5`、`gpt-5.4`、`gpt-5.4-mini`、`gpt-5.3-codex`） |
| `AGENT_REASONING_EFFORT` | Codex の思考レベル（`minimal` / `low` / `medium` / `high` / `xhigh`） |
| `CODEX_MODELS` | `/models` の一覧表示で使う候補をカンマ区切りで上書き（既定: `gpt-5.5,gpt-5.4,gpt-5.4-mini,gpt-5.3-codex,gpt-5.3-codex-spark,gpt-5.2`） |
| `CODEX_API_KEY` | Codex 用 API キー（`npx codex login` 済みなら不要） |
| `CODEX_BASE_URL` | カスタム OpenAI 互換エンドポイント |
| `CODEX_PATH` | `codex` 実行ファイルのパス（既定: SDK 同梱の native binary を自動選択） |
| `CODEX_SANDBOX_MODE` | サンドボックス（`read-only` / `workspace-write`、既定: `workspace-write`） |
| `CODEX_APPROVAL_POLICY` | 承認ポリシー（`never` / `on-failure`、既定: `never`） |
| `CODEX_NETWORK_DISABLED` | 設定するとサンドボックス内のネットワークを無効化 |
| `CODEX_WEB_SEARCH_DISABLED` | 設定すると組み込みウェブ検索を無効化 |
| `CODEX_AUTO_COMPACT_TOKEN_LIMIT` | Codex の自動コンパクト閾値をトークン数で直接指定（例: `140000`） |
| `CODEX_CONFIG_JSON` | 追加の `--config` を JSON で注入（トップレベルの TOML キーへ展開） |

#### ⚠️ 承認モデルの注意

Codex SDK には Claude / Copilot のような外部承認コールバックが用意されていません。そのため `CODEX_APPROVAL_POLICY=on-request` や `untrusted` を設定すると、codex CLI が stdin で承認待ちになりボットが応答を返せなくなります。これを避けるため、本実装では `on-request` / `untrusted` が指定されても自動的に `never` にフォールバックし、警告ログを出します。承認制御が必要な場合は `CODEX_SANDBOX_MODE` を `read-only` にする等で代替してください。

---

### 🔷 Antigravity CLI（`AGENT_PROVIDER=antigravity`）

Kaede は `WORKSPACE_DIR` で `agy acp` を起動し、`@agentclientprotocol/sdk` 2.16.1 の安定版 API で [ACP v1](https://antigravity.google/docs/ide/extensions/acp/) に接続します。Discord 操作には同梱の MCP サーバーを使います。

#### インストールと初回ログイン

1. [公式のインストール手順](https://antigravity.google/docs/getting-started/?tab=cli) に従って、`agy acp` に対応する Antigravity CLI（[1.5.0 以降](https://antigravity.google/docs/changelog/)）をインストールします。
2. Bot を実行する OS ユーザーで `agy acp --help` を確認し、ターミナルで `agy` を起動してログインします。プロジェクト内の CLI を使う場合は、各コマンドの `agy` を `./.kaede/bin/agy` に置き換えてください。
3. `.env` の `AGENT_PROVIDER` を `antigravity` に設定して Bot を起動または再起動します。初回は `AGENT_MODEL` と `ANTIGRAVITY_APPROVAL_MODE` を空にして、CLI の既定値で開始できます。

#### Antigravity 関連の環境変数

| 環境変数 | 説明 |
|----------|------|
| `AGENT_MODEL` | 使用するモデル ID。`/model list` で候補を確認できます |
| `ANTIGRAVITY_COMMAND` | `agy` の実行ファイルのパス。空ならリポジトリ内の `.kaede/bin/agy`、次に `PATH` 上の `agy` を探します |
| `ANTIGRAVITY_ARGS` | `agy acp` に追加する引数をスペース区切りで指定します。`acp` は自動で付きます |
| `ANTIGRAVITY_APPROVAL_MODE` | CLI の ACP セッションモード。`default` / `accept-edits` / `plan` または利用可能な環境では `auto` も指定できます |

`PERMISSION_AUTO_APPROVE` は、CLI が Kaede に送る承認リクエストの処理を決めます。CLI 自体の許可・拒否ルールも引き続き適用されます。

### 🤖 汎用 ACP（`AGENT_PROVIDER=acp`）

任意の ACP（Agent Client Protocol）対応 CLI を、専用 provider クラスを書かずに環境変数だけで接続できる汎用 provider です。

#### ACP 関連の環境変数

| 環境変数 | 説明 |
|----------|------|
| `ACP_COMMAND` | **必須**。ACP CLI の実行ファイルパス |
| `ACP_ARGS` | CLI に渡す引数（スペース区切り、既定: `--acp`） |
| `ACP_NAME` | provider のスラグ名（既定: `acp`） |
| `ACP_DISPLAY_NAME` | 表示名（既定: `ACP`） |
| `ACP_ICON` | ステータスアイコン絵文字（既定: 🤖） |
| `ACP_STATE_SUBDIR` | セッション状態の保存先サブディレクトリ（既定: `acp-sessions`） |
| `ACP_APPROVAL_MODE` | 初期セッションモード（既定: `default`） |
| `ACP_CONTEXT_WINDOW` | コンテキストウィンドウのトークン数（既定: 1,048,576） |
| `ACP_PROMPT_HEADING` | 権限プロンプトの見出し |
| `ACP_AUTH_ERROR_MATCH` | 致命的な認証エラーと判定する部分文字列（既定: `authentication`） |
| `ACP_ENV_<NAME>` | CLI に追加で渡す環境変数（プレフィックスは除去されます） |

## 🌐 セッションスコープ

`SESSION_SCOPE` 環境変数でセッションの共有範囲を切り替えられます:

| 設定値 | 動作 |
|--------|------|
| `channel`（デフォルト） | チャンネルごとに独立したセッション。各チャンネルが別々の会話を持つ |
| `server` | サーバー全体で 1 つのセッションを共有。どのチャンネルで話しても同じ会話の続き |

```sh
# .env に追加
SESSION_SCOPE=server
```

`server` モードでは、Bot はサーバー内のどのチャンネルからメッセージを受けても同一のセッション（会話履歴）を使用します。タイピング表示やステータスは、最後にメッセージを受信したチャンネルに表示されます。

## 🔄 PM2 によるプロセス管理

[PM2](https://pm2.keymetrics.io/) を使うと、Bot をバックグラウンドで常駐させ、クラッシュ時の自動再起動やシステム起動時の自動起動が可能になります。

```sh
# PM2 のインストール
npm install -g pm2

# システム起動時の自動起動を設定
pm2 startup

# Bot を起動
pm2 start ecosystem.config.cjs

# 現在のプロセスリストを保存（再起動時に自動復元）
pm2 save

# ログの確認
pm2 logs kaede
```

マルチエージェント構成の場合は、`ecosystem.config.cjs` に複数のアプリ定義を追加してください。

## 📁 プロジェクト構成

```
src/
├── index.ts              # エントリーポイント（起動・グレースフルシャットダウン）
├── core/
│   ├── bot.ts            # Bot 基底クラス（チャンネル/サーバーごとの Agent 管理・provider 切替）
│   ├── client.ts         # Copilot クライアント管理（遅延初期化・再接続）
│   ├── messenger.ts      # メッセージング抽象クラス（プラットフォーム共通ロジック）
│   ├── messages.ts       # メッセージ型定義
│   ├── permissions.ts    # 権限管理（自動承認 / ユーザー確認）
│   ├── functions.ts      # 関数ローダー（動的インポート・CRUD・ホットリロード）
│   ├── prompts.ts        # `.prompt.md` ローダー（カスタムスラッシュコマンド）
│   ├── scheduler.ts      # cronスケジューラー（定期タスク管理・JSON永続化）
│   ├── counter.ts        # リクエスト回数カウンター（永続化）
│   ├── queue_state.ts    # 保留メッセージ・未送信返信のスナップショット永続化
│   ├── tool_contract.ts  # Discord MCP ツール名の共有定義
│   ├── tools.ts          # Copilot SDK 向けコアツール定義
│   ├── status.ts         # ステータスアイコンマップ（ツール名 → 絵文字）
│   └── logger.ts         # シンプルなログユーティリティ
├── providers/
│   ├── provider.ts       # BaseProvider 抽象クラス（ステータス整形・env 構築・ツール名/詳細/elicitation 共通化）
│   ├── base_agent.ts     # BaseAgent 抽象クラス（共通の処理ループ・retry スケルトン・dispose 骨格）
│   ├── index.ts          # provider のエクスポート集約
│   ├── copilot.ts        # GitHub Copilot SDK 実装
│   ├── copilot_agent.ts  # Copilot 用 Agent ラッパー（ToolContext 実装）
│   ├── claude.ts         # Claude Agent SDK 実装（モデル一覧/effort/binary 解決）
│   ├── claude_agent.ts   # Claude 用 Agent ラッパー（MCP 経由で Discord 操作）
│   ├── codex.ts          # Codex SDK 実装
│   ├── codex_agent.ts    # Codex 用 Agent ラッパー（MCP 経由で Discord 操作）
│   ├── antigravity.ts    # Antigravity CLI / ACP 実装
│   ├── antigravity_agent.ts # Antigravity 用 Agent ラッパー（MCP 経由で Discord 操作）
│   ├── acp.ts            # ACP 共通基底クラス（接続/セッション/権限/ファイルIO）
│   ├── acp_agent.ts      # ACP 用 Agent ラッパー（McpAgent を継承）
│   ├── acp_generic.ts    # 環境変数駆動の汎用 ACP provider
│   └── acp_generic_agent.ts # 汎用 ACP Agent ラッパー
├── discord/
│   ├── bot.ts            # Discord Bot 実装（イベントハンドリング・画像DL）
│   └── messenger.ts      # Discord Messenger 実装（リアクション承認・ステータス）
└── mcp/
    └── server.ts         # Discord 操作用 stdio MCP サーバー（Claude / Codex / Antigravity / 汎用 ACP が利用）
```

### 🏗️ アーキテクチャ

```
DiscordBot (discord/bot.ts)               ← Discord イベント受信
  └─ extends Bot (core/bot.ts)            ← チャンネル/サーバーごとの Agent 管理
       ├─ CopilotClientManager            ← Copilot クライアントの遅延初期化・世代管理
       ├─ Scheduler                       ← cronベースの定期タスク管理
       └─ Agent (provider 切替, BaseAgent を継承)
            ├─ CopilotAgent (providers/copilot_agent.ts)
            │    └─ CopilotCodeProvider   ← Copilot セッション・リトライ・関数呼び出し
            │         ├─ Tools / FunctionLoader
            │         └─ PermissionHandler
            ├─ ClaudeAgent (providers/claude_agent.ts)
            │    └─ ClaudeCodeProvider     ← Claude Agent SDK ラップ（resume/effort/MCP）
            ├─ CodexAgent (providers/codex_agent.ts)
            │    └─ CodexCodeProvider      ← Codex SDK ラップ（thread/MCP）
            └─ AntigravityAgent (providers/antigravity_agent.ts)
                 └─ AntigravityCodeProvider ← Antigravity CLI (ACP) ラップ（session/MCP）
                      └─ Discord MCP server (mcp/server.ts)

Messenger (core/messenger.ts)             ← プラットフォーム抽象化
  └─ DiscordMessenger (discord/messenger.ts)
```

プラットフォーム固有のコードは `discord/` に集約されており、`Messenger` 抽象クラスを実装すれば他のプラットフォームにも対応可能です。AI provider は `providers/` 配下で `BaseProvider` を継承する形で追加できます。

## 🤖 エージェント初期設定（AGENTS.md）

AI の挙動・性格・ルールはワークスペースの `AGENTS.md` に記述することで制御できます。Copilot SDK / Claude Agent SDK のいずれも、このファイルを自動的にシステムプロンプトに組み込みます。

### チャットで AGENTS.md を作る

ボットを起動後、チャット上で直接指示することで AGENTS.md を作成できます:

```
あなた自身の AGENTS.md を作ってください。
```

AI が `WORKSPACE_DIR/AGENTS.md` を作成します。その後も会話を通じて随時更新・改善していけます。


## ⌨️ スラッシュコマンド

Discord のスラッシュコマンドとして利用できます。

| コマンド | 説明 |
|----------|------|
| `/clear` | 現在のセッションをリセット（会話履歴・CLI セッションを削除） |
| `/watch [mode] [keywords]` | チャンネルごとの自動反応モードを表示・変更（`all` / `mention` / `keyword` / `off` / `reset`）。`keyword` ではカンマ区切りのキーワードを指定可能 |
| `/stats [days]` | リクエスト利用統計を表示（`days` で日数指定、1〜90、デフォルト 7） |
| `/context` | 現在のコンテキストウィンドウ使用量を表示（Copilot / Claude Agent SDK 両対応。1ターン以上やり取り後に利用可能） |
| `/restart [env]` | Bot プロセスを再起動（`env` 指定で `.env.<name>` に切り替え可能） |
| `/model set <model_id> [effort]` | 使用モデルを切り替え（Copilot 例: `/model set claude-sonnet-4.6 high` / Claude 例: `/model set sonnet high`） |
| `/model get` | 現在のモデルと推論レベルを表示 |
| `/model list` | 利用可能なモデル一覧を表示（Copilot はコスト含む / Claude は対応 effort 含む） |
| `/schedule add <cron> <channel> <prompt> [description]` | 定期実行スケジュールを登録 |
| `/schedule list` | 登録済みスケジュール一覧を表示 |
| `/schedule remove <id>` | スケジュールを削除 |
| `/schedule toggle <id>` | スケジュールの有効/無効を切り替え |

`effort` は `low` / `medium` / `high` / `xhigh` を指定可能。省略時はデフォルト値を使用します。

### カスタムプロンプトコマンド

デフォルトでは`{WORKSPACE_DIR}/prompts/`（及び `{WORKSPACE_DIR}/.github/prompts/`）内に存在する`.prompt.md` ファイルをファイル名でスラッシュコマンドとして自動登録します。`PROMPTS_DIR` を指定した場合はそのディレクトリだけを使います。

**プロンプトファイルの形式:**

```md
---
name: hello
description: Greet the user with a friendly message
argument-hint: Optional greeting style
---

Hello! I'm your AI assistant. How can I help you today?
```

- `name`: コマンド名（ファイル名が使われますが、上書き可能）
- `description`: コマンドの説明（Discord で表示）
- `argument-hint`: 引数の説明（省略可能、デフォルト: "Additional context or arguments"）

**例:**

- `hello.prompt.md` → `/hello` コマンドとして登録
- `/hello [args]` で実行 → プロンプト内容に `args` を追加してAIに送信

## 🛠️ AI ツール

### コアツール

| ツール | 説明 |
|--------|------|
| `send_message` | 💬 メッセージ送信（リプライ・画像添付対応、自動分割） |
| `get_messages` | 📨 チャンネルのメッセージ履歴取得 |
| `get_channels` | 📁 サーバーのチャンネル一覧取得 |

### スケジュール管理ツール

| ツール | 説明 |
|--------|------|
| `add_schedule` | 📅 cronスケジュールの登録（タイムゾーン: Asia/Tokyo） |
| `list_schedules` | 📋 登録済みスケジュールの一覧表示 |
| `remove_schedule` | 🗑️ スケジュールの削除 |

自然言語で「毎朝9時にニュースをまとめて」と伝えると、AI がcron式に変換してスケジュール登録します。スケジュールは `.kaede/<agent>/schedules.json` に永続化され、再起動後も自動復元されます。

### 関数管理ツール

| ツール | 説明 |
|--------|------|
| `list_funcs` | 🧩 インストール済み関数の一覧 |
| `read_func` | 📄 関数ファイルのソースコード表示 |
| `write_func` | ✍️ 関数の作成・更新（.ts/.js/.mjs） |
| `delete_func` | 🗑️ 関数の削除 |
| `run_func` | 🚀 関数内のツールを即時実行 |

### Copilot SDK / Claude Agent SDK 組み込みツール

各 SDK / CLI が提供する組み込みツール（`bash`, `view` / `Read`, `create` / `Write`, `edit`, `glob`, `grep`, `web_fetch` / `WebFetch` 等）も自動的に利用可能です。Claude / Codex / Antigravity / 汎用 ACP は、同梱の MCP サーバー（`mcp__discord__*`）経由で Discord を操作します。

## 🧩 関数システム

AI が自らツールを作成・管理できるホットリロード対応の関数システムです。関数ファイルは `WORKSPACE_DIR/functions/` に配置され、セッション開始時に動的にインポートされます。

### 関数ファイルの形式

```ts
import { z } from 'zod';

export const name = 'my-function';
export const description = '関数の説明';

export function createTools(ctx: unknown) {
  return [
    {
      name: 'my_tool',
      description: 'ツールの説明',
      parameters: z.object({ input: z.string() }),
      handler: async ({ input }) => {
        return { result: `Processed: ${input}` };
      },
    },
  ];
}
```

SDK への依存は不要で、`zod` のみ使用します。`write_func` で書き込んだ関数は `run_func` で即時実行でき、次回セッションからは自動的に読み込まれます。

## 🔐 権限管理

`PERMISSION_AUTO_APPROVE` 環境変数で操作の承認方式を制御します:

| 設定値 | 動作 |
|--------|------|
| `*` または未設定 | すべての操作を自動承認 |
| 空文字 | すべての操作でユーザー確認を要求 |
| `shell,write` | 指定した種別のみ自動承認、それ以外は確認 |

ユーザー確認が必要な場合、Discord 上で ✅ / ❌ リアクションによる承認フローが表示されます。

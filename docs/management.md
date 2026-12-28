# Bot の作成と運用

管理用コマンドは Kaede のルートで実行します。以下では Bot 名を `sakura` とします。Bot 名は保存先や Git ブランチを識別する名前です。先頭を半角英数字にし、半角英数字、`_`、`-` の 1〜50 文字で指定してください。

| コマンド | 用途 |
| --- | --- |
| `npm run init -- sakura` | 新規 Bot の設定を対話形式で作成。名前を省くと最初に質問 |
| `npm run setup -- sakura` | 作成・移行済みの Bot を再設定 |
| `npm run list` | 新旧の Bot 名、プロバイダー、有効な機能を一覧表示 |
| `npm run doctor -- sakura` | 設定や実行環境をオフラインで診断 |
| `npm run migrate -- sakura` | 旧構成の `.env.sakura` とワークスペースを移行 |
| `npm run backup -- sakura` | 設定、認証情報、ワークスペースを保存 |
| `npm run restore -- sakura` | 最新のバックアップを復元。末尾にバックアップ ID を追加して世代を指定可能 |

## 初回セットアップ

Node.js 24 を用意し、`npm ci` を実行します。Git 管理を有効にする場合は Git が必要です。Linux での起動には x86_64 または aarch64、`/usr/bin/python3`、Landlock ABI 3 以上が必要です。GROWTH は Linux で利用できます。Discord アプリの作成と各プロバイダーの認証方法は [README](../README.md) を参照してください。

```sh
npm run init -- sakura
```

Enter で既定値を選びます。`:back` でひとつ前の質問へ戻り、`:cancel` で中止できます。最後の保存確認に同意するまでファイルを作成しません。トークンやキーは入力中も非表示です。シェルの引数に秘密を書かないでください。

### 対話例

| 質問 | 回答例 | 結果 |
| --- | --- | --- |
| プロバイダー、認証方式、モデル | `codex`、`cli`、空欄 | ボット専用ホームのログインと既定モデルを利用 |
| Discord Bot トークン | 発行済みの値を入力 | 管理者用の認証ファイルに保存 |
| 応答モード、共有範囲 | `mention`、`channel` | メンションや返信に応答し、チャンネルごとに会話履歴を共有 |
| 性格、言語、回答形式 | 「落ち着いた口調」、`ja`、「結論を先に」 | ワークスペース内の人格と会話設定に反映 |
| 関数管理、定期タスク管理、GROWTH | `y`、`y`、`n` | 通常会話から使い始め、学習は後から追加 |
| Bot 管理者 | 自分の Discord ユーザー ID | 複数人の場合はカンマで区切る |
| Git 管理、詳細設定、保存確認 | `y`、`n`、`y` | 初期ファイルを専用の Git 履歴に登録して保存 |

Copilot、Claude、Codex では `cli` と `key` を選べます。Copilot は `byok` にも対応します。Antigravity と汎用 ACP では使用する CLI を別途インストールしてください。

GROWTH を選ぶと、好奇心、自主練習、自己改修、ワークスペース変更の自動採用、GitHub 連携、管理者 ID などを順に設定できます。振り返り用 AI は `chat` で通常会話の認証を使い、`custom` で専用 URL、`local` で会話の振り返りをローカル処理に限定します。自己改修と Issue 候補の選定は有効にすると AI を利用します。詳細設定ではツールの承認方式、推論レベル、定期実行、目標、実験数、コミット数、実行時間、再試行回数などを調整できます。

**GROWTH を有効にすると、全サーバーの応答対象のやり取りが自動で記録されます。** 会話はチャンネル・利用者別に保存し、検証に合格した手順を自動採用します。学習記録に保存期限はありません。管理者は[記録の範囲と AI の送信先](../README.md#growth-の設定)を事前に利用者に知らせ、保存先の空き容量を定期的に確認してください。送信先の変更後は、未処理の会話も変更先で振り返ります。

GROWTH は AI 利用量や料金に日次上限を設けません。月間の利用量は `/growth monthly` で確認できます。単価を指定すると[推定費用](../README.md#ai-利用量と推定費用)も表示します。

自己改修を選ぶと Git 履歴が必要になるため自動で初期化します。自動採用にはファイルごとの合格条件が必要です。GitHub のリポジトリ作成・接続、Issue の公開は別途管理者が実行します。

### 保存先と起動

| 場所 | 保存するもの |
| --- | --- |
| `workspace/sakura/` | 会話設定と有効な機能に対応する[初期ファイル](../templates/default/) |
| `.kaede/sakura/policy.json` | プロバイダー、応答範囲、権限、管理者 ID、実行上限など |
| `.kaede/sakura/.env` | トークンや API キーなどの認証情報 |
| `.kaede/sakura/home/` | プロバイダーごとの CLI ログイン先 |

基本のファイルは `AGENTS.md`、`config.json`、`personality.md`、`prompts/commands/summary.prompt.md` の 4 件です。機能を有効にすると次のファイルも配置します。

| 機能 | 追加するファイル |
| --- | --- |
| 定期タスク管理（既定で有効） | `prompts/schedules/daily.md` |
| GROWTH | `growth/keywords.json`、`growth/procedures.json` |
| GROWTH の好奇心 | `growth/interests.json` |
| GROWTH の自己改修 | `knowledge/conversation.md` |

`skills/`、`functions/`、`tests/`、`docs/`、`growth/exercises/` は最初のファイルを保存するときに作成します。

Git 管理を選んだ場合、初期ファイルと入力した人格・会話設定がコミットされます。**個人情報や認証情報を人格、回答形式、プロンプトに書かないでください。**

```sh
export AGENT=sakura
npm run --silent growth -- home
# CLI 認証の場合は表示された専用ホームでログイン
npm run doctor -- sakura
npm start
```

`AGENT` は起動する Bot を選びます。PM2 を使う場合はアプリごとに `env.AGENT` を設定します。管理対象の Bot では `.env.defaults` や旧 `.env.sakura` の値を引き継ぎません。

### 設定を変更する

`npm run setup -- sakura` で既存値を確認しながら変更します。非表示の認証情報は空入力で維持します。`:clear` が表示された項目は解除できます。専用 AI の URL、Copilot の BYOK 接続先、ACP の実行コマンドや引数などを切り替えると、変更先に以前のキーが送られないよう該当の認証情報を解除します。必要に応じて新しいキーを入力してください。CLI 自体のログインキャッシュは維持されます。設定後は対象 Bot を再起動してください。

対話中に `.env`、`policy.json`、`config.json`、`personality.md` が変更、追加、削除された場合は保存を中止します。最新の内容で `setup` をやり直してください。

管理処理とスケジュール保存のロックはプロセス終了時に解放されます。空の `.lock` ファイルはそのまま残してください。旧形式のロックディレクトリは稼働中の可能性があるため、`doctor` の案内に従って停止を確認してから退避します。

管理処理がファイルの入れ替え中に止まった場合は、`npm run doctor -- sakura` で作業先を確認してください。`workspace-staging-sakura.*/moves.jsonl` は各移動の直前に記録されるため、末尾の移動が完了していない場合があります。管理処理と Bot の停止を確認し、移動元と移動先を照合して一貫した組み合わせの原本に戻します。作業ディレクトリを安全な場所へ退避後、再度 `doctor` を実行してください。原本には認証情報が含まれるため、Git 登録や外部共有は避けてください。

`setup` で機能を有効にしたときは、その機能の初期ファイルのうち存在しないものだけを追加します。機能を無効にしてもファイルは残ります。再設定時に初めて Git を有効にすると空の履歴を作ります。すでに Git がある場合は履歴を維持します。再設定で追加したファイルは内容を確認して必要なものだけを手動で登録します。

## 旧構成からの移行

旧構成は引き続き起動できます。移行は手動です。対象 Bot と関連する CLI を停止し、元の設定とディレクトリを退避しておいてください。移行前に `npm run list` で名前を確認します。

| 旧構成 | コマンド |
| --- | --- |
| `.env.sakura` と `workspace-sakura/` | `npm run migrate -- sakura` |
| `.env` と `workspace-sakura/` | `npm run migrate -- sakura --default` |
| `.env.sakura` と `workspace/` 直下 | `npm run migrate -- sakura --relocate-root` |
| `.env` と `workspace/` 直下 | `npm run migrate -- sakura --default --relocate-root` |

- 旧 `AGENT_NAME` が `sakura`、状態と一時保存先が `.kaede/sakura/` とその `tmp/` に一致することを確認してください。独自の関数・プロンプト・指示ファイルのパスや未対応の環境変数は事前に整理します。
- ワークスペースを Git 履歴ごとコピーし、基本ファイルと有効な機能の初期ファイルを補います。同じファイル名がある場合は既存の内容を維持します。`config.json` は会話設定として検証されます。旧 `.env.sakura` は残り、起動時には移行後の設定が優先されます。
- `--default` では旧 `.env` を `.kaede/.backups/sakura/legacy.env` に退避します。`--relocate-root` では旧 `workspace/` を `workspace-before-sakura/` に退避します。移行後は必ず `AGENT=sakura` で起動してください。
- 他の Bot と保存先が同一、または親子関係になる配置は拒否します。旧 `workspace/` 直下を使う Bot がある場合は、新規 Bot を追加する前に移行してください。

移行後は `npm run doctor -- sakura` で確認します。退避した原本には秘密が含まれる可能性があります。公開や Git 登録を避けてください。

## バックアップと復元

書き込みが重ならないよう対象 Bot を停止してから作業します。

```sh
npm run backup -- sakura
npm run restore -- sakura
```

バックアップは `.kaede/.backups/sakura/<ID>/` に保存されます。特定の世代を指定する例は `npm run restore -- sakura 20261228T120000000Z` です。**認証ファイルと Git 履歴を含む暗号化されていないコピー**です。保管先のアクセス権を限定し、必要に応じて別の安全な保存先にも複製してください。

復元は停止確認後に対象 Bot 名と内容の整合性を検査します。置き換え前の設定とワークスペースも保存します。欠損がある場合は `incomplete-*` に退避し、自動選択の対象から外します。復元したトークンが失効している場合は `setup` で更新してください。

ログインキャッシュ、学習記録、管理 DB、チャンネル別の応答設定、実行中のスケジュールや一時ファイルは対象外です。管理 DB の復旧には `AGENT=sakura npm run growth -- backup` と `AGENT=sakura npm run growth -- recover-db` を使います。

## トラブルシューティング

| 症状 | 対処 |
| --- | --- |
| 初期化が同名・重複で止まる | `npm run list` で旧構成と保存先を確認し、作成済みなら `setup`、旧構成なら `migrate` を使用 |
| 移行やバックアップでリンクを拒否される | シンボリックリンク、複数のハードリンクを持つファイル、特殊ファイルを確認し、対象を通常のファイルとディレクトリに整理 |
| 診断で認証の警告が出る | Bot 専用ホームと選択したプロバイダーを確認。`doctor` は認証情報の有無や保存先を確認します。ネットワーク接続やキーの有効性は起動後に確認 |
| GROWTH の実験・コミットの残り枠や検証環境も確認したい | `AGENT=sakura npm run growth -- doctor` を実行 |
| 復元時に整合性エラーが出る | ファイルを手で変更せず別の世代を指定。欠損や改変がある世代の復元は中止されます |

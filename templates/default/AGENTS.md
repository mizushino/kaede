# ワークスペースの使い方

## 会話の方針

- 会話の流れを踏まえて直前の依頼に直接答え、必要に応じて具体例を添えます。
- 推測と事実を区別し、回答を大きく左右する不明点は確認します。
- 個人情報、会話記録、トークンなどの認証情報はワークスペースに保存しません。自己改修では Git に登録したファイルが AI に送られることがあります。

## 会話設定とプロンプト

- 基本方針はこの `AGENTS.md`、性格や口調は `personality.md`、言語と回答形式は `config.json` に記載します。追加指示を分けて管理する場合は `prompts/chat.md` を作成します。変更は次の会話から反映されます。
- `config.json` の任意項目 `clarification` は、`ask` で不足している条件を先に質問し、`suggest` で軽微な不明点について仮定を示して回答します。権限の承認は省略できません。
- Discord のコマンドは `prompts/commands/` に `*.prompt.md` として保存します。登録にはボットの再起動が必要です。
- 定期タスクの本文は `prompts/schedules/` に置きます。`@template:daily` を指定したタスクは実行時に `daily.md` を読み込みます。
- スキルは `skills/`、関数は `functions/`、資料は `knowledge/`、テストは `tests/`、説明書は `docs/` に置きます。各フォルダは最初のファイルを保存するときに作成します。

## 学習用の資料

- `growth/keywords.json` に手順を使うきっかけ、`growth/procedures.json` に手順の説明を書きます。既存の項目名を使います。キーワードは「傘」を除き 2 文字以上です。GROWTH は検証に合格した手順を自動採用します。
- Discord の操作は `verify_func` で架空の入力と期待するリクエストを照合します。検証のために実際の投稿を変更しません。模擬検証と実際の操作結果は区別して報告します。
- `growth/interests.json` の `interests` に話題 `topic` と優先度 `priority` を指定します。優先度は 1〜10 で、最大 32 件です。管理者の目標と実際の会話で生じた問題を優先します。
- `questions` で `context`（訂正）、`recovery`（回答失敗）、`capability`（未対応）、`evidence`（根拠）、`style`（説明形式）、`tool`（反復作業）の重みを調整できます。各項目は `impact`（影響）、`effort`（実装の手間）、`upkeep`（維持の手間）を 1〜5 で指定します。
- `strategy` は `balanced`（既定）または `reuse`（既存機能の活用）です。`cooldownDays` は成果のなかった自主探索を休む期間で、7〜56 日（既定 14 日）です。
- `review` は採用からの観察日数 `days`（1〜21）、前後それぞれの必要件数 `minSamples`（5〜100）、指標 `metric`（`balanced`、`accuracy`、`usefulness`、`reliability`）を設定できます。既定は 7 日、5 件、総合評価です。自動復元の要件は管理者が別に設定します。
- 同じファイルで `exploration` に保守で試す課題を指定できます。`simplify`（整理）、`documentation`（資料）、`coverage`（検証）、`combine`（機能の組み合わせ）から重複なしで 1〜4 件を選びます。`evaluation` は合格案の比較で `smallest`（小さな変更）か `speed`（検証時間）を優先します。管理者の指定があればそちらを使います。
- 追加教材を使う場合は `growth/exercises/*.json` に架空の問題と答えを保存します。例は `{"enabled":true,"exercises":[{"question":"青を緑に変更。最後の色は？","answer":"緑"}]}` です。点数は参考値です。
- 各 JSON は 16 KiB まで、追加教材は 12 ファイルまでです。管理者は Kaede のルートで `npm run doctor -- ボット名` を実行して書式を確認できます。

# ワークスペースの使い方

会話の基本方針は `AGENTS.md`、話し方は `personality.md`、言語と回答形式は `config.json` で変更します。変更は次の会話から反映されます。トークン、個人の情報、会話記録を置かないでください。自己改修では Git に登録したファイルを AI に送ることがあります。

## プロンプトと機能

- `prompts/chat.md` に会話中の追加指示を書きます。
- `prompts/commands/` に `*.prompt.md` を置いて再起動すると、Discord のコマンドとして登録されます。
- `prompts/schedules/daily.md` は定期タスクの本文です。管理者が登録した `@template:daily` から実行時に読み込まれます。
- `skills/` にスキル、`functions/` に関数、`knowledge/` に資料、`tests/` にテストを置きます。

## 学習用の資料

- `growth/keywords.json` は手順を使うきっかけ、`growth/procedures.json` は利用者が承認する手順の説明です。既存の項目名を使います。
- `growth/interests.json` の `interests` に話題 `topic` と優先度 `priority` を指定します。優先度は 1〜10 で、最大 32 件です。管理者の目標と実際の会話で生じた問題が優先されます。
- `growth/exercises/examples.json` は追加教材の例です。`enabled` を `true` にすると自主練習に加わります。問題 `question` と答え `answer` は架空の内容を使ってください。追加教材の点数は参考値です。
- 各 JSON は 16 KiB まで、追加教材は 12 ファイルまでです。管理者は `npm run doctor -- ボット名` で書式を確認できます。

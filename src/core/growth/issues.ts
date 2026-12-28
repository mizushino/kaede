import { control, operationSignal } from './control.js';
import { z } from 'zod';
import { askModel, metricsSchema, type Evidence } from './model.js';

// Only constants from this catalog may cross the public GitHub boundary.
// No model prose, workspace paths, identifiers, counts or user-supplied fields.
const requests = {
  retry: {
    title: '一時的な応答エラーから安全に再試行できるようにする',
    body: '一時的な通信失敗と恒久的なエラーを区別し、再試行回数に上限を設けてください。\n\n確認方法\n模擬プロバイダーが一度だけタイムアウトする場合に、返信と副作用が重複しないことをテストしてください。',
  },
  diagnostics: {
    title: '処理の失敗箇所を匿名の集計で確認できるようにする',
    body: 'モデル呼び出し、ツール実行、返信送信の失敗を区別して集計できるようにしてください。\n\n確認方法\n各段階で模擬エラーを発生させ、例外本文や識別子を記録せずに該当する分類だけが増えることを確認してください。',
  },
  corrections: {
    title: '訂正された箇所を本人が選んで再検証できるようにする',
    body: '複数の手順を参照した回答への訂正で、対象となる手順を本人が選択できるようにしてください。\n\n確認方法\n架空の書式指定と訂正を使い、古い指定が新しい指定より優先されず、無関係な教訓には影響しないことを検証してください。',
  },
  feedback: {
    title: '低評価の理由を本人が選択して振り返れるようにする',
    body: '低評価を付けた本人が、事実誤認や回答形式などの理由を定型の選択肢から任意で指定できるようにしてください。\n\n確認方法\n理由を選ばない場合も評価が記録され、他人の評価理由は変更できないことをテストしてください。',
  },
};
const topic = z.enum(Object.keys(requests) as (keyof typeof requests)[]);
export const issueTopics = topic.options;
const choice = z.strictObject({ topic }).nullable();
const api = 'https://api.github.com/repos/mizushino/kaede/issues';

export function previewIssue(key: string) {
  const parsed = topic.safeParse(key);
  if (!parsed.success) throw new Error('Unknown issue topic');
  const { title, body } = requests[parsed.data];
  return { title: '[GROWTH] ' + title, body };
}

export async function submitIssue(env: NodeJS.ProcessEnv, key: string) {
  const draft = previewIssue(key);
  const token = env.GROWTH_ISSUE_TOKEN?.trim();
  if (!token) throw new Error('Set GROWTH_ISSUE_TOKEN');
  const headers = {
    Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json', 'User-Agent': 'kaede-growth',
  };
  const request = async (url: string, body?: string) => {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', headers, body, redirect: 'error', signal: operationSignal(15_000),
    });
    if (!response.ok) throw new Error();
    return response.json();
  };
  try {
    // Include closed issues. Do not follow links supplied in a response.
    const number = z.number().int().positive();
    const list = z.array(z.object({ title: z.string(), number, pull_request: z.unknown().optional() }));
    for (let page = 1; page <= 20; page++) {
      const issues = list.parse(await request(api + '?state=all&per_page=100&page=' + page));
      const existing = issues.find(i => !i.pull_request && i.title === draft.title);
      if (existing) return '依頼済み #' + existing.number;
      if (issues.length < 100) {
        const created = z.object({ number }).parse(await request(api, JSON.stringify(draft)));
        return 'Kaedeに依頼しました #' + created.number;
      }
    }
  } catch {
    // Never send GitHub error bodies, headers or URLs to Discord.
  }
  throw new Error('GitHub Issue request could not be confirmed');
}

export async function suggestIssue(env: NodeJS.ProcessEnv, evidence: Evidence) {
  const metrics = metricsSchema.parse(evidence);
  if (!metrics.down && !metrics.corrections && !metrics.failures) return 'Kaedeへの依頼なし';
  const result = choice.safeParse(await askModel(env, [
    'Select at most one relevant Kaede core improvement from aggregate counts only.',
    'Return null unless justified, or exactly {"topic":"key"}. Never include personal information or free text.',
    JSON.stringify(Object.fromEntries(issueTopics.map(k => [k, requests[k].title]))),
  ].join('\n'), metrics));
  if (!result.success) throw new Error('Invalid issue selection');
  if (!result.data) return 'Kaedeへの依頼なし';
  const key = result.data.topic;
  const run = control();
  run?.remaining();
  run?.set('issueCandidate',key);
  return 'Kaedeへの依頼候補 (' + key + ') ' + previewIssue(key).title;
}

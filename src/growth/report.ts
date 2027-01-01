import { Control } from './control.js';
import { chatCounts, type Counts, type WorkspaceImpact } from './outcomes.js';

type Days = Record<string, Counts>;
const read = (run: Control): Days => JSON.parse(run.get('conversations') || '{}');

export function saveConversations(run: Control, impact: WorkspaceImpact) {
  run.set('conversations', JSON.stringify(Object.fromEntries(impact.conversations)));
}

export function sum(rows: Counts[]) {
  const result = chatCounts();
  for (const row of rows) for (const k of Object.keys(result) as (keyof Counts)[]) result[k] += row[k];
  return result;
}

const percent = (n: number, d: number) => d ? Math.round(n*100/d)+'%' : '未評価';
export function costs(_env: NodeJS.ProcessEnv, run: Control, month = run.day().slice(0,7)) {
  const rows = run.db.prepare('SELECT kind,sum(n) AS n FROM usage WHERE substr(day,1,7)=? GROUP BY kind').all(month);
  const { calls = 0, metered = 0, input = 0, output = 0, estimated = 0, experiments = 0, commits = 0,
    priced = 0, unpriced = 0, micros = 0 } = Object.fromEntries(rows.map(r => [String(r.kind), Number(r.n)]));
  const unknown = Math.max(0, calls - metered);
  // Legacy totals include recorded charges but cannot distinguish an
  // unset price from a zero rate, even within the same day.
  const legacy = Math.max(0, metered - priced - unpriced);
  const parts = ['AI ' + calls + '回'];
  if (metered) parts.push('入力 ' + input + '・出力 ' + output + 'トークン（推計 ' + estimated + '回）');
  if (priced || micros) {
    const partial = unknown || unpriced || legacy;
    parts.push('推定 $' + (micros / 1e6).toFixed(6) + (partial ? '（算定分の小計）' : ''));
  }
  if (unpriced) parts.push('単価未設定 ' + unpriced + '回（費用未算定）');
  if (legacy) parts.push('旧記録の単価設定不明 ' + legacy + '回');
  if (unknown) parts.push('トークン未計測 ' + unknown + '回');
  parts.push('実験 ' + experiments + '件・コミット ' + commits + '件');
  return parts.join('　');
}

const noRecords = 'この月の会話記録はありません。';
const note = '直近の集計に基づく参考値です。評価のない返信は好評率に含みません。';

function details(row: Counts) {
  if (!row.requests) return [];
  const ratings = row.up+row.down;
  return [
    '訂正 ' + row.corrected + '件（依頼の' + percent(row.corrected,row.requests) + '）・実行失敗 ' + row.failures +
      '件・好評 ' + percent(row.up, ratings) + '（評価' + ratings + '件）',
    '不確かさを示す返信 ' + row.uncertain + '件・同じ依頼の繰り返し ' + row.repeated + '件',
    row.rated >= 5 ? '単独手順の好評見込み ' + percent(row.predicted,row.rated) + '・実際 ' +
      percent(row.positive,row.rated) + '（評価' + row.rated + '件）' : '手順の見込みと実際の評価を比較するには、単独使用の評価が5件必要です。',
    row.corrected ? '次は訂正された条件を回答に反映できたか確認します。' :
      row.uncertain ? '次は根拠が足りなかった回答を点検します。' : '',
  ].filter(Boolean);
}

function monthData(env: NodeJS.ProcessEnv, month?: string) {
  const run = new Control(env);
  try {
    month ||= run.day().slice(0,7);
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(month)) throw new Error('Use YYYY-MM');
    const prefix = month.replace('-', '');
    const rows = Object.entries(read(run)).filter(([date]) => date.startsWith(prefix)).sort();
    const total = sum(rows.map(([, row]) => row));
    return { title: month + ' の成長記録', total, rows, usage: costs(env, run, month) };
  } finally { run.db.close(); }
}

export function dashboard(env: NodeJS.ProcessEnv, month?: string) {
  const { title, total, rows, usage } = monthData(env, month);
  const lines = [
    '## ' + title,
    total.requests ? `**依頼 ${total.requests}件　返信 ${total.replies}件　手順使用 ${total.used}件**` : noRecords,
    ...details(total).map(line => '- ' + line),
    '', usage, '-# ' + note,
  ];
  if (rows.length) {
    lines.push('', '### 日別の内訳（件）', '-# 依頼と返信を除き、0件の項目は省略しています。');
    for (const [date, row] of rows) {
      const counts = [
        '依頼 ' + row.requests, '返信 ' + row.replies,
        row.corrected && '訂正 ' + row.corrected, row.failures && '失敗 ' + row.failures,
        row.up && '好評 ' + row.up, row.down && '低評価 ' + row.down, row.used && '手順使用 ' + row.used,
      ];
      lines.push('`' + date.slice(-2) + '日` ' + counts.filter(Boolean).join('・'));
    }
  }
  return lines.join('\n');
}

export function monthly(env: NodeJS.ProcessEnv, month?: string, html = false) {
  const { title, total, rows, usage } = monthData(env, month);
  const summary = total.requests
    ? `私は${total.requests}件の依頼を受け、${total.replies}件の返信を確認しました。手順を使った依頼は${total.used}件です。`
    : noRecords;
  const report = [title, summary, ...details(total), usage, note].join('\n');
  if (!html) return report;
  const escape = (t: string) => t.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const peak = Math.max(1,...rows.map(([,r])=>r.requests));
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Kaede GROWTH</title><style>
body{font:16px/1.8 system-ui;background:#f5f5ed;color:#193835;max-width:920px;margin:auto;padding:5vw}
h1{font-size:2rem}p{background:white;padding:1.5em;border-left:5px solid #1b8069;white-space:pre-line}
table{width:100%;border-collapse:collapse}td,th{padding:.5em;text-align:right;border-bottom:1px solid #bbcfc5}
meter{accent-color:#1b8069;width:10vw;margin-right:1em}section{overflow-x:auto}th{white-space:nowrap}
</style><h1>Kaede　会話の振り返り</h1><p>${escape(report)}</p>
<section><table><thead><tr><th>日</th><th>依頼</th><th>返信</th><th>訂正</th><th>失敗</th><th>好評</th><th>低評価</th><th>手順使用</th></tr></thead>
<tbody>${rows.map(([date,r])=>'<tr><td>'+escape(date.slice(-2))+'</td><td><meter max="'+peak+'" value="'+Number(r.requests)+'"></meter>'+Number(r.requests)+'</td>'+
      [r.replies,r.corrected,r.failures,r.up,r.down,r.used].map(n=>'<td>'+Number(n)+'</td>').join('')+'</tr>').join('')}</tbody></table></section></html>`;
}

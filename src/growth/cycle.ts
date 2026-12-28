import { backupControl } from './backup.js';
import { costs, saveConversations } from './report.js';
import { projectReport } from './project.js';
import { growthPolicy } from './materials.js';
import { diagnosis } from './health.js';
import { BudgetExceeded, Control, withControl } from './control.js';
import { GrowthPaused } from './stop.js';
import { practice, practiceReport } from './practice.js';
import { roadmap, weeklyGoal } from './strategy.js';
import { runWorkspaceCycle } from './source.js';
import { issueTopics, previewIssue, suggestIssue } from './issues.js';
import { curiosityEnabled, type GrowthConfig } from './runner.js';
import type { Consumer } from './outcomes.js';
import type { GrowthChannels } from './store.js';

type Entry = { date: string; text: string };
function diary(run: Control): Entry[] {
  return JSON.parse(run.get('diary') || '[]');
}

export function progress(env: NodeJS.ProcessEnv, count: number | 'all' = 3) {
  const run = new Control(env);
  try {
    const item = issueTopics.find(k => k === run.get('issueCandidate'));
    const latest = run.get('lastCycle') || '';
    const candidate = item && !latest.includes('Kaedeへの依頼候補')
      ? '直近の依頼候補 (' + item + ') ' + previewIssue(item).title : '';
    const report = [run.get('roadmap'), projectReport(run), run.get('workspaceReview'), costs(env,run), candidate,
      curiosityEnabled(env) && run.get('explorationReview'),
      curiosityEnabled(env) && run.get('openQuestions'),
      !latest.includes('会話の確認テスト') && practiceReport(env, run), latest,
      ...diary(run).reverse().slice(0, count === 'all' ? undefined : count).map(e => e.date + '　' + e.text)]
      .filter(Boolean).join('\n');
    return count === 'all' ? report : report.slice(0, 1900);
  } finally { run.db.close(); }
}

export async function growthCycle(env: NodeJS.ProcessEnv, config: GrowthConfig, channels: GrowthChannels,
  actions = { source: runWorkspaceCycle, issues: suggestIssue, practice }) {
  return withControl(env, async run => {
    const enabled: Consumer[] = [];
    if (config.source) enabled.push('source');
    if (config.issues) enabled.push('issues');
    const { deliveries, report, impact, metrics, failed } = await channels.nightly(enabled);
    run.remaining();
    const now = Date.now();
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: run.zone }).format(now);
    saveConversations(run, impact, now);
    const lines = [report];
    if (run.get('checked') !== date && run.remaining() > 6000) {
      const warnings = (await diagnosis(env)).split('\n').filter(line => line.startsWith('⚠️'));
      run.remaining();
      lines.push(...warnings);
      run.set('checked', date);
    }
    const curious = curiosityEnabled(env);
    if (curious) {
      const goal = weeklyGoal(run, env, impact.recent, now);
      if (!config.source) lines.push(goal.report);
      else if (goal.review) lines.push(goal.review);
      lines.push(roadmap(run, impact.recent, now));
    } else {
      run.set('roadmap', '');
    }
    let deferred = 0;
    function postpone(error: unknown, label: string) {
      if (error instanceof GrowthPaused || run.guard?.signal.aborted) throw new GrowthPaused();
      const reason = error instanceof BudgetExceeded ? '実行上限' : '処理失敗';
      lines.push(label + 'は' + reason + 'のため次回に持ち越します。');
      deferred++;
    }
    for (const kind of enabled) {
      try {
        const evidence = deliveries.prepare(kind);
        let consumed = true;
        const result = kind === 'source'
          ? await actions.source(env, evidence, now, impact, () => { consumed = false; })
          : await actions.issues(env, evidence);
        run.remaining();
        lines.push(result);
        if (consumed) deliveries.acknowledge(kind);
        else deferred++;
      } catch (error) { postpone(error, kind === 'source' ? 'ワークスペース' : 'Kaede依頼'); }
    }
    try {
      const result = await actions.practice(env, run, now);
      if (result) lines.push(result);
    } catch (error) { postpone(error, '自主練習'); }
    run.remaining();
    const questions = curious ? impact.questions.report(growthPolicy(env), run, now) : '';
    if (questions !== (run.get('openQuestions') || '')) run.set('openQuestions', questions);
    // Strictly numeric observations and reviewed templates only. Never retain
    // user text, a proposal, a file path or a model-generated narrative here.
    const text = [
      metrics.requests ? '私は新しい依頼を' + metrics.requests + '件集計しました。' : '新しい依頼はありませんでした。',
      '失敗' + metrics.failures + '件、訂正' + metrics.corrections + '件、低評価' + metrics.down + '件を新たに記録しました。',
      failed + deferred ? '次回は持ち越した処理を再確認します。' :
        curious ? '次は「' + run.get('objective') + '」に取り組みます。' : '',
    ].join('');
    run.set('diary', JSON.stringify([...diary(run), { date, text }]));
    run.set('lastCycle', lines.join('\n').slice(0,1500));
    if (run.get('backup') !== date) {
      try { backupControl(env,run); }
      catch {
        run.remaining();
        run.set('lastCycle', 'バックアップ失敗。保存先を確認してください。\n'+run.get('lastCycle'));
      }
    }
    lines.push(text);
    return lines.join('\n').slice(0,1900);
  });
}

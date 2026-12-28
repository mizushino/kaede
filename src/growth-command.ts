import { monthly } from './core/growth/report.js';
import { backupControl, recoverControl } from './core/growth/backup.js';
import { progress } from './core/growth/cycle.js';
import { practice } from './core/growth/practice.js';
import { diagnosis } from './core/growth/health.js';
import { isPaused, setPaused } from './core/growth/stop.js';
import { initWorkspace, connectWorkspace, publishWorkspace } from './core/growth/workspace.js';
import { evolveSource, inspectWorkspace } from './core/growth/source.js';
import { issueTopics, previewIssue, submitIssue } from './core/growth/issues.js';
import { withControl } from './core/growth/control.js';
import { history } from './core/growth/strategy.js';

const [action, mode, flag, ...rest] = process.argv.slice(2);
const env = process.env;
if (action === 'pause' || action === 'resume') {
  setPaused(env, action === 'pause');
  console.log(isPaused(env) ? '学習処理を停止しました' : '学習処理を再開しました');
} else if (action === 'train') {
  console.log(await withControl(env, run => practice(env, run)) || '本日は実施済みか、自主練習が無効です。');
} else if (action === 'backup') {
  await withControl(env, async run => backupControl(env, run));
  console.log('成長DBのバックアップを検証して保存しました。');
} else if (action === 'recover-db') {
  recoverControl(env);
  console.log('成長DBを復旧しました。予算の二重使用を避けるため本日中の新規消費を停止します。');
} else if (action === 'monthly' || action === 'dashboard') {
  console.log(monthly(env,mode,action === 'dashboard'));
} else if (action === 'progress') {
  console.log(progress(env, 28));
} else if (action === 'doctor') {
  console.log(await diagnosis(env));
} else if (action === 'init') {
  console.log(await initWorkspace(env, mode));
} else if (action === 'connect') {
  await connectWorkspace(env, mode);
} else if (action === 'push') {
  await publishWorkspace(env);
} else if (action === 'maintenance') {
  console.log(await inspectWorkspace(env));
} else if (action === 'history') {
  await withControl(env, async run => {
    console.table(history(run, 30));
    console.table(run.db.prepare('SELECT * FROM usage ORDER BY day DESC LIMIT 12').all());
    console.log(run.get('review') || '');
  });
} else if (['run', 'revert', 'archive', 'restore'].includes(action)) {
  const move = action === 'archive' || action === 'restore' ? { file: mode, restore: action === 'restore' } : undefined;
  if (move && !mode) throw new Error('Specify a workspace-relative file');
  console.log(await withControl(env, () => evolveSource(env, { requests: 0, corrections: 0, failures: 0, down: 0 },
    { revert: action === 'revert', move })));
} else if (action === 'issue' && !rest.length && (!flag || flag === '--send')) {
  if (!mode) console.log(issueTopics.join('\n'));
  else if (flag) console.log(await submitIssue(env, mode));
  else {
    const { title, body } = previewIssue(mode);
    console.log(title + '\n\n' + body);
  }
} else {
  throw new Error('Use monthly, dashboard, backup, recover-db, train, progress, pause, resume, doctor, init, connect, push, run, revert, maintenance, archive, restore, history, home or issue');
}

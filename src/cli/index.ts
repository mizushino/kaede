import { backup, migrate, restore, saveWizard } from './manage.js';
import { doctor, list } from './inspect.js';
import { Cancelled, OperatorError, terminal, type ConsoleIO } from './dialog.js';
import { locations } from './files.js';

const help = [
  'npm run init [-- Bot名]',
  'npm run setup -- Bot名',
  'npm run list',
  'npm run doctor [-- Bot名]',
  'npm run migrate -- Bot名 [--default] [--relocate-root]',
  'npm run backup -- Bot名',
  'npm run restore -- Bot名 [バックアップID]',
].join('\n');

async function run(io: ConsoleIO) {
  const [action, name, ...args] = process.argv.slice(2);
  const root = process.cwd();
  if (name === '--help' || !action) { io.print(help); return; }
  if (action === 'list' && name === undefined) return list(io, root);
  if (action === 'doctor' && !args.length) {
    if (!await doctor(io, root, name ?? process.env.AGENT ?? '')) process.exitCode = 1;
    return;
  }
  if (name || action === 'init') {
    const p = name && locations(root, name);
    if (!args.length && (action === 'init' || action === 'setup')) {
      return saveWizard(io, root, name, action === 'setup');
    }
    if (p && action === 'migrate' && args.every(v => v === '--default' || v === '--relocate-root')) {
      return migrate(io, p, args.includes('--default'), args.includes('--relocate-root'));
    }
    if (p && !args.length && action === 'backup') return backup(io, p);
    if (p && args.length <= 1 && action === 'restore') return restore(io, p, args[0]);
  }
  throw new OperatorError(help);
}

const io = terminal();
try {
  await run(io);
} catch (error) {
  if (error instanceof Cancelled) io.print('中止しました。変更はありません。');
  else {
    io.print(error instanceof OperatorError ? error.message : '管理処理に失敗しました。設定、保存先、アクセス権を確認してください。');
    process.exitCode = 1;
  }
} finally {
  io.close();
}

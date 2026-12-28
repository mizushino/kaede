import './load-env.js';
import { fileURLToPath } from 'node:url';
import { launchRestricted, privateHome } from './core/isolation.js';

const action = process.argv[2];
if (action === 'home') {
  console.log(privateHome(process.env));
} else if (['run', 'revert', 'archive', 'restore', 'maintenance', 'doctor', 'train', 'progress', 'monthly', 'dashboard', 'backup', 'recover-db'].includes(action)) {
  const entry = import.meta.url.endsWith('.ts') ? './cli/growth-command.ts' : './cli/growth-command.js';
  launchRestricted(fileURLToPath(new URL(entry, import.meta.url)), process.argv.slice(2));
} else {
  await import('./cli/growth-command.js');
}

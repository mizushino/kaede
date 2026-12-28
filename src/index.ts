import { fileURLToPath } from 'node:url';
import { launchRestricted } from './core/isolation.js';
import { loadGrowthConfig } from './core/growth/runner.js';
import { supervise, workerArgument } from './cli/supervisor.js';

if (/^\d+$/.test(process.env.pm_id ?? '') && process.argv[2] !== workerArgument) {
  // Select the bot in a fresh child before loading credentials or applying Landlock.
  process.exitCode = await supervise(fileURLToPath(import.meta.url));
} else {
  await import('./load-env.js');
  if (process.platform === 'linux' || loadGrowthConfig().learning) {
    const entry = import.meta.url.endsWith('.ts') ? './runtime.ts' : './runtime.js';
    launchRestricted(fileURLToPath(new URL(entry, import.meta.url)));
  } else {
    await import('./runtime.js');
  }
}

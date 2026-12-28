import './load-env.js';
import { fileURLToPath } from 'node:url';
import { launchRestricted } from './core/isolation.js';
import { loadGrowthConfig } from './core/growth/runner.js';

if (process.platform === 'linux' || loadGrowthConfig().learning) {
  const entry = import.meta.url.endsWith('.ts') ? './runtime.ts' : './runtime.js';
  launchRestricted(fileURLToPath(new URL(entry, import.meta.url)));
} else {
  await import('./runtime.js');
}

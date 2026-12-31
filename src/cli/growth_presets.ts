import { usesAiReflection } from '../growth/model.js';
import { practiceEnabled } from '../growth/practice.js';
import { curiosityEnabled, loadGrowthConfig } from '../growth/runner.js';
import type { Values } from './files.js';

export function growthPreset(policy: NodeJS.ProcessEnv) {
  const { learning, source } = loadGrowthConfig(policy);
  if (!learning) return 'off';
  if (!curiosityEnabled(policy) || policy.GROWTH_CHAT_URL?.trim() || policy.GROWTH_MODEL?.trim() ||
      policy.GROWTH_AUTO_APPLY === '1' || policy.GROWTH_PUSH === '1') return 'custom';
  if (!usesAiReflection(policy)) return source ? 'custom' : 'local';
  if (!practiceEnabled(policy)) return source ? 'custom' : 'chat';
  return source ? 'source' : 'training';
}

export function applyGrowthPreset(policy: Values, secrets: Values, preset: string): void {
  if (preset === 'off') {
    policy.GROWTH_ENABLED = '0';
    return;
  }
  if (!['local', 'chat', 'training', 'source'].includes(preset)) throw new Error('Unknown growth preset');
  policy.GROWTH_ENABLED = '1';
  policy.GROWTH_ADMIN_IDS ??= policy.BOT_ADMIN_IDS ?? '';
  policy.GROWTH_CURIOSITY_ENABLED = '1';
  policy.GROWTH_REFLECT_WITH_AI = preset === 'local' ? '0' : '1';
  policy.GROWTH_TRAINING_ENABLED = preset === 'training' || preset === 'source' ? '1' : '0';
  policy.GROWTH_SOURCE_ENABLED = preset === 'source' ? '1' : '0';
  // Never restore publication or automatic adoption by selecting a preset.
  policy.GROWTH_AUTO_APPLY = '0';
  policy.GROWTH_PUSH = '0';
  delete policy.GROWTH_CHAT_URL;
  delete policy.GROWTH_MODEL;
  delete secrets.GROWTH_API_KEY;
}

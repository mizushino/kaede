import { botPaths } from '../core/config.js';
import { FunctionService } from '../core/function_service.js';
import { verifyDiscordSkill } from '../core/function_verification.js';
import { areFunctionManagementToolsEnabled } from '../core/tool_features.js';
import { functionsPath } from '../core/workspace_paths.js';
import { loadVocabulary } from './materials.js';

export class DiscordSkillError extends Error {}

export async function checkDiscordSkills(env: NodeJS.ProcessEnv, steps?: string[]) {
  const configured = loadVocabulary(env).keywords;
  const checked: string[] = [];
  for (const name of ['reaction', 'edit'] as const) {
    if (steps ? !steps.includes(name) : !configured[name]?.length) continue;
    try {
      if (!configured[name]?.length || !areFunctionManagementToolsEnabled(env)) throw new Error();
      const service = new FunctionService(functionsPath(botPaths(env).workspace));
      const filename = await service.resolve(name);
      if (!filename) throw new Error();
      const source = await service.read(filename);
      await verifyDiscordSkill(name, source, filename.endsWith('.ts'));
      // A direct workspace edit can race an isolated test.
      if (await service.read(filename) !== source) throw new Error();
      checked.push(name);
    } catch {
      throw new DiscordSkillError(`${name} の検証に失敗しました。関数と学習設定を確認してください。`);
    }
  }
  return checked;
}

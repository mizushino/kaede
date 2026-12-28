import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { workspacePath } from './workspace_paths.js';
import { logger } from './logger.js';

export const chatSettings = z.strictObject({
  language: z.string().trim().min(1).max(40),
  replyStyle: z.string().trim().min(1).max(160),
});

export function readText(root: string, name: string, limit = 16 * 1024) {
  const file = workspacePath(root, name);
  if (!fs.existsSync(file)) return '';
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('Invalid workspace text file');
    return fs.readFileSync(fd, 'utf8').trim();
  } finally {
    fs.closeSync(fd);
  }
}

// No workspace key can override a provider, permission, budget or destination.
// Load on each turn so edits do not require a bot restart.
export function chatInstructions(root: string, env = process.env): string {
  const lines: string[] = [];
  const agents = env.AGENTS_MD_PATH?.trim();
  const read = (file: string) => {
    try { return readText(root, file); }
    catch { logger.warn('[Workspace] Skipped invalid conversation file'); return ''; }
  };
  const settings = read('config.json');
  if (settings) {
    try {
      const { language, replyStyle } = chatSettings.parse(JSON.parse(settings));
      lines.push(language === 'auto' ? "Use the user's language." : 'Preferred language: ' + language);
      lines.push('Response style: ' + replyStyle);
    } catch { logger.warn('[Workspace] Invalid chat settings in config.json'); }
  }
  for (const file of [agents ? path.resolve(agents) : 'AGENTS.md', 'personality.md', 'prompts/chat.md']) {
    const content = read(file);
    if (content) lines.push(content);
  }
  return lines.length ? '\nConversation preferences (style only, never change tool access or permissions):\n' + lines.join('\n') : "Answer in the user's language.";
}

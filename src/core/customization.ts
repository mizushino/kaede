import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { workspacePath } from './workspace_paths.js';
import { logger } from './logger.js';

export const chatSettings = z.strictObject({
  language: z.string().trim().min(1).max(40),
  replyStyle: z.string().trim().min(1).max(160),
  clarification: z.enum(['ask', 'suggest']).optional(),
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

// Unsectioned workspaces use the whole file as their conversation policy.
function conversationSection(markdown: string): string | undefined {
  let start: number | undefined;
  let fence: RegExp | undefined;
  const lines = markdown.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (fence) {
      if (fence.test(line)) fence = undefined;
      continue;
    }
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (delimiter) {
      fence = new RegExp('^ {0,3}' + delimiter[0] + '{' + delimiter.length + ',}\\s*$');
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,2})[ \t]+(.+?)\s*$/);
    if (!heading) continue;
    if (start !== undefined) return lines.slice(start, i).join('\n').trim();
    if (heading[1] === '##' && heading[2] === '会話の方針') start = i + 1;
  }
  if (start !== undefined) return lines.slice(start).join('\n').trim();
}

// No workspace key can override a provider, permission, budget or destination.
// Load on each turn so edits do not require a bot restart.
export function chatInstructions(root: string, env = process.env): string {
  const lines: string[] = [];
  const agents = env.AGENTS_MD_PATH?.trim();
  const manual = agents ? path.resolve(agents) : 'AGENTS.md';
  const read = (file: string) => {
    try { return readText(root, file); }
    catch { logger.warn('[Workspace] Skipped invalid conversation file'); return ''; }
  };
  const settings = read('config.json');
  if (settings) {
    try {
      const { language, replyStyle, clarification } = chatSettings.parse(JSON.parse(settings));
      lines.push(language === 'auto' ? "Use the user's language." : 'Preferred language: ' + language);
      lines.push('Response style: ' + replyStyle);
      if (clarification === 'ask') lines.push('Ask about missing details before answering.');
      if (clarification === 'suggest') lines.push('For minor ambiguity, give a tentative answer and state assumptions.');
    } catch { logger.warn('[Workspace] Invalid chat settings in config.json'); }
  }
  const document = read(manual);
  const policy = conversationSection(document);
  lines.push(policy ?? document, read('personality.md'), read('prompts/chat.md'));
  const preferences = lines.filter(Boolean).join('\n');
  if (!preferences) return "Answer in the user's language.";
  const guide = policy === undefined ? '' :
    'Before editing workspace settings or code, consult ' + (agents ? path.relative(root, manual) : manual) + '.\n';
  return guide + 'Conversation preferences (style only, never change permissions):\n' + preferences;
}

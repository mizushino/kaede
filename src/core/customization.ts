import fs from 'node:fs';
import { z } from 'zod';
import { workspacePath } from './workspace_paths.js';
import { logger } from './logger.js';

export const chatSettings = z.strictObject({
  language: z.string().trim().min(1).max(40),
  replyStyle: z.string().trim().min(1).max(160),
  clarification: z.enum(['ask', 'suggest']).optional(),
});

const chatLimit = 16 * 1024;
class OversizedText extends Error {}

function readFile(root: string, name: string, limit: number) {
  const file = workspacePath(root, name);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid workspace text file');
    if (info.size > limit) throw new OversizedText('Workspace text exceeds size limit');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readText(root: string, name: string, limit = chatLimit) {
  return readFile(root, name, limit)?.trim() ?? '';
}

type ChatFile = 'config.json' | 'personality.md' | 'AGENTS.md' | 'prompts/chat.md';
type ChatIssue = { file: ChatFile; kind: 'missing' | 'invalid' | 'oversized' | 'unsafe'; detail: string };

// Use fixed names and reasons. Never put file contents, user-supplied keys or paths in diagnostics.
export function readConversation(root: string, { requiredOnly = false, throwOnReadError = false } = {}) {
  const issues: ChatIssue[] = [];
  function read(file: ChatFile) {
    try {
      const value = readFile(root, file, chatLimit);
      const required = file === 'config.json' || file === 'personality.md';
      if (value === undefined && required) {
        issues.push({ file, kind: 'missing', detail: 'ファイルがありません' });
      }
      return value;
    } catch (error) {
      if (throwOnReadError && !(error instanceof OversizedText)) throw error;
      issues.push(error instanceof OversizedText
        ? { file, kind: 'oversized', detail: '16 KiB を超えています' }
        : { file, kind: 'unsafe', detail: '読み取り権限、リンク、ファイルの種類を確認してください' });
    }
  }
  const raw = read('config.json');
  let config: z.infer<typeof chatSettings> | undefined;
  let decoded: unknown;
  if (raw !== undefined) {
    try { decoded = JSON.parse(raw.trim()); } catch { /* Report malformed JSON below. */ }
    const parsed = chatSettings.safeParse(decoded);
    if (parsed.success) config = parsed.data;
    else {
      const fields = parsed.error.issues.map(e => e.path[0]).filter(name => Object.hasOwn(chatSettings.shape, String(name)));
      const detail = decoded === undefined ? 'JSON の書式を確認してください' :
        (fields.length ? fields.join('、') : '設定項目') + ' を確認してください';
      issues.push({ file: 'config.json', kind: 'invalid', detail });
    }
  }
  const personality = read('personality.md');
  const document = requiredOnly ? '' : read('AGENTS.md')?.trim() ?? '';
  const extra = requiredOnly ? '' : read('prompts/chat.md')?.trim() ?? '';
  return { config, decoded, personality, document, extra, issues };
}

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
export function chatInstructions(root: string): string {
  const lines: string[] = [];
  const { config, personality, document, extra, issues } = readConversation(root);
  for (const { file, detail } of issues) logger.warn('[Workspace] ' + file + ' ' + detail);
  if (config) {
    const { language, replyStyle, clarification } = config;
    lines.push(language === 'auto' ? "Use the user's language." : 'Preferred language: ' + language);
    lines.push('Response style: ' + replyStyle);
    if (clarification === 'ask') lines.push('Ask about missing details before answering.');
    if (clarification === 'suggest') lines.push('For minor ambiguity, give a tentative answer and state assumptions.');
  }
  const policy = conversationSection(document);
  lines.push(policy ?? '', personality?.trim() ?? '', extra);
  const preferences = lines.filter(Boolean).join('\n');
  if (!preferences) return "Answer in the user's language.";
  const guide = document ? 'Before editing workspace settings or code, consult AGENTS.md.\n' : '';
  return guide + 'Conversation preferences (style only, never change permissions):\n' + preferences;
}

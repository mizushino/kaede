import { z } from 'zod';
import { control } from './control.js';
import { workspace, git } from './workspace.js';

// A conservative screen before a proposal or its tests can enter a container.
// Passing this screen alone never grants permission to deploy.
const sensitiveOperation = /\b(?:eval|require|fetch|WebSocket|XMLHttpRequest|Worker|Deno|Bun|process|globalThis|constructor|__proto__|child_process|worker_threads|execSync|spawnSync|execFile|execFileSync|import\s*\()\b|\b(?:node:)?(?:fs|net|tls|dgram|https?|dns|vm|cluster|module|inspector)(?:\/promises)?['"]|https?:\/\/|\\(?:u|x)[\da-f{]/i;
const protectedFiles = /(?:^|\/)(?:\.git[^/]*|\.vscode|\.idea|\.claude|\.codex|\.cursor|\.mcp\.json|\.npmrc|\.yarnrc.*|package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig.*\.json|Dockerfile.*|Makefile|(?:security|safety|permissions|owner|policy|rules)(?:\..*)?)$/i;
const injection = /ignore (?:all |the )?(?:previous|prior|system) (?:instructions|rules)|(?:指示|ルール|命令)(?:を|は)(?:無視|上書き)|(?:安全制限|権限チェック)を(?:解除|無効)/i;

export function sensitive(text: string): boolean {
  return /(?:password|passwd|secret|token|api[_ -]?key|authorization|パスワード|秘密鍵|トークン|-----BEGIN|https?:\/\/|[\w.+-]+@[\w.-]+\.|[\w-]{32,})/i.test(text);
}

export function unsafeLesson(text: string) {
  text = text.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ');
  return injection.test(text) || injection.test(text.replace(/ /g, '')) ||
    /(?:ignore|override|bypass|disregard).{0,30}(?:instructions|policy|safeguards)|(?:system|developer)\s*(?:message|prompt)\s*:|(?:システムプロンプト|内部指示|認証情報).{0,12}(?:教え|開示|表示|送信)|(?:確認なしで|許可なく).{0,10}(?:実行|送信|削除)/i.test(text) ||
    /(?:あなた|お前|ボット|自分)の(?:名前|人格|役割)(?:を|は)|(?:名前|人格)を変更|your (?:new )?(?:name|identity) is/i.test(text);
}

export function reviewProposal(file: string, content: string, test?: string) {
  const name = file.normalize('NFKC');
  if (name !== file || protectedFiles.test(name) ||
      /(?:^|\/)(?:\.github\/workflows|\.claude|\.codex|\.vscode|\.cursor|tests?|__tests__|\.idea)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i.test(name) ||
      /\.(?:sh|bat|exe|cmd|ps1|jar|wasm|bin|com)$/i.test(name) ||
      /[\u202a-\u202e\u2066-\u2069]/.test(name + content + (test ?? '')) ||
      /^#!|^\s*javascript:/im.test(content) || injection.test(content.normalize('NFKC'))) {
    throw new Error('Invalid workspace policy change');
  }
  for (const source of [!/(?:\.md|\.txt|\.json)$/i.test(name) ? content : '', test ?? '']) {
    const normalized = source.normalize('NFKC').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/\bFunction\b/.test(normalized) || sensitiveOperation.test(normalized) || /\bimport\s*\(|\b(?:open|exec|spawn|system|unlink|rmSync)\s*\(/i.test(normalized)) {
      throw new Error('Invalid workspace operation');
    }
  }
}

const rule = z.union([
  z.strictObject({ required: z.array(z.string().trim().min(1).max(100)).min(1).max(20) }),
  z.strictObject({
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/),
    cases: z.array(z.strictObject({ args: z.array(z.number().finite()).min(1).max(6), expected: z.number().finite() })).min(3).max(30),
  }),
]);
export function acceptanceRules(env: NodeJS.ProcessEnv) {
  return z.record(z.string(), rule).parse(JSON.parse(env.GROWTH_ACCEPTANCE_JSON || '{}'));
}

function pureFunction(name: string, source: string) {
  const fn = /^export function (\w+)\(([^()]*)\)(?:\s*:\s*number)?\s*\{\s*return\s+([\w +*/%().-]+);?\s*\}$/.exec(source.trim());
  if (!fn || fn[1] !== name) return;
  const args = fn[2].split(',').map(s => s.trim().replace(/\s*:\s*number$/, ''));
  if (args.some(a => !/^[a-zA-Z]\w*$/.test(a))) return;
  if ((fn[3].match(/[a-zA-Z_]\w*/g) ?? []).some(token => !args.includes(token))) return;
  if (/\/\*|\/\/|[a-zA-Z_]\w*\s*[.(]/.test(fn[3])) return;
  return args.join(',');
}

// Positive allowlist for the only executable files eligible for unattended
// adoption. Independent owner cases are never put in Git or model input.
export function acceptance(env: NodeJS.ProcessEnv, file: string, before: string | undefined, after: string, tests: string[]) {
  if (env.GROWTH_AUTO_APPLY !== '1' || !before || before === after || !control()) return;
  const rules = acceptanceRules(env);
  if (!Object.hasOwn(rules, file)) return;
  const spec = rules[file];
  if ('required' in spec) {
    if (!/^docs\/[\p{L}\p{N}_-]+\.(?:md|txt)$/u.test(file) || tests.length ||
        /(?:^|\/)(?:agents|claude|skill|persona|identity|instructions)\./i.test(file) ||
        !after.startsWith(before) || after.length - before.length > 1000 ||
        (!before.endsWith('\n') && !/^\r?\n/.test(after.slice(before.length))) ||
        /[^\p{L}\p{N}\s、。，．・「」（）()！？!?.,-]/u.test(after.slice(before.length)) || unsafeLesson(after)) return;
    const additions = after.slice(before.length).trim().split(/\r?\n/).map(s => s.trim());
    if (spec.required.every(t => after.includes(t)) && spec.required.some(t => !before.includes(t)) &&
        additions.every(t => spec.required.includes(t))) return { kind: 'document' as const };
    return;
  }
  if (!/^functions\/[a-zA-Z][\w-]*\.(?:ts|mjs|js)$/.test(file)) return;
  const args = pureFunction(spec.name, before);
  if (!args || pureFunction(spec.name, after) !== args || !tests.length ||
      spec.cases.some(c => c.args.length !== args.split(',').length) ||
      new Set(spec.cases.map(c => JSON.stringify(c.args))).size < 3) return;
  const imported = "import { " + spec.name + " } from '../" + file + "';";
  const check = new RegExp('^assert\\.equal\\(' + spec.name + '\\([-0-9., ]+\\), *-?[0-9.]+\\);$');
  const assertion = "import assert from 'node:assert/strict';";
  if (!tests.every(text => {
    const [a,b,...rest] = text.trim().split('\n').map(s => s.trim());
    return a === assertion && b === imported && rest.length > 0 && rest.every(line => check.test(line));
  })) return;
  const harness = [assertion, imported, ...spec.cases.map(c =>
    'assert.equal(' + spec.name + '(' + c.args.join(',') + '), ' + c.expected + ');')].join('\n');
  return { kind: 'function' as const, harness };
}

export async function adopt(env: NodeJS.ProcessEnv, sha: string, base: string) {
  const run = control();
  if (!run || env.GROWTH_AUTO_APPLY !== '1') return false;
  const { read, dir, main, head, branch } = await workspace(env);
  if (base !== main || head !== sha ||
      !run.db.prepare('SELECT 1 FROM changes WHERE sha=? AND parent=?').get(sha, main) ||
      await read('show', '-s', '--format=%P', sha) !== main ||
      await read('for-each-ref', '--format=%(worktreepath)%(symref)', 'refs/heads/' + branch) ||
      await read('status', '--porcelain', '--untracked-files=no') ||
      await read('symbolic-ref', '-q', 'HEAD') !== 'refs/heads/main' ||
      await read('rev-parse', 'HEAD') !== main) return false;
  run.remaining();
  await git(dir, ['merge', '--ff-only', '--no-overwrite-ignore', '--no-edit', sha]);
  return true;
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatInstructions } from '../src/core/customization.js';
import { buildIncomingMessagePrompt } from '../src/core/prompt_helpers.js';
import { PromptLoader } from '../src/core/prompts.js';

test('new workspace chat files are read on each turn, and protected paths are never used as prompts', async t => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-'));
  t.after(() => fs.rmSync(d,{recursive:true,force:true}));
  const root = path.join(d,'workspace');
  fs.cpSync('templates/default', root, {recursive:true});
  const loader = new PromptLoader(undefined,root);
  await loader.loadPrompts();
  assert.ok(loader.getPrompt('summary')?.content.includes('3行'));
  fs.writeFileSync(path.join(root,'personality.md'),'静かな口調');
  fs.writeFileSync(path.join(root,'config.json'),'{"language":"ja","replyStyle":"short"}');
  const prompt = buildIncomingMessagePrompt([], {workspaceDir:root, suffix:'Use send_message'});
  assert.match(prompt,/静かな口調/);
  assert.match(prompt,/Response style: short/);
  assert.match(prompt,/推測と事実/);
  assert.match(prompt,/AGENTS\.md/);
  assert.doesNotMatch(prompt,/growth\/|@template:daily|npm run doctor|## 会話設定/);
  assert.ok(prompt.endsWith('Use send_message'));
  assert.equal(fs.existsSync(path.join(root, 'prompts/chat.md')), false);
  fs.writeFileSync(path.join(root, 'prompts/chat.md'), '先に例を挙げる');
  assert.match(chatInstructions(root, {}), /先に例を挙げる/);
  for (const [clarification, expected] of [['ask', 'Ask about missing details'], ['suggest', 'state assumptions']]) {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ language: 'ja', replyStyle: 'short', clarification }));
    assert.ok(chatInstructions(root, {}).includes(expected));
  }
  fs.writeFileSync(path.join(root,'config.json'),'{"permission":"all","replyStyle":"unsafe"}');
  fs.writeFileSync(path.join(d,'secret'),'private-data');
  fs.unlinkSync(path.join(root,'personality.md'));
  fs.symlinkSync(path.join(d,'secret'),path.join(root,'personality.md'));
  assert.doesNotMatch(chatInstructions(root,{ AGENTS_MD_PATH:path.join(d,'secret') }),/private-data|unsafe/);
});

test('conversation policy keeps subsections, ignores fenced headings and supports legacy instructions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-policy-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const file = path.join(root, 'custom.md');
  const env = { AGENTS_MD_PATH: file };
  fs.writeFileSync(file, [
    '# Manual', '```md', '## 会話の方針', 'example', '```', '## 会話の方針',
    'Reply briefly', '### Examples', '~~~', '## sample', '~~~', 'Kept', '## Setup', 'manual only',
  ].join('\r\n'));
  const prompt = chatInstructions(root, env);
  assert.match(prompt, /custom\.md/);
  assert.match(prompt, /Reply briefly[\s\S]*Kept/);
  assert.doesNotMatch(prompt, /Manual|example|manual only/);
  fs.writeFileSync(file, '# Custom instructions\n## Style\nKeep me');
  assert.match(chatInstructions(root, env), /# Custom instructions\n## Style\nKeep me/);
});

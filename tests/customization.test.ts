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
  assert.ok(prompt.endsWith('Use send_message'));
  fs.writeFileSync(path.join(root,'config.json'),'{"permission":"all","replyStyle":"unsafe"}');
  fs.writeFileSync(path.join(d,'secret'),'private-data');
  fs.unlinkSync(path.join(root,'personality.md'));
  fs.symlinkSync(path.join(d,'secret'),path.join(root,'personality.md'));
  assert.doesNotMatch(chatInstructions(root,{ AGENTS_MD_PATH:path.join(d,'secret') }),/private-data|unsafe/);
});

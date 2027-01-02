import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CodexVoiceDraft } from '../src/providers/codex_voice_draft.js';

// Real stdio transport and RPC dispatcher. The stub has no chat credentials.
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-draft-test-'));
  const original = process.env;
  const cli = path.join(root, 'provider.cjs');
  const log = path.join(root, 'log');
  fs.writeFileSync(log, '');
  process.env = { PATH: original.PATH, CODEX_PATH: cli, VOICE_API_KEY: 'private', DISCORD_BOT_TOKEN: 'private' };
  fs.writeFileSync(cli, `#!${process.execPath}
const send = msg => console.log(JSON.stringify(msg));
const record = msg => require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(msg)+'\\n');
record({args:process.argv.slice(2),cwd:process.cwd(),voice:process.env.VOICE_API_KEY,discord:process.env.DISCORD_BOT_TOKEN});
let turnId, turns = 0;
const threadId = 'temporary';
function done(text) {
  send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'answer',text}}});
  send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
}
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {method,params,id} = JSON.parse(line);
  record({method,params});
  if(method==='initialize') send({id,result:{}});
  if(method==='account/read') send({id,result:{account:{type:'chatgpt'}}});
  if(method==='thread/start') send({id,result:{thread:{id:threadId}}});
  if(method==='turn/start'){
    turnId='turn-'+(++turns);
    send({id,result:{turn:{id:turnId}}});
    if(turns>1 || params.input[0].text.includes('即答')) done('done-'+turns);
  }
  if(method==='turn/steer'){
    if(params.input[0].text.includes('遅延')){
      send({id,error:{code:-32600,message:'no active turn to steer'}});
      done('stale');
    } else {
      send({id,result:{turnId}});
      done('revised');
    }
  }
});
`, { mode: 0o700 });
  const records = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s));
  const lifetime = new AbortController();
  let current = true;
  const draft = new CodexVoiceDraft(lifetime.signal, 'model', 'low', () => current);
  t.after(() => {
    lifetime.abort();
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const wait = (predicate: () => boolean) => t.waitFor(() => assert.ok(predicate()), { interval: 10, timeout: 5000 });
  return { draft, records, wait, lifetime, change: () => { current = false; } };
}

test('Codex prepares sentences in one isolated thread and steers only the new suffix', async t => {
  const { draft, records, wait } = fixture(t);
  draft.update('一文目。');
  await wait(() => !!draft['steer']);
  draft.update('一文目。');
  draft.update('一文目。二文目？');
  await wait(() => draft['draft'] === 'revised');
  const [spawn] = records();
  assert.ok(spawn.args.includes('mcp_servers={}'));
  assert.ok(spawn.args.includes('shell_tool'));
  assert.equal(spawn.voice, undefined);
  assert.equal(spawn.discord, undefined);
  assert.notEqual(spawn.cwd, process.cwd());
  const opened = records().find(r => r.method === 'thread/start').params;
  assert.equal(opened.ephemeral, true);
  assert.equal(opened.sandbox, 'read-only');
  assert.equal(opened.config.web_search, 'disabled');
  assert.equal(opened.config['sandbox_workspace_write.network_access'], false);
  assert.equal(opened.config.model_reasoning_effort, 'low');
  const inputs = records().filter(r => r.method?.startsWith('turn/'));
  assert.deepEqual(inputs.map(r => r.method), ['turn/start', 'turn/steer']);
  assert.equal(inputs[0].params.threadId, inputs[1].params.threadId);
  assert.deepEqual(JSON.parse(inputs[1].params.input[0].text), { continuation: '二文目？' });
  assert.equal(draft.finish('一文目。二文目？続き'), 'revised');
  await wait(() => !fs.existsSync(spawn.cwd));
});

test('a missed steer continues on the same private thread and cannot publish the first answer', async t => {
  const { draft, records, wait } = fixture(t);
  draft.update('こんにちは。');
  await wait(() => !!draft['steer']);
  draft.update('こんにちは。遅延。');
  await wait(() => draft['draft'] === 'done-2');
  assert.equal(records().filter(r => r.method === 'thread/start').length, 1);
  assert.equal(records().filter(r => r.method === 'turn/start').length, 2);
  assert.equal(draft.finish('訂正。'), undefined);
});

for (const action of ['finish', 'leave', 'switch', 'revision'] as const) {
  test('voice drafts are discarded on ' + action, async t => {
    const { draft, records, wait, lifetime, change } = fixture(t);
    draft.update(action === 'finish' ? '処理中。' : '即答。');
    await wait(() => action === 'finish' ? !!draft['steer'] : !!draft['draft']);
    if (action === 'leave') lifetime.abort();
    if (action === 'switch') change();
    if (action === 'revision') draft.update('言い直し。');
    assert.equal(draft.finish(action === 'finish' ? '処理中。' : '即答。'), undefined);
    await wait(() => !fs.existsSync(records()[0].cwd));
  });
}

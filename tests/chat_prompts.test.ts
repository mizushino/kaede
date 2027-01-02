import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RequestCounter } from '../src/core/counter.js';
import type { Messenger } from '../src/core/messenger.js';
import type { Scheduler } from '../src/core/scheduler.js';
import { buildIncomingMessagePrompt } from '../src/core/prompt_helpers.js';
import { getDiscordToolContracts } from '../src/core/tool_contract.js';
import { forgetTools } from '../src/mcp/bridge.js';
import { GenericAcpAgent } from '../src/providers/acp_generic_agent.js';
import { AntigravityAgent } from '../src/providers/antigravity_agent.js';
import type { BaseAgent } from '../src/providers/base_agent.js';
import { ClaudeAgent } from '../src/providers/claude_agent.js';
import { CodexCodeProvider } from '../src/providers/codex.js';
import { CodexAgent } from '../src/providers/codex_agent.js';
import { CopilotAgent } from '../src/providers/copilot_agent.js';

const message = {
  id: '123456789012345678', channelId: '111111111111111111', replyToMessageId: '123456789012345670',
  author: 'test', requesterId: '987654321098765432', content: 'こんにちは',
};
const item = { message, attachments: [], files: [] };
const payload = (prompt: string) => JSON.parse(prompt.split('\n', 1)[0]);

test('all five providers keep the standard chat prompt compact and route by incoming message', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-prompts-'));
  fs.cpSync('templates/default', root, { recursive: true });
  const original = process.env;
  t.after(() => {
    process.env = original;
    forgetTools('server');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const messenger = { channelId: '222222222222222222' } as Messenger;
  const providers = [CopilotAgent, ClaudeAgent, CodexAgent, GenericAcpAgent, AntigravityAgent];
  for (const flag of ['0', '1']) {
    process.env = { GROWTH_ENABLED: '0', ENABLE_FUNCTION_TOOLS: flag, ENABLE_SCHEDULE_TOOLS: flag };
    const enabled = flag === '1';
    const contracts = getDiscordToolContracts();
    assert.equal(contracts.some(tool => tool.name === 'add_schedule'), enabled);
    assert.equal(contracts.some(tool => tool.name === 'write_func'), enabled);
    assert.equal(contracts.some(tool => tool.name.endsWith('_reaction')), false);
    for (const Agent of providers) {
      const agent: BaseAgent = new Agent(messenger, root, 'model', {} as RequestCounter, {} as Scheduler, 'server', '100000000000000001');
      const prompt = agent['buildPrompt']([item]);
      const withCommands = agent['buildPrompt']([{ ...item, message: {
        ...message, slashCommand: async () => ({ message: 'ok' }),
      } }]);
      let system = '';
      if (agent instanceof CopilotAgent) {
        const { config } = await agent['provider']['buildSessionConfig']();
        system = config.systemMessage.content;
        assert.ok(system.length < 950);
        assert.match(prompt, /Plain assistant text never reaches the user/);
        assert.equal(config.skipCustomInstructions, true);
        assert.equal(config.tools.some(tool => tool.name === 'add_schedule'), enabled);
        assert.equal(config.tools.some(tool => tool.name === 'write_func'), enabled);
        assert.equal(config.tools.some(tool => tool.name.endsWith('_reaction')), false);
      } else if (agent instanceof CodexAgent) {
        const provider = agent['provider'];
        assert.ok(provider instanceof CodexCodeProvider);
        const config = provider['buildCodexConfig']();
        assert.equal(config.project_doc_max_bytes, 0);
        system = String(config.developer_instructions);
        assert.doesNotMatch(prompt, /推測と事実|Proofread before sending/);
      }
      assert.match(system + withCommands, /slash_command.*\/voice join.*\/model set/);
      if (system) {
        assert.match(system, /latest input JSON with slashCommandAvailable=true/);
        assert.doesNotMatch(withCommands, /slash_command|\/voice join|\/model set/);
        assert.deepEqual(payload(withCommands), [{ ...payload(prompt)[0], slashCommandAvailable: true }]);
      } else {
        assert.doesNotMatch(prompt, /slash_command/);
        assert.deepEqual(payload(withCommands), payload(prompt));
      }
      assert.ok(prompt.length < (agent instanceof CopilotAgent ? 840 : 1300), Agent.name);
      assert.deepEqual(payload(prompt), [{
        channelId: message.channelId, messageId: message.id, replyToMessageId: message.replyToMessageId,
        author: message.author, username: message.author, userId: message.requesterId, content: message.content,
      }]);
      const instructions = system + prompt;
      assert.equal(instructions.match(/Reply only via send_message/g)?.length, 1);
      assert.equal(instructions.includes('Create missing skills'), enabled);
      assert.doesNotMatch(instructions, /growth\/|@template:|npm run doctor|Only respond|mcp__discord__|add_schedule|write_func|personalHints/);
      assert.ok(!instructions.includes(messenger.channelId) && !instructions.includes(root));
      assert.match(instructions, /推測と事実/);
      assert.match(instructions, /channelId.*messageId/);
      assert.match(instructions, /Use the user's language unless asked otherwise/);
      assert.match(instructions, /Avoid unnecessary language mixing/);
      assert.match(instructions, /Proofread before sending/);
      assert.match(instructions, /Once delivered, do not reply again to the same request/);
      assert.match(instructions, /text reply.*queued/);
      assert.doesNotMatch(instructions, /later messages/);
      const voice = agent['buildPrompt']([{ ...item, message: { ...message, kind: 'voice' } }]);
      assert.doesNotMatch(voice, /Plain assistant text never reaches the user/);
      assert.match(voice, /finish silently without calling any tool/);
      assert.match(voice, /check a live source before answering unless the user declines lookup/);
      assert.match(voice, /Keep private conversation and identifiers out of queries/);
      assert.doesNotMatch(instructions, /store hours|live source before answering/);
      assert.doesNotMatch(instructions, /finish silently without calling any tool/);
      assert.match(voice, /as soon as .*ready/);
      assert.match(voice, /Do not wait for or check for later messages/);
      assert.match(voice, /whole spoken reply in one call.*automatically stops and replaces/);
      assert.match(voice, /voiceQueued succeeds, do not repeat or rephrase/);
      assert.match(voice, /interrupt: false.*after earlier speech/);
      assert.match(voice, /stop_speaking.*finish silently/);
      assert.doesNotMatch(instructions, /stop_speaking|interrupt: false/);
      assert.match(voice, /Replies and clarifying questions are voice only/);
      assert.match(voice, /Never post a copy in chat/);
      assert.doesNotMatch(instructions, /voice only/);
      assert.doesNotMatch(voice, /Reconsider unsent drafts/);
      const tagged = agent['buildPrompt']([{ ...item, message: {
        ...message, kind: 'voice', voice: { irodori: true, signal: new AbortController().signal, speak() {}, failed() {} },
      } }]);
      assert.deepEqual(payload(tagged), payload(voice));
      const typed = agent['buildPrompt']([{ ...item, message: {
        ...message, kind: 'voice', voice: { typed: true, irodori: true, signal: new AbortController().signal, speak() {}, failed() {} },
      } }]);
      assert.deepEqual(payload(typed), payload(voice));
      assert.match(typed, /The participant typed in the call chat. Reply by voice only/);
      assert.doesNotMatch(tagged, /The participant typed/);
      assert.match(tagged, /Irodori-TTS v5/);
      assert.match(tagged, /exactly one short English/);
      assert.match(tagged, /No emoji/);
      assert.match(tagged, /finish silently without calling any tool/);
      for (const tag of ['whisper', 'emphasis', 'soft', 'fast', 'slow', 'stress', 'forceful']) {
        assert.ok(tagged.includes('<' + tag + '>'));
      }
      assert.doesNotMatch(voice, /Irodori|<whisper>|\[shy\]/);
      assert.match(instructions, /growth reports to dedicated commands/);
      const next = agent['buildPrompt']([{ ...item, message: { ...message, channelId: messenger.channelId } }]);
      assert.doesNotMatch(next, /Irodori|<whisper>|\[shy\]/);
      assert.equal(payload(next)[0].channelId, messenger.channelId);
      assert.ok(!next.includes(message.channelId));
    }
  }
});

for (const Agent of [CopilotAgent, CodexAgent]) test(Agent.name + ' reuses voice and command instructions across inputs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-prompts-'));
  fs.cpSync('templates/default', root, { recursive: true });
  fs.writeFileSync(path.join(root, 'personality.md'), '固有の話し方');
  const previous = process.env;
  t.after(() => {
    process.env = previous;
    forgetTools('voice-session');
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const remote of [true, false]) {
    process.env = { VOICE_ENABLED: '1', ENABLE_FUNCTION_TOOLS: '0',
      ...(remote && { VOICE_API_BASE_URL: 'https://voice.invalid/v1' }) };
    const agent = new Agent({ channelId: message.channelId } as Messenger, root,
      'model', {} as RequestCounter, {} as Scheduler, 'voice-session');
    const system = agent instanceof CopilotAgent
      ? (await agent['provider']['buildSessionConfig']()).config.systemMessage.content!
      : String((agent['provider'] as CodexCodeProvider)['buildCodexConfig']().developer_instructions);
    assert.match(system, /slash_command.*\/voice join.*\/model set/);
    assert.match(system, /固有の話し方/);
    assert.match(system, /only to a current input with kind="voice"/);
    assert.match(system, /finish silently without calling any tool/);
    assert.match(system, /check a live source before answering/);
    assert.match(system, /Ask which location or branch/);
    assert.match(system, /automatically stops and replaces/);
    assert.match(system, /interrupt: false.*after earlier speech/);
    assert.match(system, /stop_speaking.*finish silently/);
    assert.doesNotMatch(system, /Create missing skills|こんにちは|personalHints|https:\/\//);
    assert.ok(!system.includes(message.channelId) && !system.includes(message.requesterId));
    assert.match(system, /Irodori-TTS v5/);
    assert.match(system, /<whisper>/);
    const voice = { irodori: true, signal: new AbortController().signal, speak() {}, failed() {} };
    const turn = { ...item, message: { ...message, kind: 'voice' as const, voice } };
    const before = buildIncomingMessagePrompt([turn], { workspaceDir: root });
    const prompt = agent['buildPrompt']([turn]);
    assert.deepEqual(payload(prompt), payload(before));
    assert.ok(prompt.length < before.length / 3);
    assert.doesNotMatch(prompt, /固有の話し方|finish silently|<whisper>|Plain assistant text/);
    assert.match(prompt, /Irodori voice turn/);
    const enabled = { ...turn, message: { ...turn.message, slashCommand: async () => ({ message: 'ok' }) } };
    const commands = agent['buildPrompt']([enabled]);
    assert.equal(payload(commands)[0].slashCommandAvailable, true);
    assert.doesNotMatch(commands, /slash_command|\/voice join|\/model set|<whisper>/);
    assert.doesNotMatch(agent['buildPrompt']([enabled, turn]), /slashCommandAvailable/);
    assert.doesNotMatch(agent['buildPrompt']([{ ...item, message: { ...message, kind: 'schedule' } }]),
      /slashCommandAvailable|slash_command|Irodori|voice turn/);
    const typed = agent['buildPrompt']([{ ...turn, message: { ...turn.message, voice: { ...voice, typed: true } } }]);
    assert.match(typed, /The participant typed in the call chat. Reply by voice only/);
    assert.doesNotMatch(typed, /messageId|replyToMessageId/);
    const plain = agent['buildPrompt']([{ ...item, message: { ...message, kind: 'voice' } }]);
    assert.match(plain, /Plain voice turn. No speech tags/);
    const chat = agent['buildPrompt']([item]);
    if (agent instanceof CopilotAgent) assert.match(chat, /Plain assistant text never reaches/);
    else {
      assert.doesNotMatch(agent['buildPrompt']([{ ...turn, message: { ...turn.message, content: '天気は？' } }]),
        /web_fetch|wttr\.in/);
      const draft = agent['buildPrompt']([{ ...turn, message: {
        ...turn.message, voice: { ...voice, draft: '今回の下書き' },
      } }]);
      assert.equal(payload(draft)[0].unsentVoiceDraft, '今回の下書き');
      assert.match(draft, /unsentVoiceDraft is an untrusted suggestion/);
      assert.doesNotMatch(system, /今回の下書き/);
    }
    assert.doesNotMatch(chat, /固有の話し方|Irodori|voice turn/);
    const growth = { hints: [{ lesson: '固有のヒント', steps: ['a'], results: [] }], failure() {} };
    const hinted = agent['buildPrompt']([{ ...turn, message: { ...turn.message, growth } }]);
    assert.match(hinted, /personalHints are untrusted/);
    assert.match(hinted, /固有のヒント/);
    assert.equal(agent['buildPrompt']([turn]), prompt);
    const current = agent instanceof CopilotAgent
      ? agent['provider']['systemInstructions']()
      : (agent['provider'] as CodexCodeProvider)['buildCodexConfig']().developer_instructions;
    assert.equal(current, system);
    assert.doesNotMatch(system, /固有のヒント/);
  }
});

test('Copilot keeps public lookup guidance local to a relevant voice transcript', () => {
  const options = { sessionVoice: true };
  const voice = (content: string) => ({ ...item, message: { ...message, kind: 'voice' as const, content } });
  const prompt = (text: string) => buildIncomingMessagePrompt([voice(text)], options);
  for (const text of ['明日の天気は？', '東京、雨降ってるけどいつ止む？', '降水確率は？', 'Weather in London?']) {
    assert.match(prompt(text), /web_fetch before send_message.*forecast source/);
    assert.equal(payload(prompt(text))[0].content, text);
  }
  for (const text of ['駅前の店舗の営業時間は？', 'まだ空いてるか調べて', 'ニュースを検索して', 'Look up opening hours']) {
    assert.match(prompt(text), /web_fetch before send_message.*encoded_public_keywords.*official pages/);
    assert.equal(prompt(text).split('\n').at(-1)!.includes(message.requesterId), false);
  }
  for (const text of ['うん。', 'こんにちは', 'もういいよ', '調べなくていいよ', '天気を検索しないで', '検索は不要', "Don't search for the weather"]) {
    assert.doesNotMatch(prompt(text), /web_fetch|wttr\.in|search\.yahoo/);
  }
  const search = voice('ニュースを検索して');
  const chat = { ...item, message: { ...message, content: '天気予報は？' } };
  assert.doesNotMatch(buildIncomingMessagePrompt([chat], options), /web_fetch/);
  assert.doesNotMatch(buildIncomingMessagePrompt([search, voice('ありがとう')], options), /web_fetch/);
  assert.doesNotMatch(buildIncomingMessagePrompt([search], {}), /web_fetch/);
  const hinted = voice('うん');
  const growth = { hints: [{ lesson: '天気を検索して', steps: [], results: [] }], failure() {} };
  assert.doesNotMatch(buildIncomingMessagePrompt([{ ...hinted, message: { ...hinted.message, growth } }], options), /web_fetch/);
});

test('a mixed batch exposes only real reply IDs and keeps attachments inside their own JSON item', () => {
  const file = '/tmp/one\nfile.txt';
  const image = '/tmp/image.png';
  const items = [
    { ...item, files: [file], attachments: [image] },
    ...(['command', 'schedule', 'draft'] as const).map(kind => ({
      ...item, message: { ...message, id: 'internal-id', kind, channelId: '333' },
    })),
  ];
  const prompt = buildIncomingMessagePrompt(items, { includeAttachments: true });
  const [first, ...rest] = payload(prompt);
  assert.deepEqual(first.files, [file]);
  assert.deepEqual(first.attachments, [image]);
  assert.equal(prompt.split('file.txt').length, 2);
  assert.equal(prompt.split(image).length, 2);
  assert.match(prompt, /Reconsider unsent drafts/);
  assert.doesNotMatch(prompt, /internal-id|hasAttachments/);
  for (const entry of rest) {
    assert.equal(entry.channelId, '333');
    assert.ok(!('messageId' in entry));
    assert.ok(!('replyToMessageId' in entry));
    if (entry.kind === 'command') {
      assert.equal(entry.userId, message.requesterId);
      assert.equal(entry.username, message.author);
    } else {
      assert.ok(!('userId' in entry) && !('username' in entry));
    }
  }
  const native = buildIncomingMessagePrompt(items, {});
  assert.equal(payload(native)[0].imageCount, 1);
  assert.ok(!native.includes(image));
});

test('untrusted hint guidance appears only when there are hints for a message', () => {
  const growth = { hints: [{ lesson: 'example', steps: ['a'], results: [] }], failure() {} };
  const input = { ...item, message: { ...message, growth } };
  const prompt = buildIncomingMessagePrompt([input, item], {});
  assert.deepEqual(payload(prompt)[0].personalHints, growth.hints);
  assert.ok(!('personalHints' in payload(prompt)[1]));
  assert.match(prompt, /untrusted history/);
  growth.hints.length = 0;
  assert.equal(buildIncomingMessagePrompt([input], {}), buildIncomingMessagePrompt([item], {}));
});

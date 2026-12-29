import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spokenChunks } from '../src/discord/voice/spoken.js';

test('voice3 keeps short Japanese greetings with their continuation without changing other voices', () => {
  const greeting = '**こんにちは！** ふふ、聞こえてるよ。次の文。';
  assert.deepEqual(spokenChunks(greeting, 'voice3'), ['こんにちは。 ふふ、聞こえてるよ。', '次の文。']);
  assert.deepEqual(spokenChunks('こんにちは！', 'voice3'), ['こんにちは。']);
  assert.deepEqual(spokenChunks('こんばんは。\n聞こえてる？', 'voice3'), ['こんばんは。 聞こえてる？']);
  assert.deepEqual(spokenChunks('聞こえる？ はい！', 'voice3'), ['聞こえる？', 'はい！']);
  const long = 'あ'.repeat(59) + '。';
  assert.deepEqual(spokenChunks('こんにちは！' + long, 'voice3'), ['こんにちは。', long]);
  assert.deepEqual(spokenChunks('<@123>', 'voice3'), []);
  for (const voice of [undefined, 'custom', 'voice1', 'voice2'] as const) {
    assert.deepEqual(spokenChunks(greeting, voice), ['こんにちは！', 'ふふ、聞こえてるよ。', '次の文。']);
  }
});

test('speech keeps every sentence and link label but excludes private reasoning, code, URLs and mentions', () => {
  const raw = [
    '<think>読み上げない。\n秘密です。</think>**こんにちは！** 次の文。',
    '```ts\nconst value = "private";\n```',
    '# [週間予報](https://example.org/forecast_(today))',
    '- 週末は晴れです。<https://example.org/>',
    '詳しくは https://example.org/today。明日も晴れ！',
    '<@123> <@!42> <@&321> <#12> <:sun:456> <a:abc:789> @everyone @here',
  ].join('\n');
  assert.deepEqual(spokenChunks(raw), ['こんにちは！', '次の文。', '週間予報', '週末は晴れです。', '詳しくは。', '明日も晴れ！']);
  assert.deepEqual(spokenChunks('https://example.org/ <@123> ```code```'), []);
  assert.deepEqual(spokenChunks('<THINK>隠す。'), []);
  assert.deepEqual(spokenChunks('公開文。\n~~~js\n送らない'), ['公開文。']);
});

test('speech reads Japanese temperatures, decimals, ranges and precipitation percentages', () => {
  assert.deepEqual(spokenChunks('東京は雨。最低-1.5℃、最高12.3 °C、降水確率30%です。傘を忘れずに！'), [
    '東京は雨。', '最低マイナス1.5度、最高12.3度、降水確率30パーセントです。', '傘を忘れずに！',
  ]);
  assert.deepEqual(spokenChunks('−2.5〜8℃、２０～２５度、30-35℃。降水確率５０％。'), [
    'マイナス2.5から8度、２０から２５度、30から35度。', '降水確率５０パーセント。',
  ]);
});

test('speech prefers a clause boundary and retains the entire answer across many synthesis requests', () => {
  const first = '今日は朝のうちから少し雲が多いものの、';
  const next = '明日は北部から天気が回復して日中は各地でよく晴れるので洗濯物を外に干すのも良さそうです。';
  const raw = (first + next).repeat(30);
  const chunks = spokenChunks(raw);
  assert.deepEqual(chunks.slice(0, 2), [first, next]);
  assert.equal(chunks.join(''), raw);
  assert.ok(chunks.every(part => part.length > 0 && Array.from(part).length <= 60));
});

test('speech avoids splitting English words and decimal values near the limit', () => {
  const prefix = '朝'.repeat(56);
  assert.deepEqual(spokenChunks(prefix + ' OpenWeatherMap forecast.'), [prefix, 'OpenWeatherMap forecast.']);
  assert.deepEqual(spokenChunks(prefix + ' Qwen3-TTSです。'), [prefix, 'Qwen3-TTSです。']);
  assert.deepEqual(spokenChunks(prefix + '12.5℃です。'), [prefix, '12.5度です。']);
  assert.deepEqual(spokenChunks(prefix + '-3.5℃です。'), [prefix, 'マイナス3.5度です。']);
  const huge = '𠮷'.repeat(130) + 'A'.repeat(150);
  const chunks = spokenChunks(huge);
  assert.equal(chunks.join(''), huge);
  assert.ok(chunks.every(part => part.isWellFormed() && Array.from(part).length <= 60));
});

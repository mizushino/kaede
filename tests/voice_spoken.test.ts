import assert from 'node:assert/strict';
import { test } from 'node:test';
import { irodoriChunks, irodoriTranscript } from '../src/discord/voice/irodori.js';
import { spokenChunks } from '../src/discord/voice/spoken.js';

test('Irodori keeps the dialogue, punctuation, numbers and all seven scoped tags within the API limit', () => {
  const parts = [
    '[calm, matter-of-fact] <soft>こんにちは！</soft><fast>気温は</fast><emphasis>-1.5℃</emphasis>。',
    '[pause] <slow>降水確率は<stress>30%</stress>。</slow>',
    '[soft breathy giggle] <whisper>傘を</whisper><forceful>忘れずに！</forceful>',
  ];
  const line = parts.join('');
  assert.deepEqual(irodoriChunks(line), parts);
  assert.equal(irodoriTranscript(line), 'こんにちは！気温は-1.5℃。降水確率は30%。傘を忘れずに！');
  assert.deepEqual(irodoriChunks('[shy]こんにちは！聞こえる？'), ['[shy]こんにちは！聞こえる？']);
  assert.deepEqual(irodoriChunks('[shy](本当に)ありがとう。'), ['[shy](本当に)ありがとう。']);
  assert.deepEqual(irodoriChunks('x<y と y>z。'), ['[calm] x<y と y>z。']);
  assert.equal(irodoriTranscript('[calm] 予約番号は[12345]です。'), '予約番号は[12345]です。');
  assert.deepEqual(irodoriChunks('予約番号は[12345]です。'), ['[calm] 予約番号は［12345］です。']);
});

test('Irodori supplies one leading tag, excludes emoji and invalid annotations, and balances scopes', () => {
  assert.deepEqual(irodoriChunks('🌱 ありがとう👩🏻‍💻！🇯🇵❤️1️⃣ <:thanks:123>'), ['[calm] ありがとう！']);
  assert.deepEqual(irodoriChunks('[shy] [happy] ただいま。'), ['[shy] ただいま。']);
  assert.deepEqual(irodoriChunks('[優しく] <loud>待って</loud>。<slow>本当に？</fast>'), [
    '[calm] 待って。<slow>本当に？</slow>',
  ]);
  assert.deepEqual(irodoriChunks('[pause] <whisper>😊</whisper>'), []);
  assert.deepEqual(irodoriChunks('[calm] <think>秘密</think><@123></検索:123>https://example.org/'), []);
  assert.equal(irodoriTranscript('[calm] <think>秘密</think><soft>おはよう。</soft>'), 'おはよう。');
  assert.deepEqual(irodoriChunks('[cheerful] <soft>[予報](https://example.org)です。</soft>'), [
    '[cheerful] <soft>予報です。</soft>',
  ]);
});

test('Irodori splits on spoken words, closing and reopening scopes without truncating the line', () => {
  const first = '𠮷'.repeat(59) + '。';
  const second = '今日は晴れです。'.repeat(6);
  const line = '[excited] <forceful><fast>' + first + second + '</fast></forceful>';
  const parts = irodoriChunks(line);
  assert.ok(parts.length > 2);
  for (const part of parts) {
    assert.ok(part.isWellFormed() && Array.from(part).length <= 100);
    assert.match(part, /^\[excited\] <forceful><fast>[^<>]+<\/fast><\/forceful>$/);
  }
  assert.equal(parts.map(part => irodoriTranscript(part)).join(''), first + second);
  assert.deepEqual(irodoriChunks('[shy] <soft>' + first + '</soft>[pause] <whisper>次だよ。</whisper>'), [
    '[shy] <soft>' + first + '</soft>', '[pause] <whisper>次だよ。</whisper>',
  ]);
  const longWord = 'A'.repeat(60) + '。';
  assert.equal(irodoriChunks('<whisper>' + longWord + '</whisper>').map(part => irodoriTranscript(part)).join(''), longWord);
});

test('tagged greetings keep their punctuation and short continuation while local speech stays plain', () => {
  const greeting = 'こんにちは！ ふふ、聞こえてるよ。次の文。';
  assert.deepEqual(irodoriChunks(greeting), ['[calm] ' + greeting]);
  assert.deepEqual(irodoriChunks('こんにちは！'), ['[calm] こんにちは！']);
  assert.deepEqual(irodoriChunks('こんばんは。\n聞こえてる？'), ['[calm] こんばんは。\n聞こえてる？']);
  assert.deepEqual(irodoriChunks('聞こえる？ はい！'), ['[calm] 聞こえる？ はい！']);
  const long = 'あ'.repeat(59) + '。';
  assert.deepEqual(irodoriChunks('こんにちは！' + long), ['[calm] こんにちは！', '[calm] ' + long]);
  assert.deepEqual(irodoriChunks('<@123>'), []);
  assert.deepEqual(spokenChunks('**こんにちは！** ふふ、聞こえてるよ。次の文。'), ['こんにちは！', 'ふふ、聞こえてるよ。', '次の文。']);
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

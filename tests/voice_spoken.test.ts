import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterSpokenOpening, irodoriChunks, irodoriTranscript } from '../src/discord/voice/irodori.js';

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
  assert.deepEqual(parts.map(part => Array.from(part).length), [100, 48, ...Array(6).fill(52)]);
  for (const part of parts) {
    assert.ok(part.isWellFormed() && Array.from(part).length <= 100);
    assert.match(part, /^\[excited\] <forceful><fast>[^<>]+<\/fast><\/forceful>$/);
  }
  assert.equal(parts.map(part => irodoriTranscript(part)).join(''), first + second);
  assert.deepEqual(irodoriChunks('[shy] <soft>' + first + '</soft>[pause] <whisper>次だよ。</whisper>'), [
    '[shy] <soft>' + first + '</soft>', '[pause] <whisper>次だよ。</whisper>',
  ]);
  const longWord = 'A'.repeat(150) + '。';
  assert.equal(irodoriChunks('<whisper>' + longWord + '</whisper>').map(part => irodoriTranscript(part)).join(''), longWord);
});

test('tagged greetings split at Japanese full stops after a longer opening', () => {
  const greeting = 'こんにちは！ ふふ、聞こえてるよ。次の文。';
  const parts = ['[calm] こんにちは！ ふふ、聞こえてるよ。', '[calm] 次の文。'];
  assert.deepEqual(irodoriChunks(greeting), parts);
  assert.deepEqual(irodoriChunks('こんにちは！'), ['[calm] こんにちは！']);
  assert.deepEqual(irodoriChunks('こんばんは。\n聞こえてる？'), ['[calm] こんばんは。\n聞こえてる？']);
  assert.deepEqual(irodoriChunks('聞こえる？ はい！'), ['[calm] 聞こえる？ はい！']);
  const long = 'あ'.repeat(86) + '。';
  assert.deepEqual(irodoriChunks('こんにちは！' + long), ['[calm] こんにちは！' + long]);
  assert.deepEqual(irodoriChunks('こんにちは！あ' + long), ['[calm] こんにちは！', '[calm] あ' + long]);
  assert.deepEqual(irodoriChunks('<@123>'), []);
  assert.deepEqual(irodoriChunks('**こんにちは！** ふふ、聞こえてるよ。次の文。'), parts);
});

test('short sentences pair with exactly one successor, counting spoken letters and digits without tags', () => {
  assert.deepEqual(irodoriChunks('はい。いますよ。'), ['[calm] はい。いますよ。']);
  assert.deepEqual(irodoriChunks('はい。いますよ。うん｡聞こえるよ。最後。'), [
    '[calm] はい。いますよ。', '[calm] うん｡聞こえるよ。', '[calm] 最後。',
  ]);
  assert.deepEqual(irodoriChunks('[shy] <soft>「𠮷１２３４。」</soft>[pause] 続き。'), [
    '[shy] <soft>「𠮷１２３４。」</soft>[pause] 続き。',
  ]);
  assert.deepEqual(irodoriChunks('聞こえてます。続き。'), ['[calm] 聞こえてます。', '[calm] 続き。']);
});

test('revisions require a whole opening and preserve tags and limits in the replacement', () => {
  const opening = '[shy] <soft>おはようございます。</soft>';
  assert.deepEqual(afterSpokenOpening('[happy] <soft>おはようございます！朝のご案内です。</soft>はい。次です。', opening),
    ['[happy] <soft>朝のご案内です。</soft>', '[happy] はい。次です。']);
  assert.deepEqual(afterSpokenOpening('おはようございます。', opening), []);
  assert.equal(afterSpokenOpening('おはようございますか？', opening), undefined);
  assert.equal(afterSpokenOpening('おはようございます？続き。', opening), undefined);
  assert.equal(afterSpokenOpening('おはようございます。続き。', '[calm] おはよう'), undefined);
  const long = '𠮷'.repeat(210);
  const parts = afterSpokenOpening('[calm] おはようございます！' + long, opening)!;
  assert.ok(parts.every(part => Array.from(part).length <= 100));
  assert.equal(parts.map(irodoriTranscript).join(''), long);
});

test('a short sentence never causes a fitting successor to be split by the tagged length limit', () => {
  const follow = '𠮷'.repeat(76) + '。';
  const pair = '[calm] <soft>はい。' + follow + '</soft>';
  assert.equal(Array.from(pair).length, 100);
  assert.deepEqual(irodoriChunks(pair), [pair]);
  assert.deepEqual(irodoriChunks('<soft>はい。あ' + follow + '</soft>'), [
    '[calm] <soft>はい。</soft>', '[calm] <soft>あ' + follow + '</soft>',
  ]);
});

test('sentence boundaries keep quotes, tags and numbers without sending punctuation alone', () => {
  const raw = '[shy] <soft>「気温は-1.5℃。」次は雨。。</soft>  [pause] 帰ろう｡最後です。';
  assert.deepEqual(irodoriChunks(raw), [
    '[shy] <soft>「気温は-1.5℃。」次は雨。。</soft>',
    '[pause] 帰ろう｡最後です。',
  ]);
  assert.equal(irodoriTranscript(raw), '「気温は-1.5℃。」次は雨。。  帰ろう｡最後です。');
  assert.deepEqual(irodoriChunks('。。。'), []);
  const full = 'あ'.repeat(92) + '。';
  assert.deepEqual(irodoriChunks(full + ' 次です。'), ['[calm] ' + full, '[calm] 次です。']);
});

test('Irodori budgets the actual leading tag, repaired scopes and supplementary characters', () => {
  for (const [lead, open, close] of [
    ['', '', ''], ['[a]', '', ''], ['[shy] ', '<soft>', '</soft>'],
    ['[calm, matter-of-fact] ', '<fast><emphasis>', '</emphasis></fast>'],
  ]) {
    const prefix = (lead || '[calm] ') + open;
    const text = '𠮷'.repeat(100 - prefix.length - close.length);
    const full = prefix + text + close;
    assert.deepEqual(irodoriChunks(lead + open + text), [full]);
    assert.deepEqual(irodoriChunks(lead + open + text + '次' + close), [full, prefix + '次' + close]);
  }
});

test('Irodori packs a long word to the limit and never emits an overlong fallback', () => {
  const long = 'A'.repeat(200);
  assert.deepEqual(irodoriChunks(long).map(part => part.length), [100, 100, 21]);
  const excessive = '<emphasis>'.repeat(6) + long + '</emphasis>'.repeat(6);
  const chunks = irodoriChunks(excessive);
  assert.ok(chunks.every(chunk => Array.from(chunk).length <= 100));
  assert.equal(chunks.map(irodoriTranscript).join(''), long);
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
  const spoken = 'こんにちは！ 次の文。\n週間予報\n週末は晴れです。\n詳しくは。明日も晴れ！';
  assert.deepEqual(irodoriChunks(raw), [
    '[calm] こんにちは！ 次の文。', '[calm] 週間予報\n週末は晴れです。', '[calm] 詳しくは。明日も晴れ！',
  ]);
  assert.equal(irodoriTranscript(raw), spoken);
  assert.deepEqual(irodoriChunks('https://example.org/ <@123> ```code```'), []);
  assert.deepEqual(irodoriChunks('<THINK>隠す。'), []);
  assert.deepEqual(irodoriChunks('公開文。\n~~~js\n送らない'), ['[calm] 公開文。']);
});

test('Irodori receives temperatures, decimals, ranges, fractions and percentages literally', () => {
  for (const parts of [
    ['東京は雨。最低-1.5℃、最高12.3 °C、降水確率30%です。', '傘を忘れずに！'],
    ['−2.5〜8℃、２０～２５度、30-35℃。', '降水確率５０％。'],
    ['1/2 と ３／４ はそれぞれ 50% と 75% です。'],
  ]) {
    const text = parts.join('');
    assert.deepEqual(irodoriChunks(text), parts.map(part => '[calm] ' + part));
    assert.equal(irodoriTranscript(text), text);
  }
});

test('speech prefers a clause boundary and retains the entire answer across many synthesis requests', () => {
  const first = '今日は朝のうちから少し雲が多いものの、';
  const next = '明日は北部から天気が回復して日中は各地でよく晴れるので洗濯物を外に干すのも良さそうです。';
  const raw = (first + next).repeat(30);
  const parts = irodoriChunks(raw);
  assert.deepEqual(parts, Array(30).fill('[calm] ' + first + next));
  const clause = '朝'.repeat(60) + '、';
  assert.deepEqual(irodoriChunks(clause + next + '明後日です。'), [
    '[calm] ' + clause, '[calm] ' + next, '[calm] 明後日です。',
  ]);
  const chunks = parts.map(irodoriTranscript);
  assert.equal(chunks.join(''), raw);
  assert.ok(chunks.every(part => part.length > 0 && Array.from(part).length <= 93));
});

test('Irodori avoids splitting compound words and quantities near the phrase limit', () => {
  const forecast = '朝'.repeat(89) + ' ';
  assert.deepEqual(irodoriChunks(forecast + 'OpenWeatherMap forecast.'), [
    '[calm] ' + forecast, '[calm] OpenWeatherMap forecast.',
  ]);
  for (const word of [
    'OpenWeatherMap', 'Irodori-TTS', '12.5℃', '-3.5℃', '12.3 °C', '−2.5〜8℃',
    '1/2', '５０％', 'マイナス1.5度', '30パーセント',
  ]) {
    const prefix = '朝'.repeat(94 - word.length);
    const suffix = word + 'です。';
    assert.deepEqual(irodoriChunks(prefix + suffix), ['[calm] ' + prefix, '[calm] ' + suffix]);
  }
  const huge = '𠮷'.repeat(130) + 'A'.repeat(150);
  const chunks = irodoriChunks(huge).map(irodoriTranscript);
  assert.equal(chunks.join(''), huge);
  assert.ok(chunks.every(part => part.isWellFormed() && Array.from(part).length <= 93));
});

test('Irodori keeps compound names intact when tags push the input over 100 characters', () => {
  const tag = (line: string) =>
    '[calm, matter-of-fact] <whisper><forceful><emphasis>' + line + '</emphasis></forceful></whisper>';
  const text = '読み上げるIrodori-TTSですからね';
  const parts = irodoriChunks(tag(text));
  assert.ok(parts.length > 1 && parts.every(part => Array.from(part).length <= 100));
  assert.ok(parts.some(part => part.includes('Irodori-TTS')));
  assert.equal(parts.map(irodoriTranscript).join(''), text);
});

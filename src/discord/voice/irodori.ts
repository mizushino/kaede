import { speechContent, speechMidpoint, splitPhrases } from './spoken.js';

export const MAX_INPUT = 100;
export const MAX_PCM_BYTES = 30 * 48_000 * 2;

export function validText(value: string, limit: number) {
  return value.trim() && value.isWellFormed() && !value.includes('\0') && Array.from(value).length <= limit;
}

// Discord needs 48 kHz stereo. Interpolate one sample between 24 kHz mono samples.
export function discordPcm(mono: Buffer, rate: 24_000 | 48_000 = 48_000) {
  const factor = 48_000 / rate;
  if (!mono.length || mono.length * factor > MAX_PCM_BYTES || mono.length % 2 || !mono.some(byte => byte !== 0) ||
      /^(RIFF|OggS|ID3|fLaC)/.test(mono.toString('latin1', 0, 4))) {
    throw new Error('Invalid Irodori audio');
  }
  const output = Buffer.allocUnsafe(mono.length * 2 * factor);
  for (let i = 0; i < mono.length; i += 2) {
    const sample = mono.readInt16LE(i);
    const offset = i * 2 * factor;
    output.writeInt16LE(sample, offset);
    output.writeInt16LE(sample, offset + 2);
    if (factor === 2) {
      const next = i + 2 < mono.length ? mono.readInt16LE(i + 2) : sample;
      const midpoint = Math.trunc((sample + next) / 2);
      output.writeInt16LE(midpoint, offset + 4);
      output.writeInt16LE(midpoint, offset + 6);
    }
  }
  return output;
}

const scope = /^<\/?(?:whisper|emphasis|soft|fast|slow|stress|forceful)>$/;
const delivery = /^\[[a-zA-Z][a-zA-Z ,'-]{0,63}\][ \t]*$/;
const annotations = /\[[^\[\]\r\n]*\][ \t]*|<\/?[\p{L}_][\p{L}\p{N}_:-]*(?:\s+[\w:-]+=[^<>\n]*)?\s*\/?>/gu;
const emoji = /\p{RGI_Emoji}|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u20E3]/gv;
type Mark = { at: number; tag: string };

// Save offsets in the untagged line so a word break can never cut a tag.
// The optional space after a free tag belongs to the tag, as in "[shy] 今日は".
function parseLine(raw: string) {
  const marks: Mark[] = [];
  let removed = 0;
  const line = speechContent(raw).replace(emoji, '').replace(/\0/g, '').trim();
  const text = line.replace(annotations, (tag, index) => {
    if (/^\[\p{N}/u.test(tag)) return tag;
    if (scope.test(tag) || delivery.test(tag)) marks.push({ at: index - removed, tag });
    removed += tag.length;
    return '';
  });
  return { text, marks };
}

export function irodoriTranscript(raw: string) {
  return parseLine(raw).text;
}

function render({ text, marks }: ReturnType<typeof parseLine>, phrases: Iterable<string>) {
  const chunks: string[] = [];
  const open: string[] = [];
  let initial = '[calm] ';
  let next = 0;
  let cursor = 0;
  for (const phrase of phrases) {
    const start = cursor;
    const end = start + phrase.length;
    let lead = '';
    let body = open.join('');
    while (next < marks.length) {
      const { at, tag } = marks[next];
      const closing = tag.startsWith('</');
      // At a cut, finish the preceding scope but reserve new tags for the next line.
      if (at > end || (at === end && end < text.length && !closing)) break;
      next++;
      body += text.slice(cursor, at);
      cursor = at;
      if (tag.startsWith('[')) {
        if (at === start) lead ||= tag;
        else body += tag;
      } else if (closing) {
        if (open.at(-1) === '<' + tag.slice(2)) {
          open.pop();
          body += tag;
        }
      } else {
        open.push(tag);
        body += tag;
      }
    }
    body += text.slice(cursor, end);
    cursor = end;
    if (!/[\p{L}\p{N}]/u.test(phrase)) continue;
    if (!start && lead) initial = lead;
    // Each API request is an independent utterance. Reopen continuing scopes
    // in the next request and repair an omitted closing tag in the last one.
    for (const tag of open.toReversed()) body += '</' + tag.slice(1);
    chunks.push((lead || initial) + body);
  }
  return chunks;
}

// Both the input limit and an audio_too_long retry must split the spoken
// words, never the English inside a tag. Plain diagnostic requests stay plain.
export function bisectSpeech(input: string) {
  const line = input.startsWith('[') ? parseLine(input) : undefined;
  const text = line?.text ?? input;
  const cut = speechMidpoint(text);
  if (!cut) return;
  const parts = [text.slice(0, cut), text.slice(cut)];
  return line ? render(line, parts) : parts.map(part => part.trim());
}

function fitInput(input: string): string[] {
  if (Array.from(input).length <= MAX_INPUT) return [input];
  const parts = bisectSpeech(input);
  if (parts) return parts.flatMap(fitInput);
  // Excessive annotations around one indivisible word. Keep all spoken text.
  return ['[calm] ' + irodoriTranscript(input)];
}

export function irodoriChunks(raw: string) {
  const line = parseLine(raw);
  // Keep numeric references audible. The server treats ASCII brackets as tags.
  line.text = line.text.replace(/\[(\p{N}[^\[\]\n]*)\]/gu, '［$1］');
  return render(line, splitPhrases(line.text)).flatMap(fitInput);
}

import { phraseBoundary, speechContent, speechMidpoint } from './spoken.js';

export const MAX_INPUT = 100;

export function validText(value: string, limit: number) {
  return value.trim() && value.isWellFormed() && !value.includes('\0') && Array.from(value).length <= limit;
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

const defaultTag = '[calm] ';
const SHORT_SENTENCE = 5;

// Work on the untagged code points. Keep repeated punctuation and closing
// quotes with the sentence. A decimal point or a comma never starts a request.
function sentenceEnd(chars: string[], start: number, terminator = /[。｡]/u) {
  for (let i = start; i < chars.length; i++) {
    if (!terminator.test(chars[i])) continue;
    let end = i + 1;
    while (end < chars.length && /[。｡！？!?」』”’）】〉》｣)]/u.test(chars[end])) end++;
    return end;
  }
  return chars.length;
}

// A CPU server can reject several sentences in a single custom-voice request.
// Balance by sentence count so two retries per branch can handle four sentences.
function sentenceMidpoint(text: string) {
  const chars = Array.from(text);
  const ends: number[] = [];
  for (let start = 0; start < chars.length;) {
    const end = sentenceEnd(chars, start, /[。｡！？!?\n]/u);
    if (chars.slice(start, end).some(char => /[\p{L}\p{N}]/u.test(char))) ends.push(end);
    start = end;
  }
  if (ends.length < 2) return;
  // Convert the cut back to a UTF-16 offset for slicing and annotation positions.
  return chars.slice(0, ends[Math.floor(ends.length / 2) - 1]).join('').trimEnd().length;
}

export type SpeechSplit = 'length' | 'sentences';
type RenderOptions = { cut?: { offset: number; mode: SpeechSplit }; skip?: number };

function render({ text, marks }: ReturnType<typeof parseLine>, { cut, skip = 0 }: RenderOptions = {}) {
  const chunks: string[] = [];
  const chars = Array.from(text);
  // The API counts code points, but annotations use JS string indices.
  const offsets = [0];
  for (const char of chars) offsets.push(offsets.at(-1)! + char.length);
  // API retries use their requested midpoint instead of splitting anew.
  let stop = offsets.indexOf(cut?.offset ?? skip);
  let boundary: ReturnType<typeof phraseBoundary> | undefined;
  let open: string[] = [];
  let initial = defaultTag;
  let next = 0;
  let start = 0;

  // Trial cuts must include the closing tags and must not consume annotations
  // until we have chosen a boundary.
  function format(stop: number) {
    const from = offsets[start], end = offsets[stop];
    const scopes = [...open];
    let cursor = from, index = next;
    let lead = '';
    let body = scopes.join('');
    while (index < marks.length) {
      const { at, tag } = marks[index];
      const closing = tag.startsWith('</');
      if (at > end || (at === end && end < text.length && !closing)) break;
      index++;
      body += text.slice(cursor, at);
      cursor = at;
      if (tag.startsWith('[')) {
        if (at === from) lead ||= tag;
        else body += tag;
      } else if (closing) {
        if (scopes.at(-1) === '<' + tag.slice(2)) {
          scopes.pop();
          body += tag;
        }
      } else {
        scopes.push(tag);
        body += tag;
      }
    }
    body += text.slice(cursor, end);
    for (const tag of scopes.toReversed()) body += '</' + tag.slice(1);
    return { input: (lead || initial) + body, scopes, index, lead };
  }

  // A short acknowledgement can finish playing before the next synthesis
  // arrives. Pair it with exactly one whole sentence if both fit with tags.
  function requestEnd() {
    const end = sentenceEnd(chars, start);
    if (end === chars.length || end - start >= MAX_INPUT) return end;
    const length = chars.slice(start, end).filter(char => /[\p{L}\p{N}]/u.test(char)).length;
    if (!length || length > SHORT_SENTENCE) return end;
    const pair = sentenceEnd(chars, end);
    return pair - start <= MAX_INPUT && Array.from(format(pair).input).length <= MAX_INPUT ? pair : end;
  }

  while (start < chars.length) {
    if (start === stop) stop = cut === undefined ? requestEnd() : chars.length;
    let limit = Math.min(start + MAX_INPUT, stop);
    // Extending a phrase only adds text or tags. A closing tag already
    // counted at a trial cut simply moves inside the extended phrase.
    if (Array.from(format(limit).input).length > MAX_INPUT) {
      let low = start, high = limit;
      while (high - low > 1) {
        const mid = Math.floor((high + low) / 2);
        if (Array.from(format(mid).input).length <= MAX_INPUT) low = mid;
        else high = mid;
      }
      limit = low;
    }
    // If the annotations alone exhaust the budget, keep the words audible.
    const plain = limit === start;
    if (plain) limit = Math.min(start + MAX_INPUT - defaultTag.length, stop);
    if (limit < stop) {
      boundary ??= phraseBoundary(text, chars);
      limit = boundary(start, limit);
    }
    const part = format(limit);
    const phrase = text.slice(offsets[start], offsets[limit]);
    if (!start && part.lead) initial = part.lead;
    if (offsets[start] >= skip && /[\p{L}\p{N}]/u.test(phrase)) chunks.push(plain ? defaultTag + phrase : part.input);
    open = part.scopes;
    next = part.index;
    start = limit;
    if (start === stop && cut?.mode !== 'length') {
      // Whitespace between sentences is already represented by the pause.
      // Stop at any tags so they stay attached to the following sentence.
      while (start < chars.length && marks[next]?.at !== offsets[start] && /\s/u.test(chars[start])) start++;
      stop = start;
    }
  }
  return chunks;
}

// Plain diagnostic requests stay plain and tagged requests reopen scopes on both sides.
export function bisectSpeech(input: string, mode: SpeechSplit = 'length') {
  const line = input.startsWith('[') ? parseLine(input) : undefined;
  const text = line?.text ?? input;
  const offset = mode === 'sentences' ? sentenceMidpoint(text) : speechMidpoint(text);
  if (!offset) return;
  return line ? render(line, { cut: { offset, mode } }) : [text.slice(0, offset).trim(), text.slice(offset).trim()];
}

function synthesisLine(raw: string) {
  const line = parseLine(raw);
  // Keep numeric references audible. The server treats ASCII brackets as tags.
  line.text = line.text.replace(/\[(\p{N}[^\[\]\n]*)\]/gu, '［$1］');
  return line;
}

export function irodoriChunks(raw: string) {
  return render(synthesisLine(raw));
}

// A replacement may end the same greeting with ！ instead of 。. Reuse
// only a whole spoken phrase, never an arbitrary shared word prefix.
export function afterSpokenOpening(raw: string, opening: string) {
  const spoken = irodoriTranscript(opening).trimEnd();
  const prefix = spoken.replace(/[。｡！!]+$/u, '');
  if (!prefix || prefix === spoken) return;
  const line = synthesisLine(raw);
  if (!line.text.startsWith(prefix)) return;
  const ending = line.text.slice(prefix.length).match(/^[。｡！!]+/u);
  if (!ending) return;
  // Process skipped tags too, so scopes and the initial delivery carry over.
  return render(line, { skip: prefix.length + ending[0].length });
}

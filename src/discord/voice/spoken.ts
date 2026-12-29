const MAX_LENGTH = 60;
const trailingPunctuation = /[、，,。！？!?.」』）)；;%％℃]/;
const pause = /[、，,；;。！？!?]/;
const sentences = new Intl.Segmenter('ja', { granularity: 'sentence' });
const words = new Intl.Segmenter('ja', { granularity: 'word' });

// Shared exclusions for both engines. Leave closing scope tags intact here.
export function speechContent(raw: string, tagged = false) {
  return raw.toWellFormed()
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    // A delivery tag can precede an ordinary parenthesis, e.g. "[shy](本当に)".
    .replace(/!?\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g,
      (match, label, target) => tagged && !/^(?:https?:\/\/|www\.)/i.test(target) ? match : label)
    .replace(/<(?:https?:\/\/|[@#:]|a:|t:|\/[^>\n]+:)[^>\n]+>|@(?:everyone|here)\b/gi, '')
    .replace(/(?:https?:\/\/|www\.)[^\s<>、。！？」』）】]+/gi, '')
    .replace(/^\s*(?:>+|[-+*])\s+/gm, '');
}

function speechText(raw: string) {
  return speechContent(raw)
    .replace(/<\/[^>\n]+>/g, '')
    .replace(/(\p{Nd}) *(?:℃|° *[CcＣ])/gu, '$1度')
    .replace(/(\p{Nd}) *[%％]/gu, '$1パーセント')
    .replace(/(\p{Nd}度?) *(?:[~〜～]|-(?= *[\p{Nd}.．]+度)) *(?=[-−－]?\p{Nd})/gu, '$1から')
    .replace(/[-−－](\p{Nd}+(?:[.．]\p{Nd}+)?)(?=度|から[\p{Nd}.．]+度)/gu, 'マイナス$1')
    .replace(/[\0*_~`#|]/g, '')
    .replace(/[ \t]+/g, ' ').replace(/ +(?=[。、！？])/g, '').trim();
}

// Prefer a pause within a long sentence, then a word boundary. Only split
// inside a word if that single word exceeds the synthesis budget.
export function* splitPhrases(text: string) {
  const chars = Array.from(text);
  const boundaries = new Set<number>();
  if (chars.length > MAX_LENGTH) {
    let offset = 0;
    for (const { segment } of words.segment(text)) {
      offset += Array.from(segment).length;
      // Keep compound names and spoken quantities such as Qwen3-TTS and
      // マイナス1.5度 together even when ICU considers them separate words.
      if (segment === '-' || chars[offset] === '-') continue;
      if (segment === 'マイナス' && /\p{Nd}/u.test(chars[offset])) continue;
      if (/\p{Nd}$/u.test(segment) && /[度パ]/.test(chars[offset])) continue;
      boundaries.add(offset);
    }
  }
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + MAX_LENGTH, chars.length);
    if (end < chars.length) {
      let fallback: number | undefined;
      for (let i = end; i > start; --i) {
        if (!boundaries.has(i) || trailingPunctuation.test(chars[i])) continue;
        if (pause.test(chars[i - 1])) { fallback = i; break; }
        fallback ??= i;
      }
      // Even a hard cut through a long word must leave speech with the final punctuation.
      end = fallback ?? (trailingPunctuation.test(chars[end]) ? end - 1 : end);
    }
    yield chars.slice(start, end).join('');
    start = end;
  }
}

export function speechMidpoint(text: string) {
  const mid = text.length / 2;
  const cuts = [...words.segment(text)].map(s => s.index)
    .filter(i => i > 0 && !trailingPunctuation.test(text[i]) &&
      /[\p{L}\p{N}]/u.test(text.slice(0, i)) && /[\p{L}\p{N}]/u.test(text.slice(i)));
  const pauses = cuts.filter(i => pause.test(text[i - 1]));
  return (pauses.length ? pauses : cuts).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
}

export function spokenChunks(raw: string): string[] {
  const chunks: string[] = [];
  for (const { segment } of sentences.segment(speechText(raw))) {
    for (const chunk of splitPhrases(segment.trim())) {
      if (/[\p{L}\p{N}]/u.test(chunk)) chunks.push(chunk.trim());
    }
  }
  return chunks;
}

const trailingPunctuation = /[、，,。！？!?.」』）)；;%％℃]/;
const pause = /[、，,；;。！？!?]/;
const words = new Intl.Segmenter('ja', { granularity: 'word' });

// Strip Discord and Markdown formatting while keeping Irodori tags intact.
export function speechContent(raw: string) {
  return raw.toWellFormed()
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    // A delivery tag can precede an ordinary parenthesis, e.g. "[shy](本当に)".
    .replace(/!?\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g,
      (match, label, target) => /^(?:https?:\/\/|www\.)/i.test(target) ? label : match)
    .replace(/<(?:https?:\/\/|[@#:]|a:|t:|\/[^>\n]+:)[^>\n]+>|@(?:everyone|here)\b/gi, '')
    .replace(/(?:https?:\/\/|www\.)[^\s<>、。！？」』）】]+/gi, '')
    .replace(/[ \t]+(?=[、。！？])/g, '')
    .replace(/^\s*(?:>+|[-+*]|#{1,6})\s+/gm, '')
    .replace(/(\*\*|__|~~)([^\n]+?)\1/g, '$2');
}

// ICU splits names like Irodori-TTS and quantities like -1.5℃ and 1/2.
// Count code points for the phrase budget, retaining UTF-16 indices for slicing.
function* wordBreaks(text: string) {
  const inside = new Set<number>();
  const names = /\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+/g;
  const quantities = /(?:マイナス|[-−－])?\p{Nd}+(?:[.．/／~〜～−－-]\p{Nd}+)*(?:[ \t]*(?:[度℃%％]|°[ \t]*[CcＣ]|パーセント))?/gu;
  for (const match of [...text.matchAll(names), ...text.matchAll(quantities)]) {
    for (let i = 1; i < match[0].length; i++) inside.add(match.index + i);
  }
  let offset = 0;
  for (const { index, segment } of words.segment(text)) {
    if (index && !inside.has(index) && !trailingPunctuation.test(text[index])) yield { index, offset };
    offset += Array.from(segment).length;
  }
}

// Prefer a pause within a long sentence, then a word boundary. Only split
// inside a word if that single word exceeds the synthesis budget.
export function phraseBoundary(text: string, chars: string[]) {
  const boundaries = new Set(Array.from(wordBreaks(text), cut => cut.offset));
  return (start: number, limit: number) => {
    let fallback: number | undefined;
    for (let i = limit; i > start; --i) {
      if (!boundaries.has(i)) continue;
      if (pause.test(chars[i - 1])) return i;
      fallback ??= i;
    }
    // Leave a spoken character with the final punctuation after a hard cut.
    return fallback ?? (limit > start + 1 && trailingPunctuation.test(chars[limit]) ? limit - 1 : limit);
  };
}

export function speechMidpoint(text: string) {
  const mid = text.length / 2;
  const cuts = [...wordBreaks(text)].map(s => s.index)
    .filter(i => /[\p{L}\p{N}]/u.test(text.slice(0, i)) && /[\p{L}\p{N}]/u.test(text.slice(i)));
  const pauses = cuts.filter(i => pause.test(text[i - 1]));
  return (pauses.length ? pauses : cuts).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
}

import type { ApiVoice } from '../../core/config.js';

const MAX_LENGTH = 60;
const sentences = new Intl.Segmenter('ja', { granularity: 'sentence' });
const words = new Intl.Segmenter('ja', { granularity: 'word' });

function speechText(raw: string) {
  return raw.toWellFormed()
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '')
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/<(?:https?:\/\/|[@#:]|a:|t:|\/)[^>\n]+>|@(?:everyone|here)\b/gi, '')
    .replace(/(?:https?:\/\/|www\.)[^\s<>、。！？」』）】]+/gi, '')
    .replace(/^\s*(?:>+|[-+*])\s+/gm, '')
    .replace(/(\p{Nd}) *(?:℃|° *[CcＣ])/gu, '$1度')
    .replace(/(\p{Nd}) *[%％]/gu, '$1パーセント')
    .replace(/(\p{Nd}度?) *(?:[~〜～]|-(?= *[\p{Nd}.．]+度)) *(?=[-−－]?\p{Nd})/gu, '$1から')
    .replace(/[-−－](\p{Nd}+(?:[.．]\p{Nd}+)?)(?=度|から[\p{Nd}.．]+度)/gu, 'マイナス$1')
    .replace(/[\0*_~`#|]/g, '')
    .replace(/[ \t]+/g, ' ').replace(/ +(?=[。、！？])/g, '').trim();
}

// Prefer a pause within a long sentence, then a word boundary. Only split
// inside a word if that single word exceeds the synthesis budget.
function splitSentence(text: string, chunks: string[]) {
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
        if (!boundaries.has(i) || /[、，,。！？!?.」』）)；;]/.test(chars[i])) continue;
        if (/[、，,；;]/.test(chars[i - 1])) { fallback = i; break; }
        fallback ??= i;
      }
      end = fallback ?? end;
    }
    const chunk = chars.slice(start, end).join('').trim();
    if (/[\p{L}\p{N}]/u.test(chunk)) chunks.push(chunk);
    start = end;
  }
}

export function spokenChunks(raw: string, voice?: ApiVoice): string[] {
  const chunks: string[] = [];
  for (const { segment } of sentences.segment(speechText(raw))) {
    splitSentence(segment.trim(), chunks);
  }
  // voice3 can switch register on isolated short greetings such as こんにちは！
  // Keep a natural pause and give it the next sentence when both are short.
  if (voice === 'voice3' && chunks[0] && /^[\p{Script=Hiragana}\p{Script=Katakana}ー]{1,8}[。！!]+$/u.test(chunks[0])) {
    chunks[0] = chunks[0].replace(/[。！!]+$/u, '。');
    if (chunks[1]) {
      const opening = chunks[0] + ' ' + chunks[1];
      if (Array.from(opening).length <= 30) chunks.splice(0, 2, opening);
    }
  }
  return chunks;
}

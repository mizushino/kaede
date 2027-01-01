export const maxTriggers = 4;
export const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

// Repetition ignores formatting differences, but boundaries between words
// and arguments matter: "sum 1 23" and "sum 12 3" are different requests.
export function questionKey(question: string) {
  return normalize(question).replace(/\s+/g, ' ').trim();
}

export function canonicalTriggers(triggers: string[]) {
  return [...new Set(triggers.map(normalize))].sort();
}

const english = /^[a-z]+$/;

// Keep the first position for vocabulary selection. English words must stand
// alone, while Japanese and other literal phrases may match within a sentence.
function positions(text: string) {
  let words: Map<string, number> | undefined;
  return (trigger: string) => {
    const key = normalize(trigger);
    if (!english.test(key)) return text.indexOf(key);
    if (!words) {
      words = new Map();
      for (const token of text.matchAll(/\b[a-z]+\b/g)) {
        if (!words.has(token[0])) words.set(token[0], token.index);
      }
    }
    return words.get(key) ?? -1;
  };
}

export function triggerPositions(question: string) {
  return positions(normalize(question));
}

// Some old procedures passed replay only because "sum" matched "summary".
// A missing or intentionally stripped example cannot establish that mismatch.
export function onlyPartialWordMatch(example: string, triggers: string[]) {
  if (!example) return false;
  const words = triggers.map(normalize).filter(word => english.test(word));
  if (!words.length) return false;
  const text = normalize(example);
  const locate = positions(text);
  return words.some(word => text.includes(word)) && !triggers.some(trigger => locate(trigger) >= 0);
}

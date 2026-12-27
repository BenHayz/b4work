/** Also marks above and below letters, which some texts have as signs of their own. */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** Without capitals and accents, which don't matter in a search. Every sign keeps its place. */
export function foldText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC");
}

/** The words that someone typed into a search. */
export function searchWords(typed: string): string[] {
  return [...new Set(foldText(typed).match(WORD) ?? [])];
}

export interface FoundWord {
  /** What someone typed, which this word begins with. */
  word: string;
  from: number;
  to: number;
}

/** Where words begin with one of these. The database finds the same ones. */
export function findWords(text: string, words: readonly string[]): FoundWord[] {
  const folded = foldText(text);
  if (!words.some((word) => folded.includes(word))) return [];
  // "invoice" says more about a word than "in" does
  const longestFirst = [...words].sort((a, b) => b.length - a.length);
  return [...text.matchAll(WORD)].flatMap((match) => {
    const found = foldText(match[0]);
    const word = longestFirst.find((each) => found.startsWith(each));
    if (!word) return [];
    return [{ word, from: match.index, to: match.index + match[0].length }];
  });
}

/** Whether each of these begins a word in the text. */
export function hasWords(text: string, words: readonly string[]): boolean {
  const inText = foldText(text).match(WORD) ?? [];
  return words.every((word) => inText.some((each) => each.startsWith(word)));
}

/** How well a title fits a search: 0 is the same, 1 starts the same, 2 has the words, 3 doesn't. */
export function fitOf(title: string, typed: string): 0 | 1 | 2 | 3 {
  const simplify = (text: string) => foldText(text.trim().replace(/\s+/g, " "));
  const [name, wanted] = [simplify(title), simplify(typed)];
  if (name === wanted) return 0;
  if (name.startsWith(wanted)) return 1;
  return hasWords(name, searchWords(wanted)) ? 2 : 3;
}

/** The text in parts, to mark the words that were found. */
export function splitAtWords(
  text: string,
  words: readonly string[],
): Array<{ text: string; isFound: boolean }> {
  const parts: Array<{ text: string; isFound: boolean }> = [];
  let end = 0;
  for (const { from, to } of findWords(text, words)) {
    if (from > end) parts.push({ text: text.slice(end, from), isFound: false });
    parts.push({ text: text.slice(from, to), isFound: true });
    end = to;
  }
  if (end < text.length) parts.push({ text: text.slice(end), isFound: false });
  return parts;
}

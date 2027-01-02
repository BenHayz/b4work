import {
  extractItemMentions,
  ITEM_MENTION_ID_RE,
  itemMentionMatchesId,
} from "@b4work/contracts/itemMentions";
import { findWords } from "@b4work/contracts/searchWords";
import {
  inPlainWords,
  normalizeWikiTarget,
  stripNonWikiLinkRegions,
  WIKI_LINK_RE,
} from "@b4work/contracts/wikiLinks";

export type ItemTitleResolver = (idPrefix: string) => string | null | undefined;

const MOST_LETTERS = 130;
const MOST_LETTERS_BEFORE = 50;
/** Search results have one line for it, and that ends early on a phone. */
const MOST_LETTERS_BEFORE_WORDS = 30;
/** What a line starts with that makes it a heading, a quote, code, or a line of a list. */
const LINE_START =
  /^\s*(?:>\s*)*(?:\[!\w+\]\s*)?(?:#{1,6}\s+|(?:`{3,}|~{3,})|(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)?/;
/** Marks the place that was found, while everything around it changes. */
const HERE = "\u0001";

/** The words around the first link to a page, without Markdown. */
export function excerptAroundLink(
  text: string,
  title: string,
  resolveItemTitle?: ItemTitleResolver,
): string {
  const wanted = normalizeWikiTarget(title);
  // Links in code or Markdown URL destinations don't count
  const withoutCode = stripNonWikiLinkRegions(text).split("\n");
  const lines = splitLines(text);
  for (const [index, line] of withoutCode.entries()) {
    const link = [...line.matchAll(WIKI_LINK_RE)].find(
      ([, target = ""]) => normalizeWikiTarget(target.replace(/\\$/, "")) === wanted,
    );
    const excerpt =
      link && excerptAt(lines[index] ?? line, link.index, MOST_LETTERS_BEFORE, resolveItemTitle);
    if (excerpt) return excerpt;
  }
  return "";
}

/** The words around the first mention of an item, without Markdown. */
export function excerptAroundItemMention(
  text: string,
  itemId: string,
  resolveItemTitle?: ItemTitleResolver,
): string {
  const mention = extractItemMentions(text).find((m) =>
    itemMentionMatchesId(m.normalizedId, itemId),
  );
  if (!mention) return "";
  const lineStart = text.lastIndexOf("\n", mention.start - 1) + 1;
  const rawEnd = text.indexOf("\n", mention.start);
  const lineEnd = rawEnd === -1 ? text.length : rawEnd;
  const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
  return excerptAt(line, mention.start - lineStart, MOST_LETTERS_BEFORE, resolveItemTitle) ?? "";
}

/** The words around those of a search, without Markdown, from the line that has the most of them. */
export function excerptAroundWords(
  text: string,
  words: readonly string[],
  resolveItemTitle?: ItemTitleResolver,
): string {
  let best = { count: 0, excerpt: "" };
  for (const line of splitLines(text)) {
    const found = findWords(line, words);
    const count = new Set(found.map(({ word }) => word)).size;
    if (count <= best.count) continue;
    for (const { from } of found) {
      const excerpt = excerptAt(line, from, MOST_LETTERS_BEFORE_WORDS, resolveItemTitle);
      if (!excerpt) continue;
      best = { count, excerpt };
      break;
    }
    if (best.count === words.length) break;
  }
  return best.excerpt;
}

function splitLines(text: string): string[] {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
}

function replaceMentionsForExcerpt(marked: string, resolveItemTitle?: ItemTitleResolver): string {
  let out = marked.replace(/`([^`]*)`/g, (all, raw: string) => {
    const hadHere = raw.includes(HERE);
    const clean = hadHere ? raw.replaceAll(HERE, "") : raw;
    if (!clean.toLowerCase().startsWith("task:")) return all;
    const rawId = clean.slice(5);
    if (!ITEM_MENTION_ID_RE.test(rawId)) return all;
    const liveTitle = resolveItemTitle?.(rawId.toLowerCase());
    const shown = liveTitle || "…";
    return hadHere ? `${HERE}${shown}` : shown;
  });
  if (resolveItemTitle && out.toLowerCase().includes("b4work://item/")) {
    out = out.replace(
      /\[([^\]\n]+)\]\(<?b4work:\/\/item\/([0-9a-f][0-9a-f-]{5,35})>?\)/gi,
      (all, label: string, id: string) => {
        if (label.includes(HERE)) return all;
        const liveTitle = resolveItemTitle(id.toLowerCase());
        return liveTitle ? liveTitle : all;
      },
    );
  }
  return out;
}

/** Null if this place is in what nobody sees, such as the address of a link. */
function excerptAt(
  line: string,
  place: number,
  mostBefore: number,
  resolveItemTitle?: ItemTitleResolver,
): string | null {
  // Only what is near counts, because a line can be as long as an email
  const start = place > 300 ? line.lastIndexOf(" ", place - 300) + 1 : 0;
  const near = line.slice(start, place + 600);
  const marked = near.slice(0, place - start) + HERE + near.slice(place - start);
  const withTitles = replaceMentionsForExcerpt(marked, resolveItemTitle);
  const plain = inPlainWords(withTitles.replace(LINE_START, ""))
    .replace(/^\|\s*|\s*\|$/g, "") // A row of a table
    .replace(/\s*\|\s*/g, ", ");
  const at = plain.indexOf(HERE);
  if (at < 0) return null;

  const words = plain.replace(HERE, "");
  const space = at > mostBefore ? words.indexOf(" ", at - mostBefore) : 0;
  const from = space < 0 || space > at ? at : space;
  let to = words.length;
  if (to - from > MOST_LETTERS) {
    to = words.lastIndexOf(" ", from + MOST_LETTERS);
    if (to <= at) to = from + MOST_LETTERS;
  }
  const goesOn = to < words.length || place + 600 < line.length;
  return `${start + from > 0 ? "…" : ""}${words.slice(from, to).trim()}${goesOn ? "…" : ""}`;
}

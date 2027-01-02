import { WIKI_LINK_RE } from "./wikiLinks.ts";

const WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("en", { granularity: "word" })
    : null;

const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

const WORD_ENTITIES: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    "#39": "'",
    nbsp: " ",
  },
);

/** For words that can also stand inside a sentence, such as "today". */
export function capitalize(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "1 page", "3 pages", or "2 statuses" with an irregular plural. */
export function countOf(count: number, noun: string, plural = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : plural}`;
}

/** "3 items, 2 pages, and 1 habit", without what there is none of. */
export function describeCounts(
  counts: ReadonlyArray<readonly [count: number | undefined, noun: string]>,
): string {
  const parts = counts.flatMap(([count, noun]) => (count ? [countOf(count, noun)] : []));
  return new Intl.ListFormat("en").format(parts);
}

/** "552 KB", "1.4 MB", or "1.8 GB", matching Settings → Backups. */
export function formatByteSize(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe === 0) return "0 KB";
  const gigabytes = safe / (1024 * 1024 * 1024);
  if (gigabytes >= 1) return `${gigabytes.toFixed(1)} GB`;
  const megabytes = safe / (1024 * 1024);
  return megabytes < 1 ? `${Math.ceil(safe / 1024)} KB` : `${megabytes.toFixed(1)} MB`;
}

/** Counts visible words in plain text using Unicode UAX #29 word boundaries. */
export function countWords(text: string): number {
  if (!text) return 0;
  if (WORD_SEGMENTER) {
    let count = 0;
    for (const part of WORD_SEGMENTER.segment(text)) {
      if (part.isWordLike) count += 1;
    }
    return count;
  }
  return text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

/**
 * Strips Markdown images `![alt](url)` and unwraps links `[label](url)` -> `label`
 * in strictly linear O(n) time without regex backtracking.
 */
function unwrapInlineLinksAndStripImages(line: string): string {
  if (!line.includes("[")) return line;
  let out = "";
  let i = 0;
  const len = line.length;

  while (i < len) {
    const isImage = line[i] === "!" && line[i + 1] === "[";
    if (isImage || line[i] === "[") {
      const bracketStart = isImage ? i + 1 : i;
      // Find matching ']' on this line
      let closeBracket = -1;
      for (let j = bracketStart + 1; j < len; j += 1) {
        if (line[j] === "\\") {
          j += 1;
          continue;
        }
        if (line[j] === "]") {
          closeBracket = j;
          break;
        }
      }
      if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
        // Scan balanced parentheses for URL destination
        let depth = 1;
        let closeParen = -1;
        for (let k = closeBracket + 2; k < len; k += 1) {
          const ch = line[k];
          if (ch === "\\") {
            k += 1;
            continue;
          }
          if (ch === "(") depth += 1;
          else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
              closeParen = k;
              break;
            }
          }
        }
        if (closeParen !== -1) {
          if (!isImage) {
            out += line.slice(bracketStart + 1, closeBracket);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }
    out += line[i] ?? "";
    i += 1;
  }

  return out;
}

/** Turns Markdown into visible prose text (without formatting syntax, URLs, or images) for counting. */
function markdownToCountableText(markdown: string): string {
  if (!markdown) return "";
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceBqDepth = 0;
  let inComment = false;

  for (const rawLine of lines) {
    let pos = 0;
    let bqDepth = 0;
    while (pos < rawLine.length) {
      let sp = 0;
      while (sp < 3 && pos + sp < rawLine.length && rawLine.charCodeAt(pos + sp) === 32) sp += 1;
      if (pos + sp < rawLine.length && rawLine.charCodeAt(pos + sp) === 62) {
        bqDepth += 1;
        pos += sp + 1;
        if (pos < rawLine.length && rawLine.charCodeAt(pos) === 32) pos += 1;
      } else {
        break;
      }
    }
    let line = pos > 0 ? rawLine.slice(pos) : rawLine;

    if (fenceChar !== null) {
      if (bqDepth < fenceBqDepth) {
        fenceChar = null;
        fenceLen = 0;
        fenceBqDepth = 0;
      } else {
        const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch?.[1] && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
          fenceBqDepth = 0;
        } else {
          out.push(fenceBqDepth === 0 ? rawLine : line);
        }
        continue;
      }
    }

    if (!inComment) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch?.[1]) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? "";
        const ch = marker[0] as "`" | "~";
        if (ch === "~" || !info.includes("`")) {
          fenceChar = ch;
          fenceLen = marker.length;
          fenceBqDepth = bqDepth;
          continue;
        }
      }
    }

    // Strip HTML comments (<!-- ... -->) only outside fenced code blocks and inline code spans
    if (inComment || line.includes("<!--")) {
      let buf = "";
      let i = 0;
      while (i < line.length) {
        if (inComment) {
          const endIdx = line.indexOf("-->", i);
          if (endIdx === -1) {
            i = line.length;
          } else {
            i = endIdx + 3;
            inComment = false;
          }
          continue;
        }

        if (line[i] === "`") {
          let tickLen = 0;
          while (i + tickLen < line.length && line[i + tickLen] === "`") {
            tickLen += 1;
          }
          const closeSeq = "`".repeat(tickLen);
          let searchFrom = i + tickLen;
          let closeIdx = -1;
          while (searchFrom < line.length) {
            const idx = line.indexOf(closeSeq, searchFrom);
            if (idx === -1) break;
            const beforeOk = idx === 0 || line[idx - 1] !== "`";
            const afterOk = idx + tickLen >= line.length || line[idx + tickLen] !== "`";
            if (beforeOk && afterOk) {
              closeIdx = idx;
              break;
            }
            searchFrom = idx + 1;
          }
          if (closeIdx !== -1) {
            buf += line.slice(i, closeIdx + tickLen);
            i = closeIdx + tickLen;
            continue;
          }
          buf += closeSeq;
          i += tickLen;
          continue;
        }

        if (line.startsWith("<!--", i)) {
          inComment = true;
          i += 4;
          continue;
        }

        buf += line[i] ?? "";
        i += 1;
      }
      line = buf;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;
    // Reference link definitions, horizontal rules, and GFM table separator rows add no prose words
    if (/^[ ]{0,3}\[[^\]\n]+\]:[ \t]+\S/.test(line)) continue;
    if (/^(?:-[ \t]*){3,}$|^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$/.test(trimmed)) continue;
    if (/^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?$/.test(trimmed)) continue;

    // Strip GitHub-style callout header marker (e.g. [!TIP] Optional title -> Optional title)
    line = line.replace(/^[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*/i, "");
    // Strip ATX heading markers
    line = line.replace(/^[ ]{0,3}#{1,6}[ \t]+/, "").replace(/[ \t]+#+[ \t]*$/, "");
    // Strip list markers and task checkboxes
    line = line.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "");
    // Unwrap wiki-links [[Target|Alias]] -> Alias, [[Target#Section]] -> Target
    line = line.replace(WIKI_LINK_RE, (_all, target: string, alias?: string) =>
      (alias ?? target).replace(/\\$/, "").trim(),
    );
    // Remove images and unwrap Markdown links / item mentions
    line = unwrapInlineLinksAndStripImages(line);
    // Replace table column separators with spaces
    line = line.replace(/\|/g, " ");
    // Strip raw HTML tags while keeping autolinks
    line = line.replace(/<((?:https?|ftp):\/\/[^\s<>]+|[^\s<>@]+@[^\s<>]+)>/g, "$1");
    line = line.replace(/<\/?[a-z][^<>]*>/gi, " ");
    // Strip inline formatting markers and unescape escaped punctuation
    line = line
      .replace(/`+/g, "")
      .replace(/\*\*|__|~~/g, "")
      .replace(/(?<=\S)\*+|\*+(?=\S)/g, "")
      .replace(/(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])/gu, "")
      .replace(/\\([!-/:-@[-`{}~])/g, "$1")
      .replace(/&([a-z]+|#39);/g, (all, name: string) =>
        Object.hasOwn(WORD_ENTITIES, name) ? (WORD_ENTITIES[name] ?? all) : all,
      );

    if (line.trim()) out.push(line);
  }

  return out.join("\n");
}

export interface TextLengthCount {
  words: number;
  characters: number;
}

/** Counts visible words and characters in Markdown without counting formatting markers or URLs. */
export function countMarkdownWords(markdown: string): TextLengthCount {
  const plain = markdownToCountableText(markdown);
  const normalized = plain.replace(/\s+/g, " ").trim();
  return {
    words: countWords(plain),
    characters: normalized.length,
  };
}

/** Formats a word count with thousands separators, e.g. "1 word", "1,624 words". */
export function formatWordCount(count: number): string {
  const safe = Math.max(0, Math.floor(count));
  return `${NUMBER_FORMAT.format(safe)} ${safe === 1 ? "word" : "words"}`;
}

/** Formats a selection word count next to the total, e.g. "42 of 1,624 words". */
export function formatSelectedWordCount(selected: number, total: number): string {
  return `${NUMBER_FORMAT.format(Math.max(0, Math.floor(selected)))} of ${formatWordCount(total)}`;
}

/** Formats a plain number with thousands separators, e.g. "9,812". */
export function formatCount(count: number): string {
  return NUMBER_FORMAT.format(Math.max(0, Math.floor(count)));
}

export interface ExtractedWikiLink {
  raw: string;
  target: string;
  normalizedTarget: string;
  alias: string | null;
}

export interface MarkdownHeading {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  slug: string;
  line: number;
  index: number;
  /** 0-based occurrence index among headings sharing the same (level, normalized text) */
  occurrence?: number;
}

export interface ActiveWikiTrigger {
  query: string;
  startOffset: number;
}

export const WIKI_LINK_RE =
  /\[\[([^[\]|#\n]{1,200})(?:#[^[\]|\n]*)?(?:\\?\|([^[\]\n]{1,200}))?\]\]/g;
const WIKI_LINK_START_RE = new RegExp(`^${WIKI_LINK_RE.source}`);

/**
 * The link to a page that `text` starts with: `[[Page]]`, `[[Page#Part]]` or `[[Page|other words]]`.
 * `target` is all of it up to the other words.
 */
export function wikiLinkAt(
  text: string,
): { raw: string; target: string; alias: string | null } | null {
  const match = WIKI_LINK_START_RE.exec(text);
  if (!match?.[1]?.replace(/\\$/, "").trim()) return null;
  const raw = match[0];
  const alias = match[2]?.trim() || null;
  const target = raw.slice(2, match[2] === undefined ? -2 : -(match[2].length + 3));
  return { raw, target: target.replace(/\\$/, "").trim(), alias };
}

export function normalizeWikiTarget(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").normalize("NFC").toLowerCase();
}

/** Splits `[[Page#Heading]]` into its page title and optional heading fragment. */
export function parseWikiTarget(rawTarget: string): { title: string; heading: string | null } {
  const hashIdx = rawTarget.indexOf("#");
  if (hashIdx === -1) {
    return { title: rawTarget.trim(), heading: null };
  }
  const title = rawTarget.slice(0, hashIdx).trim();
  const heading = rawTarget.slice(hashIdx + 1).trim();
  return { title, heading: heading.length > 0 ? heading : null };
}

/** GitHub-compatible heading anchor slug (preserving Unicode letters/digits and underscores). */
export function githubHeadingSlug(rawText: string): string {
  return rawText
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/ /g, "-");
}

function safeDecodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Finds the heading in `markdown` referenced by a `#Heading` or `#slug` anchor (matching exact
 * heading text first, then ASCII and GitHub-style Unicode slugs, including duplicate suffixes).
 */
export function findMarkdownHeading(markdown: string, rawHeading: string): MarkdownHeading | null {
  const cleaned = safeDecodeFragment(rawHeading).replace(/^#+/, "").trim();
  if (!cleaned) return null;
  const headings = extractMarkdownHeadings(markdown);
  if (headings.length === 0) return null;

  const wantedText = normalizeWikiTarget(cleaned);
  const byText = headings.find((h) => normalizeWikiTarget(h.text) === wantedText);
  if (byText) return byText;

  const wantedAsciiSlug = cleaned.toLowerCase();
  const byAsciiSlug = headings.find((h) => h.slug === wantedAsciiSlug);
  if (byAsciiSlug) return byAsciiSlug;

  const wantedGhSlug = githubHeadingSlug(cleaned);
  if (!wantedGhSlug) return null;
  const ghCounts = new Map<string, number>();
  for (const h of headings) {
    const base = githubHeadingSlug(h.text);
    if (!base) continue;
    const seen = ghCounts.get(base) ?? 0;
    ghCounts.set(base, seen + 1);
    const ghSlug = seen === 0 ? base : `${base}-${seen}`;
    const oneBasedSlug = seen === 0 ? base : `${base}-${seen + 1}`;
    if (ghSlug === wantedGhSlug || oneBasedSlug === wantedGhSlug) {
      return h;
    }
  }
  return null;
}

/**
 * Extracts a heading and everything under it until the next heading of the same or higher level
 * (or the end of the document). Returns 1-based inclusive line bounds.
 */
export function extractMarkdownSection(
  markdown: string,
  rawHeading: string,
): { heading: MarkdownHeading; startLine: number; endLine: number; text: string } | null {
  const headings = extractMarkdownHeadings(markdown);
  const matched = findMarkdownHeading(markdown, rawHeading);
  if (!matched) return null;
  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
  const startLine = matched.line;
  let endLine = rawLines.length;
  for (let i = matched.index + 1; i < headings.length; i += 1) {
    const next = headings[i];
    if (next && next.level <= matched.level) {
      endLine = Math.max(startLine, next.line - 1);
      break;
    }
  }
  while (endLine > startLine && (rawLines[endLine - 1] ?? "").trim() === "") {
    endLine -= 1;
  }
  return {
    heading: matched,
    startLine,
    endLine,
    text: rawLines.slice(startLine - 1, endLine).join("\n"),
  };
}

/** Strictly O(n) scan of CommonMark blockquote prefixes (`[ ]{0,3}>[ ]?` repeated). */
function scanBlockquotePrefixes(line: string): { count: number; end: number } {
  let idx = 0;
  let count = 0;
  const len = line.length;
  while (idx < len) {
    let sp = 0;
    while (sp < 3 && idx + sp < len && line.charCodeAt(idx + sp) === 32) sp += 1;
    if (idx + sp < len && line.charCodeAt(idx + sp) === 62) {
      // '>'
      count += 1;
      idx += sp + 1;
      if (idx < len && line.charCodeAt(idx) === 32) idx += 1;
    } else {
      break;
    }
  }
  return { count, end: idx };
}

const LIST_ITEM_START_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/;
const ATX_HEADING_START_RE = /^[ ]{0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_LINE_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const MARKDOWN_REF_LINK_DEF_RE =
  /^[ ]{0,3}\[[^[\]\n]{1,200}\]:[ \t]*(?:<[^<>\n]*>|(?:[a-z][a-z0-9+.-]*:|\/|\.\.?\/|#)[^\s<>]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/i;
const AUTOLINK_START_RE = /^<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/i;

function measureIndentWidth(ws: string): number {
  let w = 0;
  for (let i = 0; i < ws.length; i += 1) {
    w += ws.charCodeAt(i) === 9 ? 4 - (w % 4) : 1;
  }
  return w;
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function isEscapableNonPipePunctuation(code: number): boolean {
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x7e
  );
}

function isAsciiControl(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function findClosingBacktickRun(text: string, openIdx: number, tickLen: number): number {
  const closeSeq = "`".repeat(tickLen);
  let searchFrom = openIdx + tickLen;
  while (searchFrom < text.length) {
    const idx = text.indexOf(closeSeq, searchFrom);
    if (idx === -1) return -1;
    const beforeOk = idx === 0 || text[idx - 1] !== "`";
    const afterOk = idx + tickLen >= text.length || text[idx + tickLen] !== "`";
    if (beforeOk && afterOk) return idx;
    searchFrom = idx + 1;
  }
  return -1;
}

function restoreProtectedTokens(text: string, tokens: readonly string[]): string {
  if (tokens.length === 0 || !text.includes("\u0000")) return text;
  let result = "";
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("\u0000", cursor);
    if (start === -1) {
      result += text.slice(cursor);
      break;
    }
    const end = text.indexOf("\u0000", start + 1);
    if (end === -1) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, start);
    const idx = Number(text.slice(start + 1, end));
    result += Number.isInteger(idx) ? (tokens[idx] ?? "") : "";
    cursor = end + 1;
  }
  return result;
}

function maskSpanPreservingNewlines(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    out += ch === "\n" || ch === "\r" ? ch : " ";
  }
  return out;
}

/**
 * Given `block[openParenIdx] === "("`, returns the index of the matching closing `)` of a
 * CommonMark inline link/image destination `(dest "optional title")`, or `-1` if invalid.
 */
function scanMarkdownLinkDestination(
  block: string,
  openParenIdx: number,
  lastParenIdx: number,
): number {
  if (openParenIdx >= lastParenIdx) return -1;
  const maxEnd = Math.min(block.length, lastParenIdx + 1, openParenIdx + 2048);
  let p = openParenIdx + 1;

  const skipOptionalWs = () => {
    while (p < maxEnd && (block[p] === " " || block[p] === "\t")) p += 1;
    if (p < maxEnd && (block[p] === "\n" || block[p] === "\r")) {
      if (block[p] === "\r" && block[p + 1] === "\n") p += 2;
      else p += 1;
      while (p < maxEnd && (block[p] === " " || block[p] === "\t")) p += 1;
    }
  };

  skipOptionalWs();
  if (p >= maxEnd) return -1;
  if (block[p] === ")") return p;

  let hadDestination = false;
  if (block[p] === "<") {
    p += 1;
    while (p < maxEnd) {
      const ch = block[p] ?? "";
      if (ch === "\\" && p + 1 < maxEnd && isAsciiPunctuation(block.charCodeAt(p + 1))) {
        p += 2;
        continue;
      }
      if (ch === ">") {
        p += 1;
        hadDestination = true;
        break;
      }
      if (ch === "<" || ch === "\n" || ch === "\r") return -1;
      p += 1;
    }
    if (!hadDestination) return -1;
  } else {
    let parenDepth = 0;
    const destStart = p;
    while (p < maxEnd) {
      const code = block.charCodeAt(p);
      const ch = block[p] ?? "";
      if (ch === "\\" && p + 1 < maxEnd && isAsciiPunctuation(block.charCodeAt(p + 1))) {
        p += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || isAsciiControl(code)) break;
      if (ch === "(") {
        parenDepth += 1;
        if (parenDepth > 32) return -1;
      } else if (ch === ")") {
        if (parenDepth === 0) return p;
        parenDepth -= 1;
      }
      p += 1;
    }
    if (parenDepth !== 0 || p === destStart) return -1;
    hadDestination = true;
  }

  const wsStart = p;
  skipOptionalWs();
  if (p >= maxEnd) return -1;
  if (block[p] === ")") return p;

  if (p === wsStart) return -1;
  const openQuote = block[p];
  if (openQuote === '"' || openQuote === "'" || openQuote === "(") {
    const closeQuote = openQuote === "(" ? ")" : openQuote;
    p += 1;
    while (p < maxEnd) {
      const ch = block[p] ?? "";
      if (ch === "\\" && p + 1 < maxEnd && isAsciiPunctuation(block.charCodeAt(p + 1))) {
        p += 2;
        continue;
      }
      if (openQuote === "(" && ch === "(") return -1;
      if (ch === closeQuote) {
        p += 1;
        skipOptionalWs();
        return p < maxEnd && block[p] === ")" ? p : -1;
      }
      p += 1;
    }
  }

  return -1;
}

/**
 * Classifies Markdown lines into CommonMark block-code regions (top-level fences,
 * blockquote-nested fences, list-indented fences, and 4-space indented code blocks) and
 * inline-paragraph block boundaries so multi-line inline code spans never cross blank lines,
 * headings, list items, or code blocks.
 */
function classifyMarkdownCodeLines(cleanLines: readonly string[]): {
  isCode: boolean[];
  startsNewBlock: boolean[];
  isRefLinkDef: boolean[];
  endedInFence: boolean;
} {
  const len = cleanLines.length;
  const isCode = new Array<boolean>(len).fill(false);
  const startsNewBlock = new Array<boolean>(len).fill(false);
  const isRefLinkDef = new Array<boolean>(len).fill(false);

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeFenceBqCount = 0;
  let activeFenceListIndent = 0;
  const listContentIndents: number[] = [];
  let prevBqCount = 0;
  let prevWasBlank = true;
  let inIndentedCode = false;
  let prevWasSingleLineBlock = false;

  for (let idx = 0; idx < len; idx += 1) {
    const cleanLine = cleanLines[idx] ?? "";
    const { count: bqCount, end: bqEnd } = scanBlockquotePrefixes(cleanLine);
    const rest = bqEnd === 0 ? cleanLine : cleanLine.slice(bqEnd);

    if (prevWasSingleLineBlock) {
      startsNewBlock[idx] = true;
      prevWasSingleLineBlock = false;
    }

    if (activeFenceChar !== null) {
      if (bqCount < activeFenceBqCount) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeFenceBqCount = 0;
        activeFenceListIndent = 0;
        listContentIndents.length = 0;
        prevWasBlank = true;
        inIndentedCode = false;
        startsNewBlock[idx] = true;
        // Fall through to classify this line normally outside the closed blockquote fence
      } else {
        const leadWs = /^([ \t]*)/.exec(rest)?.[1] ?? "";
        const indentWidth = measureIndentWidth(leadWs);
        const afterIndent = rest.slice(leadWs.length);
        const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(afterIndent);
        const isValidClosingIndent =
          activeFenceListIndent === 0 ? indentWidth <= 3 : indentWidth <= activeFenceListIndent + 3;
        if (
          isValidClosingIndent &&
          closeMatch?.[1] &&
          closeMatch[1][0] === activeFenceChar &&
          closeMatch[1].length >= activeFenceLen
        ) {
          activeFenceChar = null;
          activeFenceLen = 0;
          activeFenceBqCount = 0;
          activeFenceListIndent = 0;
          isCode[idx] = true;
          prevBqCount = bqCount;
          continue;
        }
        if (
          activeFenceListIndent > 0 &&
          afterIndent.length > 0 &&
          indentWidth < activeFenceListIndent
        ) {
          activeFenceChar = null;
          activeFenceLen = 0;
          activeFenceBqCount = 0;
          activeFenceListIndent = 0;
          startsNewBlock[idx] = true;
          // Fall through to classify this dedented line outside the list-indented fence
        } else {
          isCode[idx] = true;
          prevBqCount = bqCount;
          continue;
        }
      }
    }

    if (bqCount !== prevBqCount) {
      listContentIndents.length = 0;
      prevWasBlank = true;
      inIndentedCode = false;
      startsNewBlock[idx] = true;
    }
    prevBqCount = bqCount;

    if (rest.trim().length === 0) {
      prevWasBlank = true;
      startsNewBlock[idx] = true;
      prevWasSingleLineBlock = true;
      continue;
    }

    const leadWs = /^([ \t]*)/.exec(rest)?.[1] ?? "";
    const indentWidth = measureIndentWidth(leadWs);
    while (
      listContentIndents.length > 0 &&
      indentWidth < (listContentIndents[listContentIndents.length - 1] ?? 0)
    ) {
      listContentIndents.pop();
    }

    const activeListIndent = listContentIndents[listContentIndents.length - 1] ?? 0;
    const relativeIndent = indentWidth - activeListIndent;

    if ((prevWasBlank || inIndentedCode) && relativeIndent >= 4) {
      inIndentedCode = true;
      prevWasBlank = false;
      startsNewBlock[idx] = true;
      isCode[idx] = true;
      continue;
    }
    inIndentedCode = false;

    const afterIndent = rest.slice(leadWs.length);
    if (relativeIndent >= 0 && relativeIndent <= 3) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(afterIndent);
      if (openMatch?.[1]) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? "";
        const ch = marker[0] as "`" | "~";
        if (ch === "~" || !info.includes("`")) {
          activeFenceChar = ch;
          activeFenceLen = marker.length;
          activeFenceBqCount = bqCount;
          activeFenceListIndent = activeListIndent;
          prevWasBlank = false;
          startsNewBlock[idx] = true;
          isCode[idx] = true;
          continue;
        }
      }
    }

    const listStart = relativeIndent < 4 ? LIST_ITEM_START_RE.exec(rest) : null;
    if (listStart) {
      const contentCol = measureIndentWidth(listStart[0]);
      listContentIndents.push(contentCol);
      startsNewBlock[idx] = true;
      const afterMarker = rest.slice(listStart[0].length);
      const afterMarkerWs = /^([ \t]*)/.exec(afterMarker)?.[1] ?? "";
      if (measureIndentWidth(afterMarkerWs) <= 3) {
        const markerOpen = /^(`{3,}|~{3,})(.*)$/.exec(afterMarker.slice(afterMarkerWs.length));
        if (markerOpen?.[1]) {
          const marker = markerOpen[1];
          const info = markerOpen[2] ?? "";
          const ch = marker[0] as "`" | "~";
          if (ch === "~" || !info.includes("`")) {
            activeFenceChar = ch;
            activeFenceLen = marker.length;
            activeFenceBqCount = bqCount;
            activeFenceListIndent = contentCol;
            prevWasBlank = false;
            isCode[idx] = true;
            continue;
          }
        }
      }
      prevWasBlank = false;
      continue;
    }

    if (activeListIndent === 0) {
      listContentIndents.length = 0;
    }

    if (
      relativeIndent <= 3 &&
      (ATX_HEADING_START_RE.test(afterIndent) || THEMATIC_BREAK_LINE_RE.test(afterIndent))
    ) {
      startsNewBlock[idx] = true;
      prevWasSingleLineBlock = true;
    } else if (relativeIndent <= 3 && MARKDOWN_REF_LINK_DEF_RE.test(rest)) {
      startsNewBlock[idx] = true;
      prevWasSingleLineBlock = true;
      isRefLinkDef[idx] = true;
    }

    prevWasBlank = false;
  }

  return {
    isCode,
    startsNewBlock,
    isRefLinkDef,
    endedInFence: activeFenceChar !== null,
  };
}

/**
 * Strips CommonMark fenced code blocks (including list-indented and blockquote-nested fences),
 * preserving exact 1-to-1 line count for callers such as trigger detection.
 */
function stripFencedCodeBlocks(markdown: string): {
  lines: string[];
  endedInFence: boolean;
} {
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const { isCode, endedInFence } = classifyMarkdownCodeLines(lines);
  return {
    lines: lines.map((line, idx) => (isCode[idx] ? "" : line)),
    endedInFence,
  };
}

function stripInlineInBlock(block: string, maskLinkDestinations: boolean): string {
  if (
    !block.includes("`") &&
    (!maskLinkDestinations || (!block.includes("](") && !block.includes("<")))
  ) {
    return block;
  }
  const len = block.length;
  const lastParenIdx = maskLinkDestinations ? block.lastIndexOf(")") : -1;
  const bracketStack: number[] = [];
  let out = "";
  let i = 0;

  while (i < len) {
    const ch = block[i] ?? "";
    if (ch === "\\" && i + 1 < len && isAsciiPunctuation(block.charCodeAt(i + 1))) {
      out += block.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < len && block[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBacktickRun(block, i, tickLen);
      if (closeIdx !== -1) {
        out += maskSpanPreservingNewlines(block.slice(i, closeIdx + tickLen));
        i = closeIdx + tickLen;
        continue;
      }
      out += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }

    if (maskLinkDestinations) {
      if (ch === "<") {
        const autolink = AUTOLINK_START_RE.exec(block.slice(i, Math.min(len, i + 2048)));
        if (autolink?.[0]) {
          out += maskSpanPreservingNewlines(autolink[0]);
          i += autolink[0].length;
          continue;
        }
      }

      if (ch === "[" && block[i + 1] === "[") {
        if (block[i + 2] === "[") {
          bracketStack.push(i);
          out += "[";
          i += 1;
          continue;
        }
        const scanEnd = Math.min(len, i + 422);
        let closePos = -1;
        for (let j = i + 2; j + 1 < scanEnd; j += 1) {
          const c = block[j];
          if (c === "[" || c === "\n" || c === "\r") break;
          if (c === "]" && block[j + 1] === "]") {
            closePos = j;
            break;
          }
        }
        if (closePos !== -1) {
          out += block.slice(i, closePos + 2);
          i = closePos + 2;
          if (block[i] === "(") {
            const closeParen = scanMarkdownLinkDestination(block, i, lastParenIdx);
            if (closeParen !== -1) {
              out += maskSpanPreservingNewlines(block.slice(i, closeParen + 1));
              i = closeParen + 1;
            }
          }
          continue;
        }
      }

      if (ch === "[") {
        bracketStack.push(i);
      } else if (ch === "]" && bracketStack.length > 0) {
        bracketStack.pop();
        if (block[i + 1] === "(") {
          const closeParen = scanMarkdownLinkDestination(block, i + 1, lastParenIdx);
          if (closeParen !== -1) {
            out += "]";
            out += maskSpanPreservingNewlines(block.slice(i + 1, closeParen + 1));
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function stripProtectedRegions(markdown: string, maskLinkDestinations: boolean): string {
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const { isCode, startsNewBlock, isRefLinkDef } = classifyMarkdownCodeLines(lines);
  const outLines: string[] = [];

  let i = 0;
  while (i < lines.length) {
    if (isCode[i] || (maskLinkDestinations && isRefLinkDef[i])) {
      outLines.push("");
      i += 1;
      continue;
    }
    let end = i + 1;
    while (
      end < lines.length &&
      !isCode[end] &&
      !startsNewBlock[end] &&
      !(maskLinkDestinations && isRefLinkDef[end])
    ) {
      end += 1;
    }
    const block = lines.slice(i, end).join("\n");
    outLines.push(stripInlineInBlock(block, maskLinkDestinations));
    i = end;
  }

  return outLines.join("\n");
}

/**
 * Strips CommonMark fenced code blocks (top-level, blockquote-nested, and list-indented),
 * 4-space indented code blocks, and single- or multi-line inline code spans (preserving 1-to-1
 * line count and column offsets) so code examples never trigger false `[[Wiki-Links]]`.
 */
export function stripCodeRegions(markdown: string): string {
  return stripProtectedRegions(markdown, false);
}

/**
 * Same as `stripCodeRegions`, plus masks Markdown link/image URL destinations, autolinks, and
 * reference link URL definitions so URLs containing `[[Title]]` never match as wiki-links.
 */
export function stripNonWikiLinkRegions(markdown: string): string {
  return stripProtectedRegions(markdown, true);
}

function stripInlineCodeFromLine(line: string): string {
  return stripInlineInBlock(line, false);
}

export function extractWikiLinks(markdown: string): ExtractedWikiLink[] {
  if (!markdown?.includes("[[")) return [];
  const clean = stripNonWikiLinkRegions(markdown);
  const seen = new Set<string>();
  const results: ExtractedWikiLink[] = [];
  WIKI_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null = WIKI_LINK_RE.exec(clean);
  while (match !== null) {
    // Handle escaped pipe inside Markdown tables: [[Target\|Alias]]
    const rawTarget = (match[1] ?? "").replace(/\\$/, "").trim();
    const alias = match[2] ? match[2].trim() : null;
    if (rawTarget.length > 0) {
      const normalizedTarget = normalizeWikiTarget(rawTarget);
      if (!seen.has(normalizedTarget)) {
        seen.add(normalizedTarget);
        results.push({
          raw: match[0],
          target: rawTarget,
          normalizedTarget,
          alias: alias && alias.length > 0 ? alias : null,
        });
      }
    }
    match = WIKI_LINK_RE.exec(clean);
  }
  return results;
}

const ENTITIES: Readonly<Record<string, string>> = Object.assign(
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
/** Where a sign goes that has a backslash before it, while the formatting is taken out. */
const HIDDEN_SIGNS = 0xe000;
const hideSign = (sign: string) => String.fromCharCode(HIDDEN_SIGNS + sign.charCodeAt(0));

/** What a line of Markdown says, without its formatting. */
export function inPlainWords(raw: string): string {
  // Collapse whitespace linearly first, then cap length before link/markdown stripping so
  // pathological 50k-bracket lines stay sub-millisecond while wide-spaced headings stay intact.
  const withoutNul = raw.includes("\u0000") ? raw.replaceAll("\u0000", "") : raw;
  const collapsed = withoutNul.replace(/[ \t]+/g, " ").trim();
  const bounded = collapsed.length > 1000 ? collapsed.slice(0, 1000) : collapsed;

  // Protect backslash-escaped punctuation (except `\|`, which can separate `[[Target\|Alias]]`)
  // and inline backtick code spans BEFORE wiki-link, HTML-comment, link, HTML-tag, emphasis, and
  // entity stripping so code like `` `<span>` ``, `` `[[Page]]` ``, `` `*bold*` ``, and `` `<!--` ``
  // stays intact.
  const codeSpans: string[] = [];
  let scanned = "";
  let i = 0;
  const len = bounded.length;
  while (i < len) {
    const ch = bounded[i] ?? "";
    if (ch === "\\" && i + 1 < len && isEscapableNonPipePunctuation(bounded.charCodeAt(i + 1))) {
      scanned += hideSign(bounded[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < len && bounded[i + tickLen] === "`") tickLen += 1;
      const closeIdx = findClosingBacktickRun(bounded, i, tickLen);
      if (closeIdx !== -1) {
        const inner = bounded.slice(i + tickLen, closeIdx);
        const unwrapped =
          inner.length >= 2 &&
          inner.startsWith(" ") &&
          inner.endsWith(" ") &&
          inner.trim().length > 0
            ? inner.slice(1, -1)
            : inner;
        const tokenIdx = codeSpans.length;
        codeSpans.push(unwrapped);
        scanned += `\u0000${tokenIdx}\u0000`;
        i = closeIdx + tickLen;
        continue;
      }
      scanned += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }
    if (bounded.startsWith("<!--", i)) {
      const endIdx = bounded.indexOf("-->", i + 4);
      i = endIdx === -1 ? len : endIdx + 3;
      continue;
    }
    scanned += ch;
    i += 1;
  }

  const stripped = scanned
    .replace(WIKI_LINK_RE, (_all, target: string, alias?: string) =>
      (alias ?? target).replace(/\\$/, "").trim(),
    )
    .replaceAll("\\|", hideSign("|"))
    .replace(/<!--.*?(?:-->|$)/g, "")
    .replace(/!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/<((?:https?|ftp):\/\/[^\s<>]+|[^\s<>@]+@[^\s<>]+)>/g, "$1")
    .replace(/<\/?[a-z][^<>]*>/gi, " ")
    .replace(/(?<=\S)\*+|\*+(?=\S)|~~/g, "")
    .replace(/(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])/gu, "")
    .replace(/&([a-z]+|#39);/g, (all, name: string) =>
      Object.hasOwn(ENTITIES, name) ? (ENTITIES[name] ?? all) : all,
    )
    .replace(/[\ue021-\ue07e]/g, (sign) => String.fromCharCode(sign.charCodeAt(0) - HIDDEN_SIGNS));

  return restoreProtectedTokens(stripped, codeSpans).replace(/\s+/g, " ").trim();
}

function slugifyHeading(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
  return base || "section";
}

/**
 * Single-pass line scanner that tracks BOTH fenced code blocks (including blockquote-nested
 * fences) AND HTML comments (`<!-- ... -->`) in true source order while respecting exact-length
 * inline backtick code spans.
 * - A code fence inside an HTML comment (`<!--\n```\n-->`) will NOT swallow subsequent headings.
 * - An HTML comment inside a code fence or inline code span (`<!--`) will NOT swallow subsequent headings.
 * Preserves exact 1-to-1 line count for accurate 1-based line numbers.
 */
function stripFencesAndCommentsForHeadings(markdown: string): string[] {
  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeBqPrefixCount = 0;
  let inComment = false;

  for (const line of rawLines) {
    const { count: bqCount, end: bqEnd } = scanBlockquotePrefixes(line);
    const rest = bqEnd === 0 ? line : line.slice(bqEnd);

    if (activeFenceChar !== null) {
      if (bqCount < activeBqPrefixCount) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeBqPrefixCount = 0;
        // Fall through to scan this line normally outside the fence
      } else {
        const closeRe = new RegExp(`^[ ]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
        if (closeRe.test(rest)) {
          activeFenceChar = null;
          activeFenceLen = 0;
          activeBqPrefixCount = 0;
        }
        out.push("");
        continue;
      }
    }

    if (!inComment) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
      if (openMatch) {
        const marker = openMatch[1] ?? "";
        const info = openMatch[2] ?? "";
        const ch = marker[0] as "`" | "~";
        if (ch === "~" || !info.includes("`")) {
          activeFenceChar = ch;
          activeFenceLen = marker.length;
          activeBqPrefixCount = bqCount;
          out.push("");
          continue;
        }
      }
    }

    // Scan char-by-char: mask HTML comments outside inline code spans (preserving exact length)
    let i = 0;
    let buf = "";
    while (i < line.length) {
      if (inComment) {
        const endIdx = line.indexOf("-->", i);
        if (endIdx === -1) {
          buf += " ".repeat(line.length - i);
          i = line.length;
        } else {
          buf += " ".repeat(endIdx + 3 - i);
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
        buf += "    ";
        i += 4;
        continue;
      }

      buf += line[i] ?? "";
      i += 1;
    }
    out.push(buf);
  }

  return out;
}

/** Strictly O(n) right-trim of ASCII spaces and tabs (no trailing-regex backtracking). */
function trimRightAsciiSpaces(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 32 || ch === 9) end -= 1;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** Strictly O(n) CommonMark closing `#` sequence stripper (expects ASCII trailing spaces already trimmed). */
function stripClosingAtxHashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 35) end -= 1; // '#'
  if (end === s.length) return s;
  if (end === 0) return "";
  const prevCh = s.charCodeAt(end - 1);
  if (prevCh !== 32 && prevCh !== 9) return s;
  return trimRightAsciiSpaces(s.slice(0, end));
}

/** Strictly O(n) iterative blockquote prefix stripper (`[ ]{0,3}>[ ]?` repeated). */
function stripBlockquotePrefixes(line: string): string {
  const { end } = scanBlockquotePrefixes(line);
  return end === 0 ? line : line.slice(end);
}

/**
 * Extracts Markdown headings (ATX `#`..`######` including inside blockquotes, plus top-level
 * Setext `===` / `---` headings) while ignoring fenced code blocks, HTML comments outside code,
 * and empty headings, preserving exact 1-based line numbers and per-(level, text) occurrence counts.
 * Runs in strictly linear O(n) time without backtracking even on adversarial inputs.
 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  if (!markdown) return [];
  const lines = stripFencesAndCommentsForHeadings(markdown);
  const headings: MarkdownHeading[] = [];
  const slugCounts = new Map<string, number>();
  const levelTextCounts = new Map<string, number>();

  const pushHeading = (level: 1 | 2 | 3 | 4 | 5 | 6, rawText: string, lineNum: number) => {
    const text = inPlainWords(rawText);
    if (!text) return;
    const baseSlug = slugifyHeading(text);
    const seen = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, seen + 1);
    const slug = seen === 0 ? baseSlug : `${baseSlug}-${seen + 1}`;
    const ltKey = `${level}:${text.toLowerCase()}`;
    const occurrence = levelTextCounts.get(ltKey) ?? 0;
    levelTextCounts.set(ltKey, occurrence + 1);
    headings.push({
      level,
      text,
      slug,
      line: lineNum,
      index: headings.length,
      occurrence,
    });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // Fast O(n) scan for ATX headings: strip blockquote prefixes and up to 3 leading spaces
    const stripped = stripBlockquotePrefixes(line);
    let pos = 0;
    while (pos < 3 && pos < stripped.length && stripped.charCodeAt(pos) === 32) pos += 1;
    if (pos < stripped.length && stripped.charCodeAt(pos) === 35) {
      let hashes = 0;
      while (
        hashes < 6 &&
        pos + hashes < stripped.length &&
        stripped.charCodeAt(pos + hashes) === 35
      ) {
        hashes += 1;
      }
      const afterHash = pos + hashes;
      if (
        afterHash < stripped.length &&
        (stripped.charCodeAt(afterHash) === 32 || stripped.charCodeAt(afterHash) === 9)
      ) {
        let bodyStart = afterHash;
        while (
          bodyStart < stripped.length &&
          (stripped.charCodeAt(bodyStart) === 32 || stripped.charCodeAt(bodyStart) === 9)
        ) {
          bodyStart += 1;
        }
        const trimmedBody = trimRightAsciiSpaces(stripped.slice(bodyStart));
        const rawText = stripClosingAtxHashes(trimmedBody);
        if (rawText.length > 0) {
          pushHeading(hashes as 1 | 2 | 3 | 4 | 5 | 6, rawText, i + 1);
        }
        continue;
      }
    }

    // Setext heading: non-blank paragraph line followed immediately by === or --- underline
    const nextLine = lines[i + 1];
    if (
      nextLine !== undefined &&
      line.trim().length > 0 &&
      !/^[ ]{0,3}(?:#|>|[-*+][ \t]|\d+[.)][ \t]|```|~~~|\|)/.test(line) &&
      !/^[ ]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line)
    ) {
      const setext = /^[ ]{0,3}(=+|-+)[ \t]*$/.exec(nextLine);
      if (setext) {
        const level: 1 | 2 = (setext[1] ?? "").startsWith("=") ? 1 : 2;
        pushHeading(level, line.trim(), i + 1);
        i += 1;
      }
    }
  }

  return headings;
}

/**
 * Detects an active unclosed `[[` wiki-link query immediately before the caret,
 * ignoring triggers inside fenced code blocks, unclosed inline code spans, or triple brackets (`[[[`).
 */
export function findActiveWikiTrigger(textBeforeCursor: string): ActiveWikiTrigger | null {
  if (!textBeforeCursor) return null;
  const openIdx = textBeforeCursor.lastIndexOf("[[");
  if (openIdx === -1) return null;
  if (openIdx > 0 && textBeforeCursor[openIdx - 1] === "[") return null;

  const after = textBeforeCursor.slice(openIdx + 2);
  if (after.length > 100) return null;
  if (/[[\]\n|]/.test(after)) return null;
  const firstHash = after.indexOf("#");
  if (firstHash !== -1 && after.indexOf("#", firstHash + 1) !== -1) return null;

  const prefix = textBeforeCursor.slice(0, openIdx);
  const { endedInFence } = stripFencedCodeBlocks(prefix);
  if (endedInFence) return null;

  // Check if caret is inside an unclosed inline backtick span on the current line
  const lastNewline = prefix.lastIndexOf("\n");
  const currentLineBeforeOpen = lastNewline === -1 ? prefix : prefix.slice(lastNewline + 1);
  if (stripInlineCodeFromLine(currentLineBeforeOpen).includes("`")) {
    return null;
  }

  return {
    query: after,
    startOffset: openIdx,
  };
}

export interface ActiveSlashTrigger {
  query: string;
  startOffset: number;
}

/**
 * Detects an active inline `/` slash-command trigger at the caret position.
 * Only triggers when `/` sits at start-of-line or immediately after whitespace (space/tab),
 * never inside URLs (`https://...`), file paths (`apps/web`), dates (`12/25/2026`),
 * fenced code blocks, or unclosed inline backtick spans.
 */
export function findActiveSlashTrigger(textBeforeCursor: string): ActiveSlashTrigger | null {
  if (!textBeforeCursor) return null;
  const lineStart = textBeforeCursor.lastIndexOf("\n") + 1;
  const currentLine = textBeforeCursor.slice(lineStart);
  const relIdx = currentLine.lastIndexOf("/");
  if (relIdx === -1) return null;

  const after = currentLine.slice(relIdx + 1);
  if (after.length > 40) return null;
  if (after.startsWith(" ") || after.includes("  ")) return null;
  if (!/^[a-zA-Z0-9 _-]*$/.test(after)) return null;

  const beforeSlash = currentLine.slice(0, relIdx);
  if (relIdx > 0 && !beforeSlash.endsWith(" ") && !beforeSlash.endsWith("\t")) {
    return null;
  }

  const absSlashIdx = lineStart + relIdx;
  const prefix = textBeforeCursor.slice(0, absSlashIdx);
  if (stripFencedCodeBlocks(prefix).endedInFence) {
    return null;
  }
  if (stripInlineCodeFromLine(beforeSlash).includes("`")) {
    return null;
  }

  return {
    query: after,
    startOffset: absSlashIdx,
  };
}

/**
 * Code-block-aware, inline-code-aware, URL-aware, strictly linear O(n) `[[Wiki-Link]]` rewriter.
 * Preserves `#Heading`, `|Alias`, escaped `\|Alias` (GFM tables), and original `\r\n` vs `\n`
 * line endings while ignoring fenced code blocks (including blockquote-nested and list-indented
 * fences), 4-space indented code blocks, single- and multi-line inline backtick spans, autolinks,
 * and Markdown link/image URL destinations.
 */
export function rewriteWikiLinks(
  markdown: string,
  oldTitle: string,
  newTitle: string,
): { content: string; replacements: number } {
  const oldNorm = normalizeWikiTarget(oldTitle);
  const newTrimmed = newTitle.trim();
  if (
    !markdown ||
    !oldNorm ||
    !newTrimmed ||
    oldTitle.trim() === newTrimmed ||
    /[#|[\]\r\n]/.test(newTrimmed)
  ) {
    return { content: markdown, replacements: 0 };
  }

  // Split preserving exact line endings so CRLF files stay CRLF
  const rawLines: string[] = [];
  const cleanLines: string[] = [];
  let start = 0;
  for (let i = 0; i < markdown.length; i += 1) {
    if (markdown.charCodeAt(i) === 10) {
      const rawLine = markdown.slice(start, i + 1);
      rawLines.push(rawLine);
      cleanLines.push(rawLine.endsWith("\r\n") ? rawLine.slice(0, -2) : rawLine.slice(0, -1));
      start = i + 1;
    }
  }
  if (start < markdown.length) {
    const rawLine = markdown.slice(start);
    rawLines.push(rawLine);
    cleanLines.push(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
  }

  const { isCode, startsNewBlock, isRefLinkDef } = classifyMarkdownCodeLines(cleanLines);
  let replacements = 0;
  const outChunks: string[] = [];

  let lineIdx = 0;
  while (lineIdx < rawLines.length) {
    if (isCode[lineIdx] || isRefLinkDef[lineIdx]) {
      outChunks.push(rawLines[lineIdx] ?? "");
      lineIdx += 1;
      continue;
    }

    let blockEnd = lineIdx + 1;
    while (
      blockEnd < rawLines.length &&
      !isCode[blockEnd] &&
      !startsNewBlock[blockEnd] &&
      !isRefLinkDef[blockEnd]
    ) {
      blockEnd += 1;
    }

    const block = rawLines.slice(lineIdx, blockEnd).join("");
    lineIdx = blockEnd;

    if (!block.includes("[[")) {
      outChunks.push(block);
      continue;
    }

    const lastParenIdx = block.lastIndexOf(")");
    const bracketStack: number[] = [];
    let out = "";
    let i = 0;
    const len = block.length;

    while (i < len) {
      const ch = block[i] ?? "";

      // Preserve backslash-escaped ASCII punctuation verbatim
      if (ch === "\\" && i + 1 < len && isAsciiPunctuation(block.charCodeAt(i + 1))) {
        out += block.slice(i, i + 2);
        i += 2;
        continue;
      }

      // Preserve inline code spans (including multi-line spans across soft line breaks) verbatim
      if (ch === "`") {
        let tickLen = 0;
        while (i + tickLen < len && block[i + tickLen] === "`") tickLen += 1;
        const closeIdx = findClosingBacktickRun(block, i, tickLen);
        if (closeIdx !== -1) {
          out += block.slice(i, closeIdx + tickLen);
          i = closeIdx + tickLen;
          continue;
        }
        out += "`".repeat(tickLen);
        i += tickLen;
        continue;
      }

      // Preserve angle-bracket autolinks verbatim
      if (ch === "<") {
        const autolink = AUTOLINK_START_RE.exec(block.slice(i, Math.min(len, i + 2048)));
        if (autolink?.[0]) {
          out += autolink[0];
          i += autolink[0].length;
          continue;
        }
      }

      // Match [[...]] skipping redundant leading '[' in [[[
      if (ch === "[" && block[i + 1] === "[") {
        if (block[i + 2] === "[") {
          bracketStack.push(i);
          out += "[";
          i += 1;
          continue;
        }
        const scanEnd = Math.min(len, i + 422);
        let closePos = -1;
        for (let j = i + 2; j + 1 < scanEnd; j += 1) {
          const c = block[j];
          if (c === "[" || c === "\n" || c === "\r") break;
          if (c === "]" && block[j + 1] === "]") {
            closePos = j;
            break;
          }
        }
        if (closePos !== -1) {
          const inner = block.slice(i + 2, closePos);
          // Find first '#' or first '|' (including escaped '\|' in GFM tables)
          let suffixIdx = inner.length;
          for (let k = 0; k < inner.length; k += 1) {
            const c = inner[k];
            if (c === "#") {
              suffixIdx = k;
              break;
            }
            if (c === "\\" && inner[k + 1] === "|") {
              suffixIdx = k;
              break;
            }
            if (c === "|") {
              suffixIdx = k;
              break;
            }
          }
          const rawTarget = inner.slice(0, suffixIdx);
          const suffix = inner.slice(suffixIdx);
          const trimmedTarget = rawTarget.trim();
          if (
            trimmedTarget.length >= 1 &&
            trimmedTarget.length <= 200 &&
            normalizeWikiTarget(trimmedTarget) === oldNorm &&
            trimmedTarget !== newTrimmed
          ) {
            const leadingWs = rawTarget.slice(0, rawTarget.length - rawTarget.trimStart().length);
            const trailingWs = rawTarget.slice(rawTarget.trimEnd().length);
            out += `[[${leadingWs}${newTrimmed}${trailingWs}${suffix}]]`;
            replacements += 1;
          } else {
            out += block.slice(i, closePos + 2);
          }
          i = closePos + 2;
          if (block[i] === "(") {
            const closeParen = scanMarkdownLinkDestination(block, i, lastParenIdx);
            if (closeParen !== -1) {
              out += block.slice(i, closeParen + 1);
              i = closeParen + 1;
            }
          }
          continue;
        }
      }

      // Preserve Markdown link/image URL destinations `[text](url)` / `![alt](url)` verbatim
      if (ch === "[") {
        bracketStack.push(i);
      } else if (ch === "]" && bracketStack.length > 0) {
        bracketStack.pop();
        if (block[i + 1] === "(") {
          const closeParen = scanMarkdownLinkDestination(block, i + 1, lastParenIdx);
          if (closeParen !== -1) {
            out += block.slice(i, closeParen + 1);
            i = closeParen + 1;
            continue;
          }
        }
      }

      out += ch;
      i += 1;
    }

    outChunks.push(out);
  }

  return { content: replacements > 0 ? outChunks.join("") : markdown, replacements };
}

export interface MarkdownChecklistItem {
  index: number;
  /** 1-based line number in the source Markdown */
  line: number;
  checked: boolean;
  text: string;
  indent: string;
}

const CHECKLIST_LINE_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+\[([ xX])\][ \t]+(\S.*)$/;
const CHECKED_CHECKLIST_LINE_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+\[[xX]\](?:[ \t]+.*|[ \t]*)$/;

/**
 * Walks CommonMark/GFM list-item lines outside fenced code blocks (including list-indented and
 * blockquote-nested fences), 4-space indented code blocks, and HTML comments outside inline code.
 */
function scanMarkdownListItemLines(
  markdown: string,
  onListItemLine: (lineIndex: number, stripped: string) => void,
): void {
  const lines = stripFencesAndCommentsForHeadings(markdown);
  // Track open list-item content indentation stack so nested list items are allowed while
  // standalone 4-space indented code blocks (and list-indented fences) are strictly excluded!
  const listContentIndents: number[] = [];
  let prevWasBlank = true;
  let inIndentedCode = false;
  let inListFence = false;
  let listFenceChar = "";
  let listFenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripBlockquotePrefixes(lines[i] ?? "");
    const trimmed = stripped.trim();

    if (inListFence) {
      const closeM = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(stripped);
      if (closeM?.[1] && closeM[1][0] === listFenceChar && closeM[1].length >= listFenceLen) {
        inListFence = false;
        listFenceChar = "";
        listFenceLen = 0;
      }
      continue;
    }

    if (trimmed.length === 0) {
      prevWasBlank = true;
      continue;
    }

    const leadWsMatch = /^([ \t]*)/.exec(stripped);
    const indentWidth = measureIndentWidth(leadWsMatch?.[1] ?? "");

    // Pop any list scopes whose content column exceeds current indentation (after blank or dedent)
    while (
      listContentIndents.length > 0 &&
      indentWidth < (listContentIndents[listContentIndents.length - 1] ?? 0)
    ) {
      listContentIndents.pop();
    }

    const activeListIndent = listContentIndents[listContentIndents.length - 1] ?? 0;
    const relativeIndent = indentWidth - activeListIndent;

    // 4+ spaces above current list scope (when preceded by blank line or already inside indented code)
    // is a CommonMark indented code block — never treat its contents as a checklist!
    if ((prevWasBlank || inIndentedCode) && relativeIndent >= 4) {
      inIndentedCode = true;
      prevWasBlank = false;
      continue;
    }
    inIndentedCode = false;
    prevWasBlank = false;

    // List-indented fenced code block (e.g. `  ``` ` or `    ``` ` inside a list item)
    if (activeListIndent > 0 && relativeIndent >= 0 && relativeIndent <= 3) {
      const openM = /^[ \t]*(`{3,}|~{3,})/.exec(stripped);
      if (openM?.[1]) {
        const marker = openM[1];
        const rest = stripped.slice(openM[0].length);
        if (!(marker[0] === "`" && rest.includes("`"))) {
          inListFence = true;
          listFenceChar = marker[0] ?? "`";
          listFenceLen = marker.length;
          continue;
        }
      }
    }

    // In CommonMark, a list item can NEVER start at >= 4 spaces of relative indentation
    // (even on a paragraph continuation line without a preceding blank line!)
    const listStart = relativeIndent < 4 ? LIST_ITEM_START_RE.exec(stripped) : null;
    if (listStart) {
      const contentCol = measureIndentWidth(listStart[0]);
      listContentIndents.push(contentCol);
      onListItemLine(i, stripped);
    } else if (activeListIndent === 0) {
      listContentIndents.length = 0;
    }
  }
}

/**
 * Extracts GFM checklist items (`- [ ] ...`, `- [x] ...`, `1. [ ] ...`) in O(n) time,
 * aligned with CommonMark/GFM: ignores fenced code blocks (including list-indented fences),
 * 4-space indented code blocks, HTML comments outside inline code, and bare `- [ ]` without space.
 */
export function extractMarkdownChecklists(markdown: string): MarkdownChecklistItem[] {
  if (!markdown) return [];
  const items: MarkdownChecklistItem[] = [];
  scanMarkdownListItemLines(markdown, (i, stripped) => {
    const m = CHECKLIST_LINE_RE.exec(stripped);
    if (m) {
      const indent = m[1] ?? "";
      const checked = (m[2] ?? " ").toLowerCase() === "x";
      const text = (m[3] ?? "").trim();
      items.push({
        index: items.length,
        line: i + 1,
        checked,
        text,
        indent,
      });
    }
  });
  return items;
}

/**
 * Resets checked Markdown task list boxes (`- [x]`, `- [X]`, `* [x]`, `+ [x]`, `1. [x]`, `1) [x]`,
 * including nested and blockquoted checklists) to unchecked `[ ]` while leaving fenced code blocks,
 * indented code blocks, HTML comments, formatting, indentation, and `\r\n` line endings untouched.
 */
export function uncheckChecklistBoxes(markdown: string): string {
  if (!markdown || (!markdown.includes("[x]") && !markdown.includes("[X]"))) {
    return markdown;
  }
  const checkedIndices: number[] = [];
  scanMarkdownListItemLines(markdown, (i, stripped) => {
    if (CHECKED_CHECKLIST_LINE_RE.test(stripped)) {
      checkedIndices.push(i);
    }
  });
  if (checkedIndices.length === 0) return markdown;

  const lines = markdown.split("\n");
  let changed = false;
  for (const idx of checkedIndices) {
    const raw = lines[idx];
    if (raw === undefined) continue;
    const hasCr = raw.endsWith("\r");
    const coreLine = hasCr ? raw.slice(0, -1) : raw;
    const { end: bqEnd } = scanBlockquotePrefixes(coreLine);
    const prefix = bqEnd === 0 ? "" : coreLine.slice(0, bqEnd);
    const rest = bqEnd === 0 ? coreLine : coreLine.slice(bqEnd);
    const nextRest = rest.replace(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)[xX](\])/, "$1 $2");
    if (nextRest !== rest) {
      const nextLine = prefix + nextRest;
      lines[idx] = hasCr ? `${nextLine}\r` : nextLine;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : markdown;
}

/**
 * Toggles ONLY the single GFM checkbox on 1-based `lineNumber` without touching any other line
 * (preserving GFM tables, raw HTML, footnotes, links, images, and `\r\n` endings byte-for-byte).
 * Runs in linear O(n) time even on lines with thousands of `> ` blockquote prefixes.
 */
export function toggleMarkdownChecklistLine(
  markdown: string,
  lineNumber: number,
  checked?: boolean,
): string {
  if (!markdown || lineNumber < 1) return markdown;
  const lines = markdown.split("\n");
  const idx = lineNumber - 1;
  if (idx < 0 || idx >= lines.length) return markdown;
  const raw = lines[idx] ?? "";
  const hasCr = raw.endsWith("\r");
  const coreLine = hasCr ? raw.slice(0, -1) : raw;
  const { end: bqEnd } = scanBlockquotePrefixes(coreLine);
  const prefix = bqEnd === 0 ? "" : coreLine.slice(0, bqEnd);
  const rest = bqEnd === 0 ? coreLine : coreLine.slice(bqEnd);
  const nextRest = rest.replace(
    /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\])/,
    (_all, pre: string, mark: string, post: string) => {
      const nextChecked = checked !== undefined ? checked : mark.toLowerCase() !== "x";
      return `${pre}${nextChecked ? "x" : " "}${post}`;
    },
  );
  if (nextRest === rest) return markdown;
  const nextLine = prefix + nextRest;
  lines[idx] = hasCr ? `${nextLine}\r` : nextLine;
  return lines.join("\n");
}

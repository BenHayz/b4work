import { ITEM_MENTION_RE, parseItemMentionHref } from "@b4work/contracts/itemMentions";

/**
 * Pages, notes and comments are shown as Markdown, but emails and titles are plain text. Escapes what
 * Markdown takes for formatting, because that would drop or change what someone wrote: "5*4*3" would
 * read "543", and answers to questions 1 and 3 would be numbered 1 and 2.
 */
export function toMarkdown(text: string): string {
  let isCode = false;
  let followsEmptyLine = true;
  return text
    .split("\n")
    .map((line) => {
      // Markdown shows an indented block as it is, backslashes included
      isCode = (isCode || followsEmptyLine) && /^(?: {4}| {0,3}\t)/.test(line);
      followsEmptyLine = line === "";
      return isCode ? line : escapeLine(line);
    })
    .join("\n");
}

/**
 * What becomes a link by itself: an address in angle brackets, a web address up to the next space,
 * and a simple one that starts with "www." A backslash in it would become part of the link.
 */
const ADDRESS =
  /(<(?:(?:https?|ftp):\/\/[^\s<>]+|[\w.+-]+@[\w.-]+)>|(?<![a-z])(?:https?|ftp):\/\/[a-z\d-][^\s<>]*|(?<![^\s(])www\.[a-z\d./-]*[a-z\d/](?=[.,:;!?)]*(?:\s|$)))/i;

/** What Markdown could take for formatting, because it may end the link before the next space. */
const HAS_MARKS = /[*~`[\\]|_(?![a-z\d_])|&#?\w+;/i;

function escapeLine(line: string): string {
  const text = line.trimStart();
  const escaped = text
    .split(ADDRESS)
    .map((part, i, parts) => {
      if (i % 2 === 0) return escapeInline(part);
      if (part.startsWith("<") || /^www/i.test(part)) return part;
      const endsAtSpace = /^(?:\s|$)/.test(parts[i + 1] ?? "");
      // Angle brackets make all of the address the link, and nothing after it
      return endsAtSpace && !HAS_MARKS.test(part) ? part : `<${part}>`;
    })
    .join("")
    // Headings, quotes, lists, and rows such as "---" that change the line before them
    .replace(/^(?=#{1,6}(?:\s|$)|>|[-+](?:\s|$)|[-=:|\s]+$)/, "\\")
    .replace(/^(\d{1,9})(?=[.)](?:\s|$))/, "$1\\");
  return line.slice(0, line.length - text.length) + escaped;
}

function escapeInline(text: string): string {
  return (
    text
      .replace(/\\(?=[!-/:-@[-`{-~]|$)/g, "\\\\")
      // "[" can start a link whose text hides where it goes, or a line that isn't shown at all
      .replace(/[*~`[]/g, "\\$&")
      // Not inside a word, as in file_name.pdf
      .replace(/(?<![\p{L}\p{N}_])_+|(?<!_)_+(?![\p{L}\p{N}_])/gu, (run) =>
        run.replaceAll("_", "\\_"),
      )
      // Tags and comments
      .replace(/<(?=[a-z/!?])/gi, "\\<")
      .replace(/&(?=#?\w+;)/g, "\\&")
      // Not a link, because that would take in the backslashes after it
      .replace(/www(?=\.[a-z\d-])/gi, "$&\\")
  );
}

// ---------------------------------------------------------------------------
// Markdown -> Plain Text (for calendar apps & other plain-text surfaces)
// ---------------------------------------------------------------------------

export interface MarkdownToPlainTextOptions {
  /** Optional scoped resolver for item mention IDs (`b4work://item/<id>` and legacy `` `task:<id>` ``). */
  resolveItemTitle?: (idPrefix: string) => string | null | undefined;
  /** Optional maximum output length in UTF-16 code units (truncated cleanly without splitting surrogate pairs). */
  maxLength?: number;
}

const HTML_ENTITIES: Readonly<Record<string, string>> = Object.assign(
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

const BLOCK_HTML_TAGS = new Set([
  "br",
  "p",
  "div",
  "li",
  "tr",
  "td",
  "th",
  "hr",
  "blockquote",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

const MAX_INLINE_SCAN_CHARS = 4000;

/** Truncates to `maxLen` UTF-16 code units without ever splitting a surrogate pair. */
export function truncateUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return "";
  let cut = maxLen;
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return text.slice(0, cut);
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
      count += 1;
      idx += sp + 1;
      if (idx < len && line.charCodeAt(idx) === 32) idx += 1;
    } else {
      break;
    }
  }
  return { count, end: idx };
}

/** Strictly O(n) right-trim of ASCII spaces and tabs. */
function trimRightAsciiSpaces(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s.charCodeAt(end - 1);
    if (ch === 32 || ch === 9) end -= 1;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** Strictly O(n) CommonMark closing `#` sequence stripper for ATX headings. */
function stripClosingAtxHashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 35) end -= 1;
  if (end === s.length) return s;
  if (end === 0) return "";
  const prevCh = s.charCodeAt(end - 1);
  if (prevCh !== 32 && prevCh !== 9) return s;
  return trimRightAsciiSpaces(s.slice(0, end));
}

function stripHtmlCommentsOnLine(
  line: string,
  inComment: boolean,
): { text: string; inComment: boolean; hadComment: boolean } {
  if (!inComment && !line.includes("<!--")) {
    return { text: line, inComment: false, hadComment: false };
  }
  let i = 0;
  const len = line.length;
  let active = inComment;
  let hadComment = inComment;
  let out = "";

  while (i < len) {
    if (active) {
      const endIdx = line.indexOf("-->", i);
      if (endIdx === -1) {
        return { text: out, inComment: true, hadComment: true };
      }
      active = false;
      i = endIdx + 3;
      continue;
    }

    if (line[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < len && line[i + tickLen] === "`") tickLen += 1;
      const closeSeq = "`".repeat(tickLen);
      let searchFrom = i + tickLen;
      let closeIdx = -1;
      while (searchFrom < len) {
        const idx = line.indexOf(closeSeq, searchFrom);
        if (idx === -1) break;
        const beforeOk = idx === 0 || line[idx - 1] !== "`";
        const afterOk = idx + tickLen >= len || line[idx + tickLen] !== "`";
        if (beforeOk && afterOk) {
          closeIdx = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (closeIdx !== -1) {
        out += line.slice(i, closeIdx + tickLen);
        i = closeIdx + tickLen;
        continue;
      }
      out += closeSeq;
      i += tickLen;
      continue;
    }

    if (line.startsWith("<!--", i)) {
      active = true;
      hadComment = true;
      i += 4;
      continue;
    }

    out += line[i] ?? "";
    i += 1;
  }

  return { text: out, inComment: active, hadComment };
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function findMatchingBracket(line: string, openIdx: number, maxScan = 500): number {
  const limit = Math.min(line.length, openIdx + maxScan);
  let depth = 1;
  let i = openIdx + 1;
  while (i < limit) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < limit) {
      i += 2;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function findMatchingParen(line: string, openIdx: number, maxScan = 1000): number {
  const limit = Math.min(line.length, openIdx + maxScan);
  let depth = 1;
  let inAngle = false;
  let i = openIdx + 1;
  while (i < limit) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < limit) {
      i += 2;
      continue;
    }
    if (inAngle) {
      if (ch === ">") inAngle = false;
      i += 1;
      continue;
    }
    if (ch === "<") {
      inAngle = true;
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function extractLinkDestination(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        i += 2;
        continue;
      }
      if (trimmed[i] === ">") {
        return trimmed.slice(1, i).trim();
      }
      i += 1;
    }
  }
  let end = 0;
  while (end < trimmed.length && trimmed[end] !== " " && trimmed[end] !== "\t") {
    end += 1;
  }
  return trimmed.slice(0, end);
}

function scanBareUrlEnd(line: string, startIdx: number): number {
  const len = line.length;
  let i = startIdx;
  let openParens = 0;
  while (i < len) {
    const ch = line[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "<" || ch === ">" || ch === '"' || ch === "'") {
      break;
    }
    if (ch === "(") {
      openParens += 1;
    } else if (ch === ")") {
      if (openParens === 0) break;
      openParens -= 1;
    }
    i += 1;
  }
  while (i > startIdx) {
    const last = line[i - 1] ?? "";
    if (
      last === "." ||
      last === "," ||
      last === ";" ||
      last === ":" ||
      last === "!" ||
      last === "?"
    ) {
      i -= 1;
    } else if (last === "]" && !line.slice(startIdx, i - 1).includes("[")) {
      i -= 1;
    } else {
      break;
    }
  }
  return i;
}

function inlineMarkdownToPlainText(
  raw: string,
  resolveItemTitle?: (idPrefix: string) => string | null | undefined,
  depth = 0,
): string {
  const withoutNul = raw.includes("\u0000") ? raw.replaceAll("\u0000", "") : raw;
  const line =
    withoutNul.length > MAX_INLINE_SCAN_CHARS
      ? truncateUtf16Safe(withoutNul, MAX_INLINE_SCAN_CHARS)
      : withoutNul;
  if (!line.trim()) return "";

  const tokens: string[] = [];
  const protect = (value: string): string => {
    const idx = tokens.length;
    tokens.push(value);
    return `\u0000${idx}\u0000`;
  };

  const hasLinkSyntax = depth < 3 && line.includes("](");
  let out = "";
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i] ?? "";

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < len && isAsciiPunctuation(line.charCodeAt(i + 1))) {
      out += protect(line[i + 1] ?? "");
      i += 2;
      continue;
    }

    // Inline code span (and legacy `task:<id>` item mentions)
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < len && line[i + tickLen] === "`") tickLen += 1;
      const closeSeq = "`".repeat(tickLen);
      let searchFrom = i + tickLen;
      let closeIdx = -1;
      while (searchFrom < len) {
        const idx = line.indexOf(closeSeq, searchFrom);
        if (idx === -1) break;
        const beforeOk = idx === 0 || line[idx - 1] !== "`";
        const afterOk = idx + tickLen >= len || line[idx + tickLen] !== "`";
        if (beforeOk && afterOk) {
          closeIdx = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (closeIdx !== -1) {
        const inner = line.slice(i + tickLen, closeIdx);
        if (tickLen === 1) {
          const mentionId = ITEM_MENTION_RE.exec(inner)?.[1];
          if (mentionId) {
            const liveTitle = resolveItemTitle?.(mentionId.toLowerCase());
            out += protect(liveTitle || "…");
            i = closeIdx + tickLen;
            continue;
          }
        }
        const unwrapped =
          inner.length >= 2 &&
          inner.startsWith(" ") &&
          inner.endsWith(" ") &&
          inner.trim().length > 0
            ? inner.slice(1, -1)
            : inner;
        out += protect(unwrapped);
        i = closeIdx + tickLen;
        continue;
      }
      out += closeSeq;
      i += tickLen;
      continue;
    }

    // Wiki link: [[Target]], [[Target#Heading]], [[Target|Alias]], [[Target\|Alias]]
    if (ch === "[" && line[i + 1] === "[") {
      if (line[i + 2] === "[") {
        out += "[";
        i += 1;
        continue;
      }
      const scanEnd = Math.min(len, i + 422);
      let closePos = -1;
      for (let j = i + 2; j + 1 < scanEnd; j += 1) {
        const c = line[j];
        if (c === "[" || c === "\n" || c === "\r") break;
        if (c === "]" && line[j + 1] === "]") {
          closePos = j;
          break;
        }
      }
      if (closePos !== -1) {
        const inner = line.slice(i + 2, closePos);
        let pipeIdx = -1;
        let pipeSkip = 1;
        for (let k = 0; k < inner.length; k += 1) {
          if (inner[k] === "\\" && inner[k + 1] === "|") {
            pipeIdx = k;
            pipeSkip = 2;
            break;
          }
          if (inner[k] === "|") {
            pipeIdx = k;
            pipeSkip = 1;
            break;
          }
        }
        const rawTargetPart = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
        const hashIdx = rawTargetPart.indexOf("#");
        const target = (hashIdx === -1 ? rawTargetPart : rawTargetPart.slice(0, hashIdx)).trim();
        const alias = pipeIdx === -1 ? "" : inner.slice(pipeIdx + pipeSkip).trim();
        const shown = alias || target;
        if (shown) {
          out += protect(shown);
        }
        i = closePos + 2;
        continue;
      }
    }

    // Markdown image: ![alt](dest) -> alt (without raw URL/path)
    if (hasLinkSyntax && ch === "!" && line[i + 1] === "[") {
      const closeBracket = findMatchingBracket(line, i + 1);
      if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(line, closeBracket + 1);
        if (closeParen !== -1) {
          const rawAlt = line.slice(i + 2, closeBracket);
          const cleanAlt = inlineMarkdownToPlainText(rawAlt, resolveItemTitle, depth + 1);
          if (cleanAlt) out += protect(cleanAlt);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Markdown link: [label](dest)
    if (hasLinkSyntax && ch === "[") {
      const closeBracket = findMatchingBracket(line, i);
      if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(line, closeBracket + 1);
        if (closeParen !== -1) {
          const rawLabel = line.slice(i + 1, closeBracket);
          const rawDest = line.slice(closeBracket + 2, closeParen);
          const dest = extractLinkDestination(rawDest);
          const mentionId = parseItemMentionHref(dest);
          if (mentionId) {
            const liveTitle = resolveItemTitle?.(mentionId.toLowerCase());
            const cleanLabel =
              liveTitle || inlineMarkdownToPlainText(rawLabel, resolveItemTitle, depth + 1);
            if (cleanLabel) out += protect(cleanLabel);
          } else {
            const cleanLabel = inlineMarkdownToPlainText(rawLabel, resolveItemTitle, depth + 1);
            if (/^https?:\/\//i.test(dest)) {
              if (!cleanLabel || cleanLabel.toLowerCase() === dest.toLowerCase()) {
                out += protect(dest);
              } else {
                out += protect(`${cleanLabel} (${dest})`);
              }
            } else if (/^mailto:([^\s?]+)/i.test(dest)) {
              const email = dest.slice(7);
              if (!cleanLabel || cleanLabel.toLowerCase() === email.toLowerCase()) {
                out += protect(email);
              } else {
                out += protect(`${cleanLabel} (${email})`);
              }
            } else if (cleanLabel) {
              out += protect(cleanLabel);
            }
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Angle-bracket autolinks and inline HTML tags
    if (ch === "<") {
      const slice = line.slice(i, Math.min(len, i + 500));
      const autolink = /^<((?:https?|ftp):\/\/[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/i.exec(
        slice,
      );
      if (autolink?.[1]) {
        out += protect(autolink[1]);
        i += autolink[0].length;
        continue;
      }
      const htmlTag = /^<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>/i.exec(slice);
      if (htmlTag?.[1]) {
        if (BLOCK_HTML_TAGS.has(htmlTag[1].toLowerCase())) {
          out += " ";
        }
        i += htmlTag[0].length;
        continue;
      }
    }

    // Bare http(s) URLs: protect from underscore/asterisk stripping
    if (
      (ch === "h" || ch === "H") &&
      (i === 0 || !/[a-z0-9]/i.test(line[i - 1] ?? "")) &&
      /^https?:\/\//i.test(line.slice(i, i + 8))
    ) {
      const urlEnd = scanBareUrlEnd(line, i);
      if (urlEnd > i + 8) {
        out += protect(line.slice(i, urlEnd));
        i = urlEnd;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  const stripped = out
    .replace(/(?<=\S)\*+|\*+(?=\S)|~~/g, "")
    .replace(/(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])/gu, "")
    .replace(/&([a-z]+|#39);/gi, (all, name: string) => {
      const key = name.toLowerCase();
      return Object.hasOwn(HTML_ENTITIES, key) ? (HTML_ENTITIES[key] ?? all) : all;
    });
  const restored = restoreProtectedTokens(stripped, tokens);
  return restored.replace(/[ \t]+/g, " ").trim();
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

function splitTableRowCells(trimmed: string): string[] {
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let i = 0;
  const len = inner.length;

  while (i < len) {
    const ch = inner[i] ?? "";
    if (ch === "\\" && inner[i + 1] === "|") {
      current += "\\|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < len && inner[i + tickLen] === "`") tickLen += 1;
      const closeSeq = "`".repeat(tickLen);
      const closeIdx = inner.indexOf(closeSeq, i + tickLen);
      if (closeIdx !== -1) {
        current += inner.slice(i, closeIdx + tickLen);
        i = closeIdx + tickLen;
        continue;
      }
      current += closeSeq;
      i += tickLen;
      continue;
    }
    if (ch === "[" && inner[i + 1] === "[") {
      const closePos = inner.indexOf("]]", i + 2);
      if (closePos !== -1) {
        current += inner.slice(i, closePos + 2);
        i = closePos + 2;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current);
  return cells;
}

function normalizeIndent(rawIndent: string): string {
  const expanded = rawIndent.replaceAll("\t", "  ");
  return expanded.length > 12 ? expanded.slice(0, 12) : expanded;
}

const UNORDERED_CHECKBOX_RE = /^([ \t]*)[-*+][ \t]+\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/;
const ORDERED_CHECKBOX_RE = /^([ \t]*)(\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/;
const UNORDERED_BULLET_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d{1,9}[.)])[ \t]+(.*)$/;
const CALLOUT_HEADER_RE = /^\[![a-z]+\](?:[ \t]+(.*)|[ \t]*)$/i;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/;
const TABLE_SEP_RE = /^\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+(?:[ \t]*:?-{3,}:?[ \t]*)?\|?$/;

/**
 * Converts B4Work Markdown notes into clean, human-readable plain text suitable for external
 * calendar apps (Apple Calendar, Google Calendar, Outlook): strips heading `#` markers, renders
 * checklists as `☐` / `☑`, converts bullets to `•`, unwraps `[[Wiki-Links]]` and item mentions,
 * removes emphasis/code formatting while keeping URLs, line breaks, emojis, and non-Latin text.
 */
export function markdownToPlainText(
  markdown: string,
  options: MarkdownToPlainTextOptions = {},
): string {
  if (!markdown) return "";
  const resolveItemTitle = options.resolveItemTitle;
  const maxLength = options.maxLength;
  const softStop = maxLength !== undefined ? maxLength + 500 : Number.POSITIVE_INFINITY;

  const rawLines = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const outLines: string[] = [];
  let approxChars = 0;

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeFenceBqCount = 0;
  let inHtmlComment = false;
  let prevWasPlainParagraph = false;

  const pushLine = (line: string) => {
    if (line === "") {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== "") {
        outLines.push("");
        approxChars += 1;
      }
      return;
    }
    outLines.push(line);
    approxChars += line.length + 1;
  };

  for (const rawLine of rawLines) {
    if (approxChars > softStop) break;
    const { count: bqCount, end: bqEnd } = scanBlockquotePrefixes(rawLine);
    const afterBq = bqEnd === 0 ? rawLine : rawLine.slice(bqEnd);

    // Track CommonMark fenced code blocks (including blockquote-nested fences)
    if (activeFenceChar !== null) {
      if (bqCount < activeFenceBqCount) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeFenceBqCount = 0;
      } else {
        const closeRe = new RegExp(`^[ ]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
        if (closeRe.test(afterBq)) {
          activeFenceChar = null;
          activeFenceLen = 0;
          activeFenceBqCount = 0;
        } else {
          const codeLine = trimRightAsciiSpaces(afterBq.replaceAll("\u0000", ""));
          pushLine(codeLine);
        }
        prevWasPlainParagraph = false;
        continue;
      }
    }

    if (!inHtmlComment) {
      const openFence = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(afterBq);
      if (openFence?.[1]) {
        const marker = openFence[1];
        const info = openFence[2] ?? "";
        const ch = marker[0] as "`" | "~";
        if (ch === "~" || !info.includes("`")) {
          activeFenceChar = ch;
          activeFenceLen = marker.length;
          activeFenceBqCount = bqCount;
          prevWasPlainParagraph = false;
          continue;
        }
      }
    }

    const commentResult = stripHtmlCommentsOnLine(afterBq, inHtmlComment);
    inHtmlComment = commentResult.inComment;
    const line = commentResult.text;
    const trimmed = line.trim();

    if (!trimmed) {
      // Drop lines that were non-blank solely because of an HTML comment
      if (!commentResult.hadComment) {
        pushLine("");
      }
      prevWasPlainParagraph = false;
      continue;
    }

    // Setext heading underline (=== or --- directly below a plain paragraph line)
    if (prevWasPlainParagraph && bqCount === 0 && SETEXT_UNDERLINE_RE.test(line)) {
      prevWasPlainParagraph = false;
      continue;
    }

    // Standalone horizontal rule / divider
    if (THEMATIC_BREAK_RE.test(line)) {
      pushLine("");
      prevWasPlainParagraph = false;
      continue;
    }

    // Strip optional GitHub callout prefix inside blockquotes (e.g. `> [!NOTE] Remember...`)
    let contentLine = line;
    if (bqCount > 0) {
      const callout = CALLOUT_HEADER_RE.exec(trimmed);
      if (callout) {
        contentLine = callout[1] ?? "";
        if (!contentLine.trim()) {
          prevWasPlainParagraph = false;
          continue;
        }
      }
    }

    // ATX headings: `#`..`######` followed by space/tab
    let hPos = 0;
    while (hPos < 3 && hPos < contentLine.length && contentLine.charCodeAt(hPos) === 32) hPos += 1;
    if (hPos < contentLine.length && contentLine.charCodeAt(hPos) === 35) {
      let hashes = 0;
      while (
        hashes < 6 &&
        hPos + hashes < contentLine.length &&
        contentLine.charCodeAt(hPos + hashes) === 35
      ) {
        hashes += 1;
      }
      const afterHash = hPos + hashes;
      if (
        afterHash === contentLine.length ||
        contentLine.charCodeAt(afterHash) === 32 ||
        contentLine.charCodeAt(afterHash) === 9
      ) {
        const rawHeading = stripClosingAtxHashes(
          trimRightAsciiSpaces(contentLine.slice(afterHash).trimStart()),
        );
        const plainHeading = inlineMarkdownToPlainText(rawHeading, resolveItemTitle);
        if (plainHeading) pushLine(plainHeading);
        prevWasPlainParagraph = false;
        continue;
      }
    }

    // Checklists (unordered and ordered)
    const unorderedBox = UNORDERED_CHECKBOX_RE.exec(contentLine);
    if (unorderedBox) {
      const indent = normalizeIndent(unorderedBox[1] ?? "");
      const checked = (unorderedBox[2] ?? " ").toLowerCase() === "x";
      const body = inlineMarkdownToPlainText(unorderedBox[3] ?? "", resolveItemTitle);
      const box = checked ? "☑" : "☐";
      pushLine(body ? `${indent}${box} ${body}` : `${indent}${box}`);
      prevWasPlainParagraph = false;
      continue;
    }

    const orderedBox = ORDERED_CHECKBOX_RE.exec(contentLine);
    if (orderedBox) {
      const indent = normalizeIndent(orderedBox[1] ?? "");
      const num = orderedBox[2] ?? "1.";
      const checked = (orderedBox[3] ?? " ").toLowerCase() === "x";
      const body = inlineMarkdownToPlainText(orderedBox[4] ?? "", resolveItemTitle);
      const box = checked ? "☑" : "☐";
      pushLine(body ? `${indent}${num} ${box} ${body}` : `${indent}${num} ${box}`);
      prevWasPlainParagraph = false;
      continue;
    }

    // Unordered bullets (`- `, `* `, `+ `) -> `• `
    const bullet = UNORDERED_BULLET_RE.exec(contentLine);
    if (bullet) {
      const indent = normalizeIndent(bullet[1] ?? "");
      const body = inlineMarkdownToPlainText(bullet[2] ?? "", resolveItemTitle);
      if (body) pushLine(`${indent}• ${body}`);
      prevWasPlainParagraph = false;
      continue;
    }

    // Ordered lists (`1. `, `2) `)
    const ordered = ORDERED_LIST_RE.exec(contentLine);
    if (ordered) {
      const indent = normalizeIndent(ordered[1] ?? "");
      const num = ordered[2] ?? "1.";
      const body = inlineMarkdownToPlainText(ordered[3] ?? "", resolveItemTitle);
      if (body) pushLine(`${indent}${num} ${body}`);
      prevWasPlainParagraph = false;
      continue;
    }

    // GFM tables: drop separator rows and join cell values cleanly
    const contentTrimmed = contentLine.trim();
    if (contentTrimmed.startsWith("|") || contentTrimmed.endsWith("|")) {
      if (TABLE_SEP_RE.test(contentTrimmed)) {
        prevWasPlainParagraph = false;
        continue;
      }
      const cells = splitTableRowCells(contentTrimmed)
        .map((cell) => inlineMarkdownToPlainText(cell, resolveItemTitle))
        .filter(Boolean);
      if (cells.length > 0) pushLine(cells.join(", "));
      prevWasPlainParagraph = false;
      continue;
    }

    // Regular text line
    const plain = inlineMarkdownToPlainText(contentLine, resolveItemTitle);
    if (plain) {
      pushLine(plain);
      prevWasPlainParagraph = bqCount === 0;
    } else {
      prevWasPlainParagraph = false;
    }
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === "") {
    outLines.pop();
  }
  const result = outLines.join("\n").trim();
  return maxLength !== undefined ? truncateUtf16Safe(result, maxLength) : result;
}

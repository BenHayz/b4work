import { normalizeWikiTarget } from "./wikiLinks.ts";

/** Valid item ID or prefix in a mention: 6–36 hex/hyphen characters. */
export const ITEM_MENTION_ID_RE = /^[0-9a-f][0-9a-f-]{5,35}$/i;

/** Legacy inline-code item mention content: `task:1234abcd`. */
export const ITEM_MENTION_RE = /^task:([0-9a-f][0-9a-f-]{5,35})$/i;

/** Readable URI scheme for item mentions: `b4work://item/<id>`. */
export const B4WORK_ITEM_URI_RE = /^b4work:\/\/item\/([0-9a-f][0-9a-f-]{5,35})$/i;

export interface ExtractedItemMention {
  /** Full raw match in source Markdown. */
  raw: string;
  /** `"link"` for `[Title](b4work://item/<id>)`, `"legacy"` for `` `task:<id>` ``. */
  kind: "link" | "legacy";
  /** Item ID or prefix as written. */
  id: string;
  /** Lowercased item ID or prefix for matching. */
  normalizedId: string;
  /** Unescaped embedded label for `"link"` mentions, or `null` when absent. */
  label: string | null;
  /** Inclusive start offset in the source string. */
  start: number;
  /** Exclusive end offset in the source string. */
  end: number;
}

/** Extracts the item ID/prefix from a `b4work://item/<id>` URI, or `null` if invalid. */
export function parseItemMentionHref(rawHref: string): string | null {
  let clean = "";
  for (let i = 0; i < rawHref.length; i += 1) {
    const code = rawHref.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    clean += rawHref[i] ?? "";
  }
  const trimmed = clean.trim();
  const unwrapped =
    trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
  return B4WORK_ITEM_URI_RE.exec(unwrapped)?.[1] ?? null;
}

/** Extracts the item ID/prefix from legacy inline code content `task:<id>`. */
export function parseLegacyItemMentionCode(code: string): string | null {
  return ITEM_MENTION_RE.exec(code.trim())?.[1] ?? null;
}

/** Checks whether a mention ID or prefix matches a full item ID. */
export function itemMentionMatchesId(mentionId: string, fullItemId: string): boolean {
  const needle = mentionId.trim().toLowerCase();
  const target = fullItemId.trim().toLowerCase();
  return needle.length >= 6 && needle.length <= target.length && target.startsWith(needle);
}

/** Formats a readable Markdown item mention: `[Title](b4work://item/<id>)`. */
export function formatItemMention(title: string, id: string): string {
  const cleanTitle = title.replace(/\s+/g, " ").trim() || "Item";
  const escaped = cleanTitle.replace(/\\/g, "\\\\").replace(/([[\]])/g, "\\$1");
  return `[${escaped}](b4work://item/${id.trim()})`;
}

/** Unescapes Markdown backslash escapes inside a link label. */
function unescapeLinkLabel(raw: string): string {
  return raw
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when index `pos` is preceded by an odd number of backslashes in `text`. */
function isEscaped(text: string, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/**
 * Extracts all item mentions (`[Title](b4work://item/<id>)` and legacy `` `task:<id>` ``) from
 * Markdown in linear O(n) time, ignoring fenced code blocks and non-mention inline code spans.
 */
export function extractItemMentions(markdown: string): ExtractedItemMention[] {
  if (!markdown) return [];
  if (
    !markdown.includes("b4work://item/") &&
    !markdown.includes("task:") &&
    !markdown.includes("TASK:")
  ) {
    // Fast case-insensitive check before full scan
    const lower = markdown.toLowerCase();
    if (!lower.includes("b4work://item/") && !lower.includes("task:")) return [];
  }

  const results: ExtractedItemMention[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let activeBqPrefixCount = 0;

  let lineStart = 0;
  const totalLen = markdown.length;

  while (lineStart < totalLen) {
    let lineEnd = markdown.indexOf("\n", lineStart);
    const nextLineStart = lineEnd === -1 ? totalLen : lineEnd + 1;
    if (lineEnd === -1) lineEnd = totalLen;
    const contentEnd =
      lineEnd > lineStart && markdown.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = markdown.slice(lineStart, contentEnd);

    // Track CommonMark fenced code blocks (including blockquote-nested fences)
    let bqCount = 0;
    let stripped = line;
    for (;;) {
      const bqMatch = /^[ ]{0,3}>[ ]?/.exec(stripped);
      if (!bqMatch) break;
      bqCount += 1;
      stripped = stripped.slice(bqMatch[0].length);
    }

    if (inFence && activeBqPrefixCount > 0 && bqCount < activeBqPrefixCount) {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      activeBqPrefixCount = 0;
    }

    if (!inFence) {
      const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(stripped);
      if (open?.[1]) {
        const marker = open[1];
        const rest = stripped.slice(open[0].length);
        if (!(marker[0] === "`" && rest.includes("`"))) {
          inFence = true;
          fenceChar = marker[0] ?? "`";
          fenceLen = marker.length;
          activeBqPrefixCount = bqCount;
          lineStart = nextLineStart;
          continue;
        }
      }
    } else {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(stripped);
      if (close?.[1] && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        activeBqPrefixCount = 0;
      }
      lineStart = nextLineStart;
      continue;
    }

    let i = 0;
    const len = line.length;
    while (i < len) {
      // Inline code span: either a legacy `task:<id>` mention (single backtick) or skipped code
      if (line[i] === "`" && !isEscaped(line, i)) {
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
          if (tickLen === 1) {
            const inner = line.slice(i + 1, closeIdx);
            const id = ITEM_MENTION_RE.exec(inner)?.[1];
            if (id) {
              const start = lineStart + i;
              const end = lineStart + closeIdx + 1;
              results.push({
                raw: markdown.slice(start, end),
                kind: "legacy",
                id,
                normalizedId: id.toLowerCase(),
                label: null,
                start,
                end,
              });
            }
          }
          i = closeIdx + tickLen;
          continue;
        }
        i += tickLen;
        continue;
      }

      // Markdown link `[Label](b4work://item/<id>)` (skip images `![...]` and escaped `\[`)
      if (
        line[i] === "[" &&
        !isEscaped(line, i) &&
        !(i > 0 && line[i - 1] === "!" && !isEscaped(line, i - 1))
      ) {
        let depth = 1;
        let j = i + 1;
        const labelLimit = Math.min(len, i + 500);
        let closeBracket = -1;
        while (j < labelLimit) {
          const ch = line[j];
          if (ch === "\\" && j + 1 < labelLimit) {
            j += 2;
            continue;
          }
          if (ch === "[") depth += 1;
          else if (ch === "]") {
            depth -= 1;
            if (depth === 0) {
              closeBracket = j;
              break;
            }
          }
          j += 1;
        }
        if (closeBracket !== -1 && line[closeBracket + 1] === "(") {
          const destStart = closeBracket + 2;
          const closeParen = line.indexOf(")", destStart);
          if (closeParen !== -1 && closeParen - destStart <= 120) {
            const rawDest = line.slice(destStart, closeParen).trim();
            // Strip optional link title after whitespace if present: `b4work://item/abc "Title"`
            const destToken = rawDest.startsWith("<")
              ? rawDest.slice(0, rawDest.indexOf(">") + 1)
              : (rawDest.split(/[ \t]/, 1)[0] ?? "");
            const id = parseItemMentionHref(destToken);
            if (id) {
              const rawLabel = line.slice(i + 1, closeBracket);
              const label = unescapeLinkLabel(rawLabel) || null;
              const start = lineStart + i;
              const end = lineStart + closeParen + 1;
              results.push({
                raw: markdown.slice(start, end),
                kind: "link",
                id,
                normalizedId: id.toLowerCase(),
                label,
                start,
                end,
              });
              i = closeParen + 1;
              continue;
            }
          }
        }
      }

      i += 1;
    }

    lineStart = nextLineStart;
  }

  return results;
}

/**
 * Rewrites item mentions in Markdown using a caller-supplied transform.
 * Returning `null` (or the original `mention.raw`) leaves that mention untouched.
 */
export function rewriteItemMentions(
  markdown: string,
  transform: (mention: ExtractedItemMention) => string | null,
): { content: string; replacements: number } {
  const mentions = extractItemMentions(markdown);
  if (mentions.length === 0) return { content: markdown, replacements: 0 };

  let out = "";
  let cursor = 0;
  let replacements = 0;

  for (const mention of mentions) {
    const next = transform(mention);
    if (next !== null && next !== mention.raw) {
      out += markdown.slice(cursor, mention.start) + next;
      cursor = mention.end;
      replacements += 1;
    }
  }

  if (replacements === 0) return { content: markdown, replacements: 0 };
  out += markdown.slice(cursor);
  return { content: out, replacements };
}

/**
 * Rewrites item mention IDs according to `idMap` (`oldFullId -> newFullId`).
 * Matches both full IDs and unique 6–36 char prefixes without colliding with non-remapped IDs
 * in `allKnownIds`. Preserves embedded labels on `b4work://item/` links and preserves legacy
 * `` `task:` `` syntax (updating its ID/prefix to the new item).
 */
export function rewriteItemMentionIds(
  markdown: string,
  idMap: ReadonlyMap<string, string>,
  allKnownIds?: ReadonlySet<string>,
): { content: string; replacements: number } {
  if (!markdown || idMap.size === 0) return { content: markdown, replacements: 0 };
  const lowerMap = new Map<string, string>();
  for (const [oldId, newId] of idMap) {
    lowerMap.set(oldId.toLowerCase(), newId);
  }
  const lowerKnown = allKnownIds
    ? new Set(Array.from(allKnownIds, (id) => id.toLowerCase()))
    : null;

  const resolveRemappedId = (mentionIdLower: string): string | null => {
    const exact = lowerMap.get(mentionIdLower);
    if (exact) return exact;
    let matchedNewId: string | null = null;
    for (const [oldLower, newId] of lowerMap) {
      if (oldLower.startsWith(mentionIdLower)) {
        if (matchedNewId !== null && matchedNewId !== newId) {
          // Ambiguous prefix matching multiple remapped items: leave untouched
          return null;
        }
        matchedNewId = newId;
      }
    }
    if (!matchedNewId) return null;
    // Also ensure prefix does not match a non-remapped item in the same file
    if (lowerKnown) {
      for (const known of lowerKnown) {
        if (!lowerMap.has(known) && known.startsWith(mentionIdLower)) {
          return null;
        }
      }
    }
    return matchedNewId;
  };

  return rewriteItemMentions(markdown, (mention) => {
    const newId = resolveRemappedId(mention.normalizedId);
    if (!newId) return null;
    if (mention.kind === "legacy") {
      const nextId =
        mention.id.length <= 8 ? newId.slice(0, Math.max(8, mention.id.length)) : newId;
      return `\`task:${nextId}\``;
    }
    // Replace only the ID inside `b4work://item/<oldId>` while preserving exact label formatting
    const replaced = mention.raw.replace(
      /(b4work:\/\/item\/)[0-9a-f][0-9a-f-]{5,35}/i,
      `$1${newId}`,
    );
    return replaced;
  });
}

/**
 * Replaces `[[Target]]` (or `[[Target|Alias]]`) wiki links matching `targetTitle` with a readable
 * item mention `[Title](b4work://item/<id>)`, ignoring fenced code blocks and inline code spans.
 */
export function replaceWikiLinkWithItemMention(
  markdown: string,
  targetTitle: string,
  item: { id: string; title: string },
): { content: string; replacements: number } {
  const wantedNorm = normalizeWikiTarget(targetTitle);
  if (!markdown || !wantedNorm || !markdown.includes("[[")) {
    return { content: markdown, replacements: 0 };
  }

  const rawLines: string[] = [];
  let start = 0;
  for (let i = 0; i < markdown.length; i += 1) {
    if (markdown.charCodeAt(i) === 10) {
      rawLines.push(markdown.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < markdown.length) rawLines.push(markdown.slice(start));

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let activeBqPrefixCount = 0;
  let replacements = 0;
  const outLines: string[] = [];

  for (const rawLine of rawLines) {
    const cleanForFence = rawLine.endsWith("\r\n")
      ? rawLine.slice(0, -2)
      : rawLine.endsWith("\n")
        ? rawLine.slice(0, -1)
        : rawLine;
    let bqCount = 0;
    let stripped = cleanForFence;
    for (;;) {
      const bqMatch = /^[ ]{0,3}>[ ]?/.exec(stripped);
      if (!bqMatch) break;
      bqCount += 1;
      stripped = stripped.slice(bqMatch[0].length);
    }

    if (inFence && activeBqPrefixCount > 0 && bqCount < activeBqPrefixCount) {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      activeBqPrefixCount = 0;
    }

    if (!inFence) {
      const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(stripped);
      if (open?.[1]) {
        const marker = open[1];
        const rest = stripped.slice(open[0].length);
        if (!(marker[0] === "`" && rest.includes("`"))) {
          inFence = true;
          fenceChar = marker[0] ?? "`";
          fenceLen = marker.length;
          activeBqPrefixCount = bqCount;
          outLines.push(rawLine);
          continue;
        }
      }
    } else {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(stripped);
      if (close?.[1] && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        activeBqPrefixCount = 0;
      }
      outLines.push(rawLine);
      continue;
    }

    if (!rawLine.includes("[[")) {
      outLines.push(rawLine);
      continue;
    }

    let out = "";
    let i = 0;
    const len = rawLine.length;
    while (i < len) {
      if (rawLine[i] === "`") {
        let tickLen = 0;
        while (i + tickLen < len && rawLine[i + tickLen] === "`") tickLen += 1;
        const closeSeq = "`".repeat(tickLen);
        let searchFrom = i + tickLen;
        let closeIdx = -1;
        while (searchFrom < len) {
          const idx = rawLine.indexOf(closeSeq, searchFrom);
          if (idx === -1) break;
          const beforeOk = idx === 0 || rawLine[idx - 1] !== "`";
          const afterOk = idx + tickLen >= len || rawLine[idx + tickLen] !== "`";
          if (beforeOk && afterOk) {
            closeIdx = idx;
            break;
          }
          searchFrom = idx + 1;
        }
        if (closeIdx !== -1) {
          out += rawLine.slice(i, closeIdx + tickLen);
          i = closeIdx + tickLen;
          continue;
        }
        out += closeSeq;
        i += tickLen;
        continue;
      }

      if (rawLine[i] === "[" && rawLine[i + 1] === "[" && !isEscaped(rawLine, i)) {
        if (rawLine[i + 2] === "[") {
          out += "[";
          i += 1;
          continue;
        }
        const scanEnd = Math.min(len, i + 422);
        let closePos = -1;
        for (let j = i + 2; j + 1 < scanEnd; j += 1) {
          const ch = rawLine[j];
          if (ch === "[" || ch === "\n" || ch === "\r") break;
          if (ch === "]" && rawLine[j + 1] === "]") {
            closePos = j;
            break;
          }
        }
        if (closePos !== -1) {
          const inner = rawLine.slice(i + 2, closePos);
          let suffixIdx = inner.length;
          for (let k = 0; k < inner.length; k += 1) {
            const c = inner[k];
            if (c === "#" || c === "|" || (c === "\\" && inner[k + 1] === "|")) {
              suffixIdx = k;
              break;
            }
          }
          const rawTarget = inner.slice(0, suffixIdx).trim();
          if (rawTarget.length > 0 && normalizeWikiTarget(rawTarget) === wantedNorm) {
            out += formatItemMention(item.title, item.id);
            replacements += 1;
            i = closePos + 2;
            continue;
          }
          out += rawLine.slice(i, closePos + 2);
          i = closePos + 2;
          continue;
        }
      }

      out += rawLine[i] ?? "";
      i += 1;
    }
    outLines.push(out);
  }

  return { content: replacements > 0 ? outLines.join("") : markdown, replacements };
}

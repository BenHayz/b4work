import { type ExtractedItemMention, extractItemMentions } from "./itemMentions.ts";
import { countOf } from "./words.ts";

/** With more than this, finding what two lists share takes too long */
const MOST_COMPARISONS = 160_000;

/** How many lines that stayed the same show before and after a change. */
export const DIFF_CONTEXT_LINES = 2;

/** Maximum UTF-8 byte length per side for sending full before/after texts on approval cards. */
export const MAX_PROPOSAL_TEXT_DIFF_BYTES = 200 * 1024;

export interface SharedParts {
  /** Places in the first and the second list. What is between two pairs is different. */
  pairs: [number, number][];
  /** The middle of both lists was too long to compare, so it counts as different */
  isRough: boolean;
}

/** Finds what two lists have in common, in the same order in both. */
export function sharedParts<T>(
  first: readonly T[],
  second: readonly T[],
  isSame: (a: T, b: T) => boolean = Object.is,
): SharedParts {
  const same = (i: number, j: number) => isSame(first[i] as T, second[j] as T);
  const shorter = Math.min(first.length, second.length);
  let start = 0;
  while (start < shorter && same(start, start)) start += 1;
  let end = 0;
  while (end < shorter - start && same(first.length - 1 - end, second.length - 1 - end)) end += 1;

  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i += 1) pairs.push([i, i]);
  const rows = first.length - start - end;
  const columns = second.length - start - end;
  const isRough = rows * columns > MOST_COMPARISONS;
  if (!isRough) {
    // How many parts are the same from each place on
    const counts = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
    const count = (i: number, j: number) => counts[i]?.[j] ?? 0;
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = columns - 1; j >= 0; j -= 1) {
        const row = counts[i] as Uint32Array;
        row[j] = same(start + i, start + j)
          ? count(i + 1, j + 1) + 1
          : Math.max(count(i + 1, j), count(i, j + 1));
      }
    }
    for (let i = 0, j = 0; i < rows && j < columns; ) {
      if (same(start + i, start + j)) pairs.push([start + i++, start + j++]);
      else if (count(i + 1, j) >= count(i, j + 1)) i += 1;
      else j += 1;
    }
  }
  for (let i = end; i > 0; i -= 1) pairs.push([first.length - i, second.length - i]);
  return { pairs, isRough };
}

export interface DiffLine {
  kind: "same" | "add" | "remove";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface LineDiffStats {
  /** Number of separate changed places (contiguous runs of added/removed lines). */
  places: number;
  added: number;
  removed: number;
  /** The texts were too long to compare every line */
  truncated: boolean;
}

export interface LineDiffResult extends LineDiffStats {
  lines: DiffLine[];
}

export interface DiffPart {
  key: string;
  lines: DiffLine[];
  /** Lines that stayed the same, far from any change */
  isHidden: boolean;
}

/** One contiguous run of removed and/or added lines in a line diff. */
export interface DiffHunk {
  /** Stable key for this changed run within a diff. */
  key: string;
  /** Key of the first line (`${oldLine}-${newLine}`) for matching back to grouped parts. */
  firstLineKey: string;
  /** 0-based start line index in `oldText` (inclusive). */
  oldStart: number;
  /** 0-based end line index in `oldText` (exclusive). */
  oldEnd: number;
  /** 0-based start line index in `newText` (inclusive). */
  newStart: number;
  /** 0-based end line index in `newText` (exclusive). */
  newEnd: number;
  /** The contiguous removed and/or added lines in this hunk. */
  lines: DiffLine[];
  /** Replacement lines from `newText` to substitute for `oldText[oldStart..oldEnd]`. */
  newLines: string[];
}

export type DiffPartSegment =
  | { kind: "same"; key: string; lines: DiffLine[] }
  | { kind: "hunk"; key: string; hunk: DiffHunk; lines: DiffLine[]; complete: boolean };

function splitLines(text: string): string[] {
  return text ? text.replaceAll("\r\n", "\n").split("\n") : [];
}

/** The lines of two texts, with those that are only in one of them. */
export function computeLineDiff(oldText: string, newText: string): LineDiffResult {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  const { pairs, isRough } = sharedParts(before, after);

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...pairs, [before.length, after.length] as const]) {
    for (; i < nextI; i += 1) {
      lines.push({ kind: "remove", text: before[i] ?? "", oldLine: i + 1, newLine: null });
    }
    for (; j < nextJ; j += 1) {
      lines.push({ kind: "add", text: after[j] ?? "", oldLine: null, newLine: j + 1 });
    }
    if (i < before.length || j < after.length) {
      i += 1;
      j += 1;
      lines.push({ kind: "same", text: after[j - 1] ?? "", oldLine: i, newLine: j });
    }
  }

  let places = 0;
  let inChange = false;
  for (const line of lines) {
    if (line.kind === "same") {
      inChange = false;
    } else if (!inChange) {
      places += 1;
      inChange = true;
    }
  }

  return {
    lines,
    places,
    added: after.length - pairs.length,
    removed: before.length - pairs.length,
    truncated: isRough,
  };
}

/** Groups diff lines so unchanged stretches far from any change fold into a single entry. */
export function groupDiffParts(
  lines: readonly DiffLine[],
  context = DIFF_CONTEXT_LINES,
): DiffPart[] {
  const near = new Set<number>();
  lines.forEach(({ kind }, index) => {
    if (kind === "same") return;
    for (let i = index - context; i <= index + context; i += 1) near.add(i);
  });
  const parts: DiffPart[] = [];
  lines.forEach((line, index) => {
    const isHidden = !near.has(index);
    const last = parts.at(-1);
    if (last?.isHidden === isHidden) {
      last.lines.push(line);
    } else {
      parts.push({ key: `${line.oldLine}-${line.newLine}`, lines: [line], isHidden });
    }
  });
  return parts;
}

const diffLineKey = (line: DiffLine) => `${line.oldLine}-${line.newLine}`;

/** Extracts each contiguous changed run (hunk) from `computeLineDiff(oldText, newText).lines`. */
export function extractDiffHunks(lines: readonly DiffLine[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let lastOldLine = 0;
  let lastNewLine = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] as DiffLine;
    if (line.kind === "same") {
      if (line.oldLine !== null) lastOldLine = line.oldLine;
      if (line.newLine !== null) lastNewLine = line.newLine;
      i += 1;
      continue;
    }

    const hunkLines: DiffLine[] = [];
    const newLines: string[] = [];
    let firstOld: number | null = null;
    let endOld: number | null = null;
    let firstNew: number | null = null;
    let endNew: number | null = null;

    while (i < lines.length && lines[i]?.kind !== "same") {
      const cur = lines[i] as DiffLine;
      hunkLines.push(cur);
      if (cur.kind === "remove" && cur.oldLine !== null) {
        if (firstOld === null) firstOld = cur.oldLine;
        endOld = cur.oldLine;
        lastOldLine = cur.oldLine;
      } else if (cur.kind === "add" && cur.newLine !== null) {
        if (firstNew === null) firstNew = cur.newLine;
        endNew = cur.newLine;
        lastNewLine = cur.newLine;
        newLines.push(cur.text);
      }
      i += 1;
    }

    const oldStart = firstOld !== null ? firstOld - 1 : lastOldLine;
    const oldEnd = endOld !== null ? endOld : oldStart;
    const newStart = firstNew !== null ? firstNew - 1 : lastNewLine;
    const newEnd = endNew !== null ? endNew : newStart;
    const first = hunkLines[0] as DiffLine;

    hunks.push({
      key: `${oldStart}-${oldEnd}-${newStart}-${newEnd}`,
      firstLineKey: diffLineKey(first),
      oldStart,
      oldEnd,
      newStart,
      newEnd,
      lines: hunkLines,
      newLines,
    });
  }

  return hunks;
}

/**
 * Applies a single `DiffHunk` (computed from `computeLineDiff(oldText, newText)`) onto `oldText`,
 * leaving every other part of `oldText` untouched.
 */
export function applyDiffHunk(oldText: string, hunk: DiffHunk): string {
  const lines = splitLines(oldText);
  const start = Math.max(0, Math.min(hunk.oldStart, lines.length));
  const end = Math.max(start, Math.min(hunk.oldEnd, lines.length));
  return [...lines.slice(0, start), ...hunk.newLines, ...lines.slice(end)].join("\n");
}

/** Splits a visible `DiffPart` into alternating unchanged stretches and actionable `DiffHunk`s. */
export function splitDiffPartSegments(
  lines: readonly DiffLine[],
  hunksByFirstLineKey: ReadonlyMap<string, DiffHunk>,
): DiffPartSegment[] {
  const segments: DiffPartSegment[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] as DiffLine;
    if (line.kind === "same") {
      const sameLines: DiffLine[] = [];
      while (i < lines.length && lines[i]?.kind === "same") {
        sameLines.push(lines[i] as DiffLine);
        i += 1;
      }
      const first = sameLines[0] as DiffLine;
      segments.push({ kind: "same", key: `same-${diffLineKey(first)}`, lines: sameLines });
      continue;
    }

    const changeLines: DiffLine[] = [];
    while (i < lines.length && lines[i]?.kind !== "same") {
      changeLines.push(lines[i] as DiffLine);
      i += 1;
    }
    const first = changeLines[0] as DiffLine;
    const firstKey = diffLineKey(first);
    const hunk = hunksByFirstLineKey.get(firstKey);
    if (hunk) {
      segments.push({
        kind: "hunk",
        key: hunk.key,
        hunk,
        lines: changeLines,
        complete: changeLines.length === hunk.lines.length,
      });
    } else {
      segments.push({ kind: "same", key: `lines-${firstKey}`, lines: changeLines });
    }
  }

  return segments;
}

/**
 * Plain-language summary of a line-by-line text change, e.g.:
 * "3 places changed, 85 lines removed, 2 added"
 * "1 place changed, 1 line removed, 1 added"
 * "1 place changed, 5 lines removed"
 */
export function formatLineDiffSummary(stats: LineDiffStats): string | null {
  if (stats.places === 0 || (stats.removed === 0 && stats.added === 0)) return null;
  const parts = [`${countOf(stats.places, "place")} changed`];
  if (stats.removed > 0) parts.push(`${countOf(stats.removed, "line")} removed`);
  if (stats.added > 0) {
    parts.push(
      stats.removed > 0 ? `${stats.added} added` : `${countOf(stats.added, "line")} added`,
    );
  }
  return parts.join(", ");
}

/**
 * If `after` leaves all existing lines of `before` untouched and only appends new content
 * on new line(s) at the end, returns the appended text (without leading blank lines or trailing
 * whitespace). Otherwise returns null.
 */
export function extractPureAppend(before: string, after: string): string | null {
  const normBefore = before.replaceAll("\r\n", "\n");
  const normAfter = after.replaceAll("\r\n", "\n");
  const trimmedBefore = normBefore.replace(/[ \t\n]+$/, "");
  if (!trimmedBefore) return null;
  if (!normAfter.startsWith(trimmedBefore)) return null;
  const tail = normAfter.slice(trimmedBefore.length);
  if (!/^[ \t]*\n/.test(tail)) return null;
  const added = tail.replace(/^(?:[ \t]*\n)+/, "").replace(/[ \t\n]+$/, "");
  return added.length > 0 ? added : null;
}

export interface FindReplaceInput {
  find: string;
  replaceWith: string;
  everywhere?: boolean;
}

export type FindReplaceResult =
  | {
      ok: true;
      content: string;
      replacements: number;
      /** Unique resulting full lines (in document order, up to 10) after applying the edit. */
      lines: string[];
    }
  | {
      ok: false;
      reason: "empty_find" | "not_found" | "multiple_matches";
      count: number;
    };

const MAX_REPORTED_LINES = 10;
const MAX_REPORTED_LINE_CHARS = 300;

function clipReportedLine(raw: string): string {
  const clean = raw.replace(/\r$/, "");
  if (clean.length <= MAX_REPORTED_LINE_CHARS) return clean;
  return `${clean.slice(0, MAX_REPORTED_LINE_CHARS - 1)}…`;
}

function mentionIdsEquivalent(sourceId: string, findId: string): boolean {
  if (sourceId.length < 6 || findId.length < 6) return false;
  return sourceId === findId || sourceId.startsWith(findId) || findId.startsWith(sourceId);
}

/**
 * Extracts link mentions line-by-line (ignoring multi-line fence state) so a `find` snippet that
 * starts at a closing code fence line still recognizes real item mentions that follow it.
 * Matching still runs strictly against full-document fence-aware `sourceMentions`.
 */
function extractLinkMentionsLineByLine(needle: string): ExtractedItemMention[] {
  const results: ExtractedItemMention[] = [];
  let lineStart = 0;
  while (lineStart < needle.length) {
    const nl = needle.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? needle.length : nl;
    const contentEnd =
      lineEnd > lineStart && needle.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = needle.slice(lineStart, contentEnd);
    for (const mention of extractItemMentions(line)) {
      if (mention.kind === "link") {
        results.push({
          ...mention,
          start: lineStart + mention.start,
          end: lineStart + mention.end,
        });
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return results;
}

function matchMentionTemplateSpans(
  source: string,
  needle: string,
  sourceMentions: readonly ExtractedItemMention[],
  sourceMentionByStart: ReadonlyMap<number, ExtractedItemMention>,
  findMentions: readonly ExtractedItemMention[],
): Array<[number, number]> {
  if (findMentions.length === 0) return [];
  const literals: string[] = [];
  let cursor = 0;
  for (const mention of findMentions) {
    literals.push(needle.slice(cursor, mention.start));
    cursor = mention.end;
  }
  literals.push(needle.slice(cursor));

  const lead = literals[0] ?? "";
  const tail = literals[findMentions.length] ?? "";
  const firstFind = findMentions[0] as ExtractedItemMention;
  const spans: Array<[number, number]> = [];
  let minStart = 0;

  for (const firstSource of sourceMentions) {
    if (!mentionIdsEquivalent(firstSource.normalizedId, firstFind.normalizedId)) continue;
    const matchStart = firstSource.start - lead.length;
    if (matchStart < minStart) continue;
    if (lead.length > 0 && !source.startsWith(lead, matchStart)) continue;

    let currentSource = firstSource;
    let matched = true;
    for (let j = 1; j < findMentions.length; j += 1) {
      const between = literals[j] ?? "";
      const pos = currentSource.end;
      if (between.length > 0 && !source.startsWith(between, pos)) {
        matched = false;
        break;
      }
      const nextStart = pos + between.length;
      const nextSource = sourceMentionByStart.get(nextStart);
      const nextFind = findMentions[j] as ExtractedItemMention;
      if (!nextSource || !mentionIdsEquivalent(nextSource.normalizedId, nextFind.normalizedId)) {
        matched = false;
        break;
      }
      currentSource = nextSource;
    }
    if (!matched) continue;

    const afterLast = currentSource.end;
    if (tail.length > 0 && !source.startsWith(tail, afterLast)) continue;
    const matchEnd = afterLast + tail.length;
    spans.push([matchStart, matchEnd]);
    minStart = matchEnd;
  }

  return spans;
}

function findMentionAwareSpans(
  source: string,
  needle: string,
  sourceMentions: readonly ExtractedItemMention[],
  sourceMentionByStart: ReadonlyMap<number, ExtractedItemMention>,
): Array<[number, number]> {
  const linkMentions = extractItemMentions(needle).filter((m) => m.kind === "link");
  const spans = matchMentionTemplateSpans(
    source,
    needle,
    sourceMentions,
    sourceMentionByStart,
    linkMentions,
  );
  if (spans.length > 0) return spans;
  if (
    (needle.includes("```") || needle.includes("~~~")) &&
    needle.toLowerCase().includes("b4work://item/")
  ) {
    const lineMentions = extractLinkMentionsLineByLine(needle);
    if (lineMentions.length > linkMentions.length) {
      return matchMentionTemplateSpans(
        source,
        needle,
        sourceMentions,
        sourceMentionByStart,
        lineMentions,
      );
    }
  }
  return [];
}

/**
 * Applies a literal substring replacement to `source` without regex or `$&` interpretation.
 * When literal matching finds nothing, falls back cleanly to matching equivalent item mentions by
 * item ID (so text copied from agent responses with expanded legacy `` `task:<id>` `` or refreshed
 * `[Title](b4work://item/<id>)` mentions matches the stored Markdown span).
 * Fails cleanly when `find` is missing or matches more than once without `everywhere: true`.
 */
export function applyFindReplace(source: string, edit: FindReplaceInput): FindReplaceResult {
  let needle = edit.find;
  let replacement = edit.replaceWith;
  if (needle.length === 0) {
    return { ok: false, reason: "empty_find", count: 0 };
  }

  // Match CRLF-stored texts cleanly when the caller passes LF newlines
  if (!source.includes(needle) && source.includes("\r\n") && !needle.includes("\r")) {
    const crlfNeedle = needle.replaceAll("\n", "\r\n");
    if (source.includes(crlfNeedle)) {
      needle = crlfNeedle;
      replacement = replacement.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
    }
  }

  const spans: Array<[number, number]> = [];
  let cursor = 0;
  while (cursor <= source.length - needle.length) {
    const idx = source.indexOf(needle, cursor);
    if (idx === -1) break;
    spans.push([idx, idx + needle.length]);
    cursor = idx + needle.length;
  }

  if (spans.length === 0 && needle.toLowerCase().includes("b4work://item/")) {
    const sourceMentions = extractItemMentions(source);
    if (sourceMentions.length > 0) {
      const sourceMentionByStart = new Map(sourceMentions.map((m) => [m.start, m]));
      let fallbackSpans = findMentionAwareSpans(
        source,
        needle,
        sourceMentions,
        sourceMentionByStart,
      );
      if (fallbackSpans.length === 0 && source.includes("\r\n") && !needle.includes("\r")) {
        const crlfNeedle = needle.replaceAll("\n", "\r\n");
        fallbackSpans = findMentionAwareSpans(
          source,
          crlfNeedle,
          sourceMentions,
          sourceMentionByStart,
        );
        if (fallbackSpans.length > 0) {
          replacement = replacement.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
        }
      }
      spans.push(...fallbackSpans);
    }
  }

  if (spans.length === 0) {
    return { ok: false, reason: "not_found", count: 0 };
  }
  if (spans.length > 1 && !edit.everywhere) {
    return { ok: false, reason: "multiple_matches", count: spans.length };
  }

  const parts: string[] = [];
  const replacedSpans: Array<[number, number]> = [];
  let srcOffset = 0;
  let outOffset = 0;
  for (const [start, end] of spans) {
    const unchanged = source.slice(srcOffset, start);
    parts.push(unchanged);
    outOffset += unchanged.length;
    parts.push(replacement);
    replacedSpans.push([outOffset, outOffset + replacement.length]);
    outOffset += replacement.length;
    srcOffset = end;
  }
  parts.push(source.slice(srcOffset));
  const content = parts.join("");

  // Extract the resulting full line(s) containing each replacement, deduplicated by line start
  const seenLineStarts = new Set<number>();
  const lines: string[] = [];
  for (const [start, end] of replacedSpans) {
    if (lines.length >= MAX_REPORTED_LINES) break;
    let lineStart = start === 0 ? 0 : content.lastIndexOf("\n", start - 1) + 1;
    const endProbe = end > start ? end - 1 : start;
    const rawEnd = content.indexOf("\n", endProbe);
    const spanEnd = rawEnd === -1 ? content.length : rawEnd;
    while (lineStart <= spanEnd && lines.length < MAX_REPORTED_LINES) {
      const nextNl = content.indexOf("\n", lineStart);
      const lineEnd = nextNl === -1 ? content.length : nextNl;
      if (!seenLineStarts.has(lineStart)) {
        seenLineStarts.add(lineStart);
        lines.push(clipReportedLine(content.slice(lineStart, lineEnd)));
      }
      if (nextNl === -1 || nextNl >= spanEnd) break;
      lineStart = nextNl + 1;
    }
  }

  return {
    ok: true,
    content,
    replacements: spans.length,
    lines,
  };
}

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

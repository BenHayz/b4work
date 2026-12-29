import {
  computeLineDiff,
  type DiffHunk,
  type DiffLine,
  type DiffPart,
  extractDiffHunks,
  groupDiffParts,
  splitDiffPartSegments,
} from "@b4work/contracts/textDiff";
import { type ReactNode, useMemo, useState } from "react";

const keyOf = ({ oldLine, newLine }: DiffLine) => `${oldLine}-${newLine}`;

const STYLES = {
  same: { tag: "div", sign: "", className: "" },
  add: { tag: "ins", sign: "+", className: "bg-success/15 text-ink-primary" },
  remove: { tag: "del", sign: "−", className: "bg-danger/15" },
} as const;

function Line({ kind, text }: DiffLine) {
  const { tag: Tag, sign, className } = STYLES[kind];
  return (
    <Tag className={`flex gap-2 px-3 py-0.5 no-underline ${className}`}>
      <span aria-hidden="true" className="w-2 shrink-0 text-center">
        {sign}
      </span>
      <span className="b4-bidi min-w-0 flex-1 break-words whitespace-pre-wrap">{text || " "}</span>
    </Tag>
  );
}

/** What is different between two texts, line by line. A click shows what stayed the same. */
export function TextChanges({
  before,
  after,
  maxInitialLines,
  renderHunkAction,
}: {
  before: string;
  after: string;
  /** Fold long diffs after roughly this many visible rows, with a toggle to show all changes. */
  maxInitialLines?: number;
  /** Optional action (such as "Take this back") shown above each changed part. */
  renderHunkAction?: (hunk: DiffHunk, index: number) => ReactNode;
}) {
  const diffLines = useMemo(() => computeLineDiff(before, after).lines, [before, after]);
  const parts = useMemo(() => groupDiffParts(diffLines), [diffLines]);
  const hunks = useMemo(
    () => (renderHunkAction ? extractDiffHunks(diffLines) : []),
    [diffLines, renderHunkAction],
  );
  const hunksByFirstLineKey = useMemo(
    () => new Map(hunks.map((hunk) => [hunk.firstLineKey, hunk] as const)),
    [hunks],
  );
  const hunkIndexByKey = useMemo(
    () => new Map(hunks.map((hunk, index) => [hunk.key, index] as const)),
    [hunks],
  );
  const [opened, setOpened] = useState<readonly string[]>([]);
  const [showAll, setShowAll] = useState(false);

  const initialRowCount = useMemo(
    () => parts.reduce((sum, part) => sum + (part.isHidden ? 1 : part.lines.length), 0),
    [parts],
  );
  const isLong = maxInitialLines !== undefined && initialRowCount > maxInitialLines + 2;
  const isFolded = isLong && !showAll;

  const visibleParts = useMemo(() => {
    if (!isFolded || maxInitialLines === undefined) return parts;
    const sliced: DiffPart[] = [];
    let remaining = maxInitialLines;
    for (const part of parts) {
      if (remaining <= 0) break;
      if (part.isHidden) {
        sliced.push(part);
        remaining -= 1;
      } else if (part.lines.length <= remaining) {
        sliced.push(part);
        remaining -= part.lines.length;
      } else {
        sliced.push({ ...part, lines: part.lines.slice(0, remaining) });
        remaining = 0;
      }
    }
    return sliced;
  }, [parts, isFolded, maxInitialLines]);

  return (
    <div className="py-1 text-xs leading-relaxed text-ink-secondary">
      {visibleParts.map(({ key, lines, isHidden }) => {
        if (isHidden && !opened.includes(key)) {
          return (
            <button
              key={key}
              type="button"
              onClick={() => setOpened([...opened, key])}
              className="my-1 block w-full bg-surface-card px-3 py-1 text-left -outline-offset-2 hover:bg-surface-hover hover:text-ink-primary"
            >
              {lines.length === 1 ? "1 line" : `${lines.length} lines`} without changes
            </button>
          );
        }
        if (!renderHunkAction) {
          return lines.map((line) => <Line key={keyOf(line)} {...line} />);
        }
        return splitDiffPartSegments(lines, hunksByFirstLineKey).map((segment) =>
          segment.kind === "same" ? (
            segment.lines.map((line) => <Line key={keyOf(line)} {...line} />)
          ) : (
            <div
              key={segment.key}
              className="my-1.5 border-y border-border-subtle bg-surface-card/30"
            >
              {segment.complete && (
                <div className="flex items-center justify-end gap-2 border-b border-border-subtle/70 bg-surface-card/60 px-3 py-1">
                  {renderHunkAction(segment.hunk, hunkIndexByKey.get(segment.hunk.key) ?? 0)}
                </div>
              )}
              {segment.lines.map((line) => (
                <Line key={keyOf(line)} {...line} />
              ))}
            </div>
          ),
        );
      })}
      {isLong && (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-1 block w-full border-t border-border-subtle bg-surface-card px-3 py-1.5 text-left font-medium text-link -outline-offset-2 hover:bg-surface-hover"
        >
          {showAll ? "Show fewer changes" : "Show all changes"}
        </button>
      )}
    </div>
  );
}

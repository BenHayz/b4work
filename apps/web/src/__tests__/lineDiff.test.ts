import {
  applyDiffHunk,
  computeLineDiff,
  extractDiffHunks,
  extractPureAppend,
  formatLineDiffSummary,
  groupDiffParts,
  splitDiffPartSegments,
} from "@b4work/contracts/textDiff";
import {
  countMarkdownWords,
  countWords,
  formatSelectedWordCount,
  formatWordCount,
} from "@b4work/contracts/words";
import { describe, expect, it } from "vitest";

describe("computeLineDiff", () => {
  it("reports zero changes for identical or empty strings", () => {
    expect(computeLineDiff("", "")).toEqual({
      lines: [],
      places: 0,
      added: 0,
      removed: 0,
      truncated: false,
    });
    const same = computeLineDiff("# Title\nLine 1\nLine 2", "# Title\nLine 1\nLine 2");
    expect(same.places).toBe(0);
    expect(same.added).toBe(0);
    expect(same.removed).toBe(0);
    expect(same.lines).toHaveLength(3);
    expect(same.lines.every((l) => l.kind === "same")).toBe(true);
    expect(formatLineDiffSummary(same)).toBeNull();
  });

  it("computes minimal LCS adds, removes, places, and CRLF-normalized edits", () => {
    const res = computeLineDiff(
      "alpha\r\nbeta\r\ngamma\r\ndelta",
      "alpha\nbeta updated\ngamma\nepsilon\ndelta",
    );
    expect(res.truncated).toBe(false);
    expect(res.places).toBe(2);
    expect(res.removed).toBe(1);
    expect(res.added).toBe(2);
    expect(formatLineDiffSummary(res)).toBe("2 places changed, 1 line removed, 2 added");
    expect(res.lines.filter((l) => l.kind === "remove").map((l) => l.text)).toEqual(["beta"]);
    expect(res.lines.filter((l) => l.kind === "add").map((l) => l.text)).toEqual([
      "beta updated",
      "epsilon",
    ]);
  });

  it("formats crisp summaries and folds unchanged stretches into diff parts", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
    const after = [...lines];
    after[0] = "Line 1 edited";
    after.splice(9, 4);
    after.splice(after.length - 3, 3);
    const res = computeLineDiff(lines.join("\n"), after.join("\n"));
    expect(res.places).toBe(3);
    expect(res.removed).toBe(8);
    expect(res.added).toBe(1);
    expect(formatLineDiffSummary(res)).toBe("3 places changed, 8 lines removed, 1 added");

    const parts = groupDiffParts(res.lines);
    expect(parts.some((p) => p.isHidden && p.lines.length >= 3)).toBe(true);

    expect(formatLineDiffSummary({ places: 1, removed: 1, added: 1, truncated: false })).toBe(
      "1 place changed, 1 line removed, 1 added",
    );
    expect(formatLineDiffSummary({ places: 1, removed: 5, added: 0, truncated: false })).toBe(
      "1 place changed, 5 lines removed",
    );
    expect(formatLineDiffSummary({ places: 2, removed: 0, added: 3, truncated: false })).toBe(
      "2 places changed, 3 lines added",
    );
  });

  it("detects pure appends at the end without confusing inline edits", () => {
    expect(extractPureAppend("Line 1\nLine 2", "Line 1\nLine 2\n\nLine 3\nLine 4")).toBe(
      "Line 3\nLine 4",
    );
    expect(extractPureAppend("Line 1\nLine 2  \n", "Line 1\nLine 2  \nLine 3")).toBe("Line 3");
    expect(extractPureAppend("Line 1\nLine 2", "Line 1\nLine 2 inline")).toBeNull();
    expect(extractPureAppend("Line 1\nLine 2", "Line 1 edited\nLine 2\nLine 3")).toBeNull();
    expect(extractPureAppend("", "New text")).toBeNull();
  });

  it("falls back linearly on huge diverging documents without stalling", () => {
    const oldBig = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
    const newBig = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
    const t0 = performance.now();
    const res = computeLineDiff(oldBig, newBig);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(res.truncated).toBe(true);
    expect(res.places).toBe(1);
    expect(res.removed).toBe(600);
    expect(res.added).toBe(600);
  });

  it("extracts independent hunks and applies a single hunk without touching other parts", () => {
    const now = [
      "## First",
      "Updated intro today.",
      "",
      "## Second",
      "Today's rushed rewrite.",
      "",
      "## Third",
      "Closing notes.",
    ].join("\n");
    const yesterday = [
      "## First",
      "Original intro.",
      "",
      "## Second",
      "Yesterday's stronger paragraph.",
      "With a second sentence.",
      "",
      "## Third",
      "Closing notes.",
    ].join("\n");

    const diff = computeLineDiff(now, yesterday);
    const hunks = extractDiffHunks(diff.lines);
    expect(hunks).toHaveLength(2);

    // Take back ONLY the second section: the updated intro stays intact
    const afterSecond = applyDiffHunk(now, hunks[1] as (typeof hunks)[number]);
    expect(afterSecond).toBe(
      [
        "## First",
        "Updated intro today.",
        "",
        "## Second",
        "Yesterday's stronger paragraph.",
        "With a second sentence.",
        "",
        "## Third",
        "Closing notes.",
      ].join("\n"),
    );

    // Taking back a pure insertion at the top and a pure deletion in the middle
    const deletedDiff = computeLineDiff("Middle\nTail", "Top\nMiddle\nInserted\nTail");
    const deletedHunks = extractDiffHunks(deletedDiff.lines);
    expect(deletedHunks).toHaveLength(2);
    expect(applyDiffHunk("Middle\nTail", deletedHunks[0] as (typeof deletedHunks)[number])).toBe(
      "Top\nMiddle\nTail",
    );
    expect(applyDiffHunk("Middle\nTail", deletedHunks[1] as (typeof deletedHunks)[number])).toBe(
      "Middle\nInserted\nTail",
    );

    // Splitting grouped diff parts preserves exact hunk attribution
    const parts = groupDiffParts(diff.lines);
    const byFirstKey = new Map(hunks.map((h) => [h.firstLineKey, h] as const));
    const segments = parts.flatMap((part) => splitDiffPartSegments(part.lines, byFirstKey));
    expect(segments.filter((s) => s.kind === "hunk")).toHaveLength(2);
  });
});

describe("word counting for pages (#149)", () => {
  it("counts visible Markdown words without formatting markers, URLs, images, or comments", () => {
    const md = [
      "<!-- b4work:summary:start -->",
      "# The Wild Bees",
      "",
      "Visit [our guide](https://example.com/bees/info) or [[Hive Notes|notes about hives]].",
      "- [x] Check the smoker [Inspect hive](b4work://item/1234abcd-0000-4000-8000-000000000000)",
      "![Hive photo](/files/abc123/hive.png)",
      "",
      "| Hive | Count |",
      "| --- | --: |",
      "| North | 1,624 |",
      "",
      "> [!TIP] Keep calm",
      "> Smoke gently.",
      "",
      "---",
      "",
      "```ts",
      "const jars = 12;",
      "```",
    ].join("\n");

    // Words: The Wild Bees (3) + Visit our guide or notes about hives (7) +
    // Check the smoker Inspect hive (5) + Hive Count North 1,624 (4) +
    // Keep calm Smoke gently (4) + const jars 12 (3) = 26 words
    const counts = countMarkdownWords(md);
    expect(counts.words).toBe(26);
    expect(counts.characters).toBeGreaterThan(100);
    expect(countMarkdownWords("").words).toBe(0);
    expect(countMarkdownWords("---\n\n<!-- comment -->").words).toBe(0);
  });

  it("handles contractions, Unicode scripts, and formatted labels cleanly", () => {
    expect(countWords("Don't stop counting 1,624 words")).toBe(5);
    expect(countWords("Купить краску для дома")).toBe(4);
    expect(countWords("שלום עולם")).toBe(2);
    expect(formatWordCount(0)).toBe("0 words");
    expect(formatWordCount(1)).toBe("1 word");
    expect(formatWordCount(1624)).toBe("1,624 words");
    expect(formatSelectedWordCount(42, 1624)).toBe("42 of 1,624 words");
  });
});

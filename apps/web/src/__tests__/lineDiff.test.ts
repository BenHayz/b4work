import {
  computeLineDiff,
  extractPureAppend,
  formatLineDiffSummary,
  groupDiffParts,
} from "@b4work/contracts/textDiff";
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
});

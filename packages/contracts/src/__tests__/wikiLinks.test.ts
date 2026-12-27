import { describe, expect, it } from "vitest";
import {
  extractMarkdownChecklists,
  toggleMarkdownChecklistLine,
  uncheckChecklistBoxes,
} from "../wikiLinks.ts";

describe("uncheckChecklistBoxes", () => {
  it("resets checked unordered, ordered, nested, blockquoted, and empty task list boxes to unchecked", () => {
    const input = [
      "# Monthly close",
      "",
      "- [x] Download the statements",
      "- [X] Match the receipts",
      "  - [x] Verify bank fees",
      "\t- [X] Tab-indented sub-item",
      "* [x] Star bullet",
      "+ [X] Plus bullet",
      "1. [x] First numbered step",
      "2) [X] Second paren-numbered step",
      "> - [x] Quoted task",
      "> > * [X] Doubly quoted task",
      "- [x]",
      "- [X]   ",
      "- [ ] Already unchecked",
      "- Plain bullet",
    ].join("\n");

    const expected = [
      "# Monthly close",
      "",
      "- [ ] Download the statements",
      "- [ ] Match the receipts",
      "  - [ ] Verify bank fees",
      "\t- [ ] Tab-indented sub-item",
      "* [ ] Star bullet",
      "+ [ ] Plus bullet",
      "1. [ ] First numbered step",
      "2) [ ] Second paren-numbered step",
      "> - [ ] Quoted task",
      "> > * [ ] Doubly quoted task",
      "- [ ]",
      "- [ ]   ",
      "- [ ] Already unchecked",
      "- Plain bullet",
    ].join("\n");

    expect(uncheckChecklistBoxes(input)).toBe(expected);
    expect(extractMarkdownChecklists(expected).every((item) => !item.checked)).toBe(true);
  });

  it("leaves fenced code blocks, list-indented fences, indented code blocks, HTML comments, inline [x], and links untouched", () => {
    const input = [
      "- [x] Real box with inline `[x]` and [x] marker",
      "- [x](https://example.com/not-a-checkbox)",
      "Status: [x] done in prose",
      "",
      "```markdown",
      "- [x] Backtick fenced code",
      "1. [X] Ordered inside backtick fence",
      "```",
      "",
      "~~~md",
      "* [x] Tilde fenced code",
      "~~~",
      "",
      "    - [x] Four-space indented code block",
      "",
      "- Parent item",
      "  ```",
      "  - [x] List-indented code fence",
      "  ```",
      "",
      "> ```",
      "> - [x] Blockquote-nested fence",
      "> ```",
      "",
      "<!--",
      "- [x] Inside multiline HTML comment",
      "-->",
      "<!-- - [x] Inline HTML comment -->",
      "- [x] After comment with `<!--` inline code",
    ].join("\n");

    const expected = [
      "- [ ] Real box with inline `[x]` and [x] marker",
      "- [x](https://example.com/not-a-checkbox)",
      "Status: [x] done in prose",
      "",
      "```markdown",
      "- [x] Backtick fenced code",
      "1. [X] Ordered inside backtick fence",
      "```",
      "",
      "~~~md",
      "* [x] Tilde fenced code",
      "~~~",
      "",
      "    - [x] Four-space indented code block",
      "",
      "- Parent item",
      "  ```",
      "  - [x] List-indented code fence",
      "  ```",
      "",
      "> ```",
      "> - [x] Blockquote-nested fence",
      "> ```",
      "",
      "<!--",
      "- [x] Inside multiline HTML comment",
      "-->",
      "<!-- - [x] Inline HTML comment -->",
      "- [ ] After comment with `<!--` inline code",
    ].join("\n");

    expect(uncheckChecklistBoxes(input)).toBe(expected);
  });

  it("preserves CRLF endings and returns strings without checked boxes verbatim", () => {
    const crlf = "- [x] One\r\n- [ ] Two\r\n  - [X] Three\r\n";
    expect(uncheckChecklistBoxes(crlf)).toBe("- [ ] One\r\n- [ ] Two\r\n  - [ ] Three\r\n");

    const untouched = "Plain notes\n- [ ] Open item\n";
    expect(uncheckChecklistBoxes(untouched)).toBe(untouched);
    expect(uncheckChecklistBoxes("")).toBe("");
  });

  it("handles thousands of blockquote prefixes in linear time", () => {
    const deep = `${"> ".repeat(5000)}- [x] Deep quoted task`;
    const started = performance.now();
    const result = uncheckChecklistBoxes(deep);
    expect(performance.now() - started).toBeLessThan(200);
    expect(result).toBe(`${"> ".repeat(5000)}- [ ] Deep quoted task`);
  });
});

describe("toggleMarkdownChecklistLine", () => {
  it("toggles unordered, ordered, blockquoted, and CRLF checkboxes on the target line only", () => {
    const input = "- [ ] First\r\n> > - [x] Second\r\n>    > 1. [ ] Third\r\n";
    expect(toggleMarkdownChecklistLine(input, 1)).toBe(
      "- [x] First\r\n> > - [x] Second\r\n>    > 1. [ ] Third\r\n",
    );
    expect(toggleMarkdownChecklistLine(input, 2)).toBe(
      "- [ ] First\r\n> > - [ ] Second\r\n>    > 1. [ ] Third\r\n",
    );
    expect(toggleMarkdownChecklistLine(input, 3, true)).toBe(
      "- [ ] First\r\n> > - [x] Second\r\n>    > 1. [x] Third\r\n",
    );
  });

  it("completes in milliseconds on lines with 5,000 blockquote prefixes and no checkbox", () => {
    const adversarialNoBox = `${"> ".repeat(5000)}plain text without a checkbox`;
    const startedNoBox = performance.now();
    expect(toggleMarkdownChecklistLine(adversarialNoBox, 1)).toBe(adversarialNoBox);
    expect(performance.now() - startedNoBox).toBeLessThan(200);

    const adversarialWithBox = `${"> ".repeat(5000)}- [ ] nested task`;
    const startedWithBox = performance.now();
    expect(toggleMarkdownChecklistLine(adversarialWithBox, 1)).toBe(
      `${"> ".repeat(5000)}- [x] nested task`,
    );
    expect(performance.now() - startedWithBox).toBeLessThan(200);
  });
});

import { describe, expect, it } from "vitest";
import {
  extractMarkdownChecklists,
  extractMarkdownHeadings,
  extractWikiLinks,
  inPlainWords,
  normalizeWikiTarget,
  rewriteWikiLinks,
  stripCodeRegions,
  toggleMarkdownChecklistLine,
  uncheckChecklistBoxes,
} from "../wikiLinks.ts";
import { countMarkdownWords } from "../words.ts";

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

describe("HTML comments in code and safe HTML entity decoding", () => {
  it("does not wipe words after <!-- inside inline code spans or fenced code blocks", () => {
    const inlineMd = "Intro.\n\nUse `<!--` to start a comment.\n\nMore words here.";
    // Intro (1) + Use to start a comment (5) + More words here (3) = 9
    expect(countMarkdownWords(inlineMd).words).toBe(9);

    const doubleTickMd = "Start `` `<!--` `` end words.";
    // Start (1) + end (1) + words (1) = 3
    expect(countMarkdownWords(doubleTickMd).words).toBe(3);

    const fencedMd = [
      "Intro.",
      "",
      "```html",
      "<!-- unclosed snippet",
      "const x = 1;",
      "```",
      "",
      "After fence words.",
    ].join("\n");
    // Intro (1) + unclosed snippet (2) + const x 1 (3) + After fence words (3) = 9
    expect(countMarkdownWords(fencedMd).words).toBe(9);

    // Code fences inside real HTML comments must not swallow subsequent prose
    const commentedFenceMd = "Before.\n\n<!--\n```\n-->\n\nAfter comment words.";
    expect(countMarkdownWords(commentedFenceMd).words).toBe(4);
  });

  it("never leaks Object.prototype properties from named HTML entities", () => {
    expect(inPlainWords("Hello &toString; &constructor; &valueOf; &amp; world")).toBe(
      "Hello &toString; &constructor; &valueOf; & world",
    );
    // "&constructor;" must count as 1 word, NOT "function Object() { [native code] }" (4 words)
    expect(countMarkdownWords("&constructor; &toString; &valueOf;").words).toBe(3);
  });
});

describe("inPlainWords code-span protection (#284 bb858e90)", () => {
  it("protects inline code spans before HTML, comment, wiki-link, link, emphasis, and entity stripping", () => {
    expect(inPlainWords("`<span>`")).toBe("<span>");
    expect(inPlainWords("Use `<span>` and `<div>` tags")).toBe("Use <span> and <div> tags");
    expect(inPlainWords("Write `[[Page]]` or `[a](https://example.com)`")).toBe(
      "Write [[Page]] or [a](https://example.com)",
    );
    expect(inPlainWords("Start `<!--` comment and keep rest")).toBe(
      "Start <!-- comment and keep rest",
    );
    expect(inPlainWords("Run `foo *bar* _baz_ ~~qux~~` and `&amp;`")).toBe(
      "Run foo *bar* _baz_ ~~qux~~ and &amp;",
    );
    expect(inPlainWords("Double ticks `` `<span>` `` stay clean")).toBe(
      "Double ticks `<span>` stay clean",
    );
    expect(inPlainWords("**`foo_bar`** and [`<span>` docs](https://example.com)")).toBe(
      "foo_bar and <span> docs",
    );
    // Real HTML comments outside code are still stripped even when they contain backticks
    expect(inPlainWords("Before <!-- `hidden` --> after")).toBe("Before after");
  });

  it("preserves headings whose text is an HTML tag inside inline code", () => {
    const headings = extractMarkdownHeadings(
      "## `<span>`\n\n### `[[WikiLink]]` and `*stars*`\n\n## `<!--` comment",
    );
    expect(headings.map((h) => ({ level: h.level, text: h.text }))).toEqual([
      { level: 2, text: "<span>" },
      { level: 3, text: "[[WikiLink]] and *stars*" },
      { level: 2, text: "<!-- comment" },
    ]);
  });
});

describe("rewriteWikiLinks, stripCodeRegions, and extractWikiLinks code/URL boundaries (#284 bc765d5c, 56ad0b10)", () => {
  it("normalizes NFD and NFC wiki-link targets equivalently", () => {
    expect(normalizeWikiTarget("Mu\u0308ller")).toBe(normalizeWikiTarget("M\u00fcller"));
    expect(
      rewriteWikiLinks("See [[Mu\u0308ller]] and [[M\u00fcller]]", "Mu\u0308ller", "Miller"),
    ).toEqual({ content: "See [[Miller]] and [[Miller]]", replacements: 2 });
  });

  it("ignores [[Title]] inside list-indented fences, 4-space code blocks, multi-line inline code, and Markdown URLs", () => {
    const input = [
      "    [[Plan]]",
      "",
      "Real link: [[Plan]]",
      "",
      "- List item with list-indented fence:",
      "    ```",
      "    [[Plan]]",
      "    ```",
      "- ```",
      "  [[Plan]]",
      "  ```",
      "- List item real link: [[Plan]]",
      "",
      "Paragraph closing the list.",
      "",
      "    [[Plan]]",
      "    still indented [[Plan]]",
      "",
      "- Parent",
      "",
      "      [[Plan]]",
      "",
      "Multi-line `inline code",
      "[[Plan]]` followed by [[Plan]].",
      "",
      "Unclosed `backtick alone",
      "",
      "Next paragraph [[Plan]] with `real` code.",
      "",
      "Links: [docs](https://example.com/[[Plan]]) and ![img](https://example.com/[[Plan]].png)",
      'Parens + title: [ref](https://example.com/a_(b)/[[Plan]] "See [[Plan]]")',
      "Angle URL: [angle](<https://example.com/my [[Plan]]>) and <https://example.com/[[Plan]]>",
      "[refdef]: https://example.com/[[Plan]]",
      "After URLs: [[Plan|alias]]",
    ].join("\n");

    const rewritten = rewriteWikiLinks(input, "Plan", "Roadmap");
    expect(rewritten.replacements).toBe(5);
    expect(rewritten.content).toBe(
      [
        "    [[Plan]]",
        "",
        "Real link: [[Roadmap]]",
        "",
        "- List item with list-indented fence:",
        "    ```",
        "    [[Plan]]",
        "    ```",
        "- ```",
        "  [[Plan]]",
        "  ```",
        "- List item real link: [[Roadmap]]",
        "",
        "Paragraph closing the list.",
        "",
        "    [[Plan]]",
        "    still indented [[Plan]]",
        "",
        "- Parent",
        "",
        "      [[Plan]]",
        "",
        "Multi-line `inline code",
        "[[Plan]]` followed by [[Roadmap]].",
        "",
        "Unclosed `backtick alone",
        "",
        "Next paragraph [[Roadmap]] with `real` code.",
        "",
        "Links: [docs](https://example.com/[[Plan]]) and ![img](https://example.com/[[Plan]].png)",
        'Parens + title: [ref](https://example.com/a_(b)/[[Plan]] "See [[Plan]]")',
        "Angle URL: [angle](<https://example.com/my [[Plan]]>) and <https://example.com/[[Plan]]>",
        "[refdef]: https://example.com/[[Plan]]",
        "After URLs: [[Roadmap|alias]]",
      ].join("\n"),
    );

    // extractWikiLinks and stripCodeRegions agree on every code and URL boundary
    expect(
      extractWikiLinks(
        [
          "    [[Plan]]",
          "",
          "- Ex:",
          "    ```",
          "    [[Plan]]",
          "    ```",
          "",
          "Closing paragraph.",
          "",
          "    [[Plan]]",
          "",
          "Code `across",
          "[[Plan]]` line.",
          "",
          "[docs](https://example.com/[[Plan]])",
          "![img](https://example.com/[[Plan]].png)",
          "<https://example.com/[[Plan]]>",
          "[ref]: https://example.com/[[Plan]]",
        ].join("\n"),
      ),
    ).toEqual([]);

    // stripCodeRegions preserves exact 1-to-1 line count across multi-line inline code
    const multiLine = "Before `code\n[[Plan]]` after [[Plan]]";
    const stripped = stripCodeRegions(multiLine);
    expect(stripped.split("\n")).toHaveLength(2);
    expect(stripped).not.toContain("code");
    expect(stripped).toContain("after [[Plan]]");
  });

  it("preserves CRLF endings across multi-line inline code and runs in linear time on adversarial brackets", () => {
    const crlf = "Start `code\r\n[[Plan]]` end\r\nReal [[Plan]]\r\n";
    expect(rewriteWikiLinks(crlf, "Plan", "New")).toEqual({
      content: "Start `code\r\n[[Plan]]` end\r\nReal [[New]]\r\n",
      replacements: 1,
    });

    const adversarial = `${"[a](".repeat(20_000)}) [[Plan]]`;
    const started = performance.now();
    const res = rewriteWikiLinks(adversarial, "Plan", "New");
    expect(performance.now() - started).toBeLessThan(200);
    expect(res.replacements).toBe(1);
    expect(res.content.endsWith("[[New]]")).toBe(true);
  });
});

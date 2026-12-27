import { describe, expect, it } from "vitest";
import { markdownToSafePreviewHtml } from "../lib/markdown.ts";
import { listEnterEdit } from "../lib/markdownEditing.ts";

/** Presses Enter where the `|` is, and shows where that leaves the text and the cursor. */
function pressEnter(marked: string): string | null {
  const caret = marked.indexOf("|");
  const text = marked.replace("|", "");
  const edit = listEnterEdit(text, caret);
  return edit && `${text.slice(0, edit.from)}${edit.insert}|${text.slice(edit.to)}`;
}

describe("Enter in a Markdown list", () => {
  it("starts the next entry", () => {
    expect(pressEnter("- milk|")).toBe("- milk\n- |");
    expect(pressEnter("* milk|\n* eggs")).toBe("* milk\n* |\n* eggs");
    expect(pressEnter("9. milk|")).toBe("9. milk\n10. |");
    expect(pressEnter("1) milk|")).toBe("1) milk\n2) |");
    expect(pressEnter("- fruit\n  - pears|")).toBe("- fruit\n  - pears\n  - |");
  });

  it("starts an open checkbox, also after a ticked one", () => {
    expect(pressEnter("- [ ] milk|")).toBe("- [ ] milk\n- [ ] |");
    expect(pressEnter("- [x] milk|")).toBe("- [x] milk\n- [ ] |");
  });

  it("takes the text after the cursor along", () => {
    expect(pressEnter("- milk| and eggs")).toBe("- milk\n- | and eggs");
  });

  it("ends the list on an empty entry", () => {
    expect(pressEnter("- milk\n- |")).toBe("- milk\n|");
    expect(pressEnter("- [ ] milk\n- [ ] |\n\nLater")).toBe("- [ ] milk\n|\n\nLater");
  });

  it("is an ordinary line break anywhere else", () => {
    expect(pressEnter("milk|")).toBeNull();
    expect(pressEnter("|- milk")).toBeNull();
    expect(pressEnter("-|")).toBeNull();
    expect(pressEnter("-5 degrees|")).toBeNull();
    expect(pressEnter("2026|")).toBeNull();
  });
});

describe("formatted notes", () => {
  it("links to pictures on other sites instead of loading them", () => {
    const markdown = '![Chart](https://example.com/chart.png "Q4") ![](https://example.com/x.png)';
    expect(markdownToSafePreviewHtml(markdown)).toContain("<img");

    const html = markdownToSafePreviewHtml(markdown, { linkRemoteImages: true });
    expect(html).not.toContain("<img");
    expect(html).toMatch(/<a [^>]*href="https:\/\/example.com\/chart.png"[^>]*>Chart<\/a>/);
    expect(html).toMatch(/<a [^>]*>https:\/\/example.com\/x.png<\/a>/);
  });

  it("keeps the link around a picture on another site", () => {
    const html = markdownToSafePreviewHtml(
      "[![Build](https://example.com/badge.svg)](https://example.com/build)",
      { linkRemoteImages: true },
    );
    expect(html).toMatch(/<a [^>]*href="https:\/\/example.com\/build"[^>]*>Build<\/a>/);
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it("leaves [[Page]] as text where Pages are off", () => {
    expect(markdownToSafePreviewHtml("See [[Plan]]")).toContain('data-page="Plan"');
    const html = markdownToSafePreviewHtml("See [[Plan]]", { wikiLinks: false });
    expect(html).toContain("See [[Plan]]");
    expect(html).not.toContain("data-page");
  });

  it("leaves an escaped [[Page]] as text", () => {
    for (const markdown of ["See \\[\\[Plan|it]]", "See \\[[Plan|it]]", "See [\\[Plan|it]]"]) {
      expect(markdownToSafePreviewHtml(markdown)).toBe('<p dir="auto">See [[Plan|it]]</p>');
    }
  });
});

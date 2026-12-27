import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { changeInto } from "../editor/changeInto.ts";
import { EditedPage, partsOf, sliceOf } from "../editor/convert.ts";
import { pageExtensions } from "../editor/extensions.ts";
import type { DocNode } from "../editor/markdown/document.ts";
import { readNodes } from "../editor/markdown/read.ts";
import { blocksKey, tidyBlocks } from "../editor/markdown/tidy.ts";
import { MarkdownWriter } from "../editor/markdown/write.ts";
import { Dice, randomBlock } from "./randomPages.ts";

const schema = getSchema(pageExtensions());

describe("a page in the editor", () => {
  it("has room for everything that Markdown can say, and gives all of it back", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const dice = new Dice(seed);
      const blocks = tidyBlocks(dice.times(1, 3, () => randomBlock(dice)));
      const markdown = new MarkdownWriter().writeBlocks(blocks);

      const page = new EditedPage(schema, markdown);
      page.doc.check();
      expect(page.write(page.doc)).toBe(markdown);

      // A copy has none of the page's own blocks, so all of it is written anew
      const meaning = blocksKey(tidyBlocks(partsOf(page.doc.content)));
      const copy = schema.nodeFromJSON(page.doc.toJSON());
      const written = new EditedPage(schema, "").write(copy);
      expect(blocksKey(tidyBlocks(readNodes(written)))).toBe(meaning);

      const pasted = sliceOf(schema, readNodes(markdown));
      expect(blocksKey(tidyBlocks(partsOf(pasted.content)))).toBe(meaning);
    }
  });

  it("turns into any other page", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const dice = new Dice(seed);
      const blocks = dice.times(2, 6, () => randomBlock(dice));
      const page = (kept: readonly DocNode[]) =>
        new EditedPage(schema, new MarkdownWriter().writeBlocks(tidyBlocks(kept))).doc;
      const from = page(blocks.filter(() => dice.chance(70)));
      const to = page(blocks.flatMap((block) => (dice.chance(70) ? [block] : [randomBlock(dice)])));

      const { doc } = changeInto(EditorState.create({ doc: from }).tr, to);

      doc.check();
      expect(doc.toJSON()).toEqual(to.toJSON());
    }
  });

  it("knows the blocks of the page again in a document that looks the same", () => {
    const markdown = "Title\n=====\n\n* one\n* two\n";
    const page = new EditedPage(schema, markdown);
    const same = schema.nodeFromJSON(page.doc.toJSON());

    page.recognize(same);

    expect(page.write(same)).toBe(markdown);
  });

  it("saves an address as a link before a space was typed after it", () => {
    const write = (text: string) => {
      const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text)])]);
      return new EditedPage(schema, "").write(doc).trim();
    };

    expect(write("See https://example.com/a_b_c")).toBe("See https://example.com/a_b_c");
    expect(write("Ask alex@example.com")).toBe("Ask alex@example.com");
    expect(write("3 * 4 @ noon")).toBe("3 * 4 @ noon");
  });
});

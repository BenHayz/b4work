import { PAGE_TEMPLATES } from "@b4work/contracts/pageTemplates";
import { describe, expect, it } from "vitest";
import type { DocMark, DocNode } from "../editor/markdown/document.ts";
import { KeptMarkdown } from "../editor/markdown/keep.ts";
import { readNodes } from "../editor/markdown/read.ts";
import { blocksKey, tidyBlocks } from "../editor/markdown/tidy.ts";
import { MarkdownWriter } from "../editor/markdown/write.ts";
import { Dice, randomBlock } from "./randomPages.ts";

const BOLD: DocMark = { type: "bold" };
const ITALIC: DocMark = { type: "italic" };
const CODE: DocMark = { type: "code" };
const link = (href: string, title: string | null = null): DocMark => ({
  type: "link",
  attrs: { href, title },
});
const pageLink = (target: string, label: string | null = null): DocNode => ({
  type: "pageLink",
  attrs: { target, label },
});
const text = (value: string, ...marks: DocMark[]): DocNode =>
  marks.length > 0 ? { type: "text", text: value, marks } : { type: "text", text: value };
const paragraph = (...content: DocNode[]): DocNode =>
  content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };

/** How the editor's blocks are written when none of them came from a page. */
function written(...blocks: DocNode[]): string {
  return new KeptMarkdown("").write(blocks);
}

/** What the editor shows for a text, in the one form that Markdown can keep. */
function read(markdown: string): string {
  return blocksKey(tidyBlocks(readNodes(markdown)));
}

/** Blocks the way people and other apps write them, which is often not how this app does it. */
const BLOCKS = [
  ...["# Title", "Title\n===", "Title\n---", "## Title ##", "###### Small", "#", "Text"],
  ...[
    "Two spaces  \nat the end",
    "A backslash\\\nat the end",
    "  Moved to the right",
    "One<br>two",
  ],
  ...["Some *it* _it_ **b** __b__ ~~s~~ ~s~ `c`", "A <kbd>key</kbd>", "&copy; &amp;copy; &nbsp;x"],
  ...["https://example.com www.example.com", "[link][label] and [label]", "![A][label]"],
  ...['[label]: https://example.com "Title"', "[label]: https://example.com/other"],
  ...["[other]: /x\n[third]: <a b>", "![A picture](https://example.com/a.png)", "\\- not a list"],
  ...[
    "\\[ ] no box",
    "[[Page]] and [[Other#Part|x]]",
    "`task:1234abcd`",
    "[Ask for a second quote](b4work://item/1234abcd)",
    "\\[[Page]]",
  ],
  ...["[[1]](https://example.com) [[2]][label]", "*[[a*b]]* [[Page]]\\(x) [[[Page]]]", "[[ ]]"],
  ...["- a\n- b", "* a\n* b", "+ a\n+ b", "- a\n\n- b", "-   wide\n-   list", " - moved\n - list"],
  ...["- [ ] a\n- [x] b", "- [ ] a\n- b", "* [ ] a\n  * deep\n    1. x\n    2. y", "- [ ] ", "- "],
  ...["1. a\n2. b", "1) a\n1) b", "7. a\n9. b", "   1. moved", "1.", "-\n  below", "- a\n+ b\n* c"],
  ...["- a\n\n      code in a list", "- a\n1. b", "> quote", "> quote\nand more", ">a\n>\n>b", ">"],
  ...["> - a\n> - b\n>\n> > deep", "> [!NOTE]\n> Look", "> [!TIP] Title\n> - a", "> [!warning]"],
  ...["***", "---", "* * *", "___", "```\ncode\n```", "```js\ncode\n\n```", "~~~\ncode\n~~~"],
  ...["    indented", "\tindented\n\n\ttwice", "```\nno end", "~~~ no end\n\nx"],
  ...["| a | b |\n| - | - |\n| 1 | 2 |", "a | b\n:-|-:\n1 | 2\n3", "|a|\n|-|"],
  ...["<div>\nhtml\n</div>", "<div>\n\n**x**\n\n</div>", "<!-- a comment -->"],
  ...["<!-- b4work:x:start 1 -->\nIts own\n<!-- b4work:x:end -->", "<!-- b4work:x:end -->"],
  ...["text\n- list", "text\n1. list", "text\n> quote", "text\n***", "text\n# heading"],
];
const GAPS = ["\n\n", "\n\n", "\n\n", "\n\n\n", "\n \n", "\n\t\n\n", "\n"];

/** A page of random blocks from the list above. */
function randomPage(dice: Dice): string {
  const count = dice.below(6);
  let page = dice.pick(["", "", "", "\n", "\n\n", "  \n"]);
  for (let index = 0; index < count; index += 1) {
    page += dice.pick(BLOCKS) + (index < count - 1 ? dice.pick(GAPS) : "");
  }
  page += dice.pick(["", "\n", "\n", "\n\n", " ", "\n  "]);
  return dice.chance(10) ? page.replaceAll("\n", "\r\n") : page;
}

describe("the text of a page while it is edited", () => {
  it.each(PAGE_TEMPLATES.map((template) => [template.id, template] as const))(
    "keeps the template %s as it is",
    (_id, { contentMd }) => {
      const page = new KeptMarkdown(contentMd);
      expect(page.write(page.blocks)).toBe(contentMd);
    },
  );

  it("only writes the blocks that changed", () => {
    const markdown = [
      "Plan",
      "====",
      "",
      "* first",
      "* second",
      "",
      "Some __bold__ text with two spaces  ",
      "at the end of a line.",
      "",
      "",
      "+ [ ] Call the baker",
    ].join("\n");
    const page = new KeptMarkdown(markdown);
    const [title, list, , tasks] = page.blocks as [DocNode, DocNode, DocNode, DocNode];
    const changed = paragraph(text("Some "), text("bold", BOLD), text(" words"));
    expect(page.write([title, list, changed, tasks])).toBe(
      markdown.replace(/Some[^+]*\n(?=\n\n)/, "Some **bold** words\n"),
    );
  });

  it("gives a block its first text back when a change is undone", () => {
    const markdown = "Some __bold__ text\n***\n1) a\n1) b";
    const page = new KeptMarkdown(markdown);
    const first = page.blocks[0] as DocNode;
    expect(page.write([paragraph(text("New")), ...page.blocks.slice(1)])).toBe(
      "New\n***\n1) a\n1) b",
    );
    // The editor makes new objects for it
    expect(page.write([structuredClone(first), ...page.blocks.slice(1)])).toBe(markdown);
  });

  it("writes links anew when the line with their address is gone", () => {
    const page = new KeptMarkdown("See [the menu][menu].\n\n[menu]: https://example.com/menu");
    expect(page.write([page.blocks[0] as DocNode])).toBe(
      "See [the menu](https://example.com/menu).",
    );
  });

  it("ends code and comments that had no end before something else follows", () => {
    const code = new KeptMarkdown("Text\n\n```js\nlet a;");
    expect(code.write([...code.blocks, paragraph(text("After"))])).toBe(
      "Text\n\n```js\nlet a;\n```\n\nAfter",
    );
    const comment = new KeptMarkdown("<!-- later");
    expect(comment.write([...comment.blocks, paragraph(text("After"))])).toBe(
      "<!-- later\n-->\n\nAfter",
    );
  });

  it("keeps lists apart that would become one", () => {
    const list = (value: string): DocNode => ({
      type: "bulletList",
      content: [{ type: "listItem", content: [paragraph(text(value))] }],
    });
    expect(written(list("a"), list("b"), list("c"))).toBe("- a\n\n* b\n\n- c");
  });

  it("preserves code-block leading indentation edits instead of collapsing them to the original piece", () => {
    const markdown = ["~~~python", "def greet():", "  return 1", "~~~"].join("\n");
    const page = new KeptMarkdown(markdown);
    const deeperIndent: DocNode = {
      type: "codeBlock",
      attrs: { language: "python" },
      content: [text("def greet():\n    return 1")],
    };
    expect(page.write([deeperIndent])).toBe("```python\ndef greet():\n    return 1\n```");

    const tabbed = new KeptMarkdown("```go\n\tfmt.Println(1)\n```");
    const spaced: DocNode = {
      type: "codeBlock",
      attrs: { language: "go" },
      content: [text("  fmt.Println(1)")],
    };
    expect(tabbed.write([spaced])).toBe("```go\n  fmt.Println(1)\n```");

    // Undoing back to exact original indentation still restores the untouched original source
    expect(page.write([structuredClone(page.blocks[0] as DocNode)])).toBe(markdown);

    // Nested code block inside a list item also persists indentation changes
    const inList = "- Step\n\n  ```python\n  if ok:\n    run()\n  ```";
    const listPage = new KeptMarkdown(inList);
    const editedList = structuredClone(listPage.blocks[0] as DocNode);
    const codeChild = editedList.content?.[0]?.content?.[1];
    if (codeChild?.content?.[0]) {
      codeChild.content[0].text = "if ok:\n      run()";
    }
    expect(listPage.write([editedList])).toContain("      run()");
  });

  it("keeps Windows line ends", () => {
    const page = new KeptMarkdown("One\r\n\r\nTwo\r\n");
    expect(page.write([page.blocks[0] as DocNode, paragraph(text("Three"))])).toBe(
      "One\r\n\r\nThree\r\n",
    );
  });

  it("survives any change to any page", () => {
    for (let seed = 1; seed <= 1500; seed += 1) {
      const dice = new Dice(seed);
      const markdown = randomPage(dice);
      const page = new KeptMarkdown(markdown);
      expect(page.write(page.blocks), `page ${seed}`).toBe(markdown);

      const blocks = [...page.blocks];
      dice.times(1, 4, () => {
        const place = dice.below(blocks.length + 1);
        const block = blocks[place];
        switch (dice.pick(["add", "remove", "replace", "move", "copy"])) {
          case "add":
            blocks.splice(place, 0, dice.chance(20) ? paragraph() : randomBlock(dice, 1));
            break;
          case "remove":
            blocks.splice(place, 1);
            break;
          case "replace":
            blocks.splice(place, 1, randomBlock(dice, 1));
            break;
          case "move":
            blocks.splice(place, 1);
            if (block) blocks.splice(dice.below(blocks.length + 1), 0, block);
            break;
          case "copy":
            if (block) blocks.splice(dice.below(blocks.length + 1), 0, structuredClone(block));
        }
        const wanted = blocksKey(tidyBlocks(blocks));
        expect(read(page.write(blocks)), `page ${seed} after a change`).toBe(wanted);
      });
      expect(page.write(structuredClone(page.blocks)), `page ${seed} undone`).toBe(markdown);
    }
  });
});

describe("what the editor writes", () => {
  const italicPage: DocNode = { ...pageLink("a*b"), marks: [ITALIC] };

  it.each<[string, DocNode[]]>([
    ["Two * three * four = 24", [text("Two * three * four = 24")]],
    ["snake_case and 5 < 6 & more", [text("snake_case and 5 < 6 & more")]],
    ["\\*not italic\\*", [text("*not italic*")]],
    ["C:\\Users\\alex", [text("C:\\Users\\alex")]],
    ["\\# 1 of 3", [text("# 1 of 3")]],
    ["2026\\. A good year", [text("2026. A good year")]],
    ["\\- not a list", [text("- not a list")]],
    ["[[Page]] and [[Other|x]]", [pageLink("Page"), text(" and "), pageLink("Other", "x")]],
    ["[[Page]]\\(s) on *[[a*b]]*", [pageLink("Page"), text("(s) on "), italicPage]],
    ["\\[\\[Page\\]\\]", [text("[[Page]]")]],
    ["What]] a [title", [pageLink("What]] a [title")]],
    ["[\\[1\\]](https://example.com)", [text("[1]", link("https://example.com"))]],
    [
      "**Bold**, *italic* and `code`",
      [text("Bold", BOLD), text(", "), text("italic", ITALIC), text(" and "), text("code", CODE)],
    ],
    ["**Bold** text", [text("Bold ", BOLD), text("text")]],
    ["**all *of* it**", [text("all ", BOLD), text("of", BOLD, ITALIC), text(" it", BOLD)]],
    [
      "**one *two*** *three*",
      [text("one ", BOLD), text("two", BOLD, ITALIC), text(" three", ITALIC)],
    ],
    ["**Note:**<!-- -->text", [text("Note:", BOLD), text("text")]],
    ["pre**fix**", [text("pre"), text("fix", BOLD)]],
    ["``a`b``", [text("a`b", CODE)]],
    ["[a link](https://example.com)", [text("a link", link("https://example.com"))]],
    ["https://example.com/a_b", [text("https://example.com/a_b", link("https://example.com/a_b"))]],
    [
      '[a](<https://example.com/my file.md> "The \\"file\\"")',
      [text("a", link("https://example.com/my file.md", 'The "file"'))],
    ],
    ["One\ntwo", [text("One"), { type: "hardBreak" }, text("two")]],
    [
      "See `task:1234abcd`",
      [text("See "), { type: "itemMention", attrs: { id: "1234abcd", label: null } }],
    ],
    [
      "See [Ask for a second quote](b4work://item/1234abcd)",
      [
        text("See "),
        {
          type: "itemMention",
          attrs: { id: "1234abcd", label: "Ask for a second quote" },
        },
      ],
    ],
  ])("%s", (markdown, content) => {
    expect(written(paragraph(...content))).toBe(markdown);
    expect(read(markdown)).toBe(blocksKey(tidyBlocks([paragraph(...content)])));
  });

  it("lists, checklists, callouts and tables", () => {
    const item = (type: string, value: string, ...inside: DocNode[]): DocNode => ({
      type,
      attrs: { checked: value === "Done" },
      content: [paragraph(text(value)), ...inside],
    });
    const tasks: DocNode = {
      type: "taskList",
      content: [item("taskItem", "Done"), item("taskItem", "Open")],
    };
    const cell = (type: string, ...content: DocNode[]): DocNode => ({
      type,
      attrs: { align: content[0]?.text === "Price" ? "right" : null },
      content: [paragraph(...content)],
    });
    expect(
      written(
        { type: "bulletList", content: [item("listItem", "One", tasks), item("listItem", "Two")] },
        { type: "orderedList", attrs: { start: 3 }, content: [item("listItem", "Three")] },
        {
          type: "callout",
          attrs: { kind: "tip", title: "Good to know" },
          content: [paragraph(text("Bread")), paragraph(text("Butter"))],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [cell("tableHeader", text("What")), cell("tableHeader", text("Price"))],
            },
            {
              type: "tableRow",
              content: [
                cell("tableCell", text("a|b"), { type: "hardBreak" }, text("c")),
                cell("tableCell"),
              ],
            },
          ],
        },
      ),
    ).toBe(
      [
        "- One",
        "  - [x] Done",
        "  - [ ] Open",
        "- Two",
        "",
        "3. Three",
        "",
        "> [!TIP] Good to know",
        "> Bread",
        ">",
        "> Butter",
        "",
        "| What | Price |",
        "| --- | ---: |",
        "| a\\|b<br>c |  |",
      ].join("\n"),
    );
  });

  it("means the same when it is read again, whatever the page says", () => {
    for (let seed = 1; seed <= 1500; seed += 1) {
      const dice = new Dice(seed);
      const blocks = tidyBlocks(dice.times(1, 3, () => randomBlock(dice)));
      const markdown = new MarkdownWriter().writeBlocks(blocks);
      expect(read(markdown), `page ${seed}:\n${markdown}`).toBe(blocksKey(blocks));
    }
  });

  it("strips disallowed link/code marks from inline atoms without dropping unrelated paragraph formatting", () => {
    const webLink = link("https://example.com");
    const otherLink = link("https://other.example.com");
    const para = paragraph(
      text("Read ", BOLD),
      { ...pageLink("Recipes"), marks: [webLink, CODE] },
      text(" and "),
      { type: "itemMention", attrs: { id: "1234abcd", label: "Task" }, marks: [webLink, CODE] },
      text(" "),
      {
        type: "picture",
        attrs: { src: "https://example.com/a.png", alt: "Plan", title: null },
        marks: [CODE],
      },
      text(" "),
      { type: "sourceInline", attrs: { source: "<kbd>" }, marks: [CODE] },
      text("key"),
      { type: "sourceInline", attrs: { source: "</kbd>" }, marks: [CODE] },
      text(" with "),
      text("italic", ITALIC),
      text(", "),
      text("kept", CODE),
      text(", and "),
      text("other", otherLink),
    );
    const md = written(para);
    expect(md).toContain("**Read**");
    expect(md).toContain("[[Recipes]]");
    expect(md).toContain("[Task](b4work://item/1234abcd)");
    expect(md).toContain("![Plan](https://example.com/a.png)");
    expect(md).toContain("<kbd>key</kbd>");
    expect(md).toContain("*italic*");
    expect(md).toContain("`kept`");
    expect(md).toContain("[other](https://other.example.com)");
  });

  it("gives up formatting that Markdown cannot keep, but never the words", () => {
    const cell: DocNode = { type: "tableHeader", content: [paragraph(text("a\\|b", CODE))] };
    const table: DocNode = { type: "table", content: [{ type: "tableRow", content: [cell] }] };
    expect(written(table)).toBe("| a\\\\\\|b |\n| --- |");
  });

  it("strips disallowed URI schemes and relative app links while keeping safe links", () => {
    const fileAddr = "/files/0123456789abcdef0123456789abcdef/offer.pdf";
    const disallowed = readNodes(
      [
        "[js](javascript:alert(1))",
        "[ftp](ftp://attacker.example/file)",
        "[ftps](ftps://attacker.example/file)",
        "[call](callto:123)",
        "[sms](sms:+15550100)",
        "[cid](cid:abc)",
        "[xmpp](xmpp:a@example.com)",
        "[proto](//attacker.example/path)",
        "[slash](/\\attacker.example/path)",
        "[scheme](http:/api/export?format=json)",
        "[api](/api/export?format=json)",
        "[csv](/api/metrics/sessions.csv)",
        "[capture](/?capture=evil)",
        "[b4](b4work://add?title=evil)",
      ].join(" "),
    );
    const hasAnyLinkMark = (nodes: readonly DocNode[]): boolean =>
      nodes.some(
        (node) =>
          Boolean(node.marks?.some((m) => m.type === "link")) ||
          (node.content ? hasAnyLinkMark(node.content) : false),
      );
    expect(hasAnyLinkMark(disallowed)).toBe(false);

    const allowed = readNodes(
      [
        "[https](https://example.com/ok)",
        "[http](http://example.com/ok)",
        "[mail](mailto:alex@example.com)",
        "[phone](tel:+1-555-0100)",
        "[heading](#notes)",
        `[file](${fileAddr})`,
      ].join(" "),
    );
    const hrefs: string[] = [];
    const walk = (nodes: readonly DocNode[]) => {
      for (const node of nodes) {
        for (const mark of node.marks ?? []) {
          if (mark.type === "link") hrefs.push(String(mark.attrs?.href ?? ""));
        }
        if (node.content) walk(node.content);
      }
    };
    walk(allowed);
    expect(hrefs).toEqual([
      "https://example.com/ok",
      "http://example.com/ok",
      "mailto:alex@example.com",
      "tel:+1-555-0100",
      "#notes",
      fileAddr,
    ]);
  });
});

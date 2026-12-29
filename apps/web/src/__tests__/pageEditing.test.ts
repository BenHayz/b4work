import { Slice } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentCallout, removeCallout, setCallout } from "../editor/callouts.ts";
import { linkAtCursor, removeLink, savePageLink, saveWebLink } from "../editor/links.ts";
import { countTicked, currentChecklistLine } from "../editor/lists.ts";
import type { LivePage } from "../editor/livePage.ts";
import { canOpenPicture, savePicture, selectedPicture } from "../editor/pictures.ts";
import { alignColumns, columnAlign, deleteFromTable } from "../editor/tables.ts";
import { clickAfter, clickBefore, openPage, paste, press, select, type } from "./openPages.ts";

/** What a page says after someone typed this into an empty one. */
function typed(text: string): string {
  const page = openPage();
  type(page, text);
  return page.markdown;
}

const TABLE = "| What | Euro |\n| --- | ---: |\n| Rent | 1,200 |\n| Ovens | 14,500 |";

describe("typing Markdown", () => {
  it("formats it right away", () => {
    expect(typed("## Costs\nAll of **this** and `that`")).toBe(
      "## Costs\n\nAll of **this** and `that`",
    );
    expect(openedAs("## Costs")).toBe("heading");
    expect(typed("> A quote")).toBe("> A quote");
    expect(typed("```js\nconst a = 1;")).toBe("```js\nconst a = 1;\n```");
    expect(typed("---Text")).toBe("---\n\nText");
  });

  it("takes signs that mean nothing as they are", () => {
    expect(typed("3 * 4 * 5 and a_b_c")).toBe("3 * 4 * 5 and a_b_c");
    expect(typed("2026")).toBe("2026");
    // It would be a list without the backslash
    const page = openPage();
    page.editor.commands.insertContent({ type: "text", text: "- not a list" });
    expect(page.markdown).toBe("\\- not a list");
  });
});

/** What the first line turned into while someone typed. */
function openedAs(text: string): string | undefined {
  const page = openPage();
  type(page, text);
  return page.editor.state.doc.firstChild?.type.name;
}

describe("lists", () => {
  it("start with their sign, and go on with Enter until a line is empty", () => {
    expect(typed("- one\ntwo\n\nText")).toBe("- one\n- two\n\nText");
    expect(typed("* one\ntwo")).toBe("- one\n- two");
    expect(typed("1. one\ntwo")).toBe("1. one\n2. two");
  });

  it("move lines in and out with Tab, which never leaves the text there", () => {
    const page = openPage("- one\n- two");
    clickAfter(page, "two");

    expect(press(page, "Tab")).toBe(true);
    expect(page.markdown).toBe("- one\n  - two");
    expect(press(page, "Tab")).toBe(true);
    expect(page.markdown).toBe("- one\n  - two");
    expect(press(page, "Shift+Tab")).toBe(true);
    expect(page.markdown).toBe("- one\n- two");
  });

  it("let Tab leave a line that is not in a list", () => {
    const page = openPage("One");
    expect(press(page, "Tab")).toBe(false);
  });

  it("let Escape then Tab or Shift+Tab leave a list without changing its text (WCAG 2.1.2)", () => {
    const dispatchKey = (
      page: LivePage,
      key: string,
      init: KeyboardEventInit = {},
    ): KeyboardEvent => {
      const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      page.editor.view.dom.dispatchEvent(event);
      return event;
    };

    const page = openPage("- one\n- two");
    clickAfter(page, "two");

    // Plain Tab indents the list item (defaultPrevented = true)
    expect(dispatchKey(page, "Tab").defaultPrevented).toBe(true);
    expect(page.markdown).toBe("- one\n  - two");

    // Escape followed by Tab lets the browser move focus out without changing the list
    expect(dispatchKey(page, "Escape").defaultPrevented).toBe(true);
    expect(dispatchKey(page, "Tab").defaultPrevented).toBe(false);
    expect(page.markdown).toBe("- one\n  - two");

    // Escape, holding Shift, then Shift+Tab also leaves without outdenting the list
    dispatchKey(page, "Escape");
    dispatchKey(page, "Shift", { shiftKey: true });
    expect(dispatchKey(page, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(page.markdown).toBe("- one\n  - two");

    // Typing any non-modifier key after Escape disarms it so Tab works in the list again
    dispatchKey(page, "Escape");
    dispatchKey(page, "ArrowLeft");
    expect(dispatchKey(page, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(page.markdown).toBe("- one\n- two");

    // Works in checklists and code blocks too
    const checklist = openPage("- [ ] one\n- [ ] two");
    clickAfter(checklist, "two");
    dispatchKey(checklist, "Escape");
    expect(dispatchKey(checklist, "Tab").defaultPrevented).toBe(false);
    expect(checklist.markdown).toBe("- [ ] one\n- [ ] two");
  });
});

describe("checklists", () => {
  it("start with [ ] or [x], in a bullet or on a line of their own", () => {
    expect(typed("[ ] one\ntwo")).toBe("- [ ] one\n- [ ] two");
    expect(typed("- [ ] one")).toBe("- [ ] one");
    expect(typed("- [x] one\ntwo")).toBe("- [x] one\n- [ ] two");
  });

  it("turn only the line with the cursor into one", () => {
    const page = openPage("- one\n- two\n- three");
    clickBefore(page, "two");
    type(page, "[ ] ");
    expect(page.markdown).toBe("- one\n\n* [ ] two\n\n- three");
  });

  it("tick with the keyboard", () => {
    const page = openPage("- [ ] one\n- [ ] two");
    clickAfter(page, "two");
    press(page, "Ctrl+Enter");
    expect(page.markdown).toBe("- [ ] one\n- [x] two");
    expect(countTicked(page.editor.state.doc)).toEqual({ ticked: 1, total: 2 });
    press(page, "Ctrl+Enter");
    expect(page.markdown).toBe("- [ ] one\n- [ ] two");
  });

  it("know the words of a line, with those of links", () => {
    const page = openPage("- [ ] Order **signs** with [[Recipe ideas]] on them\n  - [ ] Soon");
    clickAfter(page, "signs");
    expect(currentChecklistLine(page.editor.state)?.text).toBe(
      "Order signs with Recipe ideas on them",
    );
    clickAfter(page, "Soon");
    expect(currentChecklistLine(page.editor.state)?.text).toBe("Soon");
    expect(currentChecklistLine(openPage("Text").editor.state)).toBeNull();
  });
});

describe("tables", () => {
  it("keep the first row as their header", () => {
    const page = openPage(TABLE);
    clickBefore(page, "What");
    page.editor.commands.addRowBefore();
    expect(page.markdown).toBe(
      "|  |  |\n| --- | ---: |\n| What | Euro |\n| Rent | 1,200 |\n| Ovens | 14,500 |",
    );
    page.editor.commands.undo();
    expect(page.markdown).toBe(TABLE);

    clickBefore(page, "What");
    deleteFromTable(page.editor, "row");
    expect(page.markdown).toBe("| Rent | 1,200 |\n| --- | ---: |\n| Ovens | 14,500 |");
  });

  it("align a whole column", () => {
    const page = openPage(TABLE);
    clickBefore(page, "Rent");
    expect(columnAlign(page.editor)).toBeNull();
    alignColumns(page.editor, "center");
    expect(columnAlign(page.editor)).toBe("center");
    expect(page.markdown).toContain("| :---: | ---: |");

    clickBefore(page, "14,500");
    expect(columnAlign(page.editor)).toBe("right");
    page.editor.commands.addColumnAfter();
    clickBefore(page, "14,500");
    press(page, "Tab");
    expect(columnAlign(page.editor)).toBeNull();
  });

  it("start a new line within a cell with Enter, and a new row with Tab at the end", () => {
    const page = openPage(TABLE);
    clickAfter(page, "Rent");
    type(page, "\nand heating");
    expect(page.markdown).toContain("| Rent<br>and heating | 1,200 |");
    clickAfter(page, "14,500");
    press(page, "Tab");
    type(page, "Paint");
    expect(page.markdown).toContain("| Ovens | 14,500 |\n| Paint |  |");
  });

  it("go away with their last row or column", () => {
    const page = openPage("| What |\n| --- |\n\nEnd");
    clickBefore(page, "What");
    deleteFromTable(page.editor, "column");
    expect(page.markdown).toBe("End");
  });

  it("empty all cells that are selected, but stay", () => {
    const page = openPage(TABLE);
    const cells: number[] = [];
    page.editor.state.doc.descendants((node, place) => {
      if (node.type.name === "tableCell") cells.push(place);
    });
    const { state, view } = page.editor;
    view.dispatch(state.tr.setSelection(CellSelection.create(state.doc, cells[0] ?? 0, cells[3])));
    press(page, "Backspace");
    expect(page.markdown).toBe("| What | Euro |\n| --- | ---: |\n|  |  |\n|  |  |");
  });

  it("keep three dashes, stars and underscores as text inside a cell", () => {
    const start =
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the walls | 300 |\n| Hall |  | 80 |";
    const page = openPage(start);
    // In an empty cell
    clickAfter(page, "Hall");
    press(page, "Tab");
    type(page, "---");
    expect(page.markdown).toContain("| Hall | --- | 80 |");
    expect(page.editor.state.doc.children.filter((n) => n.type.name === "table")).toHaveLength(1);

    // At the start of a cell that has text
    clickBefore(page, "Paint");
    type(page, "*** ");
    expect(page.markdown).toContain("| Kitchen | *** Paint the walls | 300 |");

    // In a header cell
    clickBefore(page, "Room");
    type(page, "___ ");
    expect(page.markdown).toContain("| ___ Room | To do | Cost |");
    expect(page.editor.state.doc.children.filter((n) => n.type.name === "table")).toHaveLength(1);
  });

  it("keep pasted paragraphs, plain lines and lists inside the current cell", () => {
    const start =
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the walls | 300 |\n| Hall | New lamp | 80 |";

    // Two lines copied from mail HTML
    const fromHtml = openPage(start);
    clickAfter(fromHtml, "Paint the walls");
    paste(fromHtml, {
      "text/html": "<div>Fix the tap</div><div>Call the plumber</div>",
      "text/plain": "Fix the tap\nCall the plumber",
    });
    expect(fromHtml.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the wallsFix the tap<br>Call the plumber | 300 |\n| Hall | New lamp | 80 |",
    );

    // Two paragraphs of text with an empty line between them
    const twoParas = openPage(start);
    clickAfter(twoParas, "Paint the walls");
    paste(twoParas, { "text/plain": "Fix the tap\n\nCall the plumber" });
    expect(twoParas.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the wallsFix the tap<br>Call the plumber | 300 |\n| Hall | New lamp | 80 |",
    );

    // Plain-text (Shift) paste into the last cell of a row doesn't add columns
    const plain = openPage(start);
    clickAfter(plain, "80");
    plain.editor.view.pasteText("one\ntwo\nthree");
    expect(plain.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the walls | 300 |\n| Hall | New lamp | 80one<br>two<br>three |",
    );

    // Bullet list from HTML or Markdown text stays inside the cell without splitting the table
    const htmlList = openPage(start);
    clickAfter(htmlList, "Paint the walls");
    paste(htmlList, { "text/html": "<ul><li>Fix the tap</li><li>Call the plumber</li></ul>" });
    expect(htmlList.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the wallsFix the tap<br>Call the plumber | 300 |\n| Hall | New lamp | 80 |",
    );

    const mdList = openPage(start);
    clickAfter(mdList, "Paint the walls");
    paste(mdList, { "text/plain": "- Fix the tap\n- Call the plumber" });
    expect(mdList.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint the wallsFix the tap<br>Call the plumber | 300 |\n| Hall | New lamp | 80 |",
    );

    // Pasting literal "---" into a cell preserves it as text instead of dropping it
    const dashes = openPage(start);
    clickAfter(dashes, "Hall");
    press(dashes, "Tab");
    select(dashes, "New lamp");
    paste(dashes, { "text/plain": "---" });
    expect(dashes.markdown).toContain("| Hall | --- | 80 |");

    // Inter-inline spaces at the root of pasted HTML or a pasted table cell stay intact
    const spaced = openPage(start);
    clickAfter(spaced, "Paint the walls");
    paste(spaced, { "text/html": "<b>Hello</b> <i>world</i>" });
    expect(spaced.markdown).toContain("| Kitchen | Paint the walls**Hello** *world* | 300 |");

    const spacedTable = openPage();
    paste(spacedTable, {
      "text/html":
        '<table><tr><th>Links</th></tr><tr><td><a href="https://example.com/1">One</a> <a href="https://example.com/2">Two</a></td></tr></table>',
    });
    expect(spacedTable.markdown.trim()).toBe(
      "| Links |\n| --- |\n| [One](https://example.com/1) [Two](https://example.com/2) |",
    );
  });

  it("preserve inline nodes and flatten blocks when dropping into a table cell", () => {
    const start =
      "See **bold** ![Plan](/files/a.png) `task:1234abcd` [[Recipes]]\n\nFirst block\n\nSecond block\n\n| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint | 300 |";
    const page = openPage(start);
    const { view } = page.editor;

    // Locate the position inside the "Paint" cell
    let cellPos = 0;
    page.editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "Paint") cellPos = pos + node.text.length;
    });
    vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: cellPos, inside: cellPos, affinity: 0 });

    // Drop an inline-only slice containing formatted text, Picture, itemMention, and pageLink
    const firstPara = page.editor.state.doc.child(0);
    const inlineSlice = new Slice(firstPara.content.cut(4), 0, 0);
    expect(inlineSlice.content.content.every((node) => node.isInline)).toBe(true);
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropEvent, "clientX", { value: 10 });
    Object.defineProperty(dropEvent, "clientY", { value: 10 });
    expect(
      view.someProp("handleDrop", (handle) => handle(view, dropEvent, inlineSlice, false)),
    ).toBe(true);
    expect(page.markdown).toContain(
      "| Kitchen | Paint**bold** ![Plan](/files/a.png) `task:1234abcd` [[Recipes]] | 300 |",
    );

    // Drop a single inline atom (Picture via NodeSelection) into a table cell
    const pagePic = openPage(start);
    const { view: viewPic } = pagePic.editor;
    let picPos = 0;
    let cellPosPic = 0;
    pagePic.editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "picture") picPos = pos;
      if (node.isText && node.text === "Paint") cellPosPic = pos + node.text.length;
    });
    vi.spyOn(viewPic, "posAtCoords").mockReturnValue({
      pos: cellPosPic,
      inside: cellPosPic,
      affinity: 0,
    });
    const picSlice = NodeSelection.create(pagePic.editor.state.doc, picPos).content();
    expect(picSlice.content.content.every((node) => node.isInline)).toBe(true);
    expect(
      viewPic.someProp("handleDrop", (handle) => handle(viewPic, dropEvent, picSlice, false)),
    ).toBe(true);
    expect(pagePic.markdown).toContain("| Kitchen | Paint![Plan](/files/a.png) | 300 |");

    // Drop two blocks into a table cell -> flattened into lines inside that cell
    const page2 = openPage(start);
    const { view: view2 } = page2.editor;
    let cellPos2 = 0;
    page2.editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "Paint") cellPos2 = pos + node.text.length;
    });
    vi.spyOn(view2, "posAtCoords").mockReturnValue({
      pos: cellPos2,
      inside: cellPos2,
      affinity: 0,
    });
    select(page2, "First block", "Second block");
    const blockSlice = page2.editor.state.selection.content();
    expect(
      view2.someProp("handleDrop", (handle) => handle(view2, dropEvent, blockSlice, false)),
    ).toBe(true);
    expect(page2.markdown).toContain("| Kitchen | PaintFirst block<br>Second block | 300 |");
  });

  it("still fill adjacent cells when pasting cells from another table", () => {
    const page = openPage(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Paint | 300 |\n| Hall | Lamp | 80 |",
    );
    clickBefore(page, "Paint");
    paste(page, { "text/html": "<table><tr><td>Fix tap</td><td>150</td></tr></table>" });
    expect(page.markdown).toBe(
      "| Room | To do | Cost |\n| --- | --- | --- |\n| Kitchen | Fix tap | 150 |\n| Hall | Lamp | 80 |",
    );
  });

  it("keep the shape of a pasted table whose cells hold paragraphs, lists, blocks or tables", () => {
    const page = openPage();
    paste(page, {
      "text/html": [
        "<table>",
        "<tr><th><strong>Room</strong></th><th><strong>To do</strong></th><th><strong>Cost</strong></th></tr>",
        "<tr>",
        "<td>Kitchen</td>",
        "<td><p>Paint the walls</p><p>Fix the tap</p></td>",
        '<td style="text-align: right">300</td>',
        "</tr>",
        "<tr>",
        "<td>Hall</td>",
        "<td><ul><li>New lamp</li><li>Check switch</li></ul></td>",
        '<td style="text-align: right">80</td>',
        "</tr>",
        "<tr>",
        "<td>Cellar</td>",
        "<td><h3>Notes</h3><pre><code>a\nb</code></pre><blockquote><p>Dry</p></blockquote><table><tr><td>X</td><td>Y</td></tr></table></td>",
        '<td style="text-align: right">0</td>',
        "</tr>",
        "</table>",
      ].join(""),
    });
    expect(page.markdown.trim()).toBe(
      [
        "| Room | To do | Cost |",
        "| --- | --- | ---: |",
        "| Kitchen | Paint the walls<br>Fix the tap | 300 |",
        "| Hall | New lamp<br>Check switch | 80 |",
        "| Cellar | Notes<br>a<br>b<br>Dry<br>X Y | 0 |",
      ].join("\n"),
    );
  });
});

describe("callouts", () => {
  it("start with > [!tip], which people know from other apps", () => {
    expect(typed("> [!tip] Look here")).toBe("> [!TIP]\n> Look here");
  });

  it("get their title from the first line", () => {
    const page = openPage("> [!NOTE]\n> The landlord is away.");
    clickBefore(page, "The landlord");
    press(page, "ArrowUp");
    const title = page.editor.state.doc.firstChild?.firstChild;
    expect(title?.type.name).toBe("calloutTitle");
    page.editor.commands.setTextSelection(2);
    type(page, "Good to know\nReally. ");
    expect(page.markdown).toBe("> [!NOTE] Good to know\n> Really. The landlord is away.");
  });

  it("go around the lines that are selected, and change their kind", () => {
    const page = openPage("One\n\n- Two\n\nThree");
    select(page, "One", "Two");
    setCallout(page.editor, "warning");
    expect(page.markdown).toBe("> [!WARNING]\n> One\n>\n> - Two\n\nThree");
    expect(currentCallout(page.editor.state)).toBe("warning");
    setCallout(page.editor, "tip");
    expect(page.markdown).toBe("> [!TIP]\n> One\n>\n> - Two\n\nThree");
  });

  it("go away and leave their text and title", () => {
    const page = openPage("> [!TIP] Ask twice\n> It helps.\n\nEnd");
    clickBefore(page, "helps");
    removeCallout(page.editor);
    expect(page.markdown).toBe("Ask twice\n\nIt helps.\n\nEnd");
    expect(page.editor.state.selection.$head.parent.textContent).toBe("It helps.");
    page.editor.commands.undo();
    clickBefore(page, "It helps");
    press(page, "Backspace");
    expect(page.markdown).toBe("Ask twice\n\nIt helps.\n\nEnd");
  });
});

describe("links", () => {
  it("come from typed addresses, but not from other words with dots", () => {
    expect(typed("See https://example.com/menu and example.txt now")).toBe(
      "See https://example.com/menu and example.txt now",
    );
    const page = openPage();
    type(page, "See https://example.com/menu ");
    clickAfter(page, "example.com");
    expect(linkAtCursor(page.editor)).toMatchObject({
      kind: "web",
      target: "https://example.com/menu",
      words: "https://example.com/menu",
    });
  });

  it("go on the selected words, change, and go away again", () => {
    const page = openPage("Look at the **new menu** today");
    select(page, "new menu");
    expect(linkAtCursor(page.editor)).toBeNull();
    expect(saveWebLink(page.editor, "https://example.com/menu", "")).toBe(true);
    expect(page.markdown).toBe("Look at the [**new menu**](https://example.com/menu) today");

    clickAfter(page, "new");
    expect(saveWebLink(page.editor, "https://example.com/other", "newer menu")).toBe(true);
    expect(page.markdown).toBe("Look at the [**newer menu**](https://example.com/other) today");

    clickAfter(page, "newer");
    removeLink(page.editor);
    expect(page.markdown).toBe("Look at the **newer menu** today");
  });

  it("show their address when nothing was selected, and never run a script", () => {
    const page = openPage("See ");
    expect(saveWebLink(page.editor, "javascript:alert(1)", "")).toBe(false);
    expect(saveWebLink(page.editor, "", "")).toBe(false);
    expect(page.markdown).toBe("See ");
    expect(saveWebLink(page.editor, "https://example.com", "")).toBe(true);
    expect(page.markdown).toBe("See [example.com](https://example.com)");
  });

  it("rejects unsafe URI schemes, protocol-relative URLs, and relative /api/* links across WebLink, paste, and Markdown load", () => {
    const fileAddr = `/files/${"c".repeat(32)}/offer.pdf`;
    const page = openPage("See ");

    for (const badHref of [
      "ftp://attacker.example/file",
      "ftps://attacker.example/file",
      "callto:12345",
      "sms:+15550100",
      "cid:part1",
      "xmpp:user@example.com",
      "//attacker.example/track",
      "/\\attacker.example/track",
      "http:/api/export?format=json",
      "/api/export?format=json",
      "/api/metrics/sessions.csv",
      "/?capture=evil",
      "#",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      expect(saveWebLink(page.editor, badHref, "bad"), badHref).toBe(false);
    }
    expect(page.markdown).toBe("See ");

    // Allowed link types still save cleanly
    for (const [goodHref, label] of [
      ["https://example.com/a", "HTTPS"],
      ["http://example.com/b", "HTTP"],
      ["mailto:alex@example.com", "Mail"],
      ["tel:+1-555-0100", "Phone"],
      ["#heading", "Jump"],
      [fileAddr, "Offer"],
    ] as const) {
      const p = openPage("Go ");
      expect(saveWebLink(p.editor, goodHref, label), goodHref).toBe(true);
      expect(p.editor.view.dom.querySelector(`a[href="${goodHref}"]`), goodHref).toBeTruthy();
    }

    // Loading Markdown with disallowed link targets renders plain text with zero <a href>
    const loaded = openPage(
      "[export](/api/export?format=json) [ftp](ftp://attacker.example/x) [proto](//attacker.example)",
    );
    expect(loaded.editor.view.dom.querySelector("a[href]")).toBeNull();
    expect(loaded.editor.view.dom.textContent).toContain("export");

    // Pasting raw HTML drops disallowed <a href> marks while preserving safe links
    const pasted = openPage();
    paste(pasted, {
      "text/html": [
        '<p><a href="/api/export?format=json">exp</a> ',
        '<a href="ftp://attacker.example/x">ftp</a> ',
        '<a href="//attacker.example">proto</a> ',
        '<a href="https://example.com/ok">ok</a> ',
        `<a href="${fileAddr}">file</a> `,
        '<a href="#sec">sec</a></p>',
      ].join(""),
    });
    const renderedHrefs = [...pasted.editor.view.dom.querySelectorAll("a[href]")].map((a) =>
      a.getAttribute("href"),
    );
    expect(renderedHrefs).toEqual(["https://example.com/ok", fileAddr, "#sec"]);
  });

  it("lead to pages between double brackets", () => {
    const page = openPage();
    type(page, "See [[Recipe ideas]] and [[Shops|some shops]].");
    expect(page.markdown).toBe("See [[Recipe ideas]] and [[Shops|some shops]].");
    const links: unknown[] = [];
    page.editor.state.doc.descendants((node) => {
      if (node.type.name === "pageLink") links.push(node.attrs);
    });
    expect(links).toEqual([
      { target: "Recipe ideas", label: null },
      { target: "Shops", label: "some shops" },
    ]);
  });

  it("change the page they lead to, unless its title cannot be linked", () => {
    const page = openPage("See [[Shops|some shops]] first");
    let place = 0;
    page.editor.state.doc.descendants((node, start) => {
      if (node.type.name === "pageLink") place = start;
    });
    page.editor.commands.setNodeSelection(place);
    expect(linkAtCursor(page.editor)).toMatchObject({ kind: "page", target: "Shops" });
    expect(savePageLink(page.editor, "Q1 [draft]", "")).toBe(false);
    expect(savePageLink(page.editor, "Bakeries", "Bakeries")).toBe(true);
    expect(page.markdown).toBe("See [[Bakeries]] first");
    page.editor.commands.setNodeSelection(place);
    removeLink(page.editor);
    expect(page.markdown).toBe("See Bakeries first");
  });

  it("open with a click", () => {
    const onOpenPage = vi.fn();
    const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
    const page = openPage("[[Recipes#Bread]] or [site](https://example.com)", { onOpenPage });
    const { view } = page.editor;
    const click = (link: Element | null) => {
      const event = new MouseEvent("click", { bubbles: true, button: 0 });
      Object.defineProperty(event, "target", { value: link });
      return view.someProp("handleClick", (handle) => handle(view, 1, event));
    };

    expect(click(view.dom.querySelector("a[data-page]"))).toBe(true);
    expect(onOpenPage).toHaveBeenCalledExactlyOnceWith("Recipes#Bread");
    expect(click(view.dom.querySelector("a[href]"))).toBe(true);
    expect(openWindow).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
    openWindow.mockRestore();
  });

  it("never wipes paragraph formatting when applying Link or Code across [[Page]] or inline atoms", () => {
    const start =
      "See **bold** [[Recipes]] and [Task](b4work://item/1234abcd) with *italic*, `kept`, and [other](https://other.example.com).";
    const page = openPage(start);
    select(page, "bold", "and ");
    expect(saveWebLink(page.editor, "https://example.com", "")).toBe(true);
    expect(page.markdown).toContain("[**bold**](https://example.com)");
    expect(page.markdown).toContain("[[Recipes]]");
    expect(page.markdown).toContain("[Task](b4work://item/1234abcd)");
    expect(page.markdown).toContain("*italic*");
    expect(page.markdown).toContain("`kept`");
    expect(page.markdown).toContain("[other](https://other.example.com)");
    // Single undo reverts the link cleanly
    page.editor.commands.undo();
    expect(page.markdown).toBe(start);

    const codeStart =
      "Use **bold** [[Recipes]] ![Plan](https://example.com/a.png) [Task](b4work://item/1234abcd) <kbd>K</kbd> with *italic* and `kept`.";
    const codePage = openPage(codeStart);
    select(codePage, "bold", "with");
    codePage.editor.commands.toggleCode();
    // No inline atom holds a code mark
    codePage.editor.state.doc.descendants((node) => {
      if (["pageLink", "itemMention", "picture", "sourceInline"].includes(node.type.name)) {
        expect(node.marks.some((mark) => mark.type.name === "code")).toBe(false);
      }
    });
    expect(codePage.markdown).toContain("**`bold`**");
    expect(codePage.markdown).toContain("[[Recipes]]");
    expect(codePage.markdown).toContain("![Plan](https://example.com/a.png)");
    expect(codePage.markdown).toContain("[Task](b4work://item/1234abcd)");
    expect(codePage.markdown).toContain("<kbd>");
    expect(codePage.markdown).toContain("*italic*");
    expect(codePage.markdown).toContain("`kept`");
  });
});

describe("pictures", () => {
  beforeEach(() => window.localStorage.clear());

  const pictureIn = (page: LivePage) => page.editor.view.dom.querySelector(".picture");

  it("only load from another site after someone asked for them", () => {
    const page = openPage("![A plan](https://pictures.example.com/plan.png)");
    expect(pictureIn(page)?.querySelector("img")).toBeNull();
    const button = pictureIn(page)?.querySelector("button");
    expect(button?.textContent).toBe("Show pictures from pictures.example.com");

    button?.click();

    expect(pictureIn(page)?.querySelector("img")?.getAttribute("src")).toBe(
      "https://pictures.example.com/plan.png",
    );
    // Other sites still have to wait
    const other = openPage("![](https://other.example.com/plan.png)");
    expect(pictureIn(other)?.querySelector("img")).toBeNull();
  });

  it("show right away when someone adds them, and can change", () => {
    const page = openPage("Here: ");
    expect(savePicture(page.editor, "javascript:alert(1)", "")).toBe(false);
    expect(savePicture(page.editor, "data:text/html,hi", "")).toBe(false);
    expect(savePicture(page.editor, "https://example.com/a.png", "A plan")).toBe(true);
    expect(page.markdown).toBe("Here: ![A plan](https://example.com/a.png)");
    expect(pictureIn(page)?.querySelector("img")).toBeTruthy();

    const { state, view } = page.editor;
    let place = 0;
    state.doc.descendants((node, start) => {
      if (node.type.name === "picture") place = start;
    });
    view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, place)));
    expect(selectedPicture(page.editor.state)).toEqual({
      address: "https://example.com/a.png",
      description: "A plan",
    });
    expect(savePicture(page.editor, "https://example.com/b.png", "Another")).toBe(true);
    expect(page.markdown).toBe("Here: ![Another](https://example.com/b.png)");
  });

  it("never loads disallowed internal app addresses or unsafe schemes as pictures", () => {
    const id = "b".repeat(32);
    const sameOrigin = `${window.location.origin}/api/export?format=json`;
    for (const [md, expectedText] of [
      ["![](/api/export?format=json)", "Could not load this picture"],
      ["![Export](/files/../api/export?format=json)", "Could not load this picture: Export"],
      [`![Loopback](${sameOrigin})`, "Could not load this picture: Loopback"],
      ["![Localhost](http://localhost:4310/api/export)", "Could not load this picture: Localhost"],
      ["![SubLocal](http://app.localhost/api/export)", "Could not load this picture: SubLocal"],
      ["![OtherPort](http://127.0.0.1:9999/secret.png)", "Could not load this picture: OtherPort"],
      ["![LoopRange](http://127.0.0.2/secret.png)", "Could not load this picture: LoopRange"],
      ["![ZeroHost](http://0.0.0.0:4310/api/export)", "Could not load this picture: ZeroHost"],
      ["![Ipv6Loop](http://[::1]:4310/api/export)", "Could not load this picture: Ipv6Loop"],
      [
        "![Ipv4Mapped](http://[::ffff:127.0.0.1]:4310/api/export)",
        "Could not load this picture: Ipv4Mapped",
      ],
      ["![Lan10](http://10.0.0.1/img.png)", "Could not load this picture: Lan10"],
      ["![Lan172](http://172.16.0.1/img.png)", "Could not load this picture: Lan172"],
      ["![Lan192](https://192.168.1.50/img.png)", "Could not load this picture: Lan192"],
      [
        "![LinkLocal](http://169.254.169.254/latest/meta-data/)",
        "Could not load this picture: LinkLocal",
      ],
      ["![Ula6](https://[fc00::1]/img.png)", "Could not load this picture: Ula6"],
      ["![Link6](http://[fe80::1]/img.png)", "Could not load this picture: Link6"],
      ["![Mdns](https://printer.local/img.png)", "Could not load this picture: Mdns"],
      ["![Http](http://example.com/pixel.gif)", "Could not load this picture: Http"],
      ["![Bad](javascript:alert(1))", "Could not load this picture: Bad"],
      ["![Proto](//evil.test/x.png)", "Could not load this picture: Proto"],
    ] as const) {
      const page = openPage(md);
      const box = pictureIn(page);
      expect(box?.querySelector("img"), md).toBeNull();
      expect(box?.querySelector("button"), md).toBeNull();
      expect(box?.textContent, md).toBe(expectedText);
    }

    // Valid /files/<32hex>/<name> still loads as an <img>
    const own = openPage(`![Plan](/files/${id}/plan.png)`);
    expect(pictureIn(own)?.querySelector("img")?.getAttribute("src")).toBe(`/files/${id}/plan.png`);
    expect(canOpenPicture(`/files/${id}/plan.png`)).toBe(true);
    expect(canOpenPicture("/api/export?format=json")).toBe(false);
    expect(canOpenPicture(sameOrigin)).toBe(false);
    expect(canOpenPicture("http://localhost:4310/api/export")).toBe(false);
    expect(canOpenPicture("https://192.168.1.1/pic.png")).toBe(false);
    expect(canOpenPicture("https://unapproved.example.com/x.png")).toBe(false);

    // savePicture refuses relative, same-origin, loopback, private/LAN, and cleartext http addresses
    const editorPage = openPage("Here: ");
    expect(savePicture(editorPage.editor, "/api/export?format=json", "")).toBe(false);
    expect(savePicture(editorPage.editor, sameOrigin, "")).toBe(false);
    expect(savePicture(editorPage.editor, "http://localhost:4310/api/export", "")).toBe(false);
    expect(savePicture(editorPage.editor, "https://[::1]:8443/x.png", "")).toBe(false);
    expect(savePicture(editorPage.editor, "https://192.168.1.50/x.png", "")).toBe(false);
    expect(savePicture(editorPage.editor, "http://example.com/x.png", "")).toBe(false);
    // Public HTTPS IP outside RFC 1918 remains allowed
    expect(savePicture(editorPage.editor, "https://172.32.0.1/ok.png", "Public")).toBe(true);

    // Pasting raw HTML with internal/same-origin img drops it
    const pasted = openPage();
    paste(pasted, {
      "text/html": `<p>Hi<img src="/api/export?format=json"><img src="${sameOrigin}"></p>`,
    });
    expect(pasted.markdown.trim()).toBe("Hi");
  });
});

describe("the part of a page that B4Work writes itself", () => {
  const START = "<!-- b4work:weekly-summary:start 2026-12-21 -->";
  const END = "<!-- b4work:weekly-summary:end -->";
  const WEEK = `${START}\n3 items done\n${END}\n\n## Notes\nA calm week.\n`;

  it("is between two lines that stay when someone writes around them", () => {
    const page = openPage(WEEK);
    const lines = page.editor.view.dom.querySelectorAll("[data-summary-mark]");
    expect([...lines].map((line) => line.textContent)).toEqual(["", ""]);
    clickAfter(page, "A calm week.");
    type(page, "\nOne more.");
    expect(page.markdown).toBe(`${WEEK.trimEnd()}\n\nOne more.\n`);
  });

  it("does not lose its first line to someone who types at the start of the page", () => {
    const page = openPage(WEEK);
    page.editor.commands.focus("start");
    type(page, "x");
    expect(page.markdown).toBe(WEEK.replace("3 items", "x3 items"));
  });

  it("is still one in another page", () => {
    const page = openPage(WEEK);
    page.editor.commands.selectAll();
    const { view } = page.editor;
    const { dom, text } = view.serializeForClipboard(view.state.selection.content());
    expect(dom.textContent).toBe("3 items doneNotesA calm week.");
    const other = openPage();
    paste(other, { "text/html": dom.innerHTML, "text/plain": text });
    expect(other.markdown).toBe(`${START}\n\n3 items done\n\n${END}\n\n## Notes\n\nA calm week.`);
  });
});

describe("copying and pasting", () => {
  /** What other apps get when someone copies the selection. */
  const copied = (page: LivePage) => {
    const { view } = page.editor;
    const { dom, text } = view.serializeForClipboard(view.state.selection.content());
    return { html: dom.innerHTML, text };
  };

  it("copies part of a line as plain words, and more than that as Markdown", () => {
    const page = openPage("Some **bold** words with [[Recipes]]\n\n- [x] one\n- [ ] two");
    select(page, "bold", "words with ");
    expect(copied(page).text).toBe("bold words with ");
    page.editor.commands.selectAll();
    expect(copied(page).text).toBe("Some **bold** words with [[Recipes]]\n\n- [x] one\n- [ ] two");
  });

  it("pastes everything into another page the way it was", () => {
    const markdown = [
      "## Costs",
      "",
      "Some **bold** words, [[Recipes|a page]], `task:1234abcd` and [a site](https://example.com).",
      "",
      "- [x] one",
      "- [ ] two",
      "  - three",
      "",
      TABLE,
      "",
      "> [!TIP] Ask twice",
      "> It helps.",
      "",
      "```js",
      "const a = 1;",
      "```",
      "",
      "<!-- a note -->",
    ].join("\n");
    const page = openPage(markdown);
    page.editor.commands.selectAll();

    const other = openPage();
    const { html, text } = copied(page);
    expect(text).toBe(markdown);
    paste(other, { "text/html": html, "text/plain": text });
    expect(other.markdown.trim()).toBe(markdown);

    const third = openPage();
    paste(third, { "text/plain": text });
    expect(third.markdown.trim()).toBe(markdown);
  });

  it("formats Markdown from other apps, but not when it goes into code", () => {
    const pasted = (markdown: string, text: string) => {
      const page = openPage(markdown);
      expect(paste(page, { "text/plain": text })).toBe(true);
      return page.markdown.trim();
    };

    expect(pasted("", "# Title\n\n- one\n- **two**")).toBe("# Title\n\n- one\n- **two**");
    expect(pasted("Start ", "**bold** end")).toBe("Start **bold** end");
    expect(pasted("", "two words")).toBe("two words");
    expect(pasted("", "- [ ] one\r\n- [ ] two")).toBe("- [ ] one\n- [ ] two");
    expect(pasted("", "1. **one**\n2. two")).toBe("1. **one**\n2. two");

    const code = openPage("```\nsome code\n```\n\nEnd");
    clickAfter(code, "code");
    paste(code, { "text/plain": " # no title" });
    expect(code.markdown).toBe("```\nsome code # no title\n```\n\nEnd");
  });

  it("pastes the signs of Markdown as they are without formatting", () => {
    const page = openPage();
    page.editor.view.pasteText("1. not *formatted*");
    expect(page.markdown.trim()).toBe("1\\. not \\*formatted\\*");
  });

  it("takes text from VS Code for code, unless it is Markdown", () => {
    const from = (mode: string, text: string) => {
      const page = openPage();
      paste(page, { "text/plain": text, "vscode-editor-data": JSON.stringify({ mode }) });
      return page.markdown.trim();
    };
    expect(from("typescript", "const a = 1;")).toBe("```typescript\nconst a = 1;\n```");
    expect(from("markdown", "# Title\n\n- one")).toBe("# Title\n\n- one");
    expect(from("plaintext", "Just words")).toBe("Just words");
  });

  it("puts a pasted address on the selected words", () => {
    const page = openPage("Look at the menu");
    select(page, "menu");
    paste(page, { "text/plain": "https://example.com/menu" });
    expect(page.markdown).toBe("Look at the [menu](https://example.com/menu)");
  });

  it("takes checklists and tables with merged cells from other web pages", () => {
    const page = openPage();
    paste(page, {
      "text/html": `<ul class="contains-task-list"><li><input type="checkbox" checked> one</li><li><input type="checkbox"> two</li></ul>`,
    });
    expect(page.markdown.trim()).toBe("- [x] one\n- [ ] two");

    const table = openPage();
    paste(table, {
      "text/html": `<table><tr><th colspan="2">Both</th><th>C</th></tr><tr><td rowspan="2">a</td><td>b</td><td>c</td></tr><tr><td>d</td><td>e</td></tr></table>`,
    });
    expect(table.markdown.trim()).toBe(
      "| Both |  | C |\n| --- | --- | --- |\n| a | b | c |\n|  | d | e |",
    );
  });

  it("leaves out scripts, styles and pictures that only work elsewhere", () => {
    const page = openPage();
    paste(page, {
      "text/html": `<p onclick="alert(1)">Hi <a href="javascript:alert(1)">there</a><img src="data:image/png;base64,AAAA"><script>alert(1)</script></p>`,
    });
    expect(page.markdown.trim()).toBe("Hi there");
  });
});

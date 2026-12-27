import { Extension } from "@tiptap/core";
import { Fragment, type Mark, type Node, type Schema, Slice } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { isInTable } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";
import { partsOf, sliceOf } from "./convert.ts";
import { type DocNode, textOf } from "./markdown/document.ts";
import { readInline, readNodes } from "./markdown/read.ts";
import { tidyBlocks } from "./markdown/tidy.ts";
import { MarkdownWriter } from "./markdown/write.ts";
import { isInTableCell } from "./tables.ts";

/** Copied text goes to other apps as Markdown, and Markdown from other apps comes in formatted. */
export const Clipboard = Extension.create({
  name: "clipboard",
  // Before the code block, which takes all text from VS Code for code
  priority: 200,

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          clipboardTextSerializer: asText,
          clipboardTextParser: (text, $context, isPlain, view) => {
            if ($context.parent.type.spec.code) return undefined as unknown as Slice;
            if (isInTableCell($context)) {
              return (
                isPlain
                  ? plainTextCellSlice(view.state.schema, text, $context.marks())
                  : readPastedInCell(view, text, $context.marks())
              ) as Slice;
            }
            // Shift+Ctrl+V pastes the text as it is
            return (isPlain ? undefined : readPasted(view, text)) as Slice;
          },
          transformPastedHTML: (html, view) => {
            const cleaned = withOwnAddresses(html);
            if (hasTableMarkup(cleaned)) return tidyPastedTables(cleaned);
            if (isInTable(view.state)) return flattenHtmlForCell(cleaned);
            return cleaned;
          },
          handlePaste(view, event) {
            const data = event.clipboardData;
            const language = languageOfCode(data?.getData("vscode-editor-data"));
            const { tr, selection } = view.state;
            if (language !== "markdown" && language !== "plaintext") return false;
            if (selection.$from.parent.type.spec.code) return false;
            const text = data?.getData("text/plain") ?? "";
            const inCell = isInTableCell(selection.$from);
            const slice = inCell
              ? language === "plaintext"
                ? plainTextCellSlice(view.state.schema, text, selection.$from.marks())
                : readPastedInCell(view, text, selection.$from.marks())
              : readPasted(view, text);
            view.dispatch(
              (slice ? tr.replaceSelection(slice) : tr.insertText(text)).scrollIntoView(),
            );
            return true;
          },
          handleDrop(view, event, slice, moved) {
            const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (!pos) return false;
            const $pos = view.state.doc.resolve(pos.pos);
            if (!isInTableCell($pos)) return false;
            if (isTableCellDrop(event, slice, moved)) return false;
            const flat = flattenSliceForCell(view.state.schema, slice);
            if (!flat) return false;
            const { state } = view;
            const tr = state.tr;
            let insertAt = pos.pos;
            if (moved) {
              const { from, to } = state.selection;
              tr.delete(from, to);
              insertAt = tr.mapping.map(insertAt);
            }
            tr.replaceRange(insertAt, insertAt, flat).scrollIntoView();
            view.dispatch(tr);
            return true;
          },
        },
      }),
    ];
  },
});

/** Part of a line is copied as plain text, and everything longer as Markdown. */
function asText({ content }: Slice): string {
  if (content.childCount === 1 && content.firstChild?.isTextblock) {
    return content.textBetween(0, content.size, "\n", (node) =>
      node.type.name === "hardBreak" ? "\n" : (node.type.spec.toText?.({ node }) ?? ""),
    );
  }
  return new MarkdownWriter().writeBlocks(tidyBlocks(partsOf(content)));
}

/** Text without any Markdown in it is left to the editor, which keeps all of its spaces. */
function readPasted(view: EditorView, text: string): Slice | undefined {
  const { schema } = view.state;
  const words = text.trim();
  if (!words) return undefined;
  if (!/[\r\n]/.test(words)) {
    const single = readSingleLine(schema, text, words);
    if (single !== "block") return single;
  }
  return sliceOf(schema, readNodes(text));
}

/**
 * Inside a table cell, a pasted Markdown table fills cells as usual, while paragraphs, lines and
 * lists become lines of the current cell instead of replacing adjacent cells or splitting the table.
 */
function readPastedInCell(
  view: EditorView,
  text: string,
  marks: readonly Mark[],
): Slice | undefined {
  const { schema } = view.state;
  const words = text.trim();
  if (!words) return plainTextCellSlice(schema, text, marks);
  if (!/[\r\n]/.test(words)) {
    const single = readSingleLine(schema, text, words);
    if (single !== "block") return single;
  }
  const blocks = readNodes(text);
  if (blocks.length === 1 && blocks[0]?.type === "table") {
    return sliceOf(schema, blocks);
  }
  return cellSliceFromBlocks(schema, blocks);
}

/** Parses one line of inline Markdown, returns `undefined` for plain text, or `"block"` for block syntax. */
function readSingleLine(schema: Schema, text: string, words: string): Slice | undefined | "block" {
  const read = readInline(words);
  const blocks = readNodes(words);
  const isOneLine = blocks.length === 1 && blocks[0]?.type === "paragraph";
  if (!isOneLine) return "block";
  if (read.length === 1 && read[0]?.text === words && !read[0].marks) return undefined;
  const space = (part: string): DocNode[] => (part ? [{ type: "text", text: part }] : []);
  const [before = "", after = ""] = text.split(words);
  const content = [...space(before), ...read, ...space(after)];
  return sliceOf(schema, [{ type: "paragraph", content }]);
}

/** Joins plain-text lines with line breaks so a Shift-paste into a cell never spills across cells. */
function plainTextCellSlice(
  schema: Schema,
  text: string,
  marks: readonly Mark[],
): Slice | undefined {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) return undefined;
  const lines = normalized.split(/\n+/);
  // Drop empty edge segments caused by leading/trailing line breaks
  while (lines.length > 1 && lines[0] === "") lines.shift();
  while (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const hardBreak = schema.nodes.hardBreak;
  const paragraph = schema.nodes.paragraph;
  if (!hardBreak || !paragraph) return undefined;
  const nodes: Node[] = [];
  lines.forEach((line, index) => {
    if (index > 0) nodes.push(hardBreak.create());
    if (line) nodes.push(schema.text(line, marks));
  });
  return Slice.maxOpen(Fragment.from(paragraph.create(null, nodes)));
}

/** Turns any blocks (paragraphs, lists, headings, quotes, code) into lines inside one cell paragraph. */
function cellSliceFromBlocks(schema: Schema, blocks: readonly DocNode[]): Slice {
  const inline = blocksToCellInline(blocks);
  return sliceOf(schema, [{ type: "paragraph", content: inline }]);
}

function blocksToCellInline(blocks: readonly DocNode[]): DocNode[] {
  const lines: DocNode[][] = [];
  const pushLine = (parts: readonly DocNode[]) => {
    if (parts.length > 0) lines.push([...parts]);
  };
  const visit = (node: DocNode) => {
    switch (node.type) {
      case "paragraph":
      case "heading":
        pushLine(node.content ?? []);
        break;
      case "codeBlock":
      case "sourceBlock": {
        for (const line of textOf(node).replace(/\r\n?/g, "\n").split("\n")) {
          if (line) pushLine([{ type: "text", text: line }]);
        }
        break;
      }
      case "bulletList":
      case "orderedList":
      case "taskList":
      case "listItem":
      case "taskItem":
      case "blockquote":
      case "table":
      case "tableRow":
      case "tableCell":
      case "tableHeader":
        for (const child of node.content ?? []) visit(child);
        break;
      case "callout": {
        const title = String(node.attrs?.title ?? "").trim();
        if (title) pushLine([{ type: "text", text: title }]);
        for (const child of node.content ?? []) visit(child);
        break;
      }
      case "horizontalRule":
        pushLine([{ type: "text", text: "---" }]);
        break;
      case "text":
      case "picture":
      case "itemMention":
      case "pageLink":
      case "sourceInline":
        pushLine([node]);
        break;
      default: {
        const text = textOf(node);
        if (text) pushLine([{ type: "text", text }]);
      }
    }
  };
  for (const block of blocks) visit(block);
  const inline: DocNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) inline.push({ type: "hardBreak" });
    inline.push(...line);
  });
  return inline;
}

function isTableSlice(slice: Slice): boolean {
  let { content } = slice;
  while (content.childCount === 1 && content.firstChild?.type.spec.tableRole === "table") {
    content = content.firstChild.content;
  }
  const role = content.firstChild?.type.spec.tableRole;
  return role === "row" || role === "cell" || role === "header_cell";
}

function isTableCellDrop(event: DragEvent, slice: Slice, moved: boolean): boolean {
  if (moved) return isTableSlice(slice);
  const html = event.dataTransfer?.getData("text/html") ?? "";
  if (html) return hasTableMarkup(html);
  return isTableSlice(slice);
}

function flattenSliceForCell(schema: Schema, slice: Slice): Slice | null {
  if (slice.size === 0) return null;
  // Preserve inline-only drops (formatted text, pictures, item mentions, page links) as-is
  if (slice.content.content.every((node) => node.isInline)) {
    return new Slice(slice.content, 0, 0);
  }
  if (slice.content.childCount === 1 && slice.content.firstChild?.type.name === "paragraph") {
    return Slice.maxOpen(slice.content);
  }
  return cellSliceFromBlocks(schema, partsOf(slice.content));
}

function languageOfCode(data: string | undefined): string | null {
  try {
    return data ? JSON.parse(data).mode : null;
  } catch {
    return null;
  }
}

/** Browsers add the address of this app to files that someone copied from one of its texts. */
function withOwnAddresses(html: string): string {
  return html.replaceAll(`"${window.location.origin}/files/`, '"/files/');
}

function hasTableMarkup(html: string): boolean {
  return /<(?:table|tr|td|th)\b/i.test(html);
}

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
  "META",
  "LINK",
  "TITLE",
  "COLGROUP",
  "COL",
]);

const INLINE_TAGS = new Set([
  "A",
  "ABBR",
  "B",
  "BDI",
  "BDO",
  "BR",
  "CITE",
  "CODE",
  "DATA",
  "DEL",
  "DFN",
  "EM",
  "I",
  "IMG",
  "INS",
  "KBD",
  "MARK",
  "Q",
  "S",
  "SAMP",
  "SMALL",
  "SPAN",
  "STRONG",
  "SUB",
  "SUP",
  "TIME",
  "U",
  "VAR",
  "WBR",
]);

/**
 * Tables in Markdown have no merged cells and hold one paragraph per cell. Expands merged cells,
 * flattens multi-block cell content (paragraphs, lists, headings, code, quotes, nested tables)
 * into lines separated by `<br>`, and drops whole-cell bold on pasted spreadsheet headers.
 */
function tidyPastedTables(html: string): string {
  const hasWrapper = /<table\b/i.test(html);
  const input = hasWrapper ? html : `<table><tbody>${html}</tbody></table>`;
  const page = new DOMParser().parseFromString(input, "text/html");
  const isInternal = Boolean(page.querySelector("[data-pm-slice]"));

  // Process only top-level tables so nested tables inside cells get flattened cleanly
  const topTables = [...page.querySelectorAll("table")].filter(
    (table) => !table.parentElement?.closest("table"),
  );
  for (const table of topTables) {
    expandMergedCells(table, page);
    const firstRow = table.querySelector("tr");
    const cells = [...table.querySelectorAll<HTMLTableCellElement>("th, td")].filter(
      (cell) => cell.closest("table") === table,
    );
    for (const cell of cells) {
      const paragraph = flattenToParagraph(cell, page);
      if (!isInternal && cell.closest("tr") === firstRow) {
        unwrapWholeBold(paragraph);
        if (cell.style.fontWeight) cell.style.fontWeight = "";
      }
      cell.replaceChildren(paragraph);
    }
  }
  return page.body.innerHTML;
}

/** Flattens non-table HTML pasted into a table cell so ProseMirror never turns blocks into cells. */
function flattenHtmlForCell(html: string): string {
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const marked of page.querySelectorAll("[data-pm-slice]")) {
    marked.removeAttribute("data-pm-slice");
  }
  const paragraph = flattenToParagraph(page.body, page);
  return paragraph.outerHTML;
}

function expandMergedCells(table: HTMLTableElement, page: Document): void {
  const merged = [...table.querySelectorAll<HTMLTableCellElement>("[colspan], [rowspan]")].filter(
    (cell) => cell.closest("table") === table,
  );
  for (const cell of merged) {
    const { colSpan, rowSpan } = cell;
    cell.removeAttribute("colspan");
    cell.removeAttribute("rowspan");
    const column = columnOf(cell);
    let row = cell.closest("tr");
    for (let below = 0; row && below < rowSpan; below += 1) {
      for (let right = below === 0 ? 1 : 0; right < colSpan; right += 1) {
        row.insertBefore(page.createElement(cell.tagName), row.children[column + right] ?? null);
      }
      row = row.nextElementSibling as HTMLTableRowElement | null;
    }
  }
}

/** Collapses all blocks inside `root` into one `<p>` with `<br>` between lines/blocks. */
function flattenToParagraph(root: Element, doc: Document): HTMLParagraphElement {
  const paragraph = doc.createElement("p");
  let needsBreak = false;
  let hasContent = false;

  const trimTrailingSpace = () => {
    const last = paragraph.lastChild;
    if (last?.nodeType === 3 && (last.textContent ?? "").trim() === "") {
      last.remove();
    }
  };

  const ensureBreak = () => {
    if (needsBreak && hasContent) {
      trimTrailingSpace();
      paragraph.appendChild(doc.createElement("br"));
      needsBreak = false;
    }
  };

  const endLine = () => {
    if (hasContent) {
      trimTrailingSpace();
      needsBreak = true;
    }
  };

  const appendInline = (node: globalThis.Node) => {
    ensureBreak();
    paragraph.appendChild(node);
    hasContent = true;
  };

  const isNextInlineSibling = (node: globalThis.Node | null): boolean => {
    let next = node?.nextSibling ?? null;
    while (next) {
      if (next.nodeType === 3) {
        if ((next.textContent ?? "").trim() !== "") return true;
        next = next.nextSibling;
        continue;
      }
      if (next.nodeType === 1) {
        const tag = (next as Element).tagName.toUpperCase();
        if (SKIP_TAGS.has(tag)) {
          next = next.nextSibling;
          continue;
        }
        return INLINE_TAGS.has(tag) && tag !== "BR";
      }
      next = next.nextSibling;
    }
    return false;
  };

  const walk = (parent: Element, inPre = false) => {
    for (const child of [...parent.childNodes]) {
      if (child.nodeType === 3) {
        const raw = child.textContent ?? "";
        if (inPre) {
          const lines = raw.replace(/\r\n?/g, "\n").split("\n");
          lines.forEach((line, index) => {
            if (index > 0) endLine();
            if (line) appendInline(doc.createTextNode(line));
          });
        } else if (raw.trim() !== "") {
          appendInline(doc.createTextNode(raw.replace(/\r\n?/g, " ")));
        } else if (hasContent && !needsBreak && raw.length > 0 && isNextInlineSibling(child)) {
          // Keep significant spaces between inline siblings (including direct children of root/cell)
          appendInline(doc.createTextNode(" "));
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      const tag = el.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) continue;

      if (tag === "BR") {
        if (hasContent) {
          paragraph.appendChild(doc.createElement("br"));
          needsBreak = false;
        }
        continue;
      }
      if (tag === "HR") {
        endLine();
        continue;
      }
      if (tag === "PRE") {
        endLine();
        walk(el, true);
        endLine();
        continue;
      }
      if (tag === "TR") {
        endLine();
        const nestedCells = [...el.children].filter((c) => {
          const t = c.tagName.toUpperCase();
          return t === "TD" || t === "TH";
        });
        if (nestedCells.length > 0) {
          nestedCells.forEach((nestedCell, index) => {
            if (index > 0 && hasContent && !needsBreak) {
              appendInline(doc.createTextNode(" "));
            }
            walk(nestedCell, false);
          });
        } else {
          walk(el, false);
        }
        endLine();
        continue;
      }
      if (INLINE_TAGS.has(tag)) {
        if (inPre) {
          walk(el, true);
          continue;
        }
        const clone = el.cloneNode(true) as Element;
        for (const bad of clone.querySelectorAll("script, style, noscript, template")) {
          bad.remove();
        }
        // Only treat as inline leaf if it doesn't wrap block elements
        if (
          !clone.querySelector("p, div, ul, ol, li, table, blockquote, pre, h1, h2, h3, h4, h5, h6")
        ) {
          appendInline(clone);
          continue;
        }
        walk(el, false);
        continue;
      }

      // Container / block elements (p, div, li, ul, ol, blockquote, h1-h6, table, etc.)
      const isContainerOnly =
        tag === "UL" ||
        tag === "OL" ||
        tag === "DL" ||
        tag === "TABLE" ||
        tag === "THEAD" ||
        tag === "TBODY" ||
        tag === "TFOOT";
      if (!isContainerOnly) endLine();
      walk(el, inPre);
      if (!isContainerOnly) endLine();
    }
  };

  walk(root);
  // Drop trailing whitespace or <br> nodes at the end of a cell
  while (
    paragraph.lastChild &&
    (paragraph.lastChild.nodeName === "BR" ||
      (paragraph.lastChild.nodeType === 3 && (paragraph.lastChild.textContent ?? "").trim() === ""))
  ) {
    paragraph.lastChild.remove();
  }
  return paragraph;
}

/** Removes bold wrappers when an entire pasted header cell is bold (as from spreadsheets). */
function unwrapWholeBold(paragraph: HTMLParagraphElement): void {
  const isBoldEl = (el: Element): boolean => {
    const tag = el.tagName.toUpperCase();
    if (tag === "B" || tag === "STRONG") return true;
    if (tag === "SPAN") {
      const weight = (el as HTMLElement).style?.fontWeight?.toLowerCase() ?? "";
      return weight === "bold" || Number(weight) >= 600;
    }
    return false;
  };
  let changed = true;
  while (changed) {
    changed = false;
    const meaningful = [...paragraph.childNodes].filter(
      (node) => node.nodeType !== 3 || (node.textContent ?? "").trim() !== "",
    );
    if (
      meaningful.length === 1 &&
      meaningful[0]?.nodeType === 1 &&
      isBoldEl(meaningful[0] as Element)
    ) {
      const bold = meaningful[0] as Element;
      bold.replaceWith(...bold.childNodes);
      changed = true;
    }
  }
}

function columnOf(cell: Element): number {
  return [...(cell.parentElement?.children ?? [])].indexOf(cell);
}

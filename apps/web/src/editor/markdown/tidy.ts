import { wikiLinkAt } from "@b4work/contracts/wikiLinks";
import { type DocMark, type DocNode, textOf } from "./document.ts";

/**
 * Brings the editor's document into the one form that Markdown can keep: no empty paragraphs, no
 * spaces at the start or end of a line, no bold spaces around bold words, and so on. What reading
 * gives and what is written are compared in this form.
 */
export function tidyBlocks(nodes: readonly DocNode[] | undefined): DocNode[] {
  return (nodes ?? []).flatMap((node) => {
    const tidy = tidyBlock(node);
    return tidy && !isEmptyParagraph(tidy) ? [tidy] : [];
  });
}

export function sameBlocks(a: readonly DocNode[], b: readonly DocNode[]): boolean {
  return blocksKey(a) === blocksKey(b);
}

/** A text that is the same for blocks that mean the same. */
export function blocksKey(tidy: readonly DocNode[], options?: { exactCode?: boolean }): string {
  return JSON.stringify(tidy, (key, value) => {
    // Which sign starts the lines of a list makes no difference
    if (key === "marker" || key === "delimiter") return undefined;
    // Inside lists, a tab at the start of a line of code is read as spaces
    if (!options?.exactCode && value?.type === "codeBlock") {
      return { ...value, type: "code", content: textOf(value).replace(/^[ \t]+/gm, " ") };
    }
    return value;
  });
}

export function isEmptyParagraph(node: DocNode | undefined): boolean {
  return node?.type === "paragraph" && !node.content?.length;
}

const known = new WeakMap<DocNode, DocNode | null>();

/** The tidy form of one block, or nothing for an empty one that has no meaning in Markdown. */
export function tidyBlock(node: DocNode): DocNode | null {
  const before = known.get(node);
  if (before !== undefined) return before;
  const tidy = makeTidy(node);
  known.set(node, tidy);
  return tidy;
}

function makeTidy(node: DocNode): DocNode | null {
  switch (node.type) {
    case "paragraph":
      return withText({ type: "paragraph" }, tidyInline(node.content));
    case "heading": {
      const level = Math.min(6, Math.max(1, Math.round(Number(node.attrs?.level)) || 1));
      return withText({ type: "heading", attrs: { level } }, tidyInline(node.content));
    }
    case "codeBlock": {
      const language = String(node.attrs?.language ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const code = textOf(node).replace(/\r\n?/g, "\n");
      return withText(
        { type: "codeBlock", attrs: { language: language || null } },
        code ? [{ type: "text", text: code }] : [],
      );
    }
    case "sourceBlock": {
      const source = textOf(node)
        .replace(/\r\n?/g, "\n")
        .replace(/^(?:[ \t]*\n)+/, "")
        .trimEnd();
      return source ? { type: "sourceBlock", content: [{ type: "text", text: source }] } : null;
    }
    case "summaryMark":
      return { type: "summaryMark", attrs: { source: node.attrs?.source } };
    case "horizontalRule":
      return { type: "horizontalRule" };
    case "blockquote":
      return { type: "blockquote", content: atLeastOne(tidyBlocks(node.content)) };
    case "callout":
      return {
        type: "callout",
        attrs: {
          kind: String(node.attrs?.kind ?? "note"),
          title: String(node.attrs?.title ?? "")
            .replace(/\s+/g, " ")
            .trim(),
        },
        content: atLeastOne(tidyBlocks(node.content)),
      };
    case "bulletList":
    case "taskList":
    case "orderedList":
      return tidyList(node);
    case "table":
      return tidyTable(node);
    default:
      return null;
  }
}

function withText(node: DocNode, content: DocNode[]): DocNode {
  if (content.length > 0) node.content = content;
  return node;
}

function atLeastOne(blocks: DocNode[]): DocNode[] {
  return blocks.length > 0 ? blocks : [{ type: "paragraph" }];
}

function tidyList(node: DocNode): DocNode | null {
  const isTasks = node.type === "taskList";
  const items = (node.content ?? []).map((item): DocNode => {
    const [first, ...rest] = (item.content ?? []).map(tidyBlock).filter((block) => block !== null);
    const others = rest.filter((block) => !isEmptyParagraph(block));
    // The first line may be empty, but not when the next block is text as well
    const skipsFirst = !isTasks && isEmptyParagraph(first) && others[0]?.type === "paragraph";
    const content = [...(first && !skipsFirst ? [first] : []), ...others];
    if (content[0]?.type !== "paragraph") content.unshift({ type: "paragraph" });
    return isTasks
      ? { type: "taskItem", attrs: { checked: Boolean(item.attrs?.checked) }, content }
      : { type: "listItem", content };
  });
  if (items.length === 0) return null;

  const hasBlankLine = items.length > 1 || blocksAfterText(items[0]).length > 0;
  const tight =
    items.every(fitsWithoutBlankLines) && (node.attrs?.tight !== false || !hasBlankLine);
  if (node.type === "orderedList") {
    const start = Math.round(Number(node.attrs?.start ?? 1));
    return {
      type: "orderedList",
      attrs: {
        start: start >= 0 && start < 1e9 ? start : 1,
        delimiter: node.attrs?.delimiter === ")" ? ")" : ".",
        tight,
      },
      content: items,
    };
  }
  const marker = node.attrs?.marker;
  return {
    type: node.type,
    attrs: { marker: marker === "*" || marker === "+" ? marker : "-", tight },
    content: items,
  };
}

/** The blocks of a list item that could have a blank line before them. */
function blocksAfterText(item: DocNode | undefined): DocNode[] {
  const [first, ...others] = item?.content ?? [];
  return item?.type === "listItem" && isEmptyParagraph(first) ? others.slice(1) : others;
}

/** Whether the parts of a list item can follow each other without a blank line between them. */
function fitsWithoutBlankLines(item: DocNode): boolean {
  return blocksAfterText(item).every((block) => {
    if (block.type === "codeBlock") return true;
    if (block.type === "taskList") return true;
    // Text goes on in the line below it, unless that line is surely the start of a list
    if (block.type === "bulletList") return !isEmptyParagraph(block.content?.[0]?.content?.[0]);
    if (block.type === "orderedList") {
      return block.attrs?.start === 1 && !isEmptyParagraph(block.content?.[0]?.content?.[0]);
    }
    return false;
  });
}

export function isList(node: DocNode | undefined): boolean {
  return node?.type === "bulletList" || node?.type === "taskList" || node?.type === "orderedList";
}

function tidyTable(node: DocNode): DocNode | null {
  const rows = (node.content ?? []).map((row) =>
    (row.content ?? []).flatMap((cell) => {
      const span = Math.max(1, Number(cell.attrs?.colspan) || 1);
      return [cell, ...Array.from({ length: span - 1 }, () => null)];
    }),
  );
  const columns = Math.max(0, ...rows.map((row) => row.length));
  if (columns === 0) return null;
  const aligns = Array.from({ length: columns }, (_, column) => {
    const align = rows[0]?.[column]?.attrs?.align;
    return align === "left" || align === "center" || align === "right" ? align : null;
  });
  return {
    type: "table",
    content: rows.map((row, index) => ({
      type: "tableRow",
      content: aligns.map((align, column) => ({
        type: index === 0 ? "tableHeader" : "tableCell",
        attrs: { align },
        content: [withText({ type: "paragraph" }, tidyInline(cellContent(row[column])))],
      })),
    })),
  };
}

/** A cell holds one line of text. Several, as from a pasted table, become line breaks. */
function cellContent(cell: DocNode | null | undefined): DocNode[] {
  return (cell?.content ?? []).flatMap((block, index) => [
    ...(index > 0 ? [{ type: "hardBreak" }] : []),
    ...(block.type === "paragraph" || block.type === "heading"
      ? (block.content ?? [])
      : [{ type: "text", text: textOf(block) }]),
  ]);
}

const MARK_ORDER = ["link", "bold", "italic", "strike", "code"];
/** Signs like `**` have to touch a word, so spaces at the ends stay outside of these */
const WRAPPING_MARKS = ["link", "bold", "italic", "strike"];

export function markKey(mark: DocMark): string {
  return mark.type === "link"
    ? `link ${JSON.stringify([mark.attrs?.href ?? "", mark.attrs?.title ?? null])}`
    : mark.type;
}

function tidyMarks(marks: readonly DocMark[] | undefined): DocMark[] {
  return MARK_ORDER.flatMap((type) => {
    const mark = marks?.find((candidate) => candidate.type === type);
    if (!mark) return [];
    if (type !== "link") return [{ type }];
    const href = String(mark.attrs?.href ?? "");
    const title = mark.attrs?.title ? String(mark.attrs.title).replace(/\s+/g, " ").trim() : null;
    return [{ type, attrs: { href, title: title || null } }];
  });
}

function hasMark(node: DocNode, type: string): boolean {
  return Boolean(node.marks?.some((mark) => mark.type === type));
}

const isBlank = (node: DocNode) =>
  node.type === "text" && !hasMark(node, "code") && /^[ \t]*$/.test(node.text ?? "");

/** The text of a paragraph, heading or table cell in its tidy form. */
export function tidyInline(nodes: readonly DocNode[] | undefined): DocNode[] {
  let parts = (nodes ?? []).flatMap(splitText);

  // No spaces at either end of a line, and no line breaks at either end of the text
  parts = trimLines(trimLines(parts).reverse()).reverse();

  for (const type of WRAPPING_MARKS) parts = unmarkOuterSpaces(parts, type);
  parts = splitOverlaps(parts);

  // Text with the same formatting is one piece
  const merged: DocNode[] = [];
  for (const part of parts) {
    const last = merged.at(-1);
    if (part.type === "text" && last?.type === "text" && sameMarks(last, part)) {
      merged[merged.length - 1] = { ...last, text: `${last.text}${part.text}` };
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function sameMarks(a: DocNode, b: DocNode): boolean {
  return (a.marks ?? []).map(markKey).join() === (b.marks ?? []).map(markKey).join();
}

/** Cuts text into words and spaces, so that each can get its own formatting. */
function splitText(node: DocNode): DocNode[] {
  if (node.type === "hardBreak") return [{ type: "hardBreak" }];
  const isBlankCode = node.type === "text" && node.text?.trim() === "";
  const marks = tidyMarks(node.marks).filter((mark) => mark.type !== "code" || !isBlankCode);
  const withMarks = (part: DocNode): DocNode => (marks.length > 0 ? { ...part, marks } : part);
  if (node.type === "text") {
    // Characters that end a line for JavaScript, but not for Markdown
    const text = (node.text ?? "").replace(/\r\n?/g, "\n").replace(/[\v\f\u2028\u2029]/g, " ");
    if (hasMark(node, "code") && text.trim() !== "") {
      return [withMarks({ type: "text", text: text.replaceAll("\n", " ") })];
    }
    return text
      .split(/([ \t]+|\n)/)
      .filter((part) => part !== "")
      .map((part) =>
        part === "\n" ? { type: "hardBreak" } : withMarks({ type: "text", text: part }),
      );
  }
  const attrs = node.attrs ?? {};
  // Non-text inline atoms cannot carry Markdown inline code spans.
  const atomMarks = marks.filter((mark) => mark.type !== "code");
  const withAtomMarks = (part: DocNode, allowed: DocMark[] = atomMarks): DocNode =>
    allowed.length > 0 ? { ...part, marks: allowed } : part;
  switch (node.type) {
    case "picture":
      return [
        withAtomMarks({
          type: "picture",
          attrs: {
            src: String(attrs.src ?? ""),
            alt: String(attrs.alt ?? "")
              .replace(/\s+/g, " ")
              .trim(),
            title: attrs.title ? String(attrs.title).replace(/\s+/g, " ").trim() || null : null,
          },
        }),
      ];
    case "itemMention": {
      const mentionMarks = atomMarks.filter((mark) => mark.type !== "link");
      const rawLabel = attrs.label ? String(attrs.label).replace(/\s+/g, " ").trim() : "";
      return [
        withAtomMarks(
          {
            type: "itemMention",
            attrs: { id: String(attrs.id ?? ""), label: rawLabel || null },
          },
          mentionMarks,
        ),
      ];
    }
    case "pageLink": {
      const source = pageLinkSource(node);
      const link = wikiLinkAt(source);
      const pageLinkMarks = atomMarks.filter((mark) => mark.type !== "link");
      // A title with signs like "]" cannot be linked
      return link?.raw === source
        ? [
            withAtomMarks(
              { type: "pageLink", attrs: { target: link.target, label: link.alias } },
              pageLinkMarks,
            ),
          ]
        : splitText({ type: "text", text: textOf(node), marks });
    }
    case "sourceInline":
      return attrs.source
        ? [withAtomMarks({ type: "sourceInline", attrs: { source: String(attrs.source) } })]
        : [];
    default:
      return [];
  }
}

/** `[[Page]]`, or `[[Page|other words]]`. */
export function pageLinkSource(node: DocNode): string {
  const { target, label } = node.attrs ?? {};
  const words = [target, label].filter(Boolean).map((part) => String(part).replace(/\s+/g, " "));
  return `[[${words.join("|")}]]`;
}

/** Drops spaces at the start of each line and line breaks at the start of the text. */
function trimLines(parts: DocNode[]): DocNode[] {
  let atLineStart = true;
  const kept: DocNode[] = [];
  for (const part of parts) {
    if (atLineStart && isBlank(part)) continue;
    if (part.type === "hardBreak") {
      atLineStart = true;
      if (kept.length > 0) kept.push(part);
      continue;
    }
    atLineStart = false;
    kept.push(part);
  }
  return kept;
}

/** The node without the formatting that `drops` picks. */
function unmark(node: DocNode, drops: (mark: DocMark) => boolean): DocNode {
  const { marks, ...rest } = node;
  const kept = marks?.filter((mark) => !drops(mark)) ?? [];
  return kept.length > 0 ? { ...rest, marks: kept } : rest;
}

/** A space or a line break, which has no formatting that anyone could see. */
const isSpace = (node: DocNode | undefined) =>
  node !== undefined && (isBlank(node) || node.type === "hardBreak");

function unmarkOuterSpaces(parts: DocNode[], type: string): DocNode[] {
  const keyAt = (index: number) => {
    const mark = parts[index]?.marks?.find((candidate) => candidate.type === type);
    return mark ? markKey(mark) : null;
  };
  const isType = (mark: DocMark) => mark.type === type;
  const result = [...parts];
  let start = 0;
  while (start < parts.length) {
    const key = keyAt(start);
    let end = start + 1;
    // A line break belongs to the formatting around it
    while (end < parts.length && (keyAt(end) === key || parts[end]?.type === "hardBreak")) end += 1;
    if (key !== null) {
      for (let index = start; index < end && isSpace(parts[index]); index += 1) {
        result[index] = unmark(parts[index] as DocNode, isType);
      }
      for (let index = end - 1; index > start && isSpace(parts[index]); index -= 1) {
        result[index] = unmark(parts[index] as DocNode, isType);
      }
    }
    start = end;
  }
  return result;
}

/** The formatting that starts at a node and goes on the longest, which goes on the outside. */
export function outerMark(
  nodes: readonly DocNode[],
  start: number,
  open: readonly string[],
): { mark: DocMark; end: number } | null {
  let outer: { mark: DocMark; end: number } | null = null;
  for (const mark of nodes[start]?.marks ?? []) {
    if (mark.type === "code" || open.includes(markKey(mark))) continue;
    const end = endOfMark(nodes, start, markKey(mark));
    if (!outer || end > outer.end) outer = { mark, end };
  }
  return outer;
}

function endOfMark(nodes: readonly DocNode[], start: number, key: string): number {
  let end = start + 1;
  for (let index = end; index < nodes.length; index += 1) {
    const node = nodes[index];
    // Formatting goes on over a line break
    if (node?.type === "hardBreak") continue;
    if (!node?.marks?.some((mark) => markKey(mark) === key)) break;
    end = index + 1;
  }
  return end;
}

/**
 * When a bold "one two" and an italic "two three" overlap, one of them has to end and start again
 * in the middle: `**one *two*** *three*`. The space there is in neither of them.
 */
function splitOverlaps(parts: readonly DocNode[], open: readonly string[] = []): DocNode[] {
  const rest = [...parts];
  const result: DocNode[] = [];
  let index = 0;
  while (index < rest.length) {
    const outer = outerMark(rest, index, open);
    if (!outer) {
      result.push(rest[index] as DocNode);
      index += 1;
      continue;
    }
    const inside = [...open, markKey(outer.mark)];
    result.push(...splitOverlaps(rest.slice(index, outer.end), inside));
    index = outer.end;
    for (let next = index; isSpace(rest[next]); next += 1) {
      rest[next] = unmark(rest[next] as DocNode, (mark) => !open.includes(markKey(mark)));
    }
  }
  return result;
}

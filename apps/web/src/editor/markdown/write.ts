import { type DocMark, type DocNode, textOf } from "./document.ts";
import { type LinkTargets, readInline, readNodes } from "./read.ts";
import {
  isEmptyParagraph,
  isList,
  markKey,
  outerMark,
  pageLinkSource,
  sameBlocks,
  tidyBlocks,
  tidyInline,
} from "./tidy.ts";

/** One way to write formatted text. Most text works out with the first, plainest one. */
interface TextStyle {
  italic: "*" | "_";
  /** Put a separator where signs and letters would keep each other from counting */
  separate?: boolean;
  /** Write every link as `[text](address)`, even when its text is the address */
  fullLinks?: boolean;
  /** Put a backslash before everything that could mean something */
  escapeAll?: boolean;
}

const TEXT_STYLES: readonly TextStyle[] = [
  { italic: "*" },
  { italic: "_" },
  { italic: "*", separate: true },
  { italic: "_", separate: true },
  { italic: "*", fullLinks: true },
  { italic: "_", separate: true, fullLinks: true },
  { italic: "*", fullLinks: true, escapeAll: true },
  { italic: "_", separate: true, fullLinks: true, escapeAll: true },
];

/** What to give up when formatted text cannot be written at all: the words matter more. */
const FORMATTING_TO_DROP = [
  ["code"],
  ["strike"],
  ["italic"],
  ["bold"],
  ["strike", "italic", "bold"],
  ["strike", "italic", "bold", "code"],
  ["strike", "italic", "bold", "code", "link"],
];

type Place = "paragraph" | "heading" | "cell";

/** A piece of written text. `open` and `close` are signs like `**` around formatted text. */
interface Piece {
  text: string;
  kind?: "open" | "close" | "code" | "address" | "pageLink";
}

/**
 * Writes blocks as Markdown. What it writes is read again and compared, so formatting never turns
 * into something else, and text only gets backslashes where it needs them.
 *
 * All blocks have to be in their tidy form.
 */
export class MarkdownWriter {
  private readonly links: LinkTargets;
  private readonly known = new WeakMap<DocNode, string>();

  constructor(links: LinkTargets = {}) {
    this.links = links;
  }

  writeBlocks(blocks: readonly DocNode[]): string {
    return this.join(blocks, "\n\n");
  }

  /** `marker` is the sign to use for the lines of a list, in place of its own. */
  writeBlock(block: DocNode, marker?: string): string {
    if (marker) return this.block(block, marker);
    let text = this.known.get(block);
    if (text === undefined) {
      text = this.block(block);
      this.known.set(block, text);
    }
    return text;
  }

  private block(block: DocNode, marker?: string): string {
    const content = block.content ?? [];
    switch (block.type) {
      case "paragraph":
        return this.formatted(
          content,
          "paragraph",
          (text) => text,
          (inline) => [{ type: "paragraph", content: inline }],
        );
      case "heading": {
        const signs = "#".repeat(Number(block.attrs?.level ?? 1));
        return this.formatted(
          content,
          "heading",
          // Signs at the end of a heading would be dropped
          (text) => `${signs} ${text.replace(/(^|[ \t])(#+)$/, "$1\\$2")}`.trimEnd(),
          (inline) => [{ ...block, content: inline }],
        );
      }
      case "codeBlock":
        return codeBlock(block);
      case "horizontalRule":
        return "---";
      case "blockquote":
        return quoted(this.join(content, "\n\n"));
      case "callout": {
        const kind = `[!${String(block.attrs?.kind).toUpperCase()}]`;
        const header = [kind, block.attrs?.title].filter(Boolean).join(" ");
        const body = this.join(content, "\n\n");
        if (!body) return quoted(header);
        return quoted(`${header}${content[0]?.type === "paragraph" ? "\n" : "\n\n"}${body}`);
      }
      case "bulletList":
      case "taskList":
      case "orderedList":
        return this.list(block, marker);
      case "table":
        return this.table(block);
      case "summaryMark":
        return String(block.attrs?.source ?? "");
      default:
        return ended(textOf(block));
    }
  }

  /** Blocks one after the other. */
  private join(blocks: readonly DocNode[], separator: string): string {
    let text = "";
    let usedMarker: string | undefined;
    blocks.forEach((block, index) => {
      const before = blocks[index - 1];
      let marker = markerOf(block);
      let gap = separator;
      if (before && followsSameKind(before, block) && marker === usedMarker) {
        // Checkboxes and bullets can share a list. Other lists that touch need different signs.
        if (before.type !== block.type && before.attrs?.tight && block.attrs?.tight) gap = "\n";
        else marker = otherMarker(marker);
      }
      const isOwn = marker === markerOf(block);
      text += (index > 0 ? gap : "") + this.writeBlock(block, isOwn ? undefined : marker);
      usedMarker = marker;
    });
    return text;
  }

  private list(block: DocNode, marker: string | undefined): string {
    const sign = marker ?? markerOf(block) ?? "-";
    const start = Number(block.attrs?.start ?? 1);
    const separator = block.attrs?.tight ? "\n" : "\n\n";
    return (block.content ?? [])
      .map((item, index) =>
        this.item(item, block.type === "orderedList" ? `${start + index}${sign}` : sign, separator),
      )
      .join(separator);
  }

  private item(item: DocNode, sign: string, separator: string): string {
    const [first, ...others] = item.content ?? [];
    const isEmpty = isEmptyParagraph(first);
    let line = first && !isEmpty ? this.writeBlock(first) : "";
    let box = "";
    if (item.type === "taskItem") {
      box = item.attrs?.checked ? "[x]" : "[ ]";
      line = line.replace(/^\u00a0/, "&nbsp;");
    } else if (/^[-*+]$/.test(sign) && /^\[[ xX]\](?:\s|$)/.test(line)) {
      line = `\\${line}`;
    } else if (line && isRuler(`${sign} ${line.split("\n", 1)[0]}`)) {
      line = `\\${line}`;
    }

    let text = [sign, box, line].filter(Boolean).join(" ");
    if (others.length > 0) {
      text += (isEmpty && !box ? "\n" : separator) + this.join(others, separator);
    }
    return indented(text, " ".repeat(sign.length + 1));
  }

  private table(block: DocNode): string {
    const rows = (block.content ?? []).map((row) =>
      tableRow((row.content ?? []).map((cell) => this.cell(cell))),
    );
    const rule = (block.content?.[0]?.content ?? []).map((cell) => {
      const align = cell.attrs?.align;
      if (align === "center") return ":---:";
      if (align === "right") return "---:";
      return align === "left" ? ":---" : "---";
    });
    rows.splice(1, 0, tableRow(rule));
    return rows.join("\n");
  }

  private cell(cell: DocNode): string {
    let text = this.known.get(cell);
    if (text === undefined) {
      text = this.formatted(
        cell.content?.[0]?.content ?? [],
        "cell",
        (written) => written,
        (inline) => [oneCellTable(inline)],
        (written) => `${tableRow([written])}\n${tableRow(["---"])}`,
      );
      this.known.set(cell, text);
    }
    return text;
  }

  /** Writes formatted text in the first way that gives the same text when it is read again. */
  private formatted(
    content: readonly DocNode[],
    place: Place,
    write: (text: string) => string,
    asBlocks: (content: DocNode[]) => DocNode[],
    toRead: (written: string) => string = (written) => written,
  ): string {
    if (content.length === 0) return write("");
    let written = "";
    for (const dropped of [[], ...FORMATTING_TO_DROP]) {
      const kept = dropped.length > 0 ? withoutMarks(content, dropped) : [...content];
      const wanted = tidyBlocks(asBlocks(kept));
      const tried = new Set<string>();
      for (const style of TEXT_STYLES) {
        written = write(this.text(kept, place, style));
        if (tried.has(written)) continue;
        tried.add(written);
        const read = tidyBlocks(readNodes(toRead(written), this.links));
        if (sameBlocks(read, wanted)) return written;
      }
    }
    return written;
  }

  private text(content: readonly DocNode[], place: Place, style: TextStyle): string {
    const pieces = this.pieces(content, [], place, style);
    let text = "";
    let before: Piece | undefined;
    for (const piece of style.separate ? separated(pieces) : pieces) {
      // "!" before a link would turn it into a picture
      if (piece.text.startsWith("[") && /(?:^|[^\\])(?:\\\\)*!$/.test(text)) {
        text = `${text.slice(0, -1)}\\!`;
      }
      // "[[Page]](address)" would be a link to the address
      if (before?.kind === "pageLink" && piece.text.startsWith("(")) text += "\\";
      text += piece.text;
      before = piece;
    }
    if (place === "cell") return text.replaceAll("|", "\\|");
    if (place === "heading") return text;
    return text
      .split("\n")
      .map((line) => (line === "" ? "\\" : escapeLineStart(line)))
      .join("\n");
  }

  private pieces(
    nodes: readonly DocNode[],
    open: readonly string[],
    place: Place,
    style: TextStyle,
  ): Piece[] {
    const pieces: Piece[] = [];
    let index = 0;
    while (index < nodes.length) {
      const outer = outerMark(nodes, index, open);
      if (!outer) {
        pieces.push(this.piece(nodes[index] as DocNode, open, place, style));
        index += 1;
        continue;
      }
      const { mark, end } = outer;
      const inside = nodes.slice(index, end);
      const nowOpen = [...open, markKey(mark)];
      if (mark.type === "link") {
        pieces.push(this.link(mark, inside, nowOpen, place, style));
      } else {
        const sign = mark.type === "bold" ? "**" : mark.type === "strike" ? "~~" : style.italic;
        pieces.push({ text: sign, kind: "open" });
        pieces.push(...this.pieces(inside, nowOpen, place, style));
        pieces.push({ text: sign, kind: "close" });
      }
      index = end;
    }
    return pieces;
  }

  private piece(node: DocNode, open: readonly string[], place: Place, style: TextStyle): Piece {
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case "hardBreak":
        return { text: place === "paragraph" ? "\n" : "<br>" };
      case "picture": {
        const alt = this.plainText(String(attrs.alt ?? ""), style, true);
        return { text: `![${alt}](${linkTarget(attrs.src, attrs.title)})` };
      }
      case "itemMention": {
        const label = attrs.label ? String(attrs.label).replace(/\s+/g, " ").trim() : "";
        if (label) {
          return { text: `[${this.plainText(label, style, true)}](b4work://item/${attrs.id})` };
        }
        return { text: `\`task:${attrs.id}\``, kind: "code" };
      }
      case "pageLink":
        return { text: pageLinkSource(node), kind: "pageLink" };
      case "sourceInline":
        return { text: String(attrs.source ?? "") };
      default: {
        const text = node.text ?? "";
        if (node.marks?.some((mark) => mark.type === "code")) {
          return { text: codeSpan(text), kind: "code" };
        }
        return {
          text: this.plainText(
            text,
            style,
            open.some((key) => key.startsWith("link")),
          ),
        };
      }
    }
  }

  private plainText(text: string, style: TextStyle, isInLink: boolean): string {
    if (style.escapeAll || !this.readsAsItself(text)) return escapeText(text);
    // A backslash at the end would change what comes after it
    const safe = text.replace(/\\$/, "\\\\");
    return isInLink ? safe.replace(/[[\]]/g, "\\$&") : safe;
  }

  /** Whether text means the same with and without Markdown: `2 * 3` does, `*2*` does not. */
  private readsAsItself(text: string): boolean {
    if (!/[\\`*_[\]<&~@]|:\/\/|www\./i.test(text)) return true;
    const read = readInline(text, this.links);
    return read.length === 1 && read[0]?.text === text && !read[0].marks;
  }

  private link(
    mark: DocMark,
    nodes: readonly DocNode[],
    open: readonly string[],
    place: Place,
    style: TextStyle,
  ): Piece {
    const [node] = nodes;
    if (!style.fullLinks && nodes.length === 1 && node?.type === "text" && !mark.attrs?.title) {
      // An address that is its own text needs no signs at all
      const text = node.text ?? "";
      const read = readInline(text);
      const readMark = read[0]?.marks?.[0];
      const isWhole = read.length === 1 && read[0]?.text === text;
      if (isWhole && node.marks?.length === open.length && readMark) {
        if (markKey(readMark) === markKey(mark)) return { text, kind: "address" };
      }
    }
    const inner = this.pieces(nodes, open, place, style);
    const label = (style.separate ? separated(inner) : inner).map((piece) => piece.text).join("");
    return { text: `[${label}](${linkTarget(mark.attrs?.href, mark.attrs?.title)})` };
  }
}

/** The sign that starts the lines of a list: `-`, `*` or `+`, or what follows its numbers. */
export function markerOf(block: DocNode): string | undefined {
  if (!isList(block)) return undefined;
  const { delimiter, marker } = block.attrs ?? {};
  return String(block.type === "orderedList" ? (delimiter ?? ".") : (marker ?? "-"));
}

/** Whether both are lists, and Markdown would take them for one if they used the same sign. */
export function followsSameKind(before: DocNode, block: DocNode): boolean {
  if (!isList(before) || !isList(block)) return false;
  return (before.type === "orderedList") === (block.type === "orderedList");
}

export function otherMarker(marker: string | undefined): string {
  if (marker === "." || marker === ")") return marker === "." ? ")" : ".";
  return marker === "-" ? "*" : "-";
}

function withoutMarks(nodes: readonly DocNode[], types: readonly string[]): DocNode[] {
  return tidyInline(
    nodes.map((node) => ({
      ...node,
      marks: node.marks?.filter((mark) => !types.includes(mark.type)),
    })),
  );
}

function oneCellTable(content: DocNode[]): DocNode {
  const cell: DocNode = {
    type: "tableHeader",
    attrs: { align: null },
    content: [{ type: "paragraph", content }],
  };
  return { type: "table", content: [{ type: "tableRow", content: [cell] }] };
}

function codeBlock(block: DocNode): string {
  const code = textOf(block);
  const language = String(block.attrs?.language ?? "");
  const sign = language.includes("`") ? "~" : "`";
  const longest = (code.match(sign === "`" ? /`+/g : /~+/g) ?? []).reduce(
    (length, run) => Math.max(length, run.length),
    0,
  );
  const fence = sign.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${code}${code ? "\n" : ""}${fence}`;
}

/** HTML that goes on until its last sign, such as `-->`, also over blank lines. */
const OPEN_HTML = [
  { start: /^ {0,3}<!--/, end: "-->" },
  { start: /^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i, end: "</$1>" },
  { start: /^ {0,3}<\?/, end: "?>" },
  { start: /^ {0,3}<!\[CDATA\[/, end: "]]>" },
  { start: /^ {0,3}<![A-Z]/, end: ">" },
];

/** Gives HTML its end if that is missing, so that it does not go on in the next block. */
function ended(source: string): string {
  if (readNodes(`${source}\n\nx`).at(-1)?.type === "paragraph") return source;
  for (const { start, end } of OPEN_HTML) {
    const match = start.exec(source);
    if (match) return `${source}\n${end.replace("$1", match[1] ?? "")}`;
  }
  return source;
}

function quoted(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/** Moves all lines but the first one to the right. */
function indented(text: string, space: string): string {
  return text
    .split("\n")
    .map((line, index) => (index > 0 && line ? space + line : line))
    .join("\n");
}

function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

/** An empty comment. It does not show anywhere, and reading a page drops it. */
const SEPARATOR = "<!-- -->";
const LETTER_RE = /[^\s\p{P}\p{S}]/u;

/**
 * Signs such as `**` only count next to the right characters: `**Note:**text` is not bold, but
 * `**Note:**<!-- -->text` is.
 */
function separated(pieces: readonly Piece[]): Piece[] {
  return pieces.flatMap((piece, index) => {
    const before = pieces[index - 1];
    return before && needSeparator(before, piece, pieces[index - 2], pieces[index + 1])
      ? [{ text: SEPARATOR }, piece]
      : [piece];
  });
}

function needSeparator(a: Piece, b: Piece, beforeA?: Piece, afterB?: Piece): boolean {
  const last = lastLetter(a);
  const first = firstLetter(b);
  if (/^\s?$/.test(last) || /^\s?$/.test(first)) return false;
  if (a.kind === "code" && b.kind === "code") return true;
  if (a.kind === "close" && b.kind === "open") return true;
  if (a.kind === "address" || b.kind === "address") return true;
  if (a.kind === "close" && b.kind !== "close") {
    return LETTER_RE.test(first) && (a.text === "_" || !LETTER_RE.test(lastLetter(beforeA)));
  }
  if (b.kind === "open" && a.kind !== "open") {
    return LETTER_RE.test(last) && (b.text === "_" || !LETTER_RE.test(firstLetter(afterB)));
  }
  return false;
}

function firstLetter(piece: Piece | undefined): string {
  return [...(piece?.text ?? "")][0] ?? "";
}

function lastLetter(piece: Piece | undefined): string {
  return [...(piece?.text ?? "")].at(-1) ?? "";
}

/** Before these, a backslash is not a normal character. */
const BACKSLASH_RE = /\\(?=[!-/:-@[-`{-~]|\u00a0|$)/g;

/** Puts a backslash before everything that could mean something. */
function escapeText(text: string): string {
  return (
    text
      .replace(BACKSLASH_RE, "\\\\")
      .replace(/[`*[\]<~]/g, "\\$&")
      // An underscore inside a word means nothing
      .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
      .replace(/&(?=#?[a-z\d]+;)/gi, "&amp;")
      // Addresses would become links
      .replace(/(https?|ftp):(?=\/\/)/gi, "$1\\:")
      .replace(/(www)\./gi, "$1\\.")
      .replace(/(?<=[\w.+-])@(?=[\w-])/g, "\\@")
      // Markdown drops these at the ends of a line
      .replace(/^\u00a0|\u00a0$/g, "&nbsp;")
  );
}

/** Whether a line is a ruler, such as "* * *", or the one below the first row of a table. */
function isRuler(line: string): boolean {
  return /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/.test(line) || /^[ \t|:-]*-[ \t|:-]*$/.test(line);
}

/** Keeps a line of text from turning into a heading, a quote, a list, a ruler or a table. */
function escapeLineStart(line: string): string {
  if (/^(?:#{1,6}|[-+*])(?:[ \t]|$)|^>|^(?:`{3}|~{3})/.test(line)) return `\\${line}`;
  if (/^=+$/.test(line) || isRuler(line)) return `\\${line}`;
  return line.replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, "$1\\$2");
}

function codeSpan(code: string): string {
  const runs = new Set((code.match(/`+/g) ?? []).map((run) => run.length));
  let length = 1;
  while (runs.has(length)) length += 1;
  const fence = "`".repeat(length);
  // One space at both ends is dropped when it is read
  const needsSpaces = /^`|`$/.test(code) || (/^ .* $/.test(code) && code.trim() !== "");
  const space = needsSpaces ? " " : "";
  return `${fence}${space}${code}${space}${fence}`;
}

function linkTarget(href: unknown, title: unknown): string {
  const address = String(href ?? "").replace(/[\r\n]+/g, "%0A");
  const escaped = address.replace(BACKSLASH_RE, "\\\\").replace(/&(?=#?[a-z\d]+;)/gi, "&amp;");
  const needsBrackets = /[\s<>]/.test(address) || !hasBalancedParentheses(address);
  const target = needsBrackets ? `<${escaped.replace(/[<>]/g, "\\$&")}>` : escaped;
  if (!title) return target;
  const text = String(title)
    .replace(/["\\]/g, "\\$&")
    .replace(/&(?=#?[a-z\d]+;)/gi, "&amp;");
  return `${target || "<>"} "${text}"`;
}

function hasBalancedParentheses(text: string): boolean {
  let depth = 0;
  for (const letter of text) {
    if (letter === "(") depth += 1;
    else if (letter === ")") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

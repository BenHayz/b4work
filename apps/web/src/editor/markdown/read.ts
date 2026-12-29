import { parseItemMentionHref } from "@b4work/contracts/itemMentions";
import { wikiLinkAt } from "@b4work/contracts/wikiLinks";
import {
  Hooks,
  Lexer,
  type MarkedOptions,
  type Token,
  type TokenizerThis,
  type Tokens,
} from "marked";
import { isAllowedLinkHref } from "../../lib/files.ts";
import { GuardedTokenizer } from "../../lib/markedGuards.ts";
import { type DocMark, type DocNode, ITEM_MENTION_RE, textOf } from "./document.ts";
import { decodeEntities } from "./entities.ts";

/** Where links like `[text][label]` point, from the `[label]: address` lines of a page. */
export type LinkTargets = Record<string, { href: string; title?: string | null }>;

/** One block of a page with the exact text it came from. */
export interface ReadPiece {
  node: DocNode;
  source: string;
  /** The line breaks between this block and the next one */
  gap: string;
  /** It has links whose address is on a `[label]: address` line elsewhere */
  usesLabels: boolean;
}

export interface ReadResult {
  /** Blank lines before the first block */
  lead: string;
  pieces: ReadPiece[];
  links: LinkTargets;
}

const CALLOUT_LINE_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*?))?[ \t]*$/i;
const LINE_BREAK_TAG_RE = /^<br\s*\/?>$/i;
const EMPTY_COMMENT_RE = /^<!--\s*-->$/;
/** What is around the part of a page that B4Work writes itself, such as on the page of a week. */
const SUMMARY_MARK_RE = /^<!-- b4work:[\w-]+:(?:start|end)\b[^>\n]*-->$/;

/** `[[Page]]` is a link to another page of this app. Markdown itself does not have them. */
function pageLinkToken(this: TokenizerThis, source: string): Tokens.Generic | undefined {
  const { state, tokenizer, tokens } = this.lexer;
  const link = state.inLink ? null : wikiLinkAt(source);
  if (!link) return undefined;
  // "[[1]](address)" is a link to that address, with the text "[1]"
  const next = source[link.raw.length];
  if (next === "(" && tokenizer.link(source)) return undefined;
  if (next === "[" && tokenizer.reflink(source, tokens.links)?.type === "link") return undefined;
  return { type: "pageLink", ...link };
}

/** Signs like `*` in the title of a page have no meaning. */
class PageLinkHooks extends Hooks {
  override emStrongMask(source: string): string {
    return source.replace(/\[\[[^[\]\n]+\]\]/g, (link) => `[${"a".repeat(link.length - 2)}]`);
  }
}

const MARKDOWN: MarkedOptions = {
  gfm: true,
  breaks: true,
  extensions: { renderers: {}, childTokens: {}, inline: [pageLinkToken] },
  hooks: new PageLinkHooks(),
};

function newLexer(links?: LinkTargets): Lexer {
  const lexer = new Lexer({
    ...MARKDOWN,
    tokenizer: new GuardedTokenizer({ maxUnmatchedWork: 500_000, onLimitExceeded: "throw" }),
  });
  if (links) Object.assign(lexer.tokens.links, links);
  return lexer;
}

function lex(markdown: string, links?: LinkTargets) {
  const lexer = newLexer(links);
  lexer.blockTokens(withPlainLineEnds(markdown), lexer.tokens);
  for (const { src, tokens } of lexer.inlineQueue) {
    // An "<a>" tag without an end only counts in its own block
    lexer.state.inLink = false;
    lexer.inlineTokens(src, tokens);
  }
  return lexer.tokens;
}

function withPlainLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Reads Markdown as the blocks of a page. */
export function readNodes(markdown: string, links?: LinkTargets): DocNode[] {
  const tokens = lex(markdown, links);
  return nodesOf(tokens, tokens.links);
}

/** Reads one line of formatted text. */
export function readInline(markdown: string, links?: LinkTargets): DocNode[] {
  return inlineNodes(newLexer(links).inlineTokens(markdown));
}

/**
 * Reads Markdown block by block, and keeps the text each block came from. That way, saving a page
 * only rewrites the blocks that someone changed.
 */
export function readMarkdown(markdown: string): ReadResult {
  const source = withPlainLineEnds(markdown);
  const tokens = lex(source);
  const result: ReadResult = { lead: "", pieces: [], links: { ...tokens.links } };
  let position = 0;
  const take = (length: number) => {
    const start = position;
    position += length;
    return source.slice(start, position);
  };

  for (const token of joinLabelLines(tokens)) {
    if (token.type === "space") {
      const last = result.pieces.at(-1);
      if (last) last.gap += take(token.raw.length);
      else result.lead += take(token.raw.length);
      continue;
    }
    const end = position + token.raw.length;
    const parts = blockParts(token, tokens.links);
    parts.forEach((part, index) => {
      const isLast = index === parts.length - 1;
      const { text, gap } = splitGap(take(isLast ? end - position : part.length));
      const piece = { node: part.node, source: text, gap, usesLabels: usesLabels([token]) };
      result.pieces.push(piece);
    });
  }
  return result;
}

/** Lines like "[label]: address" that follow each other are one block. */
function joinLabelLines(tokens: readonly Token[]): Token[] {
  const joined: Token[] = [];
  for (const token of tokens) {
    const last = joined.at(-1);
    if (token.type === "def" && last?.type === "def") {
      joined[joined.length - 1] = { ...last, raw: last.raw + token.raw };
    } else {
      joined.push(token);
    }
  }
  return joined;
}

function nodesOf(tokens: readonly Token[], links: LinkTargets): DocNode[] {
  return joinLabelLines(tokens).flatMap((token) => blockNodes(token, links));
}

/** Splits the line breaks off the end of a block's text. */
function splitGap(source: string): { text: string; gap: string } {
  let end = source.length;
  while (source[end - 1] === "\n") {
    end -= 1;
    while (source[end - 1] === " " || source[end - 1] === "\t") end -= 1;
  }
  return { text: source.slice(0, end), gap: source.slice(end) };
}

function usesLabels(tokens: readonly Token[]): boolean {
  return tokens.some((token) => {
    if ((token.type === "link" || token.type === "image") && token.raw.endsWith("]")) return true;
    const { tokens: inner, items, header, rows } = token as Tokens.Generic;
    return [inner, items, header, ...(rows ?? [])].some(
      (list) => Array.isArray(list) && usesLabels(list),
    );
  });
}

/** A block, and how much text it takes up. */
interface BlockPart {
  node: DocNode;
  length: number;
}

/** The blocks of a token. Only a list that mixes checkboxes and bullets has several. */
function blockParts(token: Token, links: LinkTargets): BlockPart[] {
  if (token.type === "list") return listParts(token as Tokens.List, links);
  return blockNodes(token, links).map((node) => ({ node, length: token.raw.length }));
}

function blockNodes(token: Token, links: LinkTargets): DocNode[] {
  switch (token.type) {
    case "space":
    case "checkbox":
      return [];
    case "paragraph":
    case "text":
      return [withContent({ type: "paragraph" }, inlineNodes((token as Tokens.Text).tokens))];
    case "heading": {
      const heading = token as Tokens.Heading;
      return [
        withContent(
          { type: "heading", attrs: { level: heading.depth } },
          inlineNodes(heading.tokens),
        ),
      ];
    }
    case "code": {
      const code = token as Tokens.Code;
      return [
        withContent(
          { type: "codeBlock", attrs: { language: code.lang || null } },
          textNodes(code.text.replace(/\n$/, "")),
        ),
      ];
    }
    case "hr":
      return [{ type: "horizontalRule" }];
    case "blockquote":
      return [quoteNode(token as Tokens.Blockquote, links)];
    case "list":
      return listParts(token as Tokens.List, links).map((part) => part.node);
    case "table":
      return [tableNode(token as Tokens.Table)];
    default: {
      const source = token.raw.trim();
      if (SUMMARY_MARK_RE.test(source)) return [{ type: "summaryMark", attrs: { source } }];
      // HTML and "[label]: address" lines are kept as they are written
      return [sourceBlock(token.raw)];
    }
  }
}

function sourceBlock(source: string): DocNode {
  return withContent({ type: "sourceBlock" }, textNodes(source.replace(/\n+$/, "")));
}

function withContent(node: DocNode, content: DocNode[]): DocNode {
  if (content.length > 0) node.content = content;
  return node;
}

function textNodes(text: string): DocNode[] {
  return text ? [{ type: "text", text }] : [];
}

function orEmptyParagraph(content: DocNode[]): DocNode[] {
  return content.length > 0 ? content : [{ type: "paragraph" }];
}

/** The lines inside a quote. marked's own text for them is wrong when a quote ends in a quote. */
function unquoted(source: string): string[] {
  return source.split("\n").map((line) => {
    const sign = /^ {0,3}>(?: |(\t))?/.exec(line);
    if (sign) return (sign[1] ? "  " : "") + line.slice(sign[0].length);
    // Without the sign of the quote, this line does not turn the line above into a heading
    return /^ {0,3}=+ *$/.test(line) ? `    ${line}` : line;
  });
}

function quoteNode(token: Tokens.Blockquote, links: LinkTargets): DocNode {
  const first = token.tokens.find((inner) => inner.type !== "space") as Tokens.Generic | undefined;
  if (first?.type === "paragraph" && first.tokens?.[0]?.type === "text") {
    const lines = unquoted(token.raw);
    const headerIndex = lines.findIndex((line) => line.trim() !== "");
    const header = CALLOUT_LINE_RE.exec(lines[headerIndex] ?? "");
    if (header) {
      const body = lines.slice(headerIndex + 1).join("\n");
      return {
        type: "callout",
        attrs: { kind: (header[1] ?? "note").toLowerCase(), title: header[2] ?? "" },
        content: orEmptyParagraph(readNodes(body, links)),
      };
    }
  }
  return {
    type: "blockquote",
    content: orEmptyParagraph(nodesOf(token.tokens, links)),
  };
}

const EMPTY_CHECKBOX_RE = /^\[[ xX]\][ \t]*$/;

/** A new checklist line without any text yet, which GitHub's Markdown takes for the text "[ ]". */
function isEmptyTask(item: Tokens.ListItem): boolean {
  const first = item.tokens[0] as Tokens.Generic | undefined;
  return (
    !item.task &&
    (first?.type === "text" || first?.type === "paragraph") &&
    EMPTY_CHECKBOX_RE.test(first.text)
  );
}

function itemContent(tokens: Token[], links: LinkTargets): DocNode[] {
  const content = nodesOf(tokens, links);
  // In the editor, each line of a list starts with text, even if that is empty
  return content[0]?.type === "paragraph" ? content : [{ type: "paragraph" }, ...content];
}

function listParts(token: Tokens.List, links: LinkTargets): BlockPart[] {
  if (token.ordered) {
    const content = token.items.map((item) => {
      const blocks = itemContent(item.tokens, links);
      // The editor has no numbered checklists, so the box stays text
      if (item.task && blocks[0]) {
        const box = /\[[ xX]\][ \t]+/.exec(item.raw)?.[0] ?? "";
        blocks[0] = { ...blocks[0], content: [...textNodes(box), ...(blocks[0].content ?? [])] };
      }
      return { type: "listItem", content: blocks };
    });
    return [
      {
        node: {
          type: "orderedList",
          attrs: {
            start: Number(token.start || 0),
            delimiter: /^\s*\d+\)/.test(token.raw) ? ")" : ".",
            tight: !token.loose,
          },
          content,
        },
        length: token.raw.length,
      },
    ];
  }

  const marker = /^\s*([-*+])/.exec(token.raw)?.[1] ?? "-";
  const parts: BlockPart[] = [];
  for (const item of token.items) {
    const emptyTask = isEmptyTask(item);
    const type = item.task || emptyTask ? "taskList" : "bulletList";
    const node: DocNode =
      type === "taskList"
        ? {
            type: "taskItem",
            attrs: { checked: emptyTask ? !item.text.startsWith("[ ]") : Boolean(item.checked) },
            content: emptyTask
              ? [{ type: "paragraph" }, ...nodesOf(item.tokens.slice(1), links)]
              : itemContent(item.tokens, links),
          }
        : { type: "listItem", content: itemContent(item.tokens, links) };
    const last = parts.at(-1);
    if (last?.node.type === type) {
      last.node.content?.push(node);
      last.length += item.raw.length;
    } else {
      parts.push({
        node: { type, attrs: { marker, tight: !token.loose }, content: [node] },
        length: item.raw.length,
      });
    }
  }
  if (parts.length > 1 && token.loose) {
    // The blank line can be between the lists or in only one of them
    let start = 0;
    for (const part of parts) {
      const [list] = lex(token.raw.slice(start, start + part.length));
      part.node.attrs = { marker, tight: !(list as Tokens.List).loose };
      start += part.length;
    }
  }
  return parts;
}

function tableNode(token: Tokens.Table): DocNode {
  const lines = token.raw.split("\n");
  const row = (cells: Tokens.TableCell[], type: string): DocNode => ({
    type: "tableRow",
    content: cells.map((cell, index) => ({
      type,
      attrs: { align: token.align[index] ?? null },
      content: [withContent({ type: "paragraph" }, inlineNodes(cell.tokens))],
    })),
  });
  return {
    type: "table",
    content: [
      row(token.header, "tableHeader"),
      ...token.rows
        // A line with only a tab is no row
        .filter((_, index) => lines[index + 2]?.trim() !== "")
        .map((cells) => row(cells, "tableCell")),
    ],
  };
}

function marked(node: DocNode, marks: readonly DocMark[]): DocNode {
  return marks.length > 0 ? { ...node, marks: [...marks] } : node;
}

function inlineNodes(
  tokens: readonly Token[] | undefined,
  marks: readonly DocMark[] = [],
): DocNode[] {
  const nodes: DocNode[] = [];
  for (const token of tokens ?? []) {
    const within = (mark: DocMark) =>
      nodes.push(...inlineNodes((token as Tokens.Generic).tokens, [...marks, mark]));
    const text = (value: string) => {
      if (value) nodes.push(marked({ type: "text", text: value }, marks));
    };
    switch (token.type) {
      case "checkbox":
        break;
      case "text": {
        const inner = (token as Tokens.Text).tokens;
        if (inner) nodes.push(...inlineNodes(inner, marks));
        else text(decodeEntities((token as Tokens.Text).text));
        break;
      }
      case "escape":
        text((token as Tokens.Escape).text);
        break;
      case "pageLink": {
        const { target, alias } = token as Tokens.Generic;
        nodes.push(marked({ type: "pageLink", attrs: { target, label: alias } }, marks));
        break;
      }
      case "strong":
        within({ type: "bold" });
        break;
      case "em":
        within({ type: "italic" });
        break;
      case "del":
        within({ type: "strike" });
        break;
      case "codespan": {
        const code = (token as Tokens.Codespan).text;
        const mention = ITEM_MENTION_RE.exec(code)?.[1];
        if (mention) {
          nodes.push(marked({ type: "itemMention", attrs: { id: mention, label: null } }, marks));
        } else if (code) {
          nodes.push(marked({ type: "text", text: code }, [...marks, CODE]));
        }
        break;
      }
      case "br":
        nodes.push({ type: "hardBreak" });
        break;
      case "link": {
        const link = token as Tokens.Link;
        const literal = (value: string) => (link.autolink ? value : decodeEntities(value));
        const href = literal(link.href);
        const mentionId = !link.autolink ? parseItemMentionHref(href) : null;
        if (mentionId) {
          const label =
            inlineNodes(link.tokens).map(textOf).join("").replace(/\s+/g, " ").trim() || null;
          nodes.push(marked({ type: "itemMention", attrs: { id: mentionId, label } }, marks));
          break;
        }
        if (!isAllowedLinkHref(href)) {
          if (link.autolink) {
            text(link.text);
          } else {
            nodes.push(...inlineNodes(link.tokens, marks));
          }
          break;
        }
        const mark: DocMark = {
          type: "link",
          attrs: { href, title: link.title ? literal(link.title) : null },
        };
        if (link.autolink) {
          nodes.push(marked({ type: "text", text: link.text }, [...marks, mark]));
        } else {
          within(mark);
        }
        break;
      }
      case "image": {
        const image = token as Tokens.Image;
        const attrs = {
          src: decodeEntities(image.href),
          alt: inlineNodes(image.tokens).map(textOf).join("").replaceAll("\n", " "),
          title: image.title ? decodeEntities(image.title) : null,
        };
        nodes.push(marked({ type: "picture", attrs }, marks));
        break;
      }
      case "html":
        if (LINE_BREAK_TAG_RE.test(token.raw)) nodes.push({ type: "hardBreak" });
        // Empty comments only separate signs that would mean something else together
        else if (!EMPTY_COMMENT_RE.test(token.raw))
          nodes.push(marked({ type: "sourceInline", attrs: { source: token.raw } }, marks));
        break;
      default:
        text(token.raw);
    }
  }
  return nodes;
}

const CODE: DocMark = { type: "code" };

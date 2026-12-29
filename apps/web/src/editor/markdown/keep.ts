import type { DocNode } from "./document.ts";
import { type LinkTargets, type ReadPiece, readMarkdown, readNodes } from "./read.ts";
import { blocksKey, isEmptyParagraph, sameBlocks, tidyBlock, tidyBlocks } from "./tidy.ts";
import { followsSameKind, MarkdownWriter, otherMarker } from "./write.ts";

/** A block with its text, and with the line breaks between it and the next block. */
interface WrittenBlock {
  block: DocNode;
  text: string;
  gap: string | undefined;
}

const BLANK_LINE = "\n\n";
const BLANK_LINE_RE = /\n[ \t]*\n/;

/**
 * The Markdown of a page while it is being edited. Blocks that nobody touched keep the exact text
 * they came with, also when this app would have written it differently, and changed blocks are
 * written anew.
 */
export class KeptMarkdown {
  /** The blocks of the page, for the editor */
  readonly blocks: DocNode[];

  private readonly lead: string;
  private readonly tail: string;
  private readonly usesCrLf: boolean;
  private readonly pieces: ReadPiece[];
  private readonly pieceOf = new WeakMap<DocNode, number>();
  private pieceByKey: Map<string, number[]> | undefined;
  private readonly links: LinkTargets;
  private writer: MarkdownWriter;
  private writerLinks: string;
  private written: WrittenBlock[];

  constructor(markdown: string) {
    const read = readMarkdown(markdown);
    this.lead = read.lead;
    this.pieces = read.pieces;
    this.links = read.links;
    this.blocks = read.pieces.map((piece) => piece.node);
    this.tail = read.pieces.at(-1)?.gap ?? "";
    this.usesCrLf = markdown.includes("\r\n") && !/(?:^|[^\r])\n/.test(markdown);
    this.writer = new MarkdownWriter(read.links);
    this.writerLinks = JSON.stringify(read.links);
    for (const [index, piece] of this.pieces.entries()) {
      this.pieceOf.set(piece.node, index);
    }
    this.written = this.pieces.map((piece, index) => ({
      block: piece.node,
      text: piece.source,
      gap: index < this.pieces.length - 1 ? piece.gap : undefined,
    }));
  }

  /** Writes the page. Blocks that did not change have to be the same objects as before. */
  write(blocks: readonly DocNode[]): string {
    const kept = blocks.filter((block) => {
      const tidy = tidyBlock(block);
      return tidy !== null && !isEmptyParagraph(tidy);
    });
    this.updateLinks(kept);
    const gaps = this.inheritGaps(kept);

    const next: WrittenBlock[] = [];
    let before: { piece: number | undefined; tidy: DocNode; sign: string | undefined } | undefined;
    let isFirstPieceFirst = false;
    kept.forEach((block, index) => {
      const tidy = tidyBlock(block) as DocNode;
      const last = next.at(-1);
      const placeBefore = before ? before.piece : -1;
      let piece = this.findPiece(block, tidy, placeBefore);
      const isInPlace =
        piece !== undefined && placeBefore !== undefined && piece === placeBefore + 1;
      let text = this.textOf(tidy, piece);

      if (isInPlace) {
        if (last) last.gap = this.pieces[placeBefore as number]?.gap ?? BLANK_LINE;
      } else {
        if (last && before) {
          // Code or HTML without an end would go on in the next block
          if (before.piece === this.pieces.length - 1 && !this.hasEnd(last.text, before.tidy)) {
            last.text = this.writer.writeBlock(before.tidy);
          }
          last.gap = this.gapBetween(last, before.tidy, tidy, text);
        }
        // Spaces at the start mean something else after another block
        const together = last ? last.text + last.gap + text : text;
        const isNew =
          /^[ \t]/.test(text) && !this.readsAs(together, before ? [before.tidy, tidy] : [tidy]);
        // Two lists with the same sign would become one
        const isSameList =
          before !== undefined &&
          followsSameKind(before.tidy, tidy) &&
          listSign(text) === before.sign &&
          BLANK_LINE_RE.test(last?.gap ?? "");
        if (isNew || isSameList) {
          piece = undefined;
          text = this.writer.writeBlock(tidy, isSameList ? otherMarker(before?.sign) : undefined);
        }
      }
      if (index === 0) isFirstPieceFirst = piece === 0;
      next.push({ block, text, gap: gaps[index] });
      before = { piece, tidy, sign: listSign(text) };
    });

    this.written = next;
    if (next.length === 0) return this.pieces.length === 0 ? this.withLineEnds(this.lead) : "";
    const text = next.map((entry, index) =>
      index < next.length - 1 ? entry.text + entry.gap : entry.text,
    );
    const lead = isFirstPieceFirst ? this.lead : "";
    const tail = before?.piece === this.pieces.length - 1 ? this.tail : withoutSpaces(this.tail);
    return this.withLineEnds(lead + text.join("") + tail);
  }

  private withLineEnds(markdown: string): string {
    return this.usesCrLf ? markdown.replaceAll("\n", "\r\n") : markdown;
  }

  /** The text a block came with, or a new one when it was changed. */
  private textOf(tidy: DocNode, piece: number | undefined): string {
    const source = piece === undefined ? undefined : this.pieces[piece]?.source;
    return source ?? this.writer.writeBlock(tidy);
  }

  private findPiece(
    block: DocNode,
    tidy: DocNode,
    pieceBefore: number | undefined,
  ): number | undefined {
    let index = this.pieceOf.get(block);
    if (index === undefined) {
      // After an undo, a block has its first content again; keep exact code indentation so
      // whitespace-only edits inside code blocks are never mistaken for the original source.
      this.pieceByKey ??= this.collectKeys();
      const candidates = this.pieceByKey.get(blocksKey([tidy], { exactCode: true })) ?? [];
      const following = pieceBefore === undefined ? undefined : pieceBefore + 1;
      index = candidates.find((candidate) => candidate === following) ?? candidates[0];
    }
    if (index === undefined) return undefined;
    const piece = this.pieces[index];
    if (piece?.usesLabels && !this.hasSameLinks(piece)) return undefined;
    return index;
  }

  private collectKeys(): Map<string, number[]> {
    const keys = new Map<string, number[]>();
    this.pieces.forEach((piece, index) => {
      const tidy = tidyBlock(piece.node);
      if (!tidy) return;
      const key = blocksKey([tidy], { exactCode: true });
      keys.set(key, [...(keys.get(key) ?? []), index]);
    });
    return keys;
  }

  /** Whether the links of a block still have their addresses elsewhere on the page. */
  private hasSameLinks(piece: ReadPiece): boolean {
    if (this.writerLinks === JSON.stringify(this.links)) return true;
    return this.readsAs(piece.source, tidyBlocks([piece.node]));
  }

  private updateLinks(blocks: readonly DocNode[]): void {
    const sources = blocks.flatMap((block) => {
      if (block.type !== "sourceBlock") return [];
      const text = this.writer.writeBlock(tidyBlock(block) as DocNode);
      return /^ {0,3}\[/m.test(text) ? [text] : [];
    });
    const links = sources.length > 0 ? readMarkdown(sources.join(BLANK_LINE)).links : {};
    const key = JSON.stringify(links);
    if (key === this.writerLinks) return;
    this.writerLinks = key;
    this.writer = new MarkdownWriter(links);
  }

  /** Changed blocks keep the line breaks that followed them before. */
  private inheritGaps(blocks: readonly DocNode[]): (string | undefined)[] {
    const old = this.written;
    let start = 0;
    while (start < old.length && start < blocks.length && old[start]?.block === blocks[start]) {
      start += 1;
    }
    let end = 0;
    while (
      end < old.length - start &&
      end < blocks.length - start &&
      old[old.length - 1 - end]?.block === blocks[blocks.length - 1 - end]
    ) {
      end += 1;
    }
    const oldMiddle = old.slice(start, old.length - end);
    const newCount = blocks.length - end - start;
    return blocks.map((_, index) => {
      if (index < start) {
        const gap = old[index]?.gap;
        if (index < start - 1 || newCount > 0 || oldMiddle.length === 0) return gap;
        // Blocks were removed after this one
        const removed = oldMiddle.at(-1)?.gap;
        return BLANK_LINE_RE.test(gap ?? "") ? gap : removed;
      }
      if (index >= start + newCount) return old[index - blocks.length + old.length]?.gap;
      if (newCount === oldMiddle.length) return oldMiddle[index - start]?.gap;
      return index === start + newCount - 1 ? oldMiddle.at(-1)?.gap : undefined;
    });
  }

  private gapBetween(last: WrittenBlock, before: DocNode, next: DocNode, text: string): string {
    if (last.gap === undefined) return BLANK_LINE;
    const gap = withoutSpaces(last.gap);
    if (BLANK_LINE_RE.test(gap)) return gap;
    // Without a blank line, two blocks can turn into one
    return this.readsAs(last.text + gap + text, [before, next]) ? gap : BLANK_LINE;
  }

  private hasEnd(text: string, block: DocNode): boolean {
    const after: DocNode = { type: "paragraph", content: [{ type: "text", text: "x" }] };
    return this.readsAs(`${text}${BLANK_LINE}x`, [block, after]);
  }

  private readsAs(text: string, blocks: readonly DocNode[]): boolean {
    return sameBlocks(tidyBlocks(readNodes(text, JSON.parse(this.writerLinks))), blocks);
  }
}

/** After other blocks than the one they came with, spaces could mean something. */
function withoutSpaces(gap: string): string {
  return gap.replace(/[ \t]+/g, "");
}

function listSign(text: string): string | undefined {
  const match = /^[ \t]*(?:([-*+])|\d+([.)]))(?:[ \t]|\n|$)/.exec(text);
  return match?.[1] ?? match?.[2];
}

import type { Node } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { sharedParts } from "../lib/sharedParts.ts";

/** Changes a page into another one. What both have stays as it is, and with it the cursor. */
export function changeInto(tr: Transaction, next: Node): Transaction {
  changeContent(tr, 0, tr.doc, next);
  return tr.doc.eq(next) ? tr : tr.replaceWith(0, tr.doc.content.size, next.content);
}

/** Changes what is in a node, whose content starts at `start`. */
function changeContent(tr: Transaction, start: number, node: Node, next: Node): void {
  if (node.inlineContent) {
    changeText(tr, start, node, next);
    return;
  }
  const places = [start];
  for (const { nodeSize } of node.children) places.push((places.at(-1) ?? 0) + nodeSize);
  const matches = findMatches(node.children, next.children);

  // From the end, so that the places before it stay the same
  let [after, nextAfter] = [node.childCount, next.childCount];
  for (const [index, nextIndex] of [...matches.reverse(), [-1, -1] as const]) {
    if (after > index + 1 || nextAfter > nextIndex + 1) {
      const added = next.children.slice(nextIndex + 1, nextAfter);
      tr.replaceWith(places[index + 1] ?? 0, places[after] ?? 0, added);
    }
    [after, nextAfter] = [index, nextIndex];
    if (index < 0 || node.child(index).eq(next.child(nextIndex))) continue;
    const [child, nextChild] = [node.child(index), next.child(nextIndex)];
    const place = places[index] ?? 0;
    if (!child.sameMarkup(nextChild)) {
      tr.setNodeMarkup(place, null, nextChild.attrs, nextChild.marks);
    }
    changeContent(tr, place + 1, child, nextChild);
  }
}

/** Replaces only what is different in a line of text, such as one word. */
function changeText(tr: Transaction, start: number, { content }: Node, next: Node): void {
  const from = content.findDiffStart(next.content);
  const ends = content.findDiffEnd(next.content);
  if (from === null || !ends) return;
  // In "aa" and "aaa", what is the same at the start and at the end overlaps
  const overlap = Math.max(0, from - Math.min(ends.a, ends.b));
  tr.replace(start + from, start + ends.a + overlap, next.slice(from, ends.b + overlap));
}

/** Pairs of places in two lists of blocks: what is the same, and between that what is similar. */
function findMatches(blocks: readonly Node[], next: readonly Node[]): [number, number][] {
  const same = sharedParts(blocks, next, (block, other) => block.eq(other)).pairs;
  const matches: [number, number][] = [];
  let [from, nextFrom] = [0, 0];
  for (const [to, nextTo] of [...same, [blocks.length, next.length] as const]) {
    const similar = sharedParts(blocks.slice(from, to), next.slice(nextFrom, nextTo), isSimilar);
    for (const [index, nextIndex] of similar.pairs) {
      matches.push([from + index, nextFrom + nextIndex]);
    }
    if (to < blocks.length) matches.push([to, nextTo]);
    [from, nextFrom] = [to + 1, nextTo + 1];
  }
  return matches;
}

/** Whether a block looks like a changed form of another one. */
function isSimilar(block: Node, other: Node): boolean {
  if (block.type !== other.type) return false;
  if (!block.inlineContent) {
    const [first, last] = [block.firstChild, block.lastChild];
    const [otherFirst, otherLast] = [other.firstChild, other.lastChild];
    if (!first || !last || !otherFirst || !otherLast) return !first && !otherFirst;
    return isSimilar(first, otherFirst) || isSimilar(last, otherLast);
  }
  const start = block.content.findDiffStart(other.content);
  const ends = block.content.findDiffEnd(other.content);
  if (start === null || !ends) return true;
  const shared = start + block.content.size - ends.a;
  return shared * 2 >= Math.min(block.content.size, other.content.size);
}

import { findWords, hasWords, searchWords } from "@b4work/contracts/searchWords";
import { type Editor, Extension } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

const key = new PluginKey<DecorationSet>("findHighlight");

export interface MatchRange {
  from: number;
  to: number;
}

/** Transient inline highlight for the word that opened a page from ⌘K search. */
export const FindHighlight = Extension.create({
  name: "findHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const next = tr.getMeta(key) as DecorationSet | undefined;
            if (next) return next;
            // Clear the temporary highlight once the user starts editing
            if (!tr.docChanged) return set;
            return tr.getMeta("itemSync") ? set.map(tr.mapping, tr.doc) : DecorationSet.empty;
          },
        },
        props: {
          decorations: (state) => key.getState(state),
        },
      }),
    ];
  },
});

/** Finds matching character ranges in the first matching textblock of `doc`. */
export function findMatchRanges(doc: Node, query: string): MatchRange[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const words = searchWords(trimmed);

  let bestPartial: MatchRange[] | null = null;
  let allWordsMatch: MatchRange[] | null = null;

  doc.descendants((node, pos) => {
    if (allWordsMatch) return false;
    if (!node.isTextblock) return true;

    let text = "";
    const positions: number[] = [];
    node.descendants((child, offset) => {
      if (child.isText && child.text) {
        const base = pos + 1 + offset;
        for (let i = 0; i < child.text.length; i += 1) {
          positions.push(base + i);
        }
        text += child.text;
      } else if (child.isLeaf) {
        // Keep a word boundary where inline atoms or hard breaks sit
        positions.push(pos + 1 + offset);
        text += " ";
      }
      return false;
    });
    if (!text) return false;

    const toRange = (from: number, to: number): MatchRange | null => {
      const start = positions[from];
      const end = positions[to - 1];
      return start !== undefined && end !== undefined ? { from: start, to: end + 1 } : null;
    };

    if (words.length > 0) {
      const hits = findWords(text, words);
      if (hits.length === 0) return false;
      const ranges = hits
        .map(({ from, to }) => toRange(from, to))
        .filter((range): range is MatchRange => range !== null);
      if (ranges.length === 0) return false;
      if (hasWords(text, words)) {
        allWordsMatch = ranges;
        return false;
      }
      bestPartial ??= ranges;
      return false;
    }

    // Fallback when query has only punctuation/symbols
    const idx = text.toLowerCase().indexOf(trimmed.toLowerCase());
    if (idx >= 0) {
      const range = toRange(idx, idx + trimmed.length);
      if (range) allWordsMatch = [range];
    }
    return false;
  });

  return allWordsMatch ?? bestPartial ?? [];
}

/** Highlights matching words in the editor and scrolls the first match into view. */
export function highlightSearchMatch(editor: Editor, query: string): boolean {
  if (editor.isDestroyed) return false;
  const { view } = editor;
  const { state } = view;
  const ranges = findMatchRanges(state.doc, query);
  if (ranges.length === 0) return false;

  const decorations = DecorationSet.create(
    state.doc,
    ranges.map(({ from, to }) => Decoration.inline(from, to, { class: "b4-search-hit" })),
  );
  view.dispatch(state.tr.setMeta(key, decorations).setMeta("addToHistory", false));

  const first = ranges[0];
  if (first) {
    const hit = view.dom.querySelector<HTMLElement>(".b4-search-hit");
    if (hit && typeof hit.scrollIntoView === "function") {
      hit.scrollIntoView({ block: "center" });
    } else {
      try {
        const domAt = view.domAtPos(first.from);
        const element = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
        if (element && typeof element.scrollIntoView === "function") {
          element.scrollIntoView({ block: "center" });
        }
      } catch {
        const block = view.nodeDOM(state.doc.resolve(first.from).before(1));
        if (block instanceof HTMLElement && typeof block.scrollIntoView === "function") {
          block.scrollIntoView({ block: "center" });
        }
      }
    }
  }
  return true;
}

/** Clears any active search match highlight from the editor. */
export function clearSearchHighlight(editor: Editor): void {
  if (editor.isDestroyed) return;
  const { view } = editor;
  if (key.getState(view.state) === DecorationSet.empty) return;
  view.dispatch(view.state.tr.setMeta(key, DecorationSet.empty).setMeta("addToHistory", false));
}

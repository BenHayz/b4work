import { type Editor, Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface SearchMatch {
  from: number;
  to: number;
}

export interface EditorSearchState {
  active: boolean;
  query: string;
  matchCase: boolean;
  matches: readonly SearchMatch[];
  currentIndex: number;
  decorations: DecorationSet;
}

type SearchMeta =
  | { type: "set"; active: boolean; query: string; matchCase: boolean; preferFrom?: number }
  | { type: "step"; forward: boolean }
  | { type: "afterReplace"; afterPos: number }
  | { type: "clear" };

const EMPTY_STATE: EditorSearchState = {
  active: false,
  query: "",
  matchCase: false,
  matches: [],
  currentIndex: -1,
  decorations: DecorationSet.empty,
};

const editorSearchKey = new PluginKey<EditorSearchState>("editorSearch");

/** Finds all non-overlapping literal matches of `query` in `text`. */
export function findTextRanges(text: string, query: string, matchCase: boolean): SearchMatch[] {
  if (!text || !query) return [];
  const ranges: SearchMatch[] = [];

  if (matchCase) {
    let at = 0;
    while (at <= text.length - query.length) {
      const idx = text.indexOf(query, at);
      if (idx < 0) break;
      ranges.push({ from: idx, to: idx + query.length });
      at = idx + query.length;
    }
    return ranges;
  }

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return [];

  if (lowerText.length === text.length) {
    let at = 0;
    while (at <= lowerText.length - lowerQuery.length) {
      const idx = lowerText.indexOf(lowerQuery, at);
      if (idx < 0) break;
      ranges.push({ from: idx, to: idx + lowerQuery.length });
      at = idx + lowerQuery.length;
    }
    return ranges;
  }

  // Fallback when Unicode lowercasing expands code units (e.g. Turkish İ -> i + combining dot).
  const origIndices: number[] = [];
  let folded = "";
  for (let i = 0; i < text.length; i += 1) {
    const piece = text[i]?.toLowerCase() ?? "";
    for (let k = 0; k < piece.length; k += 1) {
      origIndices.push(i);
    }
    folded += piece;
  }

  let at = 0;
  let lastEnd = -1;
  while (at <= folded.length - lowerQuery.length) {
    const idx = folded.indexOf(lowerQuery, at);
    if (idx < 0) break;
    const origStart = origIndices[idx];
    const origLast = origIndices[idx + lowerQuery.length - 1];
    if (origStart !== undefined && origLast !== undefined && origStart >= lastEnd) {
      const origEnd = origLast + 1;
      ranges.push({ from: origStart, to: origEnd });
      lastEnd = origEnd;
    }
    at = idx + lowerQuery.length;
  }
  return ranges;
}

/**
 * Finds all non-overlapping matches of `query` across editable text runs in a ProseMirror document.
 * Stops at inline atom nodes (such as page links, item mentions, pictures, or hard breaks) so
 * replacing a match never deletes an inline atom.
 */
export function findDocMatches(doc: Node, query: string, matchCase: boolean): SearchMatch[] {
  if (!query) return [];
  const matches: SearchMatch[] = [];

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;

    let runText = "";
    const runPositions: number[] = [];

    const flush = () => {
      if (!runText) return;
      for (const hit of findTextRanges(runText, query, matchCase)) {
        const start = runPositions[hit.from];
        const end = runPositions[hit.to - 1];
        if (start !== undefined && end !== undefined) {
          matches.push({ from: start, to: end + 1 });
        }
      }
      runText = "";
      runPositions.length = 0;
    };

    node.descendants((child, offset) => {
      if (child.isText && child.text) {
        const base = pos + 1 + offset;
        for (let i = 0; i < child.text.length; i += 1) {
          runPositions.push(base + i);
        }
        runText += child.text;
      } else {
        flush();
      }
      return false;
    });
    flush();

    return false;
  });

  return matches;
}

function buildDecorations(
  doc: Node,
  matches: readonly SearchMatch[],
  currentIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    matches.map((match, index) =>
      Decoration.inline(match.from, match.to, {
        class: index === currentIndex ? "b4-find-match b4-find-match-current" : "b4-find-match",
      }),
    ),
  );
}

function pickMatchIndex(matches: readonly SearchMatch[], preferFrom: number): number {
  if (matches.length === 0) return -1;
  const atOrAfter = matches.findIndex((match) => match.from >= preferFrom);
  return atOrAfter >= 0 ? atOrAfter : 0;
}

/** Interactive Find & replace highlights inside the rich-text page/notes editor. */
export const EditorSearch = Extension.create({
  name: "editorSearch",

  addProseMirrorPlugins() {
    return [
      new Plugin<EditorSearchState>({
        key: editorSearchKey,
        state: {
          init: () => EMPTY_STATE,
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(editorSearchKey) as SearchMeta | undefined;

            if (meta?.type === "clear") {
              return EMPTY_STATE;
            }

            if (meta?.type === "set") {
              if (!meta.active || !meta.query) {
                return {
                  active: meta.active,
                  query: meta.query,
                  matchCase: meta.matchCase,
                  matches: [],
                  currentIndex: -1,
                  decorations: DecorationSet.empty,
                };
              }
              const matches = findDocMatches(newState.doc, meta.query, meta.matchCase);
              let currentIndex: number;
              if (matches.length === 0) {
                currentIndex = -1;
              } else if (meta.preferFrom !== undefined) {
                currentIndex = pickMatchIndex(matches, meta.preferFrom);
              } else if (
                prev.active &&
                prev.query === meta.query &&
                prev.matchCase === meta.matchCase &&
                prev.currentIndex >= 0
              ) {
                currentIndex = Math.min(prev.currentIndex, matches.length - 1);
              } else {
                currentIndex = pickMatchIndex(matches, newState.selection.from);
              }
              return {
                active: true,
                query: meta.query,
                matchCase: meta.matchCase,
                matches,
                currentIndex,
                decorations: buildDecorations(newState.doc, matches, currentIndex),
              };
            }

            if (meta?.type === "step") {
              if (!prev.active || prev.matches.length === 0) return prev;
              const total = prev.matches.length;
              const start = prev.currentIndex >= 0 ? prev.currentIndex : 0;
              const currentIndex = (start + (meta.forward ? 1 : -1) + total) % total;
              return {
                ...prev,
                currentIndex,
                decorations: buildDecorations(newState.doc, prev.matches, currentIndex),
              };
            }

            if (meta?.type === "afterReplace") {
              if (!prev.active || !prev.query) return prev;
              const matches = findDocMatches(newState.doc, prev.query, prev.matchCase);
              const currentIndex = pickMatchIndex(matches, meta.afterPos);
              return {
                ...prev,
                matches,
                currentIndex,
                decorations: buildDecorations(newState.doc, matches, currentIndex),
              };
            }

            if (tr.docChanged && prev.active && prev.query) {
              const matches = findDocMatches(newState.doc, prev.query, prev.matchCase);
              const prevFrom = prev.matches[prev.currentIndex]?.from;
              const mappedFrom =
                prevFrom !== undefined ? tr.mapping.map(prevFrom, -1) : newState.selection.from;
              const currentIndex = pickMatchIndex(matches, mappedFrom);
              return {
                ...prev,
                matches,
                currentIndex,
                decorations: buildDecorations(newState.doc, matches, currentIndex),
              };
            }

            return prev;
          },
        },
        props: {
          decorations: (state) =>
            editorSearchKey.getState(state)?.decorations ?? DecorationSet.empty,
        },
      }),
    ];
  },
});

export function getEditorSearchState(state: EditorState): EditorSearchState {
  return editorSearchKey.getState(state) ?? EMPTY_STATE;
}

export function scrollActiveMatchIntoView(editor: Editor): void {
  if (editor.isDestroyed) return;
  const { view } = editor;
  const state = getEditorSearchState(view.state);
  const current = state.matches[state.currentIndex];
  if (!current) return;

  const hit = view.dom.querySelector<HTMLElement>(".b4-find-match-current");
  if (hit && typeof hit.scrollIntoView === "function") {
    hit.scrollIntoView({ block: "center" });
    return;
  }
  try {
    const domAt = view.domAtPos(current.from);
    const el = domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
  } catch {
    // Detached DOM in tests
  }
}

export function setEditorSearch(
  editor: Editor,
  options: { active: boolean; query: string; matchCase: boolean; preferFrom?: number },
): EditorSearchState {
  if (editor.isDestroyed) return EMPTY_STATE;
  const { view } = editor;
  view.dispatch(
    view.state.tr
      .setMeta(editorSearchKey, { type: "set", ...options } satisfies SearchMeta)
      .setMeta("addToHistory", false),
  );
  const next = getEditorSearchState(view.state);
  if (next.active && next.currentIndex >= 0) scrollActiveMatchIntoView(editor);
  return next;
}

export function stepEditorSearch(editor: Editor, forward: boolean): EditorSearchState {
  if (editor.isDestroyed) return EMPTY_STATE;
  const { view } = editor;
  view.dispatch(
    view.state.tr
      .setMeta(editorSearchKey, { type: "step", forward } satisfies SearchMeta)
      .setMeta("addToHistory", false),
  );
  const next = getEditorSearchState(view.state);
  if (next.active && next.currentIndex >= 0) scrollActiveMatchIntoView(editor);
  return next;
}

export function clearEditorSearch(editor: Editor): void {
  if (editor.isDestroyed) return;
  const { view } = editor;
  const current = getEditorSearchState(view.state);
  if (!current.active && current.matches.length === 0) return;
  view.dispatch(
    view.state.tr
      .setMeta(editorSearchKey, { type: "clear" } satisfies SearchMeta)
      .setMeta("addToHistory", false),
  );
}

/** Replaces the active match in one isolated undo step and advances to the next match. */
export function replaceCurrentMatch(editor: Editor, replacement: string): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const { view } = editor;
  const current = getEditorSearchState(view.state);
  const match = current.matches[current.currentIndex];
  if (!current.active || !match) return false;

  const tr = closeHistory(view.state.tr);
  if (replacement.length > 0) tr.insertText(replacement, match.from, match.to);
  else tr.delete(match.from, match.to);
  tr.setMeta(editorSearchKey, {
    type: "afterReplace",
    afterPos: match.from + replacement.length,
  } satisfies SearchMeta);

  view.dispatch(tr);
  view.dispatch(closeHistory(view.state.tr));
  scrollActiveMatchIntoView(editor);
  return true;
}

/** Replaces every active match in a single isolated undo step and returns how many were replaced. */
export function replaceAllMatches(editor: Editor, replacement: string): number {
  if (editor.isDestroyed || !editor.isEditable) return 0;
  const { view } = editor;
  const current = getEditorSearchState(view.state);
  if (!current.active || current.matches.length === 0) return 0;

  const count = current.matches.length;
  const tr = closeHistory(view.state.tr);
  for (let i = current.matches.length - 1; i >= 0; i -= 1) {
    const match = current.matches[i];
    if (!match) continue;
    if (replacement.length > 0) tr.insertText(replacement, match.from, match.to);
    else tr.delete(match.from, match.to);
  }
  tr.setMeta(editorSearchKey, { type: "afterReplace", afterPos: 0 } satisfies SearchMeta);

  view.dispatch(tr);
  view.dispatch(closeHistory(view.state.tr));
  return count;
}

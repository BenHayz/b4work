import { findActiveSlashTrigger, findActiveWikiTrigger } from "@b4work/contracts/wikiLinks";
import { Extension } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";

/** What someone types after "[[" or "/", which opens a list to pick from. */
export interface Typed {
  kind: "page" | "block";
  query: string;
  from: number;
  to: number;
}

interface SuggestState {
  typed: Typed | null;
  /** Where the list was closed, so that it stays closed there */
  closedAt: number | null;
}

const suggestKey = new PluginKey<SuggestState>("suggest");

declare module "@tiptap/core" {
  interface Storage {
    suggest: { onKeyDown: ((event: KeyboardEvent) => boolean) | null };
  }
}

/** Notices when someone types "[[" or "/". The list itself gets the keys while it is open. */
export const Suggest = Extension.create({
  name: "suggest",
  priority: 1000,

  addStorage(): { onKeyDown: ((event: KeyboardEvent) => boolean) | null } {
    return { onKeyDown: null };
  },

  addProseMirrorPlugins() {
    const { storage } = this;
    return [
      new Plugin<SuggestState>({
        key: suggestKey,
        state: {
          init: () => ({ typed: null, closedAt: null }),
          apply: (tr, before, _old, state) => next(tr, before, state),
        },
        props: {
          handleKeyDown: (view, event) =>
            Boolean(suggestKey.getState(view.state)?.typed && storage.onKeyDown?.(event)),
        },
      }),
    ];
  },
});

function next(tr: Transaction, before: SuggestState, state: EditorState): SuggestState {
  const typed = typedAt(state);
  if (!typed) return { typed: null, closedAt: null };
  const wasAt = (place: number | null | undefined) =>
    place !== null && place !== undefined && tr.mapping.map(place, -1) === typed.from;
  if (tr.getMeta(suggestKey) === "close" || wasAt(before.closedAt)) {
    return { typed: null, closedAt: typed.from };
  }
  // Only typing opens the list, and not when the cursor just comes by
  const isTyping =
    tr.docChanged &&
    !tr.getMeta("itemSync") &&
    !tr.getMeta("preventUpdate") &&
    !tr.getMeta("history$");
  return isTyping || wasAt(before.typed?.from) ? { typed, closedAt: null } : before;
}

function typedAt(state: EditorState): Typed | null {
  const { $from, empty } = state.selection;
  const { parent, parentOffset } = $from;
  if (!empty || !parent.isTextblock || parent.type.spec.code) return null;
  if ((state.storedMarks ?? $from.marks()).some((mark) => mark.type.name === "code")) return null;
  // Every other part of the line counts as one character, like it does for the editor
  const line = parent.textBetween(0, parentOffset, null, (node) =>
    node.type.name === "hardBreak" ? "\n" : "\ufffc",
  );
  const page = findActiveWikiTrigger(line);
  const trigger = page ?? findActiveSlashTrigger(line);
  if (!trigger) return null;
  const from = $from.start() + trigger.startOffset;
  return { kind: page ? "page" : "block", query: trigger.query, from, to: $from.pos };
}

export function typedText(state: EditorState): Typed | null {
  return suggestKey.getState(state)?.typed ?? null;
}

export function closeSuggestions(tr: Transaction): Transaction {
  return tr.setMeta(suggestKey, "close");
}

import { type Editor, InputRule, Node } from "@tiptap/core";
import type { NodeType, Node as PageNode, ResolvedPos } from "@tiptap/pm/model";
import { type EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { CALLOUT_KINDS, type CalloutKind } from "./markdown/document.ts";

export const CALLOUT_NAMES: Record<CalloutKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const isKind = (value: string | undefined): value is CalloutKind =>
  CALLOUT_KINDS.some((kind) => kind === value);

/** The first line of a callout. While it is empty, it shows the name of the kind. */
const CalloutTitle = Node.create({
  name: "calloutTitle",
  content: "text*",
  marks: "",
  defining: true,
  isolating: true,

  parseHTML() {
    return [{ tag: "p[data-callout-title]", priority: 60 }];
  },

  renderHTML() {
    return ["p", { "data-callout-title": "" }, 0];
  },

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { $to } = editor.state.selection;
        if ($to.parent.type !== this.type) return false;
        // On to the text below it
        return editor.commands.setTextSelection($to.after() + 1);
      },
      Backspace: ({ editor }) => {
        const { $from, empty } = editor.state.selection;
        if (!empty || $from.parentOffset > 0) return false;
        const isInTitle = $from.parent.type === this.type;
        const isAfterTitle =
          $from.depth > 1 &&
          $from.node(-1).type.name === "callout" &&
          $from.index(-1) === 1 &&
          $from.parent.isTextblock;
        return isInTitle || isAfterTitle ? removeCallout(editor) : false;
      },
    };
  },
});

/** A note, tip or warning in a box of its own: `> [!TIP] Title` in Markdown. */
export const Callout = Node.create({
  name: "callout",
  group: "block",
  content: "calloutTitle block+",
  defining: true,

  addExtensions() {
    return [CalloutTitle];
  },

  addAttributes() {
    return {
      kind: {
        default: "note",
        parseHTML: (box) => {
          const kind = box.dataset.callout;
          return isKind(kind) ? kind : "note";
        },
        renderHTML: ({ kind }) => ({ "data-callout": kind }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-callout]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", HTMLAttributes, 0];
  },

  addInputRules() {
    return [
      // For people who know the Markdown: "> " starts a quote, and "[!tip] " makes it a callout
      new InputRule({
        find: /^\[!(note|tip|important|warning|caution)\]\s$/i,
        handler: ({ state, range, match }) => {
          const { tr } = state;
          tr.delete(range.from, range.to);
          const { $from } = tr.selection;
          const quote = $from.depth > 1 ? $from.node(-1) : null;
          const kind = match[1]?.toLowerCase();
          if (!isKind(kind) || quote?.type.name !== "blockquote") return null;
          const place = {
            start: $from.before(-1),
            end: $from.after(-1),
            blocksStart: $from.start(-1),
          };
          return wrapInCallout(tr, place, quote.children, kind) ? undefined : null;
        },
      }),
    ];
  },
});

/** Replaces everything from `start` to `end` with a callout around `blocks`. */
function wrapInCallout(
  tr: Transaction,
  { start, end, blocksStart }: { start: number; end: number; blocksStart: number },
  blocks: readonly PageNode[],
  kind: CalloutKind,
): boolean {
  const { callout, calloutTitle } = tr.doc.type.schema.nodes;
  const title = calloutTitle?.create();
  if (!callout || !title) return false;
  const { from, to } = tr.selection;
  tr.replaceWith(start, end, callout.create({ kind }, [title, ...blocks]));
  const moved = start + 1 + title.nodeSize - blocksStart;
  tr.setSelection(TextSelection.between(tr.doc.resolve(from + moved), tr.doc.resolve(to + moved)));
  return true;
}

function calloutAround($place: ResolvedPos): { depth: number; kind: CalloutKind } | null {
  for (let depth = $place.depth; depth > 0; depth -= 1) {
    const node = $place.node(depth);
    if (node.type.name === "callout") return { depth, kind: node.attrs.kind };
  }
  return null;
}

export function currentCallout(state: EditorState): CalloutKind | null {
  return calloutAround(state.selection.$from)?.kind ?? null;
}

/** Puts the selected blocks into a callout, or changes the kind of the one they are in. */
export function setCallout(editor: Editor, kind: CalloutKind): boolean {
  return editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      const { $from, $to } = tr.selection;
      const calloutType = state.schema.nodes.callout as NodeType;
      const current = calloutAround($from);
      if (current) {
        tr.setNodeAttribute($from.before(current.depth), "kind", kind);
        return true;
      }
      // A line of a list or a cell of a table cannot be a callout, but the whole list or table can
      for (let depth = $from.sharedDepth($to.pos); depth >= 0; depth -= 1) {
        const parent = $from.node(depth);
        const [first, last] = [$from.index(depth), $to.indexAfter(depth)];
        const blocks = parent.children.slice(first, last);
        const isPossible = !parent.inlineContent && parent.canReplaceWith(first, last, calloutType);
        if (!isPossible || blocks.length === 0) continue;
        const start = $from.before(depth + 1);
        return wrapInCallout(
          tr,
          { start, end: $to.after(depth + 1), blocksStart: start },
          blocks,
          kind,
        );
      }
      return false;
    })
    .run();
}

/** Takes the text out of its callout. The title becomes a paragraph if there is one. */
export function removeCallout(editor: Editor): boolean {
  return editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      const { $from } = tr.selection;
      const current = calloutAround($from);
      if (!current) return false;
      const box = $from.node(current.depth);
      const start = $from.before(current.depth);
      const title = box.firstChild;
      const { paragraph } = state.schema.nodes;
      const hasTitle = Boolean(title?.childCount);
      const blocks = box.children.slice(1);
      if (hasTitle && title && paragraph) blocks.unshift(paragraph.create(null, title.content));
      const offset = tr.selection.from - start - 1 - (hasTitle ? 0 : (title?.nodeSize ?? 0));
      tr.replaceWith(start, start + box.nodeSize, blocks);
      tr.setSelection(TextSelection.near(tr.doc.resolve(start + Math.max(1, offset))));
      return true;
    })
    .run();
}

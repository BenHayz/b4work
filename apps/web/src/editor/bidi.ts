import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * Top-level blocks that take their reading direction from their first strong letter.
 *
 * Only top-level blocks carry `dir="auto"` because per the HTML spec an element with `dir="auto"`
 * skips any descendant that also has a `dir` attribute — putting `dir="auto"` on nested paragraphs
 * or list items would force enclosing blockquotes, lists, callouts, and tables back to LTR.
 * Inner blocks resolve per-paragraph bidi ordering via CSS `unicode-bidi: plaintext`.
 */
const AUTO_DIR_NODES = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "callout",
  "bulletList",
  "orderedList",
  "taskList",
  "table",
]);

const autoDirectionKey = new PluginKey<DecorationSet>("b4-auto-direction");

function buildAutoDirectionDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.forEach((node, offset) => {
    if (AUTO_DIR_NODES.has(node.type.name)) {
      decorations.push(Decoration.node(offset, offset + node.nodeSize, { dir: "auto" }));
    }
  });
  return DecorationSet.create(doc, decorations);
}

/** Sets `dir="auto"` on top-level text, list, quote, callout, and table blocks while editing. */
export const AutoDirection = Extension.create({
  name: "autoDirection",

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: autoDirectionKey,
        state: {
          init: (_config, state) => buildAutoDirectionDecorations(state.doc),
          apply: (tr, set, _oldState, newState) =>
            tr.docChanged ? buildAutoDirectionDecorations(newState.doc) : set,
        },
        props: {
          decorations: (state) => autoDirectionKey.getState(state) ?? DecorationSet.empty,
        },
      }),
    ];
  },
});

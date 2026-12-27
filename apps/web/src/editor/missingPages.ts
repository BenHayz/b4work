import { normalizeWikiTarget } from "@b4work/contracts/wikiLinks";
import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

interface Missing {
  titles: ReadonlySet<string>;
  links: DecorationSet;
}

const missingKey = new PluginKey<Missing>("missingPages");

/** Marks links to pages that do not exist (yet). Opening one creates the page. */
export const MissingPages = Extension.create({
  name: "missingPages",

  addProseMirrorPlugins() {
    return [
      new Plugin<Missing>({
        key: missingKey,
        state: {
          init: () => ({ titles: new Set(), links: DecorationSet.empty }),
          apply(tr, before) {
            const titles: ReadonlySet<string> = tr.getMeta(missingKey) ?? before.titles;
            if (titles === before.titles && !tr.docChanged) return before;
            const links: Decoration[] = [];
            if (titles.size > 0) {
              tr.doc.descendants((node, place) => {
                if (node.type.name !== "pageLink" || !titles.has(titleIn(node.attrs.target)))
                  return;
                links.push(
                  Decoration.node(place, place + node.nodeSize, {
                    class: "is-missing",
                    title: "This page does not exist yet",
                  }),
                );
              });
            }
            return { titles, links: DecorationSet.create(tr.doc, links) };
          },
        },
        props: { decorations: (state) => missingKey.getState(state)?.links },
      }),
    ];
  },
});

/** The page that a link such as `Page#Part` leads to. */
function titleIn(target: string): string {
  return normalizeWikiTarget(target.split("#")[0] ?? "");
}

export function markMissingPages(editor: Editor, titles: Iterable<string>): void {
  const missing = new Set([...titles].map(normalizeWikiTarget));
  const before = missingKey.getState(editor.state)?.titles ?? new Set();
  if (missing.size === before.size && [...missing].every((title) => before.has(title))) return;
  editor.view.dispatch(editor.state.tr.setMeta(missingKey, missing));
}

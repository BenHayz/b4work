import { type AnyExtension, Extension, InputRule, Mark, markInputRule } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Placeholder } from "@tiptap/extensions";
import { Plugin } from "@tiptap/pm/state";
import { isInTable } from "@tiptap/pm/tables";
import { StarterKit } from "@tiptap/starter-kit";
import { AutoDirection } from "./bidi.ts";
import { Callout } from "./callouts.ts";
import { Clipboard } from "./clipboard.ts";
import { DISALLOWED_ATOM_MARKS } from "./convert.ts";
import { Files } from "./files.ts";
import { FindHighlight } from "./findHighlight.ts";
import { HostExtension } from "./host.ts";
import { ItemMention } from "./items.tsx";
import { LastKeys, TabEscape } from "./keys.ts";
import { PageLink, WebLink } from "./links.ts";
import { Bullets, Checklist, ChecklistLine, Numbers } from "./lists.ts";
import { MissingPages } from "./missingPages.ts";
import { Picture } from "./pictures.ts";
import { EditorSearch } from "./searchReplace.ts";
import { SourceBlock, SourceInline, SummaryMark } from "./source.ts";
import { Suggest } from "./suggest.ts";
import { TABLES } from "./tables.ts";

const TYPED_SIGNS: Record<string, readonly RegExp[]> = {
  bold: [/(?:^|\s)(\*\*(?!\s)([^*]*[^*\s])\*\*)$/, /(?:^|\s)(__(?!\s)([^_]*[^_\s])__)$/],
  italic: [/(?:^|\s)(\*(?!\s)([^*]*[^*\s])\*)$/, /(?:^|\s)(_(?!\s)([^_]*[^_\s])_)$/],
  strike: [/(?:^|\s)(~~(?!\s)([^~]*[^~\s])~~)$/],
};

/** Formats *words* while someone types, but leaves "3 * 4 * 5" alone, like Markdown does. */
const BasicText = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) => {
      if (extension.name === "horizontalRule") {
        return extension.extend({
          addInputRules() {
            return (this.parent?.() ?? []).map(
              (rule) =>
                new InputRule({
                  find: rule.find,
                  handler: (props) => {
                    // Three dashes inside a table cell mean text, not a divider that splits the table
                    if (isInTable(props.state)) return null;
                    return rule.handler(props);
                  },
                }),
            );
          },
        });
      }
      const signs = TYPED_SIGNS[extension.name];
      if (!signs || !(extension instanceof Mark)) return extension;
      return extension.extend({
        addInputRules() {
          return signs.map((find) => markInputRule({ find, type: this.type }));
        },
      });
    });
  },
});

/** Strips marks that Markdown cannot round-trip on inline atom nodes (e.g. link on [[Page]], code on atoms). */
const AtomMarks = Extension.create({
  name: "atomMarks",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, _oldState, newState) {
          const docTrs = transactions.filter((tr) => tr.docChanged);
          if (docTrs.length === 0) return null;
          const tr = newState.tr;
          let changed = false;
          newState.doc.descendants((node, pos) => {
            if (!node.isInline) return true;
            const disallowed = DISALLOWED_ATOM_MARKS[node.type.name];
            if (!disallowed || node.marks.length === 0) return false;
            for (const mark of node.marks) {
              if (disallowed.includes(mark.type.name)) {
                tr.removeMark(pos, pos + node.nodeSize, mark.type);
                changed = true;
              }
            }
            return false;
          });
          if (!changed) return null;
          if (docTrs.every((t) => t.getMeta("addToHistory") === false)) {
            tr.setMeta("addToHistory", false);
          }
          if (docTrs.every((t) => t.getMeta("preventUpdate"))) {
            tr.setMeta("preventUpdate", true);
          }
          return tr;
        },
      }),
    ];
  },
});

/** Everything that a page can have in it, which is what Markdown can keep. */
export function pageExtensions(): AnyExtension[] {
  return [
    BasicText.configure({
      bulletList: false,
      code: false,
      codeBlock: false,
      link: false,
      orderedList: false,
      underline: false,
    }),
    // Bold and italic code is possible
    Code.extend({ excludes: "code" }),
    AtomMarks,
    CodeBlock.configure({ enableTabIndentation: true, tabSize: 2 }),
    Bullets,
    Numbers,
    Checklist,
    ChecklistLine,
    ...TABLES,
    Callout,
    WebLink,
    PageLink,
    ItemMention,
    Picture,
    SourceBlock,
    SourceInline,
    SummaryMark,
    MissingPages,
    FindHighlight,
    EditorSearch,
    AutoDirection,
    Files,
    Clipboard,
    Suggest,
    TabEscape,
    LastKeys,
    HostExtension,
    Placeholder.configure({
      placeholder: ({ editor }) => editor.storage.host.current.placeholder ?? "",
    }),
  ];
}

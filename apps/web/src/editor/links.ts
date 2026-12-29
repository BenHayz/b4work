import { readFileAddress } from "@b4work/contracts/files";
import { wikiLinkAt } from "@b4work/contracts/wikiLinks";
import { type Editor, getMarkRange, InputRule, Node } from "@tiptap/core";
import { Link } from "@tiptap/extension-link";
import type { Mark, Node as PageNode } from "@tiptap/pm/model";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import { isAllowedLinkHref, openFile, scrubUrlControlChars } from "../lib/files.ts";
import { resolveShortcutKey } from "../lib/shortcuts.ts";
import { readInline } from "./markdown/read.ts";

/** Whether Markdown takes this text for a link by itself, such as a web or email address. */
function readsAsLink(text: string): boolean {
  const [first, ...others] = readInline(text);
  return others.length === 0 && Boolean(first?.marks?.some((mark) => mark.type === "link"));
}

/** Opens a file, a site, or an email or phone app. Other addresses lead nowhere. */
export function openAddress(address: string): boolean {
  const normalized = scrubUrlControlChars(address);
  if (readFileAddress(normalized)) {
    openFile(normalized);
    return true;
  }
  if (!isAllowedLinkHref(normalized) || normalized.startsWith("#")) return false;
  window.open(normalized, "_blank", "noopener,noreferrer");
  return true;
}

export const WebLink = Link.extend({
  // Text typed right after a link is not part of it
  inclusive: false,

  addKeyboardShortcuts() {
    return {
      "Alt-Enter": ({ editor }) => openLinkAtCursor(editor),
    };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        props: {
          handleKeyDown(_view, event) {
            const isShortcut = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
            if (!isShortcut || resolveShortcutKey(event) !== "k") return false;
            // With nothing to link, this opens the search of the app
            if (editor.state.selection.empty && !linkAtCursor(editor)) return false;
            const { onEditLink } = editor.storage.host.current;
            if (!onEditLink) return false;
            event.stopPropagation();
            onEditLink();
            return true;
          },
          handleClick(_view, _place, event) {
            const link = (event.target as Element).closest("a");
            if (event.button !== 0 || event.shiftKey || !link) return false;
            const page = link.dataset.page;
            if (page) return openPage(editor, page);
            const href = link.getAttribute("href") ?? "";
            if (href.startsWith("#")) return openHref(editor, href);
            // In a page that cannot be changed, the browser opens links itself
            return editor.isEditable && openHref(editor, href);
          },
          handleDOMEvents: {
            // Some browsers open a link in a text with ⌘ or Ctrl too, which would open it twice
            click(view, event) {
              const link = (event.target as Element).closest("a");
              if (!link) return false;
              const href = link.getAttribute("href") ?? "";
              if (view.editable || href.startsWith("#")) event.preventDefault();
              return false;
            },
          },
        },
      }),
    ];
  },
}).configure({
  openOnClick: false,
  markdownLinks: true,
  isAllowedUri: (url) => isAllowedLinkHref(url),
  shouldAutoLink: readsAsLink,
  HTMLAttributes: { target: "_blank", rel: "noopener noreferrer", class: null },
});

/** `[[Page]]`, `[[Page#Part]]` or `[[Page|other words]]`: a link to another page of this app. */
export const PageLink = Node.create({
  name: "pageLink",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return {
      target: { default: "", rendered: false },
      label: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: "a[data-page]",
        priority: 60,
        getAttrs: (link) => {
          const target = link.dataset.page ?? "";
          const label = link.textContent?.trim();
          return { target, label: label === target ? null : label };
        },
      },
    ];
  },

  renderHTML({ node }) {
    return ["a", { "data-page": node.attrs.target }, wordsOf(node)];
  },

  renderText({ node }) {
    return wordsOf(node);
  },

  addInputRules() {
    return [
      new InputRule({
        find: /\[\[[^[\]\n]+\]\]$/,
        handler: ({ state, range, match }) => {
          const link = wikiLinkAt(match[0]);
          if (link?.raw !== match[0]) return null;
          const { target, alias } = link;
          state.tr.replaceWith(range.from, range.to, this.type.create({ target, label: alias }));
        },
      }),
    ];
  },
});

function wordsOf(link: PageNode): string {
  return link.attrs.label || link.attrs.target;
}

function openPage(editor: Editor, target: string): boolean {
  const { onOpenPage } = editor.storage.host.current;
  const trimmed = target.trim();
  if (!onOpenPage || !trimmed) return false;
  onOpenPage(trimmed);
  return true;
}

function openHref(editor: Editor, address: string): boolean {
  if (address.startsWith("#")) {
    const { onJumpHeading } = editor.storage.host.current;
    if (!onJumpHeading || address.trim().length <= 1) return false;
    return onJumpHeading(address);
  }
  return openAddress(address);
}

export interface LinkAtCursor {
  kind: "web" | "page";
  /** The address, or the title of the page */
  target: string;
  /** Where it is, if there is one already */
  range: { from: number; to: number };
  words: string;
}

/** The link that is selected, or that has the cursor in it or next to it. */
export function linkAtCursor(editor: Editor): LinkAtCursor | null {
  const { selection, doc, schema } = editor.state;
  const { $from, from, to, empty } = selection;
  const node = $from.nodeAfter;
  if (node?.type.name === PageLink.name && to === from + node.nodeSize) {
    return { kind: "page", target: node.attrs.target, range: { from, to }, words: wordsOf(node) };
  }
  const type = schema.marks.link;
  if (!type) return null;
  const isLink = (mark: Mark) => mark.type === type;
  const mark =
    $from.nodeAfter?.marks.find(isLink) ??
    (empty ? $from.nodeBefore?.marks.find(isLink) : undefined);
  const range = mark && getMarkRange($from, type, mark.attrs);
  if (!mark || !range || to > range.to || (!empty && from < range.from)) return null;
  const words = doc.textBetween(range.from, range.to);
  return { kind: "web", target: mark.attrs.href ?? "", range, words };
}

export function openLinkAtCursor(editor: Editor): boolean {
  const link = linkAtCursor(editor);
  if (!link) return false;
  return link.kind === "page" ? openPage(editor, link.target) : openHref(editor, link.target);
}

/**
 * Puts a link on the selected text, changes the one at the cursor, or adds a new one. Without
 * words, a new link shows its address. Addresses that run scripts are not possible.
 */
export function saveWebLink(editor: Editor, address: string, words: string): boolean {
  const normalized = scrubUrlControlChars(address);
  if (!isAllowedLinkHref(normalized)) return false;
  const { from, to } = linkAtCursor(editor)?.range ?? editor.state.selection;
  const text = words || (from === to ? normalized.replace(/^(?:https?:\/\/|mailto:)/i, "") : "");
  const chain = editor.chain().focus().setTextSelection({ from, to });
  if (text && text !== editor.state.doc.textBetween(from, to)) {
    chain.command(({ tr, state }) => {
      const marks = state.doc.nodeAt(from)?.marks ?? [];
      tr.replaceWith(from, to, state.schema.text(text, from === to ? [] : marks));
      tr.setSelection(TextSelection.create(tr.doc, from, from + text.length));
      return true;
    });
  }
  return chain
    .setLink({ href: normalized })
    .command(({ tr }) => {
      tr.setSelection(TextSelection.create(tr.doc, tr.selection.to));
      return true;
    })
    .run();
}

/** Changes the link to a page at the cursor. Titles with # | [ or ] in them cannot be linked. */
export function savePageLink(editor: Editor, target: string, words: string): boolean {
  const link = linkAtCursor(editor);
  if (!link || wikiLinkAt(`[[${target}]]`)?.target !== target) return false;
  const label = words && words !== target ? words : null;
  const attrs = { target, label };
  return editor.chain().focus().insertContentAt(link.range, { type: PageLink.name, attrs }).run();
}

/** Takes the link away and leaves its words. */
export function removeLink(editor: Editor): void {
  const link = linkAtCursor(editor);
  if (!link) return;
  const chain = editor.chain().focus();
  if (link.kind === "page") {
    chain.insertContentAt(link.range, { type: "text", text: link.words }).run();
  } else {
    chain.setTextSelection(link.range).unsetLink().setTextSelection(link.range.to).run();
  }
}

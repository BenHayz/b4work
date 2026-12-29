import { type Content, Editor } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { changeInto } from "./changeInto.ts";
import { EditedPage } from "./convert.ts";
import { pageExtensions } from "./extensions.ts";
import { clearSearchHighlight, highlightSearchMatch } from "./findHighlight.ts";
import type { EditorHost } from "./host.ts";
import { type CurrentLine, linkedItemIdOfChecklistNode } from "./lists.ts";

/** Stands for the cursor in a text. No page has this character, because it is not one. */
const CURSOR = "\ufdd0";

/** A page in an editor. The host gets every change as Markdown. */
export class LivePage {
  readonly editor: Editor;
  /** The Markdown of what the editor shows */
  markdown: string;

  private page!: EditedPage;

  constructor(markdown: string, host: EditorHost = {}) {
    this.markdown = markdown;
    this.editor = new Editor({
      extensions: pageExtensions(),
      injectCSS: false,
      // Pasted text is read as Markdown already, so no other rule has to look at it
      enablePasteRules: ["link"],
      onBeforeCreate: ({ editor }) => {
        editor.storage.host.current = host;
        this.page = new EditedPage(editor.schema, markdown);
        // The editor takes a finished document too, but its types do not say so
        editor.options.content = this.page.doc as unknown as Content;
      },
      onUpdate: ({ editor }) => {
        const written = this.page.write(editor.state.doc);
        if (written === this.markdown) return;
        this.markdown = written;
        editor.storage.host.current.onChange?.(written);
      },
    });
    // What the toolbar adds before anyone clicked into the text goes to the end
    const { tr } = this.editor.state;
    this.editor.view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)));
  }

  /** Shows another text, but leaves alone what is the same in both, and with it the cursor. */
  show(markdown: string): boolean {
    if (markdown === this.markdown) return false;
    const { state, schema, view } = this.editor;
    this.markdown = markdown;
    this.page = new EditedPage(schema, markdown);
    const tr = changeInto(state.tr, this.page.doc);
    if (tr.docChanged) {
      view.dispatch(tr.setMeta("addToHistory", false).setMeta("preventUpdate", true));
    }
    this.page.recognize(this.editor.state.doc);
    return tr.docChanged;
  }

  /**
   * Aligns checklist checkboxes on linked item lines with the items' authoritative completion state.
   * Keeps `this.markdown` in sync (and calls `onChange` when `persist` is true) without firing
   * `onToggleLinkedItem` echo loops or polluting editor undo history.
   */
  syncLinkedCheckboxes(
    linkedItems: ReadonlyMap<string, { completedAt: string | null } | null | undefined>,
    options: { persist?: boolean; skipIds?: { has(id: string): boolean } } = {},
  ): boolean {
    if (this.editor.isDestroyed) return false;
    const { tr, doc } = this.editor.state;
    let synced = false;
    doc.descendants((node, pos) => {
      if (node.type.name === "taskItem") {
        const id = linkedItemIdOfChecklistNode(node);
        if (id && !options.skipIds?.has(id)) {
          const item = linkedItems.get(id);
          if (item) {
            const shouldBeChecked = Boolean(item.completedAt);
            if (Boolean(node.attrs.checked) !== shouldBeChecked) {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: shouldBeChecked });
              synced = true;
            }
          }
        }
      }
      return !node.isTextblock;
    });
    if (!synced) return false;
    tr.setMeta("addToHistory", false).setMeta("itemSync", true);
    if (!options.persist) tr.setMeta("preventUpdate", true);
    this.editor.view.dispatch(tr);
    if (!options.persist) {
      this.markdown = this.page.write(this.editor.state.doc);
    }
    return true;
  }

  /** Where the cursor is in the Markdown, with one character for each line break. */
  get place(): number {
    const { state } = this.editor;
    const marked = this.page.write(state.tr.insertText(CURSOR, state.selection.head).doc);
    // The next change is compared with what was written last
    this.page.write(state.doc);

    // Everything around the cursor was written anew, so other lines can be a little different
    const [before = "", after = ""] = withPlainLines(marked).split(CURSOR);
    const markdown = withPlainLines(this.markdown);
    const lines = markdown.split("\n").slice(0, before.split("\n").length);
    const rest = after.split("\n", 1)[0] ?? "";
    const lineEnd = lines.join("\n").length;
    return Math.max(lineEnd - rest.length, lineEnd - (lines.at(-1)?.length ?? 0));
  }

  /** Puts the cursor at a place in the Markdown, or near it when there is no text. */
  goToPlace(place: number, { scrollIntoView = true } = {}): void {
    const { schema, view } = this.editor;
    const { doc, tr } = view.state;
    const at = placeInPage(schema, withPlainLines(this.markdown), place);
    view.dispatch(tr.setSelection(TextSelection.near(doc.resolve(Math.min(at, doc.content.size)))));
    view.focus(); // Right away, unlike the command, so that what someone types next lands here
    if (scrollIntoView) view.dispatch(view.state.tr.scrollIntoView());
  }

  /** Focuses right away at click coordinates or at the end, without waiting an animation frame. */
  focusAt(at: true | { x: number; y: number }): void {
    const { view } = this.editor;
    const { doc, tr } = view.state;
    const coords = at === true ? null : view.posAtCoords({ left: at.x, top: at.y });
    const selection = coords
      ? TextSelection.near(doc.resolve(Math.min(coords.pos, doc.content.size)))
      : Selection.atEnd(doc);
    view.dispatch(tr.setSelection(selection));
    view.focus();
  }

  /** Shows a line of the Markdown at the top, such as a heading. */
  goToLine(line: number): void {
    const lines = withPlainLines(this.markdown).split("\n").slice(0, line);
    this.goToPlace(lines.join("\n").length, { scrollIntoView: false });
    const { view, state } = this.editor;
    const block = view.nodeDOM(state.selection.$head.before(1));
    if (block instanceof HTMLElement) block.scrollIntoView({ block: "start" });
  }

  /** Scrolls to and highlights the first match for a search query. */
  findText(query: string): boolean {
    return highlightSearchMatch(this.editor, query);
  }

  /** Clears any temporary search highlight. */
  clearFind(): void {
    clearSearchHighlight(this.editor);
  }

  /**
   * Finds the end of a line again after someone went on writing. `add` puts an item there, and
   * gives back the Markdown with it.
   */
  mentionAt(line: CurrentLine): {
    add: (itemId: string, title?: string) => string;
    stop: () => void;
  } {
    const { editor } = this;
    let { end } = line;
    const follow = ({ transaction }: { transaction: Transaction }) => {
      end = transaction.mapping.map(end, -1);
    };
    editor.on("transaction", follow);
    return {
      add: (itemId, title) => {
        if (!editor.isDestroyed) {
          const label = (title ?? line.text).replace(/\s+/g, " ").trim() || null;
          editor.commands.insertContentAt(editor.state.doc.resolve(end).end(), [
            { type: "text", text: " " },
            { type: "itemMention", attrs: { id: itemId, label } },
          ]);
        }
        return this.markdown;
      },
      stop: () => editor.off("transaction", follow),
    };
  }
}

function withPlainLines(markdown: string): string {
  return markdown.replaceAll("\r\n", "\n");
}

/** What a line can start with before its text, such as the signs of a list */
const LINE_SIGNS_RE = /^[\s>]*(?:(?:[-*+]|\d+[.)]|#{1,6}|\[[ xX]\])\s+)*(?:\|\s*)?/;

/** Where a place in the Markdown is in the editor. */
function placeInPage(schema: Schema, markdown: string, place: number): number {
  const lineStart = markdown.slice(0, place).lastIndexOf("\n") + 1;
  const signs = LINE_SIGNS_RE.exec(markdown.slice(lineStart).split("\n", 1)[0] ?? "")?.[0] ?? "";
  // Between other signs there is no text either, but there is some at the end of that line or of
  // one before it
  const places = [Math.max(place, lineStart + signs.length)];
  let end = markdown.indexOf("\n", place);
  if (end < 0) end = markdown.length;
  while (end >= 0 && places.length < 6) {
    const line = markdown.slice(markdown.lastIndexOf("\n", end - 1) + 1, end);
    places.push(end - (/[\s|]*$/.exec(line)?.[0].length ?? 0));
    end -= line.length + 1;
  }
  for (const at of places) {
    const { doc } = new EditedPage(schema, markdown.slice(0, at) + CURSOR + markdown.slice(at));
    let found: number | undefined;
    doc.descendants((node, start) => {
      const index = node.isText ? (node.text ?? "").indexOf(CURSOR) : -1;
      if (index >= 0) found = start + index;
      return found === undefined;
    });
    if (found !== undefined) return found;
  }
  return 0;
}

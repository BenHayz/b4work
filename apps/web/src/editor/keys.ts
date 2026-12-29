import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { isInTable } from "@tiptap/pm/tables";
import { getEditorSearchState } from "./searchReplace.ts";
import { typedText } from "./suggest.ts";

const isInList = (editor: Editor) => editor.isActive("listItem") || editor.isActive("taskItem");

const trapsTab = (editor: Editor) =>
  isInList(editor) || editor.isActive("codeBlock") || isInTable(editor.state);

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);
const tabEscapeKey = new PluginKey("tabEscape");

/**
 * Lets keyboard users leave the editor with Escape followed by Tab (or Shift+Tab) without editing
 * a list, code block, or table (WCAG 2.1.2 — No Keyboard Trap).
 */
export const TabEscape = Extension.create({
  name: "tabEscape",
  priority: 900,

  addProseMirrorPlugins() {
    const { editor } = this;
    let armed = false;
    return [
      new Plugin({
        key: tabEscapeKey,
        props: {
          handleDOMEvents: {
            keydown(view, event) {
              if (event.isComposing) return false;
              // While "/" or "[[" suggestions or Find & replace are open, let them handle Escape first
              if (typedText(view.state) || getEditorSearchState(view.state).active) {
                armed = false;
                return false;
              }
              if (
                event.key === "Escape" &&
                !event.shiftKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey
              ) {
                armed = true;
                if (trapsTab(editor)) {
                  // Keep an open item panel beside the page from closing while arming Tab-escape
                  event.preventDefault();
                }
                return false;
              }
              if (
                armed &&
                event.key === "Tab" &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.altKey
              ) {
                armed = false;
                // Returning true from handleDOMEvents skips ProseMirror keymaps without calling
                // event.preventDefault(), letting the browser move focus cleanly out of the editor.
                return true;
              }
              if (!MODIFIER_KEYS.has(event.key)) {
                armed = false;
              }
              return false;
            },
            blur() {
              armed = false;
              return false;
            },
            mousedown() {
              armed = false;
              return false;
            },
          },
        },
      }),
    ];
  },
});

/** Keys that nothing else in the editor wanted. */
export const LastKeys = Extension.create({
  name: "lastKeys",
  priority: 1,

  addKeyboardShortcuts() {
    return {
      "Mod-s": ({ editor }) => {
        editor.storage.host.current.onSave?.();
        return true;
      },
      // Tab moves lines of a list in and out, so it must not leave the text when a line cannot move
      Tab: ({ editor }) => isInList(editor),
      "Shift-Tab": ({ editor }) => isInList(editor),
    };
  },
});

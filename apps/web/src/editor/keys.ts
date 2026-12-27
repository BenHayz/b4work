import { type Editor, Extension } from "@tiptap/core";

const isInList = (editor: Editor) => editor.isActive("listItem") || editor.isActive("taskItem");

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

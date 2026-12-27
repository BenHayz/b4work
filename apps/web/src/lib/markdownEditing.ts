import type { KeyboardEvent } from "react";

const LIST_LINE_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/**
 * What Enter does in a list: it starts the next entry, or ends the list when the entry is empty.
 * Null outside a list.
 */
export function listEnterEdit(text: string, caret: number): TextEdit | null {
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const nextBreak = text.indexOf("\n", caret);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  const match = LIST_LINE_RE.exec(text.slice(lineStart, lineEnd));
  if (!match || caret < lineStart + match[0].length) return null;
  if (lineStart + match[0].length === lineEnd) return { from: lineStart, to: lineEnd, insert: "" };
  const [, indent, bullet, number, delimiter, space, checkbox] = match;
  const marker = bullet ?? `${Number(number) + 1}${delimiter}`;
  return {
    from: caret,
    to: caret,
    insert: `\n${indent}${marker}${space}${checkbox ? "[ ] " : ""}`,
  };
}

/** Goes on with a Markdown list when Enter is pressed in a text box. */
export function continueListOnEnter(e: KeyboardEvent<HTMLTextAreaElement>): void {
  if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.nativeEvent.isComposing) return;
  const box = e.currentTarget;
  if (box.selectionStart !== box.selectionEnd) return;
  const edit = listEnterEdit(box.value, box.selectionStart);
  if (!edit) return;
  e.preventDefault();
  replaceInBox(box, edit);
}

/** Changes a part of the text in a box that has the keyboard, as if someone had typed it. */
export function replaceInBox(box: HTMLTextAreaElement, { from, to, insert }: TextEdit): void {
  box.setSelectionRange(from, to);
  // Unlike setting the text, this keeps the browser's own undo working
  if (document.execCommand?.(insert ? "insertText" : "delete", false, insert)) return;
  box.setRangeText(insert, from, to, "end");
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

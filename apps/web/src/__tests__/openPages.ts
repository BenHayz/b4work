import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach } from "vitest";
import type { EditorHost } from "../editor/host.ts";
import { LivePage } from "../editor/livePage.ts";

/** What these helpers need of a page. */
interface Open {
  editor: Editor;
}

let open: LivePage[] = [];

afterEach(() => {
  for (const page of open) page.editor.destroy();
  open = [];
});

/** A page in an editor, which closes when the test is over. */
export function openPage(markdown = "", host?: EditorHost): LivePage {
  const page = new LivePage(markdown, host);
  open.push(page);
  return page;
}

function placeOf(page: Open, words: string): number {
  let place: number | undefined;
  page.editor.state.doc.descendants((node, start) => {
    const index = node.isText ? (node.text ?? "").indexOf(words) : -1;
    if (index >= 0) place ??= start + index;
  });
  if (place === undefined) throw new Error(`Not on the page: ${words}`);
  return place;
}

/** Puts the cursor before these words. */
export function clickBefore(page: Open, words: string): void {
  page.editor.commands.setTextSelection(placeOf(page, words));
}

/** Puts the cursor after these words. */
export function clickAfter(page: Open, words: string): void {
  page.editor.commands.setTextSelection(placeOf(page, words) + words.length);
}

/** Selects from the start of some words to the end of these or others. */
export function select(page: Open, words: string, last = words): void {
  const { state, view } = page.editor;
  const [from, to] = [placeOf(page, words), placeOf(page, last) + last.length];
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
}

/** Types letter by letter, like someone at a keyboard. "\n" is the Enter key. */
export function type(page: Open, text: string): void {
  const { view } = page.editor;
  for (const letter of text) {
    if (letter === "\n") {
      press(page, "Enter");
      continue;
    }
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(letter, from, to);
    const isHandled = view.someProp("handleTextInput", (handle) =>
      handle(view, from, to, letter, insert),
    );
    if (!isHandled) view.dispatch(insert());
  }
}

/** Pastes what another app put on the clipboard. Says whether the editor took it. */
export function paste(page: Open, data: Record<string, string>): boolean {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const clipboardData = { getData: (type: string) => data[type] ?? "", files: [], items: [] };
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  return !page.editor.view.dom.dispatchEvent(event);
}

/** Presses a key such as "Tab" or "Shift+Tab". Says whether the editor did something with it. */
export function press(page: Open, keys: string): boolean {
  const { view } = page.editor;
  const names = keys.split("+");
  const key = names.at(-1) ?? "";
  const event = new KeyboardEvent("keydown", {
    key,
    shiftKey: names.includes("Shift"),
    ctrlKey: names.includes("Ctrl"),
    altKey: names.includes("Alt"),
    bubbles: true,
    cancelable: true,
  });
  return Boolean(view.someProp("handleKeyDown", (handle) => handle(view, event)));
}

import { type AddedFile, fileWords, isPicture } from "@b4work/contracts/files";
import { type Editor, Extension } from "@tiptap/core";
import { Fragment, type Node as PageNode, type Schema } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { addFiles, addingLabel, filesFrom } from "../lib/files.ts";
import { pushToast } from "../lib/toast.tsx";

/** Files that are on their way into the page. A sign shows where they will be. */
interface Arrival {
  id: number;
  label: string;
  place: number;
}

const arrivalsKey = new PluginKey<readonly Arrival[]>("arrivals");
let lastId = 0;

/** Files that someone pastes or drops go into the page. */
export const Files = Extension.create({
  name: "files",
  // Before the clipboard, which only knows text
  priority: 210,

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin<readonly Arrival[]>({
        key: arrivalsKey,
        state: { init: () => [], apply: nextArrivals },
        props: {
          decorations: showArrivals,
          handlePaste(_view, event) {
            const files = filesFrom(event.clipboardData);
            void insertFiles(editor, files);
            return files.length > 0;
          },
          handleDrop(view, event) {
            // Pictures of the page that someone moves are files for the browser too
            const files = view.dragging ? [] : filesFrom(event.dataTransfer);
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
            void insertFiles(editor, files, at?.pos);
            return files.length > 0;
          },
        },
      }),
    ];
  },
});

function nextArrivals(tr: Transaction, before: readonly Arrival[]): readonly Arrival[] {
  const change: { add?: Arrival; remove?: number } = tr.getMeta(arrivalsKey) ?? {};
  const arrivals = before
    .filter(({ id }) => id !== change.remove)
    // What someone writes at the same place goes behind the file
    .map((arrival) => ({ ...arrival, place: tr.mapping.map(arrival.place, -1) }));
  return change.add ? [...arrivals, change.add] : arrivals;
}

function showArrivals(state: EditorState): DecorationSet {
  const signs = (arrivalsKey.getState(state) ?? []).map(({ id, label, place }) =>
    Decoration.widget(place, () => signFor(label), { key: String(id), side: -1 }),
  );
  return DecorationSet.create(state.doc, signs);
}

function signFor(label: string): HTMLElement {
  const sign = document.createElement("span");
  sign.className = "arriving";
  sign.textContent = label;
  return sign;
}

/** Adds files to the page. Without a place, they take the place of what is selected. */
export async function insertFiles(
  editor: Editor,
  files: readonly File[],
  place?: number,
): Promise<void> {
  if (files.length === 0) return;
  const start = editor.state.tr;
  if (place === undefined) start.deleteSelection();
  lastId += 1;
  const id = lastId;
  const add: Arrival = { id, label: addingLabel(files), place: place ?? start.selection.from };
  editor.view.dispatch(start.setMeta(arrivalsKey, { add }));

  const added = await addFiles(files);
  if (editor.isDestroyed) {
    if (added.length === 0) return;
    pushToast({ tone: "error", message: "You left before the file was there. Add it again." });
    return;
  }
  const { tr } = editor.state;
  const arrival = arrivalsKey.getState(editor.state)?.find((one) => one.id === id);
  if (arrival && added.length > 0) putInPage(tr, arrival.place, added);
  editor.view.dispatch(tr.setMeta(arrivalsKey, { remove: id }));
}

function putInPage(tr: Transaction, place: number, files: readonly AddedFile[]): void {
  const { schema } = tr.doc.type;
  const parts = files.map((file) => partFor(schema, file));
  const line = Fragment.from(
    parts.flatMap((part, index) => (index > 0 ? [schema.node("hardBreak"), part] : [part])),
  );
  const $place = tr.doc.resolve(place);
  if ($place.parent.canReplace($place.index(), $place.index(), line)) {
    tr.insert(place, line);
    return;
  }
  // Code, for example, has only text in it, so the file goes below
  const paragraph = schema.node("paragraph", null, line);
  const places = [{ at: place, parent: $place.parent, index: $place.index() }];
  for (let depth = $place.depth; depth > 0; depth -= 1) {
    const index = $place.indexAfter(depth - 1);
    places.push({ at: $place.after(depth), parent: $place.node(depth - 1), index });
  }
  const free = places.find(({ parent, index }) =>
    parent.canReplaceWith(index, index, paragraph.type),
  );
  tr.insert(free?.at ?? tr.doc.content.size, paragraph);
}

function partFor(schema: Schema, file: AddedFile): PageNode {
  const { address } = file;
  const words = fileWords(file);
  if (isPicture(address)) return schema.node("picture", { src: address, alt: words });
  return schema.text(words, [schema.mark("link", { href: address })]);
}

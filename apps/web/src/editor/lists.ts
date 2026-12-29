import { type Editor, InputRule } from "@tiptap/core";
import { BulletList, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Fragment, type Node } from "@tiptap/pm/model";
import { type EditorState, Plugin, TextSelection, type Transaction } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";

/** Something about the Markdown of a list that nobody sees, kept for when the list is written. */
const unseen = (value: string | boolean) => ({ default: value, rendered: false });

export const Bullets = BulletList.extend({
  addAttributes() {
    return { marker: unseen("-"), tight: unseen(true) };
  },
});

export const Numbers = OrderedList.extend({
  addAttributes() {
    return { ...this.parent?.(), delimiter: unseen("."), tight: unseen(true) };
  },

  addProseMirrorPlugins() {
    // Its only one takes pasted lists for plain text, which `Clipboard` reads as Markdown
    return [];
  },
});

/** The checkbox of a line on another web page, such as a GitHub issue. */
function checkboxOf(line: Element): HTMLInputElement | null {
  const box = line.querySelector<HTMLInputElement>("input[type=checkbox]");
  return box?.closest("li") === line ? box : null;
}

export const Checklist = TaskList.extend({
  addAttributes() {
    return { marker: unseen("-"), tight: unseen(true) };
  },

  parseHTML() {
    return [
      ...(this.parent?.() ?? []),
      {
        tag: "ul",
        priority: 51,
        getAttrs: (list) => [...list.children].some(checkboxOf) && null,
      },
    ];
  },
});

/** If a checklist line's paragraph mentions exactly one item, returns its lowercased mention ID. */
export function linkedItemIdOfChecklistNode(taskItem: Node): string | null {
  const first = taskItem.firstChild;
  if (!first) return null;
  let found: string | null = null;
  let count = 0;
  for (const child of first.children) {
    if (child.type.name !== "itemMention") continue;
    const id = String(child.attrs.id ?? "")
      .trim()
      .toLowerCase();
    if (!id) continue;
    count += 1;
    if (count > 1) return null;
    found = id;
  }
  return count === 1 ? found : null;
}

/** Collects all unique lowercased item mention IDs linked to checklist lines in a document. */
export function linkedChecklistItemIds(doc: Node): string[] {
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === "taskItem") {
      const id = linkedItemIdOfChecklistNode(node);
      if (id) ids.add(id);
    }
    return !node.isTextblock;
  });
  return [...ids];
}

/** What a screen reader says for the checkbox. */
function checkboxLabel(line: Node): string {
  const first = line.firstChild;
  if (!first) return "Empty line";
  const words = wordsOf(first);
  if (words) return words;
  for (const child of first.children) {
    if (child.type.name === "itemMention" && child.attrs.label) {
      const label = String(child.attrs.label).trim();
      if (label) return label;
    }
  }
  return "Empty line";
}

export const ChecklistLine = TaskItem.extend({
  addAttributes() {
    return {
      checked: {
        default: false,
        // The next line starts without a tick
        keepOnSplit: false,
        parseHTML: (line) =>
          checkboxOf(line)?.hasAttribute("checked") || line.dataset.checked === "true",
        renderHTML: ({ checked }) => ({ "data-checked": checked }),
      },
    };
  },

  parseHTML() {
    return [...(this.parent?.() ?? []), { tag: "li", context: `${Checklist.name}/`, priority: 51 }];
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^\[([ xX]?)\]\s$/,
        handler: ({ state, range, match }) => {
          state.tr.delete(range.from, range.to);
          return startChecklist(state.tr, /x/i.test(match[1] ?? "")) ? undefined : null;
        },
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      "Mod-Enter": () => toggleCheckbox(this.editor),
    };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        appendTransaction(transactions, oldState, newState) {
          const isUserChange = transactions.some(
            (tr) => tr.docChanged && !tr.getMeta("itemSync") && !tr.getMeta("preventUpdate"),
          );
          if (!isUserChange) return null;
          if (!editor.storage.host.current.onToggleLinkedItem) return null;

          const before = new Map<number, { mentionId: string; checked: boolean }>();
          oldState.doc.descendants((node, pos) => {
            if (node.type.name === "taskItem") {
              const mentionId = linkedItemIdOfChecklistNode(node);
              if (mentionId) {
                const mapped = mapTaskItemPos(transactions, pos);
                if (mapped !== null) {
                  before.set(mapped, { mentionId, checked: Boolean(node.attrs.checked) });
                }
              }
            }
            return !node.isTextblock;
          });

          const toggled: Array<{ mentionId: string; checked: boolean }> = [];
          newState.doc.descendants((node, pos) => {
            if (node.type.name === "taskItem") {
              const mentionId = linkedItemIdOfChecklistNode(node);
              if (mentionId) {
                const prev = before.get(pos);
                const nextChecked = Boolean(node.attrs.checked);
                if (prev && prev.mentionId === mentionId && prev.checked !== nextChecked) {
                  toggled.push({ mentionId, checked: nextChecked });
                }
              }
            }
            return !node.isTextblock;
          });

          if (toggled.length > 0) {
            queueMicrotask(() => {
              for (const { mentionId, checked } of toggled) {
                editor.storage.host.current.onToggleLinkedItem?.(mentionId, checked);
              }
            });
          }
          return null;
        },
      }),
    ];
  },
}).configure({ nested: true, a11y: { checkboxLabel } });

/**
 * Maps a `taskItem`'s start position forward through a sequence of transactions, returning `null`
 * if the taskItem itself was deleted (as opposed to updated in place via `setNodeMarkup`).
 */
function mapTaskItemPos(transactions: readonly Transaction[], pos: number): number | null {
  let mapped = pos;
  let inner = pos + 1;
  for (const tr of transactions) {
    if (!tr.docChanged) continue;
    const innerResult = tr.mapping.mapResult(inner, 1);
    if (innerResult.deleted) return null;
    mapped = tr.mapping.map(mapped, 1);
    inner = innerResult.pos;
  }
  return mapped;
}

/** Turns the line with the cursor into a checklist line, also when it is one of several bullets. */
function startChecklist(tr: Transaction, checked: boolean): boolean {
  const { $from } = tr.selection;
  const { taskList, taskItem, bulletList } = tr.doc.type.schema.nodes;
  if (!taskList || !taskItem) return false;
  const depth = $from.depth - 2;
  const list = depth > 0 ? $from.node(depth) : null;
  let start = $from.before();
  let end = $from.after();
  let content = Fragment.from($from.parent);
  const before: Node[] = [];
  const after: Node[] = [];

  if (list && list.type === bulletList && $from.index(depth + 1) === 0) {
    const index = $from.index(depth);
    const items = list.children;
    start = $from.before(depth);
    end = $from.after(depth);
    content = list.child(index).content;
    if (index > 0) before.push(list.copy(Fragment.from(items.slice(0, index))));
    if (index < items.length - 1) after.push(list.copy(Fragment.from(items.slice(index + 1))));
  } else if ($from.parent.type.name !== "paragraph") {
    return false;
  }

  const attrs = { marker: list?.attrs.marker, tight: list?.attrs.tight };
  const line = taskList.create(list?.type === bulletList ? attrs : null, [
    taskItem.create({ checked }, content),
  ]);
  const $start = tr.doc.resolve(start);
  const nodes = Fragment.from([...before, line, ...after]);
  if (!$start.parent.canReplace($start.index(), tr.doc.resolve(end).index(), nodes)) return false;

  const lineStart = start + (before[0]?.nodeSize ?? 0);
  tr.replaceWith(start, end, nodes);
  tr.setSelection(TextSelection.create(tr.doc, lineStart + 3 + $from.parentOffset));
  // Checklists that touch are one list
  for (const place of [lineStart + line.nodeSize, lineStart]) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(place);
    if (nodeBefore?.type === taskList && nodeAfter?.type === taskList && canJoin(tr.doc, place)) {
      tr.join(place);
    }
  }
  return true;
}

function toggleCheckbox(editor: Editor): boolean {
  if (!editor.isActive("taskItem")) return false;
  const { checked } = editor.getAttributes("taskItem");
  return editor.commands.updateAttributes("taskItem", { checked: !checked });
}

/** What a line says, with the links to pages in it but without the items it mentions. */
export function wordsOf(line: Node): string {
  const words = line.textBetween(0, line.content.size, " ", (node) =>
    node.type.name === "itemMention" ? "" : (node.type.spec.toText?.({ node }) ?? " "),
  );
  return words.replace(/\s+/g, " ").trim();
}

export interface CurrentLine {
  text: string;
  /** Where its text ends, before the lines below that belong to it */
  end: number;
  /** Whether an item was made from it already */
  hasItem: boolean;
}

/** The checklist line that the cursor is in. */
export function currentChecklistLine(state: EditorState): CurrentLine | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name !== "taskItem") continue;
    const line = $from.node(depth).firstChild;
    if (!line) return null;
    return {
      text: wordsOf(line),
      end: $from.start(depth) + 1 + line.content.size,
      hasItem: line.children.some((node) => node.type.name === "itemMention"),
    };
  }
  return null;
}

/** How many lines of all checklists are ticked (using live item completion state when linked). */
export function countTicked(
  doc: Node,
  linkedItems?: ReadonlyMap<string, { completedAt: string | null } | null | undefined>,
): { ticked: number; total: number } {
  let ticked = 0;
  let total = 0;
  doc.descendants((node) => {
    if (node.type.name === "taskItem") {
      total += 1;
      const linkedId = linkedItems ? linkedItemIdOfChecklistNode(node) : null;
      const linked = linkedId ? linkedItems?.get(linkedId) : undefined;
      const isDone = linked ? Boolean(linked.completedAt) : Boolean(node.attrs.checked);
      if (isDone) ticked += 1;
    }
    return !node.isTextblock;
  });
  return { ticked, total };
}

import type { Editor } from "@tiptap/core";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import type { Node, ResolvedPos } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { CellSelection, isInTable, selectedRect } from "@tiptap/pm/tables";

export type ColumnAlign = "left" | "center" | "right" | null;

/** Whether this position in the document sits inside a table cell or header cell. */
export function isInTableCell($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const role = $pos.node(depth).type.spec.tableRole;
    if (role === "cell" || role === "header_cell") return true;
  }
  return false;
}

export const PageTable = Table.extend({
  // Without widths of its own, a table looks like it does outside the editor
  renderHTML() {
    return ["div", { class: "tableWrapper" }, ["table", ["tbody", 0]]];
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      // A cell holds one paragraph, so a new line is a line break
      Enter: ({ editor }) => {
        if (!isInTable(editor.state)) return false;
        return editor.state.selection instanceof CellSelection || editor.commands.setHardBreak();
      },
    };
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), keepTablesPlain()];
  },
}).configure({ View: null });

const HeaderCell = TableHeader.extend({ content: "paragraph" });
const Cell = TableCell.extend({ content: "paragraph" });

export const TABLES = [PageTable, TableRow, HeaderCell, Cell];

/** In Markdown, the first row of a table is its header, and each column has one alignment. */
function keepTablesPlain(): Plugin {
  const checked = new WeakSet<Node>();
  return new Plugin({
    appendTransaction(transactions, _before, state) {
      if (!transactions.some((transaction) => transaction.docChanged)) return null;
      const { tr } = state;
      const { tableHeader, tableCell } = state.schema.nodes;
      state.doc.descendants((table, place) => {
        if (table.type.name !== "table") return !table.isTextblock;
        if (checked.has(table)) return false;
        checked.add(table);
        const [first, second] = table.children;
        // A row that was just added above the header does not have its alignment yet
        const isNew = !first?.textContent && first?.children.every((cell) => !cell.attrs.align);
        const headerSource = (isNew && second) || first;
        const aligns =
          headerSource?.children.map((cell, column) => {
            if (cell.attrs.align) return cell.attrs.align;
            // Spreadsheets often align numbers in data rows while leaving the header unaligned
            for (let rowIndex = 1; rowIndex < table.childCount; rowIndex += 1) {
              const bodyAlign = table.child(rowIndex).maybeChild(column)?.attrs.align;
              if (bodyAlign) return bodyAlign;
            }
            return null;
          }) ?? [];
        table.forEach((row, rowOffset, rowIndex) => {
          const type = rowIndex === 0 ? tableHeader : tableCell;
          row.forEach((cell, cellOffset, column) => {
            const align = aligns[column] ?? null;
            if (cell.type === type && cell.attrs.align === align) return;
            const cellPlace = place + rowOffset + cellOffset + 2;
            tr.setNodeMarkup(cellPlace, type, { ...cell.attrs, align });
          });
        });
        return false;
      });
      return tr.docChanged ? tr : null;
    },
  });
}

export function columnAlign(editor: Editor): ColumnAlign {
  if (!isInTable(editor.state)) return null;
  const { table, left } = selectedRect(editor.state);
  return table.firstChild?.maybeChild(left)?.attrs.align ?? null;
}

/** Aligns the columns that the selection is in. */
export function alignColumns(editor: Editor, align: ColumnAlign): boolean {
  return editor
    .chain()
    .focus()
    .command(({ state, tr }) => {
      const { map, tableStart, left, right } = selectedRect(state);
      for (const cell of map.cellsInRect({ left, right, top: 0, bottom: map.height })) {
        tr.setNodeAttribute(tableStart + cell, "align", align);
      }
      return true;
    })
    .run();
}

/** Deletes the row or column with the cursor, and the table with its last one. */
export function deleteFromTable(editor: Editor, what: "row" | "column"): boolean {
  const chain = editor.chain().focus();
  const isDone = what === "row" ? chain.deleteRow().run() : chain.deleteColumn().run();
  return isDone || editor.chain().focus().deleteTable().run();
}

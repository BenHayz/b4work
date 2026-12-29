/**
 * Tracks mounted `PageEditor` instances so the Mac desktop app's Edit → Undo (⌘Z) and Redo (⇧⌘Z)
 * ask the focused rich-text or Markdown editor first before delegating to native text inputs or
 * global workspace Undo/Redo.
 */
export type EditorHistoryOutcome = "handled" | "native" | "unmatched";

export interface RegisteredEditorHistory {
  getContainer: () => HTMLElement | null;
  run: (direction: "undo" | "redo") => EditorHistoryOutcome;
}

const editors = new Set<RegisteredEditorHistory>();

export function registerEditorHistory(entry: RegisteredEditorHistory): () => void {
  editors.add(entry);
  return () => {
    editors.delete(entry);
  };
}

/**
 * Asks the focused editor (if any) to handle Undo or Redo:
 * - `"handled"` when the editor ran its own TipTap or Markdown Find & Replace history (or owns
 *   focus in read-only / Find & Replace button controls so global workspace Undo must not run)
 * - `"native"` when focus is in a plain `<input>` or `<textarea>` with no pending Markdown replace
 *   entry so native browser text undo/redo should run
 * - `"unmatched"` when focus is not inside any registered editor
 */
export function tryRunActiveEditorHistory(direction: "undo" | "redo"): EditorHistoryOutcome {
  const active = document.activeElement;
  if (!(active instanceof Node)) return "unmatched";
  for (const entry of editors) {
    if (entry.getContainer()?.contains(active)) {
      return entry.run(direction);
    }
  }
  return "unmatched";
}

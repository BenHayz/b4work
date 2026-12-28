/**
 * Tracks mounted `PageEditor` instances so the Mac desktop app's Edit → Find… (⌘F), Find Next (⌘G),
 * and Find Previous (⇧⌘G) ask the focused text editor first before falling back to the app FindBar.
 */
export interface RegisteredEditorFind {
  getContainer: () => HTMLElement | null;
  open: () => void;
  step: (forward: boolean) => boolean;
  isOpen: () => boolean;
}

const editors = new Set<RegisteredEditorFind>();

export function registerEditorFind(entry: RegisteredEditorFind): () => void {
  editors.add(entry);
  return () => {
    editors.delete(entry);
  };
}

function findFocusedEditor(): RegisteredEditorFind | null {
  const active = document.activeElement;
  if (!(active instanceof Node)) return null;
  for (const entry of editors) {
    if (entry.getContainer()?.contains(active)) return entry;
  }
  return null;
}

/** Opens the Find & replace bar of the currently focused editor, if any. */
export function tryOpenActiveEditorFind(): boolean {
  const focused = findFocusedEditor();
  if (!focused) return false;
  focused.open();
  return true;
}

/**
 * Steps the Find & replace bar of the focused editor (or any open editor find bar when the app-wide
 * desktop FindBar is not open).
 */
export function tryStepEditorFind(forward: boolean): boolean {
  const focused = findFocusedEditor();
  if (focused?.isOpen()) {
    return focused.step(forward);
  }
  const appFindBarOpen = document.querySelector('[data-find-bar="app"]') !== null;
  if (!appFindBarOpen) {
    for (const entry of editors) {
      if (entry.isOpen()) return entry.step(forward);
    }
  }
  return false;
}

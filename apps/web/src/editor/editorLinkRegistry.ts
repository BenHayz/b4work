/**
 * Tracks mounted formatted `PageEditor` instances so the Mac desktop app's View → Search… (⌘K)
 * lets the focused rich-text editor open its Link dialog first when text is selected or the cursor
 * is inside a link, matching `WebLink`'s `⌘K` shortcut in the browser.
 */
export interface RegisteredEditorLink {
  getContainer: () => HTMLElement | null;
  tryOpenLink: () => boolean;
}

const editors = new Set<RegisteredEditorLink>();

export function registerEditorLink(entry: RegisteredEditorLink): () => void {
  editors.add(entry);
  return () => {
    editors.delete(entry);
  };
}

/**
 * Opens the Link dialog for the currently focused rich-text editor when it has selected text
 * or its cursor inside a link; returns `false` so callers fall back to workspace Search.
 */
export function tryOpenActiveEditorLink(): boolean {
  const active = document.activeElement;
  if (!(active instanceof Node)) return false;
  for (const entry of editors) {
    if (entry.getContainer()?.contains(active)) {
      return entry.tryOpenLink();
    }
  }
  return false;
}

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "./api.ts";
import { registerUnloadBlocker } from "./beforeUnload.ts";
import { type DraftState, type SavedText, TextDraft, type TextStore } from "./textDraft.ts";
import { pushToast } from "./toast.tsx";

interface OpenDraft {
  draft: TextDraft;
  /** How often it is on screen right now */
  views: number;
  /** Shows it again */
  reopen: () => void;
  /** The last problem that a message was about, so that each comes up once */
  told: unknown;
  stop: () => void;
}

/** The texts that are on screen, and those that someone has left before all of it was saved. */
const openDrafts = new Map<string, OpenDraft>();
/** Deleted-item or deleted-page notices currently visible, so 404 toasts don't duplicate them. */
const deletedNoticeViews = new Map<string, number>();
const registryListeners = new Set<() => void>();
let registryVersion = 0;

function notifyRegistry(): void {
  registryVersion += 1;
  for (const listener of registryListeners) listener();
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

/** Clears open drafts and deleted-notice tracking between tests. */
export function resetOpenDraftsForTests(): void {
  for (const open of openDrafts.values()) open.stop();
  openDrafts.clear();
  deletedNoticeViews.clear();
  notifyRegistry();
}

/** Why something isn't saved, in a sentence. */
export function explainFailedSave(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return "It was deleted. Restore it from the trash to save your text.";
    }
    return error.message;
  }
  return "B4Work does not answer right now, and it tries again by itself.";
}

/** Nobody sees the text any more, so a message has to say when something is wrong with it. */
function reportLeft(id: string, open: OpenDraft): void {
  if (open.views > 0) return;
  const { draft } = open;
  const { title, status, error, clashes } = draft.getState();
  const problem = error ?? (clashes.length > 0 ? clashes : null);
  if (!problem) {
    if (status === "saved" && draft.isSaved) {
      openDrafts.delete(id);
      open.stop();
      notifyRegistry();
    }
    return;
  }
  const isDeleted = error instanceof ApiError && error.status === 404;
  if (isDeleted && (deletedNoticeViews.get(id) ?? 0) > 0) return;
  if (problem === open.told) return;
  open.told = problem;
  if (problem === clashes) {
    pushToast({
      tone: "error",
      topic: id,
      message: `Not everything on “${title}” is saved, because someone else has changed the same lines.`,
      actionLabel: "Choose...",
      onAction: () => {
        open.reopen();
        draft.askToChoose(true);
      },
    });
  } else if (isDeleted) {
    pushToast({
      tone: "error",
      topic: id,
      message: `“${title}” was deleted while you were writing. Restore it from the trash to save your text.`,
      actionLabel: "Open",
      onAction: () => open.reopen(),
    });
  } else {
    pushToast({
      tone: "error",
      topic: id,
      message: `Could not save “${title}”. ${explainFailedSave(error)}`,
      actionLabel: "Try again",
      onAction: () => void draft.save().catch(() => {}),
    });
  }
}

function show(id: string, draft: TextDraft, reopen: () => void): () => void {
  let open = openDrafts.get(id);
  if (open?.draft !== draft) {
    const opened: OpenDraft = { draft, views: 0, reopen, told: null, stop: () => {} };
    opened.stop = draft.subscribe(() => {
      notifyRegistry();
      reportLeft(id, opened);
    });
    openDrafts.set(id, opened);
    notifyRegistry();
    open = opened;
  }
  const shown = Object.assign(open, { views: open.views + 1, reopen, told: null });
  return () => {
    shown.views -= 1;
    void draft
      .save({ autosave: true })
      .catch(() => {})
      .then(() => reportLeft(id, shown));
  };
}

/**
 * Registers a deleted-item or deleted-page screen for `id`, suppressing redundant 404 save toasts
 * while visible and reporting whether unsaved text is waiting to be saved once restored.
 */
export function useDeletedDraftView(id: string): { hasUnsaved: boolean; title: string | null } {
  useSyncExternalStore(subscribeRegistry, () => registryVersion);
  useLayoutEffect(() => {
    deletedNoticeViews.set(id, (deletedNoticeViews.get(id) ?? 0) + 1);
    return () => {
      const next = (deletedNoticeViews.get(id) ?? 1) - 1;
      if (next <= 0) {
        deletedNoticeViews.delete(id);
        setTimeout(() => {
          if ((deletedNoticeViews.get(id) ?? 0) > 0) return;
          const open = openDrafts.get(id);
          if (open && open.views === 0 && !open.draft.isSaved) {
            reportLeft(id, open);
          }
        }, 0);
      } else {
        deletedNoticeViews.set(id, next);
      }
    };
  }, [id]);

  const open = openDrafts.get(id);
  const hasUnsaved = Boolean(open && !open.draft.isSaved);
  const title = hasUnsaved ? open?.draft.getState().title.trim() || null : null;
  return { hasUnsaved, title };
}

function saveAll(): void {
  for (const { draft } of openDrafts.values()) void draft.save({ autosave: true }).catch(() => {});
}

// Block closing when any draft cannot finish safely via keepalive, and always defer automatic
// background reloads (such as after an app update) while any draft still has unsaved edits.
registerUnloadBlocker(() => [...openDrafts.values()].some(({ draft }) => !draft.canClose));
registerUnloadBlocker(() => [...openDrafts.values()].some(({ draft }) => !draft.isSaved), {
  autoReloadOnly: true,
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    saveAll();
  });
}
// A phone closes a page without asking, some time after another one took its place
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveAll();
  });
}

/**
 * What someone is writing, on a page or about an item. It goes on saving after they have left, and
 * they get the same draft again if they come back before it is saved.
 */
export function useTextDraft(
  id: string,
  /** What the server has now. The same object until that changes. */
  saved: SavedText,
  options: {
    store: () => TextStore;
    /** Shows it again, for a message that comes after someone has left it */
    reopen: () => void;
  },
): { draft: TextDraft; state: DraftState } {
  const [draft] = useState(
    () => openDrafts.get(id)?.draft ?? new TextDraft(saved, options.store()),
  );
  const state = useSyncExternalStore(draft.subscribe, draft.getState);
  const reopen = useRef(options.reopen);
  useEffect(() => {
    reopen.current = options.reopen;
  });
  useEffect(() => show(id, draft, () => reopen.current()), [id, draft]);
  useEffect(() => draft.receive(saved), [draft, saved]);
  return { draft, state };
}

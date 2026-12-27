import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "./api.ts";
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

/** Why something isn't saved, in a sentence. */
export function explainFailedSave(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : "B4Work does not answer right now, and it tries again by itself.";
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
    }
    return;
  }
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
    opened.stop = draft.subscribe(() => reportLeft(id, opened));
    openDrafts.set(id, opened);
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

function saveAll(): void {
  for (const { draft } of openDrafts.values()) void draft.save({ autosave: true }).catch(() => {});
}

window.addEventListener("beforeunload", (event) => {
  const canClose = [...openDrafts.values()].every(({ draft }) => draft.canClose);
  saveAll();
  if (!canClose) event.preventDefault(); // The browser asks whether to stay
});
// A phone closes a page without asking, some time after another one took its place
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveAll();
});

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

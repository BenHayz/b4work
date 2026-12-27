import type { Item } from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useItemActions } from "../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries, useUpdateItem } from "../lib/useItemMutations.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { CompleteButton } from "./CompleteButton.tsx";
import { FIELD } from "./fieldStyles.ts";
import { LengthNotice } from "./LengthNotice.tsx";

const MAX_TITLE_LENGTH = 240;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/** The subtasks of an item, to tick off, open, add or delete. Loads them once it shows. */
export function SubtaskChecklist(props: {
  parentItem: Item;
  /** It shows below the item's row in a list. */
  belowRow?: boolean;
  /** Someone has just asked for it, to add the first one. */
  autoFocus?: boolean;
  onOpenItem: (id: string) => void;
}) {
  const { parentItem } = props;
  const queryClient = useQueryClient();
  const actions = useItemActions();
  const update = useUpdateItem();
  const [newTitle, setNewTitle] = useState("");
  const titleLength = newTitle.trim().length;
  const isTooLong = titleLength > MAX_TITLE_LENGTH;
  const sectionRef = useRef<HTMLElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const pendingDeleteRef = useRef<{ id: string; index: number } | null>(null);

  // The item panel and live updates use the same key
  const { data, isLoading, isError } = useQuery({
    queryKey: queryKeys.item(parentItem.id),
    queryFn: () => api.getItem(parentItem.id),
  });
  const subtasks = data?.subtasks;

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const pending = pendingDeleteRef.current;
      if (!pending) return;
      const target = event.target as HTMLElement | null;
      const rowId = target?.closest<HTMLElement>("[data-subtask-id]")?.dataset.subtaskId;
      if (rowId !== pending.id) pendingDeleteRef.current = null;
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingDeleteRef.current;
    if (!pending || !subtasks) return;
    if (subtasks.some((subtask) => subtask.id === pending.id)) return;
    pendingDeleteRef.current = null;
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      !active.isConnected;
    if (!focusLost) return;

    if (subtasks.length > 0) {
      const next = subtasks[Math.min(Math.max(0, pending.index), subtasks.length - 1)];
      if (next && sectionRef.current) {
        const target =
          sectionRef.current.querySelector<HTMLElement>(
            `[data-subtask-id="${escapeAttrValue(next.id)}"] [data-subtask-title]`,
          ) ??
          sectionRef.current.querySelector<HTMLElement>(
            `[data-subtask-id="${escapeAttrValue(next.id)}"] button:not(:disabled)`,
          );
        if (target) {
          target.focus();
          return;
        }
      }
    }
    addInputRef.current?.focus();
  }, [subtasks]);

  const add = useMutation({
    scope: { id: `subtasks:${parentItem.id}` }, // One after the other, so that they keep their order
    mutationFn: (title: string) =>
      api.createItem({
        title,
        type: "task",
        spaceId: parentItem.spaceId,
        parentId: parentItem.id,
      }),
    onError: (_error, title) => setNewTitle((typed) => typed || title),
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
  });

  return (
    <section
      ref={sectionRef}
      aria-label={`Subtasks for ${parentItem.title}`}
      className={`text-xs ${
        props.belowRow
          ? "border-t border-border-subtle/60 bg-surface-base/45 px-4 py-2.5 pl-10"
          : ""
      }`}
    >
      {isLoading ? (
        <p className="py-1 text-ink-secondary">Loading subtasks...</p>
      ) : isError ? (
        <p className="py-1 text-danger">Could not load subtasks.</p>
      ) : (
        <>
          {subtasks?.map((subtask, index) => {
            const isDone = Boolean(subtask.completedAt);
            return (
              <div
                key={subtask.id}
                data-subtask-id={subtask.id}
                className="group flex items-start gap-2 py-1"
              >
                <span className="flex h-4 items-center">
                  <CompleteButton
                    small
                    title={subtask.title}
                    done={isDone}
                    onToggle={() =>
                      update.mutate({
                        id: subtask.id,
                        patch: { completedAt: isDone ? null : new Date().toISOString() },
                      })
                    }
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <button
                    type="button"
                    data-subtask-title=""
                    data-item-trigger={subtask.id}
                    onClick={() => props.onOpenItem(subtask.id)}
                    className={`b4-bidi max-w-full rounded text-left break-words focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent ${
                      isDone ? "text-ink-muted line-through" : "text-ink-primary"
                    }`}
                  >
                    {subtask.title}
                  </button>
                </span>
                <button
                  type="button"
                  aria-label={`Delete "${subtask.title}"`}
                  title="Delete"
                  onClick={() => {
                    pendingDeleteRef.current = { id: subtask.id, index };
                    actions.remove(subtask);
                  }}
                  className="-my-1 shrink-0 rounded p-1.25 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const title = newTitle.trim();
              if (!title || title.length > MAX_TITLE_LENGTH) return;
              setNewTitle("");
              add.mutate(title);
            }}
            className="space-y-1 pt-1.5"
          >
            <div className="flex items-center gap-1.5">
              <input
                ref={addInputRef}
                dir="auto"
                // biome-ignore lint/a11y/noAutofocus: only when someone asks for it
                autoFocus={props.autoFocus}
                aria-label={`Add subtask to ${parentItem.title}`}
                aria-invalid={isTooLong || undefined}
                value={newTitle}
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="Add a subtask…"
                className={`${FIELD} min-w-0 flex-1`}
              />
              <button
                type="submit"
                disabled={!newTitle.trim() || isTooLong}
                className={SECONDARY_BUTTON}
              >
                Add
              </button>
            </div>
            <LengthNotice length={titleLength} max={MAX_TITLE_LENGTH} label="A title" />
          </form>
        </>
      )}
    </section>
  );
}

import type { Item } from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useItemActions } from "../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries, useUpdateItem } from "../lib/useItemMutations.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { CompleteButton } from "./CompleteButton.tsx";
import { FIELD } from "./fieldStyles.ts";
import { LengthNotice } from "./LengthNotice.tsx";

const MAX_TITLE_LENGTH = 240;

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

  // The item panel and live updates use the same key
  const { data, isLoading, isError } = useQuery({
    queryKey: queryKeys.item(parentItem.id),
    queryFn: () => api.getItem(parentItem.id),
  });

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
          {data?.subtasks.map((subtask) => {
            const isDone = Boolean(subtask.completedAt);
            return (
              <div key={subtask.id} className="group flex items-start gap-2 py-1">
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
                    onClick={() => props.onOpenItem(subtask.id)}
                    className={`max-w-full rounded text-left break-words outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent ${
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
                  onClick={() => actions.remove(subtask)}
                  className="-my-1 shrink-0 rounded p-1.25 text-ink-muted opacity-0 outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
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

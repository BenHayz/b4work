import type { Habit, HabitWithProgress, SpaceWithMeta } from "@b4work/contracts";
import { LABEL_COLOR_PALETTE } from "@b4work/contracts/labels";
import { countOf } from "@b4work/contracts/words";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PauseCircle, PlayCircle, Plus } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { useToast } from "../../lib/toast.tsx";
import { useGroupDrag } from "../../lib/useGroupDrag.ts";
import { useOfferUndo, useUndoableChange } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import type { ModuleRouteProps } from "../types.ts";
import { BreakDialog } from "./BreakDialog.tsx";
import { HabitDialog, type HabitDraft } from "./HabitDialog.tsx";
import { HabitRow } from "./HabitRow.tsx";

/** To begin with, for someone who has none yet. */
const IDEAS = [
  { title: "Walk 20 minutes", targetPerWeek: 5 },
  { title: "Read 10 pages", targetPerWeek: 7 },
  { title: "Stretch", targetPerWeek: 3 },
  { title: "Plan the next day", targetPerWeek: 5 },
  { title: "Call a friend", targetPerWeek: 1 },
];

const HABIT_LIST_GROUP = "habits";

export default function HabitsView({
  bootstrap,
  moduleState,
  selectedHabitId,
  selectedHabitDate,
}: ModuleRouteProps) {
  return (
    <div className="mx-auto max-w-4xl">
      <HabitsScreen
        heading="Habits"
        spaces={bootstrap.spaces}
        isOnWithoutSpace={moduleState.globalMode === "enabled"}
        initialHabitId={selectedHabitId}
        initialHabitDate={selectedHabitDate}
      />
    </div>
  );
}

/** The habits of all Spaces, or of one. */
export function HabitsScreen(props: {
  heading?: string;
  spaceId?: string;
  spaces: readonly SpaceWithMeta[];
  /** Whether habits can belong to no Space. */
  isOnWithoutSpace: boolean;
  /** Opens this habit expanded (and at this date if given) when linked from search. */
  initialHabitId?: string;
  initialHabitDate?: string;
}) {
  const { spaceId, initialHabitId, initialHabitDate } = props;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();
  const change = useUndoableChange();
  const [dialog, setDialog] = useState<{ id?: string; start: HabitDraft } | null>(null);
  const [breakModal, setBreakModal] = useState<{
    habit?: Habit;
    initialUntil?: string | null;
  } | null>(null);
  const pageKey = queryKeys.habitsPage(todayKey, spaceId);
  const { data, isError, refetch } = useQuery({
    queryKey: pageKey,
    queryFn: () => api.listHabits({ dateKey: todayKey, spaceId, includeArchived: true }),
  });
  const habits = useMemo(() => data?.habits.filter(({ habit }) => !habit.archivedAt) ?? [], [data]);
  const archived = useMemo(
    () => data?.habits.filter(({ habit }) => habit.archivedAt) ?? [],
    [data],
  );
  const spaces = activeSpaces(props.spaces).filter((entry) => isModuleOn(entry, "habits"));
  const allOnBreak = habits.length > 0 && habits.every((entry) => entry.onBreak);

  const pendingReordersRef = useRef(0);
  const baselineOrderByKeyRef = useRef(new Map<string, string[]>());

  const reorder = useMutation({
    scope: { id: `habits-order:${spaceId ?? "all"}` },
    mutationFn: ({
      nextIds,
      batchId,
      targetSpaceId,
    }: {
      nextIds: string[];
      batchId: string;
      movedTitle: string;
      targetSpaceId: string | undefined;
      queryKey: ReturnType<typeof queryKeys.habitsPage>;
      keyId: string;
    }) => api.reorderHabits({ spaceId: targetSpaceId, ids: nextIds }, { batchId }),
    meta: { showsOwnError: true },
    onMutate: async ({ nextIds, queryKey, keyId }) => {
      pendingReordersRef.current += 1;
      await queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<{ habits: HabitWithProgress[] }>(queryKey);
      if (before && !baselineOrderByKeyRef.current.has(keyId)) {
        baselineOrderByKeyRef.current.set(
          keyId,
          before.habits.filter(({ habit }) => !habit.archivedAt).map(({ habit }) => habit.id),
        );
      }
      if (before) {
        queryClient.setQueryData<{ habits: HabitWithProgress[] }>(queryKey, (current) =>
          current ? { habits: reorderHabitEntries(current.habits, nextIds) } : current,
        );
      }
      return { queryKey, keyId };
    },
    onError: (_err, _vars, context) => {
      if (context && pendingReordersRef.current <= 1) {
        const baselineIds = baselineOrderByKeyRef.current.get(context.keyId);
        if (baselineIds) {
          queryClient.setQueryData<{ habits: HabitWithProgress[] }>(context.queryKey, (current) =>
            current ? { habits: reorderHabitEntries(current.habits, baselineIds) } : current,
          );
        }
      }
      toast.push({ tone: "error", message: "The order couldn't be saved" });
    },
    onSuccess: (_res, { nextIds, batchId, movedTitle, keyId }) => {
      baselineOrderByKeyRef.current.set(keyId, nextIds);
      offerUndo(`Moved “${movedTitle}”`, batchId, { topic: "habits-order" });
    },
    onSettled: () => {
      pendingReordersRef.current = Math.max(0, pendingReordersRef.current - 1);
      if (pendingReordersRef.current === 0) {
        baselineOrderByKeyRef.current.clear();
        void queryClient.invalidateQueries({ queryKey: queryKeys.habitsPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
      }
    },
  });

  function moveHabit(fromIndex: number, toIndex: number): void {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || toIndex >= habits.length) return;
    const nextOrder = [...habits];
    const [moved] = nextOrder.splice(fromIndex, 1);
    if (!moved) return;
    nextOrder.splice(toIndex, 0, moved);
    reorder.mutate({
      nextIds: nextOrder.map(({ habit }) => habit.id),
      batchId: createClientBatchId(),
      movedTitle: moved.habit.title,
      targetSpaceId: spaceId,
      queryKey: pageKey,
      keyId: `${todayKey}\0${spaceId ?? ""}`,
    });
  }

  const dragGroups = useMemo(
    () =>
      new Map([
        [HABIT_LIST_GROUP, habits.map(({ habit }) => ({ id: habit.id, title: habit.title }))],
      ]),
    [habits],
  );
  const dragGroupNames = useMemo(() => new Map([[HABIT_LIST_GROUP, "Habits"]]), []);
  const { draggedId, dndProps } = useGroupDrag({
    groups: dragGroups,
    groupNames: dragGroupNames,
    onDrop: (habitId, _group, toIndex) => {
      const fromIndex = habits.findIndex(({ habit }) => habit.id === habitId);
      if (fromIndex !== -1) moveHabit(fromIndex, toIndex);
    },
  });
  const draggedHabit = habits.find(({ habit }) => habit.id === draggedId)?.habit;

  function endBreak(habit?: Habit): void {
    change.mutate({
      run: async (options) => {
        await api.setHabitsBreak(
          {
            action: "end",
            ...(habit ? { habitIds: [habit.id] } : spaceId ? { spaceId } : {}),
          },
          options,
        );
        return habit ? `Ended break for “${habit.title}”` : "Ended break for all habits";
      },
    });
  }

  function startNew(idea = { title: "", targetPerWeek: 7 }) {
    const used = new Set(habits.map(({ habit }) => habit.color));
    const color = LABEL_COLOR_PALETTE.find((value) => !used.has(value)) ?? LABEL_COLOR_PALETTE[0];
    const personal = spaces.find(
      ({ space }) => space.slug === "personal" || space.name.trim().toLowerCase() === "personal",
    );
    const home = personal?.space.id ?? spaces[0]?.space.id ?? null;
    setDialog({
      start: { ...idea, color, spaceId: spaceId ?? home, dailyTarget: null, unit: "" },
    });
  }

  const habitIds = useMemo(() => habits.map(({ habit }) => habit.id), [habits]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {props.heading && (
            <h1 className="mb-1 text-xl font-semibold text-ink-primary">{props.heading}</h1>
          )}
          <p className="text-sm text-ink-secondary">
            What you want to do regularly. Missing a day is fine: the week is what counts.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {habits.length > 0 &&
            (allOnBreak ? (
              <button type="button" onClick={() => endBreak()} className={SECONDARY_BUTTON}>
                <PlayCircle className="h-3.5 w-3.5" />
                End break
              </button>
            ) : (
              <button type="button" onClick={() => setBreakModal({})} className={SECONDARY_BUTTON}>
                <PauseCircle className="h-3.5 w-3.5" />
                Take a break
              </button>
            ))}
          <button type="button" onClick={() => startNew()} className={PRIMARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" />
            New habit
          </button>
        </div>
      </div>

      {!data ? (
        isError ? (
          <LoadError message="Could not load your habits." onRetry={() => void refetch()} />
        ) : (
          <p className="text-sm text-ink-secondary">Loading...</p>
        )
      ) : habits.length === 0 ? (
        <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
          <p>No habits yet. Start with one of your own, or with one of these:</p>
          <div className="flex flex-wrap gap-2">
            {IDEAS.map((idea) => (
              <button
                key={idea.title}
                type="button"
                onClick={() => startNew(idea)}
                className={SECONDARY_BUTTON}
              >
                {idea.title}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <DndContext {...dndProps}>
          <SortableContext items={habitIds} strategy={verticalListSortingStrategy}>
            <ul className={LIST_CARD}>
              {habits.map((entry, idx) => (
                <HabitRow
                  key={entry.habit.id}
                  entry={entry}
                  todayKey={todayKey}
                  index={idx}
                  total={habits.length}
                  onMove={(nextIdx) => moveHabit(idx, nextIdx)}
                  spaceName={
                    spaceId
                      ? undefined
                      : spaces.find(({ space }) => space.id === entry.habit.spaceId)?.space.name
                  }
                  onEdit={() => setDialog({ id: entry.habit.id, start: toDraft(entry) })}
                  onTakeBreak={() =>
                    setBreakModal({
                      habit: entry.habit,
                      initialUntil: entry.activeBreak?.to ?? null,
                    })
                  }
                  onEndBreak={() => endBreak(entry.habit)}
                  initialOpen={initialHabitId === entry.habit.id}
                  initialDateKey={initialHabitId === entry.habit.id ? initialHabitDate : undefined}
                />
              ))}
            </ul>
          </SortableContext>
          <DragOverlay>
            {draggedHabit && (
              <div className="b4-bidi truncate rounded-lg border border-accent bg-surface-card px-3 py-2 text-sm text-ink-primary shadow-2xl">
                {draggedHabit.title}
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}

      {archived.length > 0 && (
        <ArchivedHabits
          entries={archived}
          defaultOpen={archived.some(({ habit }) => habit.id === initialHabitId)}
        />
      )}

      {dialog && (
        <HabitDialog
          id={dialog.id}
          start={dialog.start}
          spaces={spaces.map(({ space }) => space)}
          onClose={() => setDialog(null)}
        />
      )}

      {breakModal && (
        <BreakDialog
          todayKey={todayKey}
          habit={breakModal.habit}
          spaceId={spaceId}
          habitCount={habits.length}
          initialUntil={breakModal.initialUntil}
          onClose={() => setBreakModal(null)}
        />
      )}
    </div>
  );
}

function reorderHabitEntries(
  entries: readonly HabitWithProgress[],
  orderedActiveIds: readonly string[],
): HabitWithProgress[] {
  const activeById = new Map<string, HabitWithProgress>();
  const archivedEntries: HabitWithProgress[] = [];
  for (const entry of entries) {
    if (entry.habit.archivedAt) archivedEntries.push(entry);
    else activeById.set(entry.habit.id, entry);
  }
  const reordered: HabitWithProgress[] = [];
  for (const id of orderedActiveIds) {
    const entry = activeById.get(id);
    if (entry) {
      reordered.push(entry);
      activeById.delete(id);
    }
  }
  for (const remaining of activeById.values()) reordered.push(remaining);
  return [...reordered, ...archivedEntries];
}

function toDraft({ habit }: HabitWithProgress): HabitDraft {
  const { title, targetPerWeek, spaceId, color, dailyTarget, unit } = habit;
  return { title, targetPerWeek, spaceId, color, dailyTarget, unit };
}

function ArchivedHabits(props: { entries: readonly HabitWithProgress[]; defaultOpen?: boolean }) {
  const change = useUndoableChange();
  return (
    <details open={props.defaultOpen} className="text-xs text-ink-secondary">
      <summary className="w-fit cursor-pointer hover:text-ink-primary">
        Archived ({props.entries.length})
      </summary>
      <ul className={`mt-2 ${LIST_CARD}`}>
        {props.entries.map(({ habit, totalCompletions }) => (
          <li key={habit.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
            <span className="min-w-0 flex-1 basis-40 truncate text-sm">{habit.title}</span>
            <span className="text-ink-muted">Done on {countOf(totalCompletions, "day")}</span>
            <div className="flex">
              <button
                type="button"
                aria-label={`Restore "${habit.title}"`}
                onClick={() =>
                  change.mutate({
                    run: async (options) => {
                      await api.updateHabit(habit.id, { archivedAt: null }, options);
                      return `Restored “${habit.title}”`;
                    },
                  })
                }
                className={QUIET_BUTTON}
              >
                Restore
              </button>
              <button
                type="button"
                aria-label={`Delete "${habit.title}"`}
                onClick={() =>
                  change.mutate({
                    run: async (options) => {
                      await api.deleteHabit(habit.id, options);
                      return `Deleted “${habit.title}”`;
                    },
                  })
                }
                className={QUIET_BUTTON}
              >
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

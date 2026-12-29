import type { HabitWithProgress, SpaceWithMeta } from "@b4work/contracts";
import { LABEL_COLOR_PALETTE } from "@b4work/contracts/labels";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import type { ModuleRouteProps } from "../types.ts";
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

export default function HabitsView({ bootstrap, moduleState }: ModuleRouteProps) {
  return (
    <div className="mx-auto max-w-4xl">
      <HabitsScreen
        heading="Habits"
        spaces={bootstrap.spaces}
        isOnWithoutSpace={moduleState.globalMode === "enabled"}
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
}) {
  const { spaceId } = props;
  const todayKey = useTodayDateKey();
  const [dialog, setDialog] = useState<{ id?: string; start: HabitDraft } | null>(null);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.habitsPage(todayKey, spaceId),
    queryFn: () => api.listHabits({ dateKey: todayKey, spaceId, includeArchived: true }),
  });
  const habits = data?.habits.filter(({ habit }) => !habit.archivedAt) ?? [];
  const archived = data?.habits.filter(({ habit }) => habit.archivedAt) ?? [];
  const spaces = activeSpaces(props.spaces).filter((entry) => isModuleOn(entry, "habits"));

  function startNew(idea = { title: "", targetPerWeek: 7 }) {
    const used = new Set(habits.map(({ habit }) => habit.color));
    const color = LABEL_COLOR_PALETTE.find((value) => !used.has(value)) ?? LABEL_COLOR_PALETTE[0];
    const home = props.isOnWithoutSpace ? null : (spaces[0]?.space.id ?? null);
    setDialog({ start: { ...idea, color, spaceId: spaceId ?? home } });
  }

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
        <button type="button" onClick={() => startNew()} className={PRIMARY_BUTTON}>
          <Plus className="h-3.5 w-3.5" />
          New habit
        </button>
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
        <ul className={LIST_CARD}>
          {habits.map((entry) => (
            <HabitRow
              key={entry.habit.id}
              entry={entry}
              todayKey={todayKey}
              spaceName={
                spaceId
                  ? undefined
                  : spaces.find(({ space }) => space.id === entry.habit.spaceId)?.space.name
              }
              onEdit={() => setDialog({ id: entry.habit.id, start: toDraft(entry) })}
            />
          ))}
        </ul>
      )}

      {archived.length > 0 && <ArchivedHabits entries={archived} />}

      {dialog && (
        <HabitDialog
          id={dialog.id}
          start={dialog.start}
          spaces={[...(props.isOnWithoutSpace ? [null] : []), ...spaces.map(({ space }) => space)]}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function toDraft({ habit }: HabitWithProgress): HabitDraft {
  const { title, targetPerWeek, spaceId, color } = habit;
  return { title, targetPerWeek, spaceId, color };
}

function ArchivedHabits(props: { entries: readonly HabitWithProgress[] }) {
  const change = useUndoableChange();
  return (
    <details className="text-xs text-ink-secondary">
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

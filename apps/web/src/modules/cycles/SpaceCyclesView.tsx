import type { Cycle, CycleStatus, CycleWithProgress } from "@b4work/contracts";
import { describeRecentCyclePace } from "@b4work/contracts/cycles";
import { shiftDateKey } from "@b4work/contracts/date";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import type { SpaceViewProps } from "../types.ts";
import { CycleDialog } from "./CycleDialog.tsx";
import { CycleRow } from "./CycleRow.tsx";
import { FinishCycleDialog } from "./FinishCycleDialog.tsx";
import { type CycleDraft, suggestCycle } from "./nextCycle.ts";

/** What needs someone comes first. The finished ones are at the end of the page. */
const PARTS: ReadonlyArray<{ status: CycleStatus; title: string }> = [
  { status: "overdue", title: "Time is up" },
  { status: "active", title: "Now" },
  { status: "upcoming", title: "Coming up" },
];

const toDraft = ({ name, startDate, endDate, description }: Cycle): CycleDraft => ({
  name,
  startDate,
  endDate,
  description,
});

/** The cycles of a Space, one of them open to work on what is in it. */
export default function SpaceCyclesView(props: SpaceViewProps) {
  const { id: spaceId } = props.space.space;
  const wantedId = props.initialCycleId;
  const todayKey = useTodayDateKey();
  const change = useUndoableChange();
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.spaceCycles(spaceId),
    queryFn: () => api.listCycles(spaceId),
  });
  const entries = data?.cycles ?? [];
  const having = (status: CycleStatus) => entries.filter(({ cycle }) => cycle.status === status);
  const finished = having("completed");
  const recentPace = describeRecentCyclePace(
    finished.map(({ cycle, totalItems, completedItems }) => ({
      status: cycle.status,
      totalItems,
      completedItems,
    })),
  );

  // The one that runs now, until someone opens another one or closes it
  const [picked, setPicked] = useState<string | null | undefined>(wantedId);
  useEffect(() => {
    if (wantedId) setPicked(wantedId);
  }, [wantedId]);
  const isThere = entries.some(({ cycle }) => cycle.id === picked);
  const openId = isThere || picked === null ? picked : having("active")[0]?.cycle.id;
  const [showsFinished, setShowsFinished] = useState(false);
  const isFinishedOpen = finished.some(({ cycle }) => cycle.id === openId);

  const [form, setForm] = useState<{ id?: string; reopens?: boolean; start: CycleDraft } | null>(
    null,
  );
  const [finishing, setFinishing] = useState<CycleWithProgress | null>(null);

  function finish(entry: CycleWithProgress) {
    if (entry.totalItems > entry.completedItems) {
      setFinishing(entry);
      return;
    }
    change.mutate({
      run: async (options) => {
        await api.finishCycle(spaceId, entry.cycle.id, {}, options);
        setPicked(undefined);
        return `Finished “${entry.cycle.name}”`;
      },
    });
  }

  const list = (shown: readonly CycleWithProgress[]) => (
    <ul className={LIST_CARD}>
      {shown.map((entry) => {
        const { cycle } = entry;
        const isOpen = cycle.id === openId;
        return (
          <CycleRow
            key={cycle.id}
            view={props}
            entry={entry}
            todayKey={todayKey}
            isOpen={isOpen}
            isWanted={cycle.id === wantedId}
            onToggle={() => setPicked(isOpen ? null : cycle.id)}
            onEdit={() => setForm({ id: cycle.id, start: toDraft(cycle) })}
            onReopen={() =>
              setForm({
                id: cycle.id,
                reopens: true,
                start: { ...toDraft(cycle), endDate: shiftDateKey(todayKey, 6) },
              })
            }
            onFinish={() => finish(entry)}
          />
        );
      })}
    </ul>
  );

  return (
    <div className="space-y-6 has-data-bulk-bar:pb-28">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <p className="text-sm text-ink-secondary">
            A cycle is a stretch of time to finish something in, such as the next two weeks.
          </p>
          {recentPace && <p className="text-xs text-ink-muted">{recentPace}</p>}
        </div>
        <button
          type="button"
          disabled={!data}
          onClick={() =>
            setForm({
              start: suggestCycle(
                entries.map(({ cycle }) => cycle),
                todayKey,
              ),
            })
          }
          className={PRIMARY_BUTTON}
        >
          <Plus className="h-3.5 w-3.5" />
          New cycle
        </button>
      </div>

      {!data ? (
        isError ? (
          <LoadError message="Could not load the cycles." onRetry={() => void refetch()} />
        ) : (
          <p className="text-sm text-ink-secondary">Loading...</p>
        )
      ) : (
        entries.length === 0 && (
          <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
            No cycles yet. Make one, and add what you want to get done in that time.
          </p>
        )
      )}

      {PARTS.map(({ status, title }) => {
        const shown = having(status);
        return (
          shown.length > 0 && (
            <Section key={status} title={title}>
              {list(shown)}
            </Section>
          )
        );
      })}

      {finished.length > 0 && (
        <details
          open={showsFinished || isFinishedOpen}
          onToggle={(e) => {
            const isShown = e.currentTarget.open;
            setShowsFinished(isShown);
            if (!isShown && isFinishedOpen) setPicked(null);
          }}
          className="text-xs text-ink-secondary"
        >
          <summary className="w-fit cursor-pointer hover:text-ink-primary">
            Finished ({finished.length})
          </summary>
          <div className="mt-2">{list(finished)}</div>
        </details>
      )}

      {form && (
        <CycleDialog
          spaceId={spaceId}
          {...form}
          paceHint={!form.id ? recentPace : null}
          onSaved={setPicked}
          onClose={() => setForm(null)}
        />
      )}
      {finishing && (
        <FinishCycleDialog
          cycle={finishing.cycle}
          openItems={finishing.totalItems - finishing.completedItems}
          paceHint={recentPace}
          onFinished={setPicked}
          onClose={() => setFinishing(null)}
        />
      )}
    </div>
  );
}

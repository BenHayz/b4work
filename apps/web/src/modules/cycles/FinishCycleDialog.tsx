import type { Cycle } from "@b4work/contracts";
import { describeRecentCyclePace } from "@b4work/contracts/cycles";
import { formatDateRange } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { invalidateUndoableQueries } from "../../lib/useItemMutations.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { BidiSentence } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { CycleFields, isComplete } from "./CycleFields.tsx";
import { type CycleDraft, suggestCycle } from "./nextCycle.ts";

/** What else can happen to the open items, besides moving to a cycle that exists. */
const NEW_CYCLE = "new";
const NO_CYCLE = "none";
const SAME_CYCLE = "same";

/** Ends a cycle that has open items, and asks what happens to them. */
export function FinishCycleDialog(props: {
  cycle: Pick<Cycle, "id" | "spaceId" | "name">;
  openItems: number;
  paceHint?: string | null;
  /** Gets the cycle that the items are in now, if there is one. */
  onFinished?: (nextId: string | undefined) => void;
  onClose: () => void;
}) {
  const { openItems, onClose } = props;
  const { id, spaceId, name } = props.cycle;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.spaceCycles(spaceId),
    queryFn: () => api.listCycles(spaceId),
  });
  const cycles = (data?.cycles ?? []).map(({ cycle }) => cycle);
  const recentPace =
    props.paceHint ??
    describeRecentCyclePace(
      (data?.cycles ?? []).map(({ cycle, totalItems, completedItems }) => ({
        status: cycle.status,
        totalItems,
        completedItems,
      })),
    );
  const others = cycles.filter(
    (cycle) => cycle.id !== id && (cycle.status === "active" || cycle.status === "upcoming"),
  );

  // The next one can start today, because this one is over then
  const suggested = suggestCycle(
    cycles.map((cycle) => (cycle.id === id ? { ...cycle, status: "completed" } : cycle)),
    todayKey,
  );
  const [typed, setTyped] = useState<CycleDraft | null>(null);
  const draft = typed ?? suggested;
  const [picked, setPicked] = useState<string | null>(null);
  const choice = picked ?? others[0]?.id ?? (suggested.name ? NEW_CYCLE : NO_CYCLE);

  const finish = useMutation({
    mutationFn: async () => {
      const options = { batchId: createClientBatchId() };
      const next =
        choice === NEW_CYCLE
          ? (await api.createCycle({ spaceId, ...draft, name: draft.name.trim() }, options)).cycle
          : others.find((cycle) => cycle.id === choice);
      const moveOpenItemsTo = choice === SAME_CYCLE ? undefined : (next?.id ?? null);
      try {
        const { movedItems } = await api.finishCycle(spaceId, id, { moveOpenItemsTo }, options);
        const items = countOf(movedItems, "item");
        const moved = next
          ? ` and moved ${items} to “${next.name}”`
          : choice === NO_CYCLE
            ? ` and took ${items} out of it`
            : "";
        offerUndo(`Finished “${name}”${moved}`, options.batchId);
      } catch (error) {
        if (choice === NEW_CYCLE) await api.undoBatch(options.batchId);
        throw error;
      }
      return next?.id;
    },
    onSuccess: (nextId) => {
      props.onFinished?.(nextId);
      onClose();
    },
    onSettled: () => invalidateUndoableQueries(queryClient),
    meta: { showsOwnError: true },
  });

  const them = openItems === 1 ? "it" : "them";
  const option = (value: string, label: string, note?: string, fields?: ReactNode) => (
    <Option
      key={value}
      group={formId}
      label={label}
      note={note}
      checked={choice === value}
      onPick={() => setPicked(value)}
    >
      {fields}
    </Option>
  );
  const isReady = Boolean(data) && (choice !== NEW_CYCLE || isComplete(draft));
  const isDirty =
    choice === NEW_CYCLE &&
    typed !== null &&
    (typed.name !== suggested.name ||
      typed.startDate !== suggested.startDate ||
      typed.endDate !== suggested.endDate ||
      typed.description !== suggested.description);

  return (
    <Dialog
      title={`Finish “${name}”`}
      busy={finish.isPending}
      dirty={isDirty}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={!isReady || finish.isPending}
          className={PRIMARY_BUTTON}
        >
          Finish cycle
        </button>
      }
    >
      {!data ? (
        isError ? (
          <LoadError message="Could not load the cycles." onRetry={() => void refetch()} />
        ) : (
          <p>Loading...</p>
        )
      ) : (
        <form
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            if (isReady) finish.mutate();
          }}
        >
          <fieldset className="space-y-2.5">
            <legend className="mb-3">
              {countOf(openItems, "item")} {openItems === 1 ? "is" : "are"} still open. What should
              happen to {them}?
            </legend>
            {others.map((cycle) =>
              option(
                cycle.id,
                `Move ${them} to “${cycle.name}”`,
                formatDateRange(cycle.startDate, cycle.endDate),
              ),
            )}
            {others.length === 0 &&
              option(
                NEW_CYCLE,
                `Move ${them} to a new cycle`,
                undefined,
                <>
                  {recentPace && <p className="text-xs text-ink-secondary">{recentPace}</p>}
                  <CycleFields draft={draft} onChange={setTyped} />
                </>,
              )}
            {option(NO_CYCLE, `Take ${them} out of the cycle`)}
            {option(SAME_CYCLE, `Leave ${them} in it`)}
          </fieldset>
        </form>
      )}
      {finish.isError && (
        <p role="alert" className="text-danger">
          {finish.error.message}
        </p>
      )}
    </Dialog>
  );
}

function Option(props: {
  group: string;
  label: string;
  note?: string;
  checked: boolean;
  onPick: () => void;
  /** What it needs to know, once it is picked. */
  children?: ReactNode;
}) {
  return (
    <div className="space-y-3">
      <label className="flex items-baseline gap-2 text-ink-primary">
        <input
          type="radio"
          name={props.group}
          checked={props.checked}
          onChange={props.onPick}
          className="translate-y-0.5 accent-accent"
        />
        <span className="min-w-0">
          <BidiSentence text={props.label} />
          {props.note && <span className="ml-2 text-xs text-ink-muted">{props.note}</span>}
        </span>
      </label>
      {props.checked && props.children && <div className="space-y-3 pl-5.5">{props.children}</div>}
    </div>
  );
}

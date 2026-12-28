import type { SpaceWithMeta, Status } from "@b4work/contracts";
import { isOpenGroup } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { readSavedViewsFromSettings } from "../modules/board/spaceFilters.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LoadError } from "../ui/LoadError.tsx";

const listFormat = new Intl.ListFormat("en");

/** What another status means for an item, if that is more than another name. */
function whatChanges(from: Status, to: Status): string | null {
  if (from.group === to.group || (isOpenGroup(from.group) && isOpenGroup(to.group))) return null;
  if (isOpenGroup(to.group)) return "They are open again then.";
  return `They count as ${to.group === "done" ? "done" : "canceled"} then.`;
}

/** Deletes a status, and asks which one its items get. */
export function DeleteStatusDialog(props: {
  entry: SpaceWithMeta;
  status: Status;
  onClose: () => void;
}) {
  const { entry, status, onClose } = props;
  const { space, statuses } = entry;
  const others = statuses.filter(({ id }) => id !== status.id);
  const firstOpen = others.find(({ group }) => isOpenGroup(group));
  const [chosenId, setChosenId] = useState(() => {
    const sameKind = others.find(({ group }) => group === status.group);
    const start = others.find(({ isDefault }) => isDefault) ?? firstOpen;
    // Nobody but this person knows whether finished items are open again or canceled
    return (sameKind ?? (isOpenGroup(status.group) ? start : undefined))?.id ?? "";
  });
  const chosen = others.find(({ id }) => id === chosenId);
  const change = useUndoableChange({ showsOwnError: true });
  const { data, error, refetch } = useQuery({
    queryKey: [...queryKeys.spaceItems(space.id), "count", status.id],
    queryFn: () =>
      api.listItems({
        spaceId: space.id,
        statusId: [status.id],
        includeArchived: true,
        limit: 1,
      }),
    enabled: firstOpen !== undefined,
  });

  if (!firstOpen) {
    return (
      <Dialog title={`“${status.name}” is the only open status`} closeLabel="OK" onClose={onClose}>
        <p>
          The items that aren't done need one. Add another open status first, then you can delete
          this one.
        </p>
      </Dialog>
    );
  }

  const count = data?.total;
  const next = chosen ?? firstOpen;
  const usingViews = readSavedViewsFromSettings(space.settings).filter((view) =>
    view.statusIds.includes(status.id),
  );
  const viewNames = usingViews.map((view) => `“${view.name}”`);
  const viewNotice =
    usingViews.length === 1
      ? `The saved view ${viewNames[0]} uses this status.`
      : usingViews.length > 1
        ? `${countOf(usingViews.length, "saved view")} use this status: ${listFormat.format(viewNames)}.`
        : null;
  const effects = [
    count && chosen ? whatChanges(status, chosen) : null,
    status.isDefault
      ? `New items start with “${(isOpenGroup(next.group) ? next : firstOpen).name}” then.`
      : null,
    viewNotice,
  ].filter((effect) => effect !== null);

  return (
    <FormDialog
      title={`Delete “${status.name}”?`}
      submitLabel="Delete"
      isComplete={count === 0 || (count !== undefined && chosen !== undefined)}
      change={change}
      onClose={onClose}
      onSubmit={() =>
        change.mutate({
          run: async (options) => {
            const res = await api.deleteStatus(space.id, status.id, next.id, options);
            onClose();
            const viewCount = res.affectedSavedViewCount ?? 0;
            return viewCount > 0
              ? `Deleted the status “${status.name}”. ${countOf(viewCount, "saved view")} ${viewCount === 1 ? "uses" : "use"} it.`
              : `Deleted the status “${status.name}”`;
          },
        })
      }
    >
      {error ? (
        <LoadError message="Could not count its items." onRetry={() => void refetch()} />
      ) : count === undefined ? (
        <p>Counting its items…</p>
      ) : count === 0 ? (
        <p>No item has this status.</p>
      ) : (
        <label className="block space-y-1 text-xs">
          Its {countOf(count, "item")} {count === 1 ? "needs" : "need"} another status
          <select
            value={chosenId}
            onChange={(event) => setChosenId(event.target.value)}
            className={FIELD}
          >
            {!chosen && (
              <option value="" disabled>
                Choose one
              </option>
            )}
            {others.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {count !== undefined && effects.length > 0 && (
        <p>
          <BidiSentence text={effects.join(" ")} />
        </p>
      )}
    </FormDialog>
  );
}

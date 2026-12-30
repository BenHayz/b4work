import type { Item } from "@b4work/contracts";
import {
  itemStatusChoices,
  selectedItemStatusId,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { memo, useMemo, useState } from "react";
import { formatDoneDate, formatDoneTooltip } from "../../lib/date.ts";
import { QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import type { MenuEntry } from "../../ui/Menu.tsx";
import { SubtaskChecklist } from "../../ui/SubtaskChecklist.tsx";
import { SubtasksToggle } from "../../ui/SubtasksToggle.tsx";
import type { SpaceViewProps } from "../types.ts";
import type { SpaceListShared } from "./useSpaceList.ts";

/** How many of the Space's own fields fit in a row. */
const SHOWN_FIELDS = 2;

/** An item in a list of its Space, with its subtasks. */
export const SpaceItemRow = memo(function SpaceItemRow(props: {
  view: SpaceViewProps;
  shared: SpaceListShared;
  item: Item;
  rowIndex?: number;
  isFocused: boolean;
  isSelected: boolean;
  isSelecting: boolean;
  /** Leave it out where the place in the list says it already. */
  showsStatus?: boolean;
  /** Leave it out inside a cycle's own list or when grouped by Cycle. */
  showsCycle?: boolean;
  /** What only this list can do with an item. */
  extra?: readonly MenuEntry[];
}) {
  const { view, shared, item, rowIndex, isFocused, isSelected, isSelecting } = props;
  const { space, statuses, fieldDefinitions } = view.space;
  const { actions } = shared;
  const [showsSubtasks, setShowsSubtasks] = useState(false);
  const isCanceled = shared.statusById.get(item.statusId ?? "")?.group === "canceled";
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(space);
  const statusChoices = itemStatusChoices(statuses, item, { fullSubtaskStatuses });
  const selectedStatusId = selectedItemStatusId(statuses, item, { fullSubtaskStatuses });
  const doneLabel = item.completedAt ? formatDoneDate(item.completedAt, shared.todayKey) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;
  const hasTrailing = Boolean(doneLabel) || Boolean(props.showsStatus);
  const cycleName =
    props.showsCycle !== false && item.cycleId ? shared.cycleNameById.get(item.cycleId) : undefined;
  const lockedSingleProjectId =
    view.filtering?.filters.projectIds.length === 1 ? view.filtering.filters.projectIds[0] : null;
  const projectBadge =
    shared.projectById.size > 1 && item.projectId && item.projectId !== lockedSingleProjectId
      ? shared.projectById.get(item.projectId)
      : undefined;
  const rowSelection = useMemo(
    () => ({
      isSelected: () => isSelected,
      isSelecting,
      toggleItem: shared.toggleItem,
    }),
    [isSelected, isSelecting, shared.toggleItem],
  );
  return (
    <div>
      <ItemRow
        item={item}
        rowIndex={rowIndex}
        canceled={isCanceled}
        focused={isFocused}
        selection={rowSelection}
        onToggleDone={() => actions.toggleDone(item)}
        onOpen={() => view.onOpenItem(item.id)}
        badges={
          <>
            <SubtasksToggle
              title={item.title}
              count={view.subtaskCounts[item.id]}
              open={showsSubtasks}
              onToggle={() => setShowsSubtasks((v) => !v)}
            />
            <ItemBadges
              item={item}
              closed={Boolean(item.completedAt) || isCanceled}
              todayKey={shared.todayKey}
              labelById={shared.labelById}
              project={
                projectBadge ? { name: projectBadge.name, color: projectBadge.color } : undefined
              }
              cycleName={cycleName}
              hideCycle={props.showsCycle === false}
              onOpenParent={view.onOpenItem}
              blockerCount={view.activeBlockerCounts?.[item.id]}
              blockingCount={view.activeBlockingCounts?.[item.id]}
              fields={view.customFieldsEnabled ? fieldDefinitions.slice(0, SHOWN_FIELDS) : []}
            />
          </>
        }
        menu={
          <ItemMenu
            item={item}
            actions={actions}
            canSchedule={shared.canSchedule}
            canFocus={shared.canFocus}
            statuses={statuses}
            fullSubtaskStatuses={fullSubtaskStatuses}
            extra={props.extra}
          />
        }
      >
        {hasTrailing && (
          <>
            {doneLabel && (
              <span title={doneTooltip} className="shrink-0 text-2xs text-ink-muted">
                {doneLabel}
              </span>
            )}
            {props.showsStatus && (
              <select
                aria-label={`Status for "${item.title}"`}
                value={selectedStatusId}
                onChange={(e) => {
                  const status = shared.statusById.get(e.target.value);
                  if (status) actions.setStatus(item, status);
                }}
                className={`${QUIET_FIELD} hidden w-28 shrink-0 text-ink-secondary sm:block`}
              >
                {statusChoices.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.name}
                  </option>
                ))}
              </select>
            )}
          </>
        )}
      </ItemRow>
      {showsSubtasks && (
        <SubtaskChecklist
          belowRow
          parentItem={item}
          statuses={statuses}
          onOpenItem={view.onOpenItem}
        />
      )}
    </div>
  );
});

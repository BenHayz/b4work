import type { BootstrapPayload, Item } from "@b4work/contracts";
import { CalendarCheck } from "lucide-react";
import type { ComponentProps } from "react";
import { formatSinceDate, getLocalDateKey } from "../../lib/date.ts";
import { isCanceledItem, isItemOpen } from "../../lib/items.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import type { ItemActions } from "../../lib/useItemActions.ts";
import type { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { ActionPicker } from "../../ui/ActionPicker.tsx";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

/** An item without a place, or one in Later: it can get a day or a Space. */
export function IntakeRow(props: {
  item: Item;
  /** Its place in a list that is long. */
  rowIndex?: number;
  bootstrap: BootstrapPayload;
  index: Pick<ReturnType<typeof useWorkspaceIndex>, "labelById" | "spaceById">;
  actions: ItemActions;
  /** For the list of what is in Later. */
  inLater?: boolean;
  focused?: boolean;
  selection?: ComponentProps<typeof ItemRow>["selection"];
  onOpenItem: (itemId: string) => void;
}) {
  const { item, bootstrap, actions } = props;
  const { labelById, spaceById } = props.index;
  const { todayKey } = actions;
  const isTodayOn = isModuleOn(bootstrap, "today");
  const entry = spaceById.get(item.spaceId ?? "");
  const isCanceled = isCanceledItem(item, entry);
  const isAlreadyInLater = item.waitingOn === "date" && item.scheduledFor === null;
  const putOffSince =
    props.inLater &&
    item.waitingOn === "date" &&
    typeof item.meta.waitingSince === "string" &&
    item.meta.waitingSince.trim() !== ""
      ? item.meta.waitingSince
      : null;
  return (
    <ItemRow
      item={item}
      rowIndex={props.rowIndex}
      canceled={isCanceled}
      focused={props.focused}
      selection={props.selection}
      onToggleDone={() => actions.toggleDone(item)}
      onOpen={() => props.onOpenItem(item.id)}
      badges={
        <>
          <ItemBadges
            item={item}
            closed={!isItemOpen(item, entry)}
            inLater={props.inLater}
            todayKey={todayKey}
            space={props.inLater ? entry?.space : undefined}
            labelById={labelById}
            onOpenParent={props.onOpenItem}
          />
          {putOffSince && (
            <span className="text-2xs text-ink-muted">
              since {formatSinceDate(getLocalDateKey(new Date(putOffSince)), todayKey)}
            </span>
          )}
        </>
      }
    >
      {isTodayOn && (
        <button
          type="button"
          data-row-action="today"
          onClick={() => actions.scheduleToday(item)}
          className={SECONDARY_BUTTON}
        >
          <CalendarCheck className="h-3.5 w-3.5" />
          Today
        </button>
      )}
      <SnoozePopover
        todayKey={todayKey}
        itemTitle={item.title}
        withLabel
        onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
        onSelectLater={isAlreadyInLater ? undefined : () => actions.moveToLater(item)}
      />
      {!props.inLater && activeSpaces(bootstrap.spaces).length > 0 && (
        <ActionPicker
          label={`Move "${item.title}" to Space`}
          placeholder="Move to…"
          searchPlaceholder="Filter spaces…"
          align="right"
          className="w-28"
          options={activeSpaces(bootstrap.spaces).map(({ space }) => ({
            value: space.id,
            label: space.name,
            color: space.color,
          }))}
          onSelect={(spaceId) => {
            const picked = spaceById.get(spaceId);
            if (picked) actions.moveToSpace(item, picked.space);
          }}
        />
      )}
      <ItemMenu
        item={item}
        actions={actions}
        canSchedule={isTodayOn}
        canFocus={isTodayOn && !bootstrap.activeFocusSession}
        statuses={entry?.statuses}
      />
    </ItemRow>
  );
}

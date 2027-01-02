import type { Item, Status } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { itemStatusChoices, selectedItemStatusId } from "@b4work/contracts/statuses";
import {
  Archive,
  ArchiveRestore,
  Calendar,
  CalendarCheck,
  CalendarPlus,
  Clock,
  ExternalLink,
  Play,
  Timer,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";
import { isItemOpen } from "../lib/items.ts";
import { useT3 } from "../lib/t3.ts";
import type { ItemActions } from "../lib/useItemActions.ts";
import { Menu, type MenuEntry, type MenuGroup } from "./Menu.tsx";
import { PickDayPanel } from "./PickDayPanel.tsx";

/** What can be done with an item without opening it. */
export function ItemMenu(props: {
  item: Item;
  actions: ItemActions;
  canFocus: boolean;
  /** Whether Today scheduling actions should appear (defaults to true). */
  canSchedule?: boolean;
  /** Those of its Space. */
  statuses?: readonly Status[];
  /** True when the Space lets nested items use all of the Space's custom statuses. */
  fullSubtaskStatuses?: boolean;
  /** What only makes sense in this list. */
  extra?: readonly MenuEntry[];
  extraGroup?: MenuGroup;
}) {
  const { item, actions } = props;
  const t3 = useT3();
  const [pickingDate, setPickingDate] = useState(false);
  const discardingDateRef = useRef(false);
  const isOpen = isItemOpen(item, props.statuses);
  const plan: MenuEntry[] = [];
  if (props.canSchedule !== false) {
    const days = [
      { label: "Schedule for today", icon: CalendarCheck, dateKey: actions.todayKey },
      {
        label: "Schedule for tomorrow",
        icon: CalendarPlus,
        dateKey: shiftDateKey(actions.todayKey, 1),
      },
    ];
    for (const { label, icon, dateKey } of days) {
      if (item.scheduledFor === dateKey && item.waitingOn !== "date") continue;
      plan.push({ label, icon, onSelect: () => actions.schedule(item, dateKey) });
    }
    plan.push({
      label: "Pick a day…",
      icon: Calendar,
      keepOpen: true,
      onSelect: () => {
        discardingDateRef.current = false;
        setPickingDate(true);
      },
    });
  }
  plan.push({ label: "Move to Later", icon: Clock, onSelect: () => actions.moveToLater(item) });
  if (props.canFocus) {
    plan.push({
      label: "Focus for 25 minutes",
      icon: Timer,
      onSelect: () => actions.startFocus(item),
    });
  }
  if (t3.hasChat(item)) {
    plan.push({ label: "Open in T3", icon: ExternalLink, onSelect: () => t3.openChat(item) });
  } else if (t3.canStart(item)) {
    plan.push({
      label: "Work on it",
      icon: Play,
      disabled: t3.isStarting(item),
      onSelect: () => t3.start(item),
    });
  }
  const rawStatuses = item.archivedAt ? [] : (props.statuses ?? []);
  const statusOpts = { fullSubtaskStatuses: props.fullSubtaskStatuses };
  const statuses = itemStatusChoices(rawStatuses, item, statusOpts);
  const currentStatusId = selectedItemStatusId(rawStatuses, item, statusOpts) || null;
  return (
    <Menu
      label={`Actions for "${item.title}"`}
      onClose={() => {
        discardingDateRef.current = true;
        setPickingDate(false);
      }}
      panel={
        pickingDate
          ? {
              label: `Pick a day for "${item.title}"`,
              render: (close) => (
                <PickDayPanel
                  value={item.waitingOn === "date" ? "" : (item.scheduledFor ?? "")}
                  discardingRef={discardingDateRef}
                  onSelectDate={(dateKey) => {
                    setPickingDate(false);
                    close();
                    actions.schedule(item, dateKey);
                  }}
                  onBack={() => setPickingDate(false)}
                />
              ),
            }
          : undefined
      }
      groups={[
        { entries: isOpen ? plan : [] },
        ...(props.extraGroup ? [props.extraGroup] : []),
        {
          heading: "Status",
          entries: statuses.map((status) => ({
            label: status.name,
            color: status.color,
            checked: status.id === currentStatusId,
            onSelect: () => actions.setStatus(item, status),
          })),
        },
        {
          entries: [
            ...(props.extra ?? []),
            item.archivedAt
              ? { label: "Restore", icon: ArchiveRestore, onSelect: () => actions.restore(item) }
              : { label: "Archive", icon: Archive, onSelect: () => actions.archive(item) },
            { label: "Delete", icon: Trash2, danger: true, onSelect: () => actions.remove(item) },
          ],
        },
      ]}
    />
  );
}

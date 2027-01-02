import type { BootstrapPayload, WeeklyReview } from "@b4work/contracts";
import { formatSilentAgentNote, readAgentStartedAt } from "@b4work/contracts/agents";
import { usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { CalendarCheck } from "lucide-react";
import { formatMonthDay, getLocalDateKey } from "../../lib/date.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { FirstRows } from "../../ui/FirstRows.tsx";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { Section } from "../../ui/Section.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

/** What someone started or handed over, and where nothing has happened for a week. */
export function StuckItems(props: {
  stuck: WeeklyReview["stuck"];
  blockerCounts: Record<string, number>;
  bootstrap: BootstrapPayload;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap } = props;
  const actions = useItemActions();
  const { todayKey } = actions;
  const { labelById, spaceById } = useWorkspaceIndex(bootstrap);
  return (
    <Section title="No change for a week" count={props.stuck.total}>
      <FirstRows entries={props.stuck.items} total={props.stuck.total}>
        {({ item, lastChange }) => {
          const entry = spaceById.get(item.spaceId ?? "");
          const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(entry?.space);
          return (
            <ItemRow
              key={item.id}
              item={item}
              onToggleDone={() => actions.toggleDone(item)}
              onOpen={() => props.onOpenItem(item.id)}
              badges={
                <ItemBadges
                  item={item}
                  closed={false}
                  todayKey={todayKey}
                  labelById={labelById}
                  space={entry?.space}
                  status={entry?.statuses.find(
                    ({ id, group }) => id === item.statusId && group === "in_progress",
                  )}
                  fullSubtaskStatuses={fullSubtaskStatuses}
                  onOpenParent={props.onOpenItem}
                  blockerCount={props.blockerCounts[item.id]}
                  hideWaitingNote
                />
              }
              details={
                <>
                  {item.waitingNote && (
                    <p className="b4-bidi text-sm break-words text-ink-secondary">
                      {item.waitingNote}
                    </p>
                  )}
                  <p className="text-ink-muted">
                    {item.waitingOn === "agent" && readAgentStartedAt(item.meta) !== null
                      ? formatSilentAgentNote(item, lastChange)
                      : `Nothing new since ${formatMonthDay(getLocalDateKey(new Date(lastChange)), todayKey)}`}
                  </p>
                </>
              }
              menu={
                <ItemMenu
                  item={item}
                  actions={actions}
                  canFocus={!bootstrap.activeFocusSession}
                  statuses={entry?.statuses}
                  fullSubtaskStatuses={fullSubtaskStatuses}
                />
              }
            >
              <button
                type="button"
                aria-label={`Move "${item.title}" to today`}
                onClick={() =>
                  actions.change(
                    item,
                    item.waitingOn === "other"
                      ? { scheduledFor: todayKey }
                      : { scheduledFor: todayKey, waitingOn: null },
                    `Moved "${item.title}" to today`,
                  )
                }
                className={SECONDARY_BUTTON}
              >
                <CalendarCheck className="h-3.5 w-3.5" />
                Today
              </button>
              <SnoozePopover
                todayKey={todayKey}
                itemTitle={item.title}
                withLabel
                onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
                onSelectLater={() => actions.moveToLater(item)}
              />
              <button
                type="button"
                aria-label={`Leave "${item.title}" as it is`}
                title="Asks again after another week without a change"
                onClick={() =>
                  // Any change will do, so that it counts as looked at
                  actions.change(
                    item,
                    { meta: { ...item.meta, leftAsItIsOn: todayKey } },
                    `Left "${item.title}" as it is`,
                  )
                }
                className={QUIET_BUTTON}
              >
                Leave as is
              </button>
            </ItemRow>
          );
        }}
      </FirstRows>
    </Section>
  );
}

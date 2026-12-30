import type { BootstrapPayload, SpaceOverview, SpaceWithMeta } from "@b4work/contracts";
import { usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import { CalendarCheck } from "lucide-react";
import { isModuleOn } from "../../lib/modules.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";

/** What someone could start with: open items that wait for nothing and nobody. */
export function UpNext(props: {
  entry: SpaceWithMeta;
  overview: SpaceOverview;
  bootstrap: BootstrapPayload;
  onOpenItem: (itemId: string) => void;
  onShowOpenItems?: () => void;
}) {
  const { entry, overview, bootstrap, onShowOpenItems } = props;
  const { upNext, open } = overview;
  const actions = useItemActions();
  const { todayKey } = actions;
  const { labelById } = useWorkspaceIndex(bootstrap);
  const isTodayOn = isModuleOn(entry, "today");
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(entry.space);
  const startedIds = new Map(
    entry.statuses.filter(({ group }) => group === "in_progress").map((st) => [st.id, st]),
  );
  return (
    <Section title="Up next">
      {upNext.length > 0 ? (
        <div className={LIST_CARD}>
          {upNext.map((item) => (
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
                  status={startedIds.get(item.statusId ?? "")}
                  fullSubtaskStatuses={fullSubtaskStatuses}
                  onOpenParent={props.onOpenItem}
                  blockingCount={overview.activeBlockingCounts[item.id]}
                  subtaskCount={overview.subtaskCounts[item.id]}
                />
              }
              menu={
                <ItemMenu
                  item={item}
                  actions={actions}
                  canSchedule={isTodayOn}
                  canFocus={isTodayOn && !bootstrap.activeFocusSession}
                  statuses={entry.statuses}
                  fullSubtaskStatuses={fullSubtaskStatuses}
                />
              }
            >
              {isTodayOn && item.scheduledFor !== todayKey && (
                // On a phone it would take a line of its own in every row
                <div className="hidden @xl:block">
                  <button
                    type="button"
                    aria-label={`Schedule "${item.title}" for today`}
                    onClick={() => actions.scheduleToday(item)}
                    className={QUIET_BUTTON}
                  >
                    <CalendarCheck className="h-3.5 w-3.5" />
                    Today
                  </button>
                </div>
              )}
            </ItemRow>
          ))}
        </div>
      ) : (
        <p className="text-sm text-ink-secondary">
          {open.total > 0
            ? "Nothing to start right now. All open items are blocked or waiting."
            : "Everything is done."}
        </p>
      )}
      {onShowOpenItems && open.total > upNext.length && (
        <button type="button" onClick={onShowOpenItems} className={QUIET_BUTTON}>
          Show all {countOf(open.total, "open item")}
        </button>
      )}
    </Section>
  );
}

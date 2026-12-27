import type { BootstrapPayload, WeeklyReview } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { Archive, CalendarCheck } from "lucide-react";
import { formatSinceDate, getLocalDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

/** The oldest items put off to Later (4+ weeks ago), a few at a time with equal-weight choices. */
export function LaterReviewSection(props: {
  later: WeeklyReview["later"];
  blockerCounts: Record<string, number>;
  bootstrap: BootstrapPayload;
  onOpenItem: (itemId: string) => void;
}) {
  const { later, bootstrap } = props;
  const actions = useItemActions();
  const { todayKey } = actions;
  const { labelById, spaceById } = useWorkspaceIndex(bootstrap);
  const intakeEnabled = isModuleOn(bootstrap, "intake");
  const isCut = later.total > later.items.length;
  const headingCount = isCut ? `${later.items.length} of ${later.total}` : later.total;

  return (
    <Section
      title="In Later for a while"
      count={headingCount}
      action={
        intakeEnabled && (
          <Link to="/intake" search={{ view: "later" }} className="text-link text-xs">
            Open Later
          </Link>
        )
      }
    >
      <div className={LIST_CARD}>
        {later.items.map(({ item, since }) => {
          const entry = spaceById.get(item.spaceId ?? "");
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
                  inLater
                  todayKey={todayKey}
                  labelById={labelById}
                  space={entry?.space}
                  onOpenParent={props.onOpenItem}
                  blockerCount={props.blockerCounts[item.id]}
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
                    In Later since {formatSinceDate(getLocalDateKey(new Date(since)), todayKey)}
                  </p>
                </>
              }
              menu={
                <ItemMenu
                  item={item}
                  actions={actions}
                  canFocus={!bootstrap.activeFocusSession}
                  statuses={entry?.statuses}
                />
              }
            >
              <button
                type="button"
                aria-label={`Move "${item.title}" to today`}
                onClick={() => actions.scheduleToday(item)}
                className={QUIET_BUTTON}
              >
                <CalendarCheck className="h-3.5 w-3.5" />
                Today
              </button>
              <SnoozePopover
                todayKey={todayKey}
                itemTitle={item.title}
                withLabel
                onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
              />
              <button
                type="button"
                aria-label={`Leave "${item.title}" in Later`}
                title="Asks again in four weeks"
                onClick={() =>
                  actions.change(
                    item,
                    { meta: { ...item.meta, laterReviewedOn: todayKey } },
                    `Left "${item.title}" in Later`,
                  )
                }
                className={QUIET_BUTTON}
              >
                Leave it in Later
              </button>
              <button
                type="button"
                aria-label={`Archive "${item.title}"`}
                onClick={() => actions.archive(item)}
                className={QUIET_BUTTON}
              >
                <Archive className="h-3.5 w-3.5" />
                Archive
              </button>
            </ItemRow>
          );
        })}
        {isCut && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
            <span className="text-ink-muted">
              Showing {later.items.length} of {later.total}
            </span>
            {intakeEnabled && (
              <Link to="/intake" search={{ view: "later" }} className="text-link">
                Open Later
              </Link>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}

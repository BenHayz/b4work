import type { BootstrapPayload } from "@b4work/contracts";
import { formatDateRange } from "@b4work/contracts/date";
import { describeWork } from "@b4work/contracts/metrics";
import { daysOfWeek, type ReviewedWeek } from "@b4work/contracts/weeklyReview";
import { countOf } from "@b4work/contracts/words";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { NeedsMe } from "../agents/NeedsMe.tsx";
import { CycleSummaries } from "../cycles/CycleSummaries.tsx";
import { IntakeRow } from "../intake/IntakeRow.tsx";
import { EachHabit } from "../metrics/Breakdown.tsx";
import { DoneItems } from "../metrics/DoneItems.tsx";
import { ItemsToPlan } from "../today/ItemsToPlan.tsx";
import { LaterReviewSection } from "./LaterReviewSection.tsx";
import { QuietProjects } from "./QuietProjects.tsx";
import { StuckItems } from "./StuckItems.tsx";
import { WeekNotes } from "./WeekNotes.tsx";

const WEEKS = [
  { value: "last", label: "Last week" },
  { value: "this", label: "This week" },
] as const;

/** A look back on a week, everything that needs a decision, and what comes next. */
export function WeeklyReviewPage(props: {
  bootstrap: BootstrapPayload;
  week: ReviewedWeek;
  onChangeWeek: (week: ReviewedWeek) => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap, week, onOpenItem } = props;
  const todayKey = useTodayDateKey();
  const { from, to } = daysOfWeek(week, todayKey);
  const index = useWorkspaceIndex(bootstrap);
  const actions = useItemActions();
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.weeklyReview(todayKey, week),
    queryFn: () => api.getWeeklyReview({ date: todayKey, week }),
    placeholderData: keepPreviousData,
  });

  const head = (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="mb-1 text-xl font-semibold text-ink-primary">Weekly review</h1>
        <p className="text-sm text-ink-secondary">
          {formatDateRange(from, to)}: what got done, what needs a decision, and what comes next.
        </p>
      </div>
      <SegmentedControl label="Week" value={week} options={WEEKS} onChange={props.onChangeWeek} />
    </div>
  );
  const review = data?.review;
  if (!review) {
    return (
      <div className="mx-auto max-w-5xl space-y-6">
        {head}
        {isError ? (
          <LoadError message="Could not load your review." onRetry={() => void refetch()} />
        ) : (
          <p className="text-sm text-ink-secondary">Loading...</p>
        )}
      </div>
    );
  }

  const {
    done,
    needsMe,
    intake,
    stuck,
    quietProjects,
    later,
    untouchedBacklogCount,
    dueSoon,
    activeBlockerCounts,
    cycles,
  } = review;
  // Until the other week has loaded, everything below the head is still about the one before
  const shownWeek = review.from === daysOfWeek("this", todayKey).from ? "this" : "last";
  const isOnEverywhere = (id: "habits" | "pages" | "metrics" | "intake") =>
    isModuleOn(bootstrap, id);
  const needsDecision =
    needsMe.length +
      intake.total +
      stuck.total +
      quietProjects.length +
      later.total +
      bootstrap.counts.pendingProposals >
    0;
  const hasOverdue = dueSoon.some(({ dueAt }) => dueAt && dueAt.slice(0, 10) < todayKey);
  const hasSideColumn = done.habits.length > 0 || cycles.length > 0 || isOnEverywhere("pages");
  return (
    <div className="@container mx-auto max-w-5xl space-y-6">
      {head}
      <div
        className={`grid items-start gap-6 @3xl:gap-8 ${
          hasSideColumn ? "@3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]" : ""
        }`}
      >
        <div className="min-w-0 space-y-6">
          <Section
            title={shownWeek === "this" ? "Done this week" : "Done last week"}
            action={
              isOnEverywhere("metrics") && (
                <Link to="/metrics" className="text-link text-xs">
                  Open Metrics
                </Link>
              )
            }
          >
            <p className="text-sm text-ink-secondary">
              {describeWork(done.total).join(" · ") ||
                (shownWeek === "this" ? "Nothing yet." : "Nothing.")}
            </p>
            {done.doneItems.length > 0 && (
              <DoneItems
                items={done.doneItems}
                total={done.total.itemsDone}
                atFirst={6}
                todayKey={todayKey}
                nameOfSpace={(id) => index.spaceById.get(id ?? "")?.space.name}
                onOpenItem={onOpenItem}
              />
            )}
          </Section>
          <NeedsMe
            bootstrap={bootstrap}
            waiting={{
              data: { items: needsMe, total: review.needsMeTotal, activeBlockerCounts },
              isError: false,
              refetch,
            }}
            onOpenItem={onOpenItem}
          />
          {intake.total > 0 && (
            <Section
              title="Not sorted yet"
              count={intake.total}
              action={
                <Link to="/intake" className="text-link text-xs">
                  Open Intake
                </Link>
              }
            >
              <div className={LIST_CARD}>
                {intake.items.map((item) => (
                  <IntakeRow
                    key={item.id}
                    item={item}
                    bootstrap={bootstrap}
                    index={index}
                    actions={actions}
                    onOpenItem={onOpenItem}
                  />
                ))}
              </div>
            </Section>
          )}
          {stuck.total > 0 && (
            <StuckItems
              stuck={stuck}
              blockerCounts={activeBlockerCounts}
              bootstrap={bootstrap}
              onOpenItem={onOpenItem}
            />
          )}
          {quietProjects.length > 0 && (
            <QuietProjects
              quietProjects={quietProjects}
              bootstrap={bootstrap}
              todayKey={todayKey}
              onOpenItem={onOpenItem}
            />
          )}
          {later.total > 0 && (
            <LaterReviewSection
              later={later}
              blockerCounts={activeBlockerCounts}
              bootstrap={bootstrap}
              onOpenItem={onOpenItem}
            />
          )}
          {untouchedBacklogCount > 0 && (
            <p className="text-sm text-ink-secondary">
              <Link
                to="/views"
                search={{ view: "builtin:untouched" }}
                className="text-link hover:underline"
              >
                {countOf(untouchedBacklogCount, "open item")} that nobody has touched for three
                months
              </Link>
            </p>
          )}
          {!needsDecision && untouchedBacklogCount === 0 && (
            <Section title="Open decisions">
              <p className="text-sm text-ink-secondary">
                None. Nobody waits for you, everything has its place, and nothing is stuck.
              </p>
            </Section>
          )}
          <ItemsToPlan
            title={hasOverdue ? "Overdue, or due in the next 7 days" : "Due in the next 7 days"}
            items={dueSoon}
            total={review.dueSoonTotal}
            allLink={
              hasOverdue ? (
                <Link to="/views" search={{ view: "builtin:overdue" }} className="text-link">
                  Open Overdue
                </Link>
              ) : (
                <Link to="/views" search={{ view: "builtin:due_soon" }} className="text-link">
                  Open Due soon
                </Link>
              )
            }
            blockerCounts={activeBlockerCounts}
            bootstrap={bootstrap}
            onOpenItem={onOpenItem}
          />
        </div>
        {hasSideColumn && (
          <div className="min-w-0 space-y-6">
            {done.habits.length > 0 && (
              <EachHabit title="Habits" habits={done.habits} hasPage={isOnEverywhere("habits")} />
            )}
            {cycles.length > 0 && (
              <Section title="Cycles">
                <CycleSummaries cycles={cycles} showsSpace />
              </Section>
            )}
            {isOnEverywhere("pages") && (
              <WeekNotes
                key={review.from}
                week={shownWeek}
                from={review.from}
                todayKey={todayKey}
                page={review.page}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

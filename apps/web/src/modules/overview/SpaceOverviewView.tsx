import type { SpaceWithMeta } from "@b4work/contracts";
import { describeWork } from "@b4work/contracts/metrics";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Pencil } from "lucide-react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { spaceSettingsPath } from "../../space-settings/sections.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { Section } from "../../ui/Section.tsx";
import { NeedsMe } from "../agents/NeedsMe.tsx";
import type { SpaceFilters } from "../board/spaceFilters.ts";
import { CycleSummaries } from "../cycles/CycleSummaries.tsx";
import { HabitChecks } from "../habits/HabitChecks.tsx";
import { DoneItems } from "../metrics/DoneItems.tsx";
import { ItemNumbers } from "./ItemNumbers.tsx";
import { LatestPages } from "./LatestPages.tsx";
import { UpNext } from "./UpNext.tsx";

/** What is going on in a Space: what needs someone, what is next, and what got done. */
export default function SpaceOverviewView(props: {
  entry: SpaceWithMeta;
  onOpenItem: (itemId: string) => void;
  /** Opens the list with nothing but these filters. */
  onShowItems: (filters: Partial<SpaceFilters>) => void;
}) {
  const { entry, onOpenItem } = props;
  const { space } = entry;
  const todayKey = useTodayDateKey();
  const { data: bootstrap } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  const overviewQuery = useQuery({
    queryKey: queryKeys.spaceOverview(space.id, todayKey),
    queryFn: () => api.getSpaceOverview(space.id, todayKey),
  });
  const overview = overviewQuery.data?.overview;
  if (!overview || !bootstrap) {
    return overviewQuery.isError ? (
      <LoadError
        message="Could not load the overview."
        onRetry={() => void overviewQuery.refetch()}
      />
    ) : (
      <p className="text-sm text-ink-secondary">Loading...</p>
    );
  }

  const { needsMe, activeBlockerCounts, last7Days, cycles, habits, agentInstructions } = overview;
  const { total, doneItems } = last7Days;
  const work = describeWork(total);
  const onShowItems = isModuleOn(entry, "board") ? props.onShowItems : undefined;
  const hasItems = overview.statuses.some(({ items }) => items > 0);
  return (
    <div className="@container space-y-6">
      {hasItems && <ItemNumbers overview={overview} onShowItems={onShowItems} />}
      <div className="grid items-start gap-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:gap-8">
        <div className="min-w-0 space-y-6">
          <NeedsMe
            bootstrap={bootstrap}
            spaceId={space.id}
            waiting={{
              data: {
                items: needsMe,
                total: overview.needsMeTotal,
                activeBlockerCounts,
              },
              isError: false,
              refetch: overviewQuery.refetch,
            }}
            onShowAll={
              onShowItems && (() => onShowItems({ waitingOn: ["me"], showCompleted: false }))
            }
            onOpenItem={onOpenItem}
          />
          {hasItems ? (
            <UpNext
              entry={entry}
              overview={overview}
              bootstrap={bootstrap}
              onOpenItem={onOpenItem}
              onShowOpenItems={onShowItems && (() => onShowItems({ showCompleted: false }))}
            />
          ) : (
            <Section title="Items">
              <p className="text-sm text-ink-secondary">No items yet. Add the first one above.</p>
            </Section>
          )}
          {work.length > 0 && (
            <Section title="In the last 7 days">
              <p className="text-sm text-ink-secondary">{work.join(" · ")}</p>
              {doneItems.length > 0 && (
                <DoneItems
                  items={doneItems}
                  total={total.itemsDone}
                  atFirst={5}
                  todayKey={todayKey}
                  onOpenItem={onOpenItem}
                />
              )}
            </Section>
          )}
        </div>
        <div className="min-w-0 space-y-6">
          {cycles.length > 0 && (
            <Section title="Cycles">
              <CycleSummaries
                cycles={cycles.map(({ cycle, ...counts }) => ({
                  ...cycle,
                  ...counts,
                  spaceName: space.name,
                  spaceSlug: space.slug,
                  spaceColor: space.color,
                }))}
              />
            </Section>
          )}
          {habits.some((entry) => !entry.onBreak) && (
            <Section title="Habits">
              <HabitChecks habits={habits.filter((entry) => !entry.onBreak)} dateKey={todayKey} />
            </Section>
          )}
          {isModuleOn(entry, "pages") && (
            <LatestPages space={space} pages={overview.pages} total={overview.pagesTotal} />
          )}
          {isModuleOn(entry, "agents") && (
            <Section
              title="Instructions for agents"
              action={
                <Link to={spaceSettingsPath(space.slug, "agents")} className={QUIET_BUTTON}>
                  <Pencil className="h-3.5 w-3.5" />
                  {agentInstructions ? "Edit" : "Write some"}
                </Link>
              }
            >
              {agentInstructions ? (
                <p className="b4-bidi line-clamp-6 text-sm break-words whitespace-pre-wrap text-ink-secondary">
                  {agentInstructions}
                </p>
              ) : (
                <p className="text-sm text-ink-secondary">
                  None yet. Say what agents should know before they work here, such as what to leave
                  alone.
                </p>
              )}
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

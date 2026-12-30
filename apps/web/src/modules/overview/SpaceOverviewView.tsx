import type { SpaceList, SpaceListWithCounts, SpaceWithMeta } from "@b4work/contracts";
import { describeListProgress } from "@b4work/contracts/lists";
import { describeWork } from "@b4work/contracts/metrics";
import { countOf } from "@b4work/contracts/words";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, List, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { SpaceListDialog } from "../../lists/SpaceListDialog.tsx";
import { spaceSettingsPath } from "../../space-settings/sections.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { Menu } from "../../ui/Menu.tsx";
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
  const queryClient = useQueryClient();
  const change = useUndoableChange();
  const [creatingList, setCreatingList] = useState(false);
  const [editingList, setEditingList] = useState<SpaceList | null>(null);
  const [deletingList, setDeletingList] = useState<SpaceListWithCounts | null>(null);

  function invalidateListCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceListsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function archiveList(list: SpaceList): void {
    change.mutate({
      topic: `list:${list.id}:archivedAt`,
      run: async (options) => {
        await api.updateList(list.id, { archivedAt: new Date().toISOString() }, options);
        invalidateListCaches();
        return `Archived list “${list.name}”`;
      },
    });
  }

  function confirmDeleteList(target: SpaceListWithCounts): void {
    const { list } = target;
    setDeletingList(null);
    change.mutate({
      topic: `list:${list.id}:delete`,
      run: async (options) => {
        await api.deleteList(list.id, options);
        invalidateListCaches();
        return `Deleted list “${list.name}”`;
      },
    });
  }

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
  const activeLists = overview.lists ?? [];
  const canArchiveOrDeleteList = activeLists.length > 1;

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
          <Section
            title="Lists"
            action={
              <button type="button" onClick={() => setCreatingList(true)} className={QUIET_BUTTON}>
                <Plus className="h-3.5 w-3.5" />
                New list
              </button>
            }
          >
            {activeLists.length > 0 ? (
              <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface-elevated">
                {activeLists.map((listEntry) => {
                  const { list } = listEntry;
                  const progress = describeListProgress(listEntry.doneItems, listEntry.totalItems);
                  return (
                    <li key={list.id} className="p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Link
                          to="/s/$slug/l/$listSlug"
                          params={{ slug: space.slug, listSlug: list.slug }}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded text-xs font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <List
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: list.color }}
                          />
                          <Bidi className="b4-bidi truncate">{list.name}</Bidi>
                        </Link>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Menu
                            label={`Options for list "${list.name}"`}
                            groups={[
                              {
                                entries: [
                                  {
                                    label: "Edit",
                                    icon: Pencil,
                                    onSelect: () => setEditingList(list),
                                  },
                                  ...(canArchiveOrDeleteList
                                    ? [
                                        {
                                          label: "Archive",
                                          icon: Archive,
                                          onSelect: () => archiveList(list),
                                        },
                                      ]
                                    : []),
                                ],
                              },
                              ...(canArchiveOrDeleteList
                                ? [
                                    {
                                      entries: [
                                        {
                                          label: "Delete list",
                                          icon: Trash2,
                                          danger: true,
                                          onSelect: () => setDeletingList(listEntry),
                                        },
                                      ],
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        </div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-2xs text-ink-muted tabular-nums">
                        <span>
                          {listEntry.openItems > 0
                            ? countOf(listEntry.openItems, "open item")
                            : "No open items"}
                        </span>
                        {progress && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{progress}</span>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-xs text-ink-secondary">No lists yet.</p>
            )}
          </Section>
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
      {creatingList && (
        <SpaceListDialog
          spaceId={space.id}
          spaceName={space.name}
          defaultColor={space.color}
          onClose={() => setCreatingList(false)}
        />
      )}
      {editingList && (
        <SpaceListDialog
          spaceId={space.id}
          spaceName={space.name}
          list={editingList}
          onClose={() => setEditingList(null)}
        />
      )}
      {deletingList && (
        <Dialog
          title={`Delete list “${deletingList.list.name}”?`}
          onClose={() => setDeletingList(null)}
          actions={
            <button
              type="button"
              onClick={() => confirmDeleteList(deletingList)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete list
            </button>
          }
        >
          <p>
            Moves “<Bidi>{deletingList.list.name}</Bidi>”
            {deletingList.totalItems > 0
              ? ` and its ${countOf(deletingList.totalItems, "item")}`
              : ""}{" "}
            to the trash. You can undo right away or restore{" "}
            {deletingList.totalItems > 0 ? "them" : "it"} from Trash later.
          </p>
        </Dialog>
      )}
    </div>
  );
}

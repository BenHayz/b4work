import type {
  BootstrapPayload,
  Label,
  PinnedEntry,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, ArchiveRestore, Settings2 } from "lucide-react";
import { Suspense, startTransition, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatHumanDateKey, getLocalDateKey, useTodayDateKey } from "../lib/date.ts";
import { readItemTemplates } from "../lib/itemTemplates.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { scrollIntoHorizontalView } from "../lib/scroll.ts";
import { useLinkDrop } from "../lib/useLinkDrop.ts";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { readStored, writeStored } from "../lib/useStoredState.ts";
import { AddItemForm } from "../modules/board/AddItemForm.tsx";
import { ArchiveDoneDialog } from "../modules/board/ArchiveDoneDialog.tsx";
import { SpaceFilterBar } from "../modules/board/SpaceFilterBar.tsx";
import { NO_FILTERS } from "../modules/board/spaceFilters.ts";
import { useSpaceFilters } from "../modules/board/useSpaceFilters.ts";
import { useSpaceItems } from "../modules/board/useSpaceItems.ts";
import { SpaceOverviewView, spaceTabs, spaceViews } from "../modules/registry.ts";
import { spaceSettingsPath } from "../space-settings/sections.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { SampleButton } from "./SampleButton.tsx";
import { SpaceRepoBar } from "./SpaceRepoDrawer.tsx";

/** Views of the items this page loads. The others load what they show themselves. */
const ITEM_VIEWS = ["list", "kanban", "table"];
const FILTERED_VIEWS = [...ITEM_VIEWS, "calendar"];

const lastViewKey = (spaceId: string) => `b4work-space-view:${spaceId}`;

export function SpaceView(props: {
  entry: SpaceWithMeta;
  spaces?: SpaceWithMeta[];
  labels?: Label[];
  pins?: PinnedEntry[];
  sample?: BootstrapPayload["sample"];
  hasActiveFocus?: boolean;
  dailyCapacityMinutes?: number | null;
  initialView?: string;
  initialSearchText?: string;
  initialCycleId?: string;
  initialHabitId?: string;
  initialHabitDate?: string;
  initialSavedViewId?: string;
  onSavedViewApplied?: (switchToViewId?: string) => void;
  onChangeView?: (viewId: string, options?: { replace: boolean }) => void;
  onChangeSearchText?: (text: string) => unknown;
  onSpaceDeleted?: () => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { space, statuses, modules } = props.entry;
  const { save: saveSpace, isPending: isSavingSpace } = useSaveSpace(space);
  const archivedDay = space.archivedAt
    ? formatHumanDateKey(getLocalDateKey(new Date(space.archivedAt)))
    : null;
  const itemTemplates = useMemo(() => readItemTemplates(space), [space]);
  const labels = useMemo(
    () => (props.labels ?? []).filter((l) => l.spaceId === null || l.spaceId === space.id),
    [props.labels, space.id],
  );
  const { initialView, onChangeView } = props;
  const [selectedViewId, setSelectedViewId] = useState(
    () => initialView ?? String(readStored(lastViewKey(space.id)) ?? "list"),
  );
  const [prevInitialView, setPrevInitialView] = useState(initialView);
  if (initialView !== prevInitialView) {
    setPrevInitialView(initialView);
    if (initialView) setSelectedViewId(initialView);
  }

  const isEnabled = (moduleId: string) =>
    modules.some((m) => m.manifest.id === moduleId && m.effectiveEnabled);
  const agentsEnabled = isEnabled("agents");
  const customFieldsEnabled = isEnabled("custom_fields");
  const cyclesEnabled = isEnabled("cycles");

  const tabs = spaceTabs(props.entry);
  const normalizedSelectedView = selectedViewId === "projects" ? "overview" : selectedViewId;
  const activeViewId =
    [normalizedSelectedView, "list"].find((id) => tabs.some((tab) => tab.id === id)) ?? "overview";
  const activeView = spaceViews(props.entry).find((view) => view.id === activeViewId);

  // The address always says which tab is open, so that the way back leads to it
  useEffect(() => {
    if (!initialView) onChangeView?.(activeViewId, { replace: true });
  }, [initialView, onChangeView, activeViewId]);

  // On a phone, there are more tabs than fit next to each other
  const activeTab = useRef<HTMLButtonElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the tab
  useEffect(() => {
    scrollIntoHorizontalView(activeTab.current);
  }, [activeViewId]);

  const showsItems = ITEM_VIEWS.includes(activeViewId);
  const showsFilters = FILTERED_VIEWS.includes(activeViewId);
  const todayKey = useTodayDateKey();
  const bootstrapCache = useQuery<BootstrapPayload>({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    enabled: false,
  });
  const hasActiveFocus = props.hasActiveFocus ?? Boolean(bootstrapCache.data?.activeFocusSession);
  const dailyCapacityMinutes =
    props.dailyCapacityMinutes !== undefined
      ? props.dailyCapacityMinutes
      : (bootstrapCache.data?.dailyCapacityMinutes ?? null);
  const closedStatusIds = useMemo(
    () =>
      new Set(
        statuses.filter((st) => st.group === "done" || st.group === "canceled").map((st) => st.id),
      ),
    [statuses],
  );
  const statusGroupById = useMemo(
    () => new Map(statuses.map((st) => [st.id, st.group])),
    [statuses],
  );
  const doneStatusIds = useMemo(
    () => new Set(statuses.filter((st) => st.group === "done").map((st) => st.id)),
    [statuses],
  );

  const [showOlderForSpaceId, setShowOlderForSpaceId] = useState<string | null>(null);
  const showOlderCompleted = showOlderForSpaceId === space.id;
  const [archiveStatus, setArchiveStatus] = useState<Status | null>(null);

  const cyclesQuery = useQuery({
    queryKey: queryKeys.spaceCycles(space.id),
    queryFn: () => api.listCycles(space.id),
    enabled: cyclesEnabled,
  });
  const cycles = cyclesEnabled ? (cyclesQuery.data?.cycles ?? []) : [];
  const cyclesLoaded = !cyclesEnabled || cyclesQuery.isSuccess;

  const filtering = useSpaceFilters(props.entry, labels, {
    cycles,
    cyclesLoaded,
    initialFilterText: props.initialSearchText,
    onFilterTextChange: props.onChangeSearchText,
  });
  const found = useSpaceItems(
    space.id,
    showsFilters ? filtering.filters : NO_FILTERS,
    showsItems,
    closedStatusIds,
    activeViewId === "table" ? filtering.sort : undefined,
    {
      allowSubtasks: activeViewId === "list" || activeViewId === "table",
      statusGroupById,
      doneStatusIds,
      showOlderCompleted,
      cycles: cyclesEnabled && cyclesQuery.isSuccess ? cycles : undefined,
    },
  );
  const [optionsSlot, setOptionsSlot] = useState<HTMLElement | null>(null);

  const linkDrop = useLinkDrop({
    enabled: showsItems || activeViewId === "overview",
    spaceId: space.id,
    placeLabel: `to ${space.name}`,
    onOpenItem: props.onOpenItem,
  });

  const { initialSavedViewId, onSavedViewApplied } = props;
  const appliedSavedViewRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: applies a saved view link once per id
  useEffect(() => {
    if (!initialSavedViewId || appliedSavedViewRef.current === initialSavedViewId) return;
    appliedSavedViewRef.current = initialSavedViewId;
    const matched = filtering.savedViews.find((view) => view.id === initialSavedViewId);
    if (!matched) {
      onSavedViewApplied?.();
      return;
    }
    filtering.showView(matched);
    if (!FILTERED_VIEWS.includes(activeViewId)) {
      writeStored(lastViewKey(space.id), "list");
      if (onSavedViewApplied) {
        onSavedViewApplied("list");
      } else {
        startTransition(() => setSelectedViewId("list"));
      }
    } else {
      onSavedViewApplied?.();
    }
  }, [initialSavedViewId, filtering.savedViews, activeViewId, onSavedViewApplied, space.id]);

  function selectView(viewId: string): void {
    if (viewId === activeViewId) return;
    writeStored(lastViewKey(space.id), viewId);
    if (onChangeView) {
      onChangeView(viewId);
    } else {
      startTransition(() => setSelectedViewId(viewId));
    }
  }

  return (
    <div
      {...linkDrop.dropProps}
      className={`mx-auto max-w-6xl space-y-4 ${
        linkDrop.isDraggingLink
          ? "rounded-xl ring-2 ring-accent/60 ring-offset-4 ring-offset-surface-base"
          : ""
      }`}
    >
      {linkDrop.isDraggingLink && (
        <div
          role="status"
          className="rounded-lg border border-accent/50 bg-accent/10 px-3.5 py-2 text-xs font-medium text-ink-primary"
        >
          Drop link to add to {space.name}
        </div>
      )}
      <header className="space-y-3">
        {Boolean(space.archivedAt) && (
          <div
            role="note"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-strong bg-surface-elevated px-3.5 py-2.5 text-xs text-ink-secondary"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Archive className="h-4 w-4 shrink-0 text-ink-muted" />
              <span>
                Archived{archivedDay ? ` on ${archivedDay}` : ""}. Hidden from the sidebar and Space
                pickers; its finished work and pages stay in Metrics and search.
              </span>
            </div>
            <button
              type="button"
              disabled={isSavingSpace}
              onClick={() => {
                saveSpace({ archivedAt: null }, `Unarchived the Space “${space.name}”`).catch(
                  () => {},
                );
              }}
              className={SECONDARY_BUTTON}
            >
              <ArchiveRestore className="h-3.5 w-3.5" />
              Unarchive
            </button>
          </div>
        )}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-ink-primary">
              <span
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ backgroundColor: space.color }}
              />
              <span className="b4-bidi min-w-0 break-words">{space.name}</span>
            </h1>
            {space.description && (
              <p className="b4-bidi mt-1 text-xs text-ink-secondary">{space.description}</p>
            )}
            {props.sample?.spaceId === space.id && (
              <div className="mt-2">
                <SampleButton sample={props.sample} onSpaceRemoved={props.onSpaceDeleted} />
              </div>
            )}
            {space.repoPath && (
              <SpaceRepoBar
                spaceId={space.id}
                repoPath={space.repoPath}
                agentsEnabled={agentsEnabled}
                settingsPath={spaceSettingsPath(space.slug, "general")}
                onOpenItem={props.onOpenItem}
              />
            )}
          </div>
          <Link
            to={spaceSettingsPath(space.slug, "general")}
            // The app has settings too, so someone who can't see where this is needs to know whose
            aria-label={`Settings of ${space.name}`}
            className={SECONDARY_BUTTON}
          >
            <Settings2 className="h-3.5 w-3.5" />
            Settings
          </Link>
        </div>

        {tabs.length > 1 && (
          <fieldset
            aria-label="Space views"
            className="flex min-w-0 overflow-x-auto border-b border-border-subtle text-xs"
          >
            {tabs.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                ref={id === activeViewId ? activeTab : undefined}
                type="button"
                aria-pressed={id === activeViewId}
                onClick={() => selectView(id)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-t border-b-0 px-3 pt-2 pb-[10px] font-medium text-ink-secondary focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2 hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset aria-pressed:border-b-2 aria-pressed:border-accent aria-pressed:pb-2 aria-pressed:text-ink-primary forced-colors:aria-pressed:border-b-[3px] forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:pb-[7px] forced-colors:aria-pressed:font-semibold"
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </fieldset>
        )}
      </header>

      {(showsItems || activeViewId === "overview") && (
        <AddItemForm
          entry={props.entry}
          labels={labels}
          templates={itemTemplates}
          agentsEnabled={agentsEnabled}
          filtering={showsItems ? filtering : undefined}
          confirms={!showsItems}
        />
      )}

      {showsFilters && (
        <SpaceFilterBar
          filtering={filtering}
          statuses={statuses}
          labels={labels}
          lists={props.entry.lists}
          cycles={cycles}
          cyclesEnabled={cyclesEnabled}
          cyclesLoaded={cyclesLoaded}
          showAgent={agentsEnabled}
          counts={showsItems && found.isLoaded ? found.counts : undefined}
          optionsRef={setOptionsSlot}
        />
      )}

      {showsItems && found.isLoaded && (found.hasMissingOpenItems || found.retry) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-ink-secondary">
          <span>
            Showing {found.items.length} of {found.count} items
          </span>
          {found.retry ? (
            <button type="button" onClick={() => void found.retry?.()} className={SECONDARY_BUTTON}>
              Could not load more. Try again
            </button>
          ) : (
            <button
              type="button"
              disabled={found.isLoadingMore}
              onClick={found.loadMore}
              className={SECONDARY_BUTTON}
            >
              {found.isLoadingMore ? "Loading..." : `Load more (${found.remaining} remaining)`}
            </button>
          )}
        </div>
      )}

      {activeViewId === "overview" ? (
        <ErrorBoundary label="Overview">
          <Suspense fallback={<p className="text-sm text-ink-secondary">Loading...</p>}>
            <SpaceOverviewView
              entry={props.entry}
              onOpenItem={props.onOpenItem}
              onShowItems={(filters) => {
                filtering.showOnly(filters);
                selectView("list");
              }}
            />
          </Suspense>
        </ErrorBoundary>
      ) : !activeView ? (
        <Notice>
          There is nothing to show here, because “Lists and boards” is off in this Space.{" "}
          <Link to={spaceSettingsPath(space.slug, "modules")} className="text-link underline">
            Turn it on
          </Link>
        </Notice>
      ) : showsItems && !found.isLoaded && found.retry ? (
        <Notice>
          Could not load the items of this Space.{" "}
          <button
            type="button"
            onClick={() => void found.retry?.()}
            className="text-link underline"
          >
            Try again
          </button>
        </Notice>
      ) : showsItems && !found.isLoaded ? (
        <Notice>Loading items...</Notice>
      ) : (
        <ErrorBoundary key={activeView.id} label={activeView.label}>
          <Suspense fallback={<Notice>Loading {activeView.label}...</Notice>}>
            <activeView.component
              space={props.entry}
              allSpaces={props.spaces ?? [props.entry]}
              labels={labels}
              pins={props.pins}
              items={found.items}
              groupCounts={found.groupCounts}
              hiddenCompletedCount={found.hiddenCompletedCount}
              hiddenCompletedByStatus={found.hiddenCompletedByStatus}
              recentCompletedCutoff={found.recentCompletedCutoff}
              showOlderCompleted={showOlderCompleted}
              onShowOlderCompleted={() => setShowOlderForSpaceId(space.id)}
              onArchiveDone={setArchiveStatus}
              hasLoadError={Boolean(found.retry)}
              onLoadGroupMore={found.loadGroupMore}
              isLoadingMore={found.isLoadingMore}
              loadingGroupKeys={found.loadingGroupKeys}
              subtaskCounts={found.subtaskCounts}
              activeBlockerCounts={found.activeBlockerCounts}
              activeBlockingCounts={found.activeBlockingCounts}
              customFieldsEnabled={customFieldsEnabled}
              todayEnabled={isEnabled("today")}
              hasActiveFocus={hasActiveFocus}
              dailyCapacityMinutes={dailyCapacityMinutes}
              agentsEnabled={agentsEnabled}
              filtering={filtering}
              cycles={cycles}
              cyclesEnabled={cyclesEnabled}
              optionsSlot={optionsSlot}
              initialCycleId={props.initialCycleId}
              initialHabitId={props.initialHabitId}
              initialHabitDate={props.initialHabitDate}
              onOpenCycleInView={(cycleId, viewId) => {
                filtering.showOnly({ cycleIds: [cycleId] });
                selectView(viewId);
              }}
              onOpenItem={props.onOpenItem}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {activeViewId === "table" && found.isLoaded && found.remaining > 0 && !found.retry && (
        <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-ink-secondary">
          <button
            type="button"
            disabled={found.isLoadingMore}
            onClick={found.loadMore}
            className={SECONDARY_BUTTON}
          >
            {found.isLoadingMore ? "Loading..." : `Load next ${Math.min(200, found.remaining)}`}
          </button>
        </div>
      )}

      {archiveStatus && (
        <ArchiveDoneDialog
          entry={props.entry}
          status={archiveStatus}
          onClose={() => setArchiveStatus(null)}
        />
      )}
    </div>
  );
}

function Notice(props: { children: React.ReactNode }) {
  return (
    <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
      {props.children}
    </p>
  );
}

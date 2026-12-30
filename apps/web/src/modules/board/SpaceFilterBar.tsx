import type {
  BootstrapSpaceProject,
  CycleWithProgress,
  Label,
  SpaceSavedView,
  Status,
} from "@b4work/contracts";
import { ACTIVE_CYCLE_FILTER, NO_CYCLE_FILTER } from "@b4work/contracts/cycles";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { NO_PROJECT_FILTER } from "@b4work/contracts/projects";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  ListFilter,
  Pencil,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import {
  ACTIVITY_WINDOWS,
  BLOCKED_STATES,
  DUE_WINDOWS,
  ESTIMATE_FILTERS,
  PLANNED_WINDOWS,
  UPDATED_WINDOWS,
} from "../../lib/filterChoices.ts";
import { isDuplicateGlobalLabel } from "../../lib/labels.ts";
import { PRIORITIES } from "../../lib/priority.ts";
import { waitingOnChoices } from "../../lib/waitingOn.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Menu, type MenuEntry } from "../../ui/Menu.tsx";
import { Pill } from "../../ui/Pill.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { usePopover } from "../../ui/usePopover.ts";
import {
  type ActiveFilter,
  describeFilters,
  describeMissingFilterRefs,
  hasMoreFilters,
  viewHasMissingRefs,
} from "./spaceFilters.ts";
import type { SaveViewNameResult, SpaceFiltersController } from "./useSpaceFilters.ts";
import type { SpaceItemCounts } from "./useSpaceItems.ts";

export function formatSpaceItemCounts(counts: SpaceItemCounts): string {
  const parts: string[] = [];
  if (counts.open > 0) parts.push(`${counts.open} open`);
  if (counts.done > 0) parts.push(`${counts.done} done`);
  if (counts.canceled > 0) parts.push(`${counts.canceled} canceled`);
  return parts.length > 0 ? parts.join(" · ") : "0 items";
}

const NO_LABEL_VALUE = "__no_label__";

/** What shows on the page of a Space: a search, filters, saved views, and the view's own controls. */
export function SpaceFilterBar(props: {
  filtering: SpaceFiltersController;
  statuses: readonly Status[];
  labels: readonly Label[];
  projects?: readonly BootstrapSpaceProject[];
  hideProjectFilter?: boolean;
  cycles?: readonly CycleWithProgress[];
  cyclesEnabled?: boolean;
  cyclesLoaded?: boolean;
  showAgent: boolean;
  /** How many open and finished items match. Views that load their own items don't say. */
  counts?: SpaceItemCounts;
  optionsRef: (element: HTMLElement | null) => void;
}) {
  const {
    filtering,
    projects = filtering.projects ?? [],
    hideProjectFilter = false,
    cycles = [],
    cyclesEnabled = false,
    cyclesLoaded = false,
  } = props;
  const active = describeFilters(
    filtering.filters,
    props.statuses,
    props.labels,
    cycles,
    cyclesLoaded,
    projects,
  ).filter((entry) => !hideProjectFilter || !entry.key.startsWith("project"));
  const runningCycle = cyclesEnabled
    ? cycles.find(({ cycle }) => cycle.status === "active")
    : undefined;
  const isFilteringRunningCycle = filtering.filters.cycleIds.includes(ACTIVE_CYCLE_FILTER);
  const missingMessage = filtering.missingRefs.hasMissing
    ? describeMissingFilterRefs(filtering.missingRefs)
    : "";

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          label="Search items"
          value={filtering.filters.filterText}
          onChange={(filterText) => filtering.setFilters({ filterText })}
        />
        <FilterMenu
          filtering={filtering}
          statuses={props.statuses}
          labels={props.labels}
          projects={hideProjectFilter ? [] : projects}
          cycles={cycles}
          cyclesEnabled={cyclesEnabled}
          showAgent={props.showAgent}
          activeCount={active.length}
        />
        {runningCycle && (
          <Pill
            pressed={isFilteringRunningCycle}
            onClick={() =>
              filtering.setFilters({
                cycleIds: isFilteringRunningCycle
                  ? filtering.filters.cycleIds.filter((id) => id !== ACTIVE_CYCLE_FILTER)
                  : [ACTIVE_CYCLE_FILTER],
              })
            }
          >
            <RefreshCw className="h-3 w-3 shrink-0" />
            <span className="b4-bidi truncate" title={`Filter to ${runningCycle.cycle.name}`}>
              Current cycle
            </span>
          </Pill>
        )}
        {!hideProjectFilter && (
          <SavedViews
            filtering={filtering}
            statuses={props.statuses}
            labels={props.labels}
            projects={projects}
            cycles={cycles}
            cyclesLoaded={cyclesLoaded}
          />
        )}
        <div className="ml-auto flex items-center gap-2">
          {props.counts !== undefined && (
            <span aria-live="polite" className="shrink-0 text-xs text-ink-muted tabular-nums">
              {formatSpaceItemCounts(props.counts)}
            </span>
          )}
          <div ref={props.optionsRef} className="contents" />
        </div>
      </div>
      {active.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {active.map((filter) => (
            <ActiveFilterChip
              key={filter.key}
              filter={filter}
              onRemove={() => filtering.setFilters(filter.off)}
            />
          ))}
          <button type="button" onClick={filtering.showEverything} className={QUIET_BUTTON}>
            Clear filters
          </button>
        </div>
      )}
      {missingMessage && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-ink-primary"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">{missingMessage}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={filtering.removeMissingFilters}
              className={SECONDARY_BUTTON}
            >
              Remove deleted filter
            </button>
            {filtering.activeView && (
              <button
                type="button"
                disabled={filtering.isSaving}
                onClick={() => {
                  if (filtering.activeView) void filtering.deleteView(filtering.activeView);
                }}
                className={QUIET_BUTTON}
              >
                Delete view
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function FilterMenu(props: {
  filtering: SpaceFiltersController;
  statuses: readonly Status[];
  labels: readonly Label[];
  projects: readonly BootstrapSpaceProject[];
  cycles: readonly CycleWithProgress[];
  cyclesEnabled: boolean;
  showAgent: boolean;
  activeCount: number;
}) {
  const { open, setOpen, rootRef, triggerRef } = usePopover();
  const { filters, setFilters } = props.filtering;
  const labelOptions = [
    ...props.labels.map((label) => ({
      value: label.id,
      label: isDuplicateGlobalLabel(label, props.labels)
        ? `${label.name} (In all Spaces)`
        : label.name,
      color: sanitizeLabelColor(label.color),
    })),
    { value: NO_LABEL_VALUE, label: "No label" },
  ];
  const chosenLabels = [...filters.labelIds, ...(filters.noLabel ? [NO_LABEL_VALUE] : [])];
  const visibleProjects = props.projects.filter(
    (project) => project.archivedAt === null || filters.projectIds.includes(project.id),
  );
  const projectOptions =
    visibleProjects.length > 1 || filters.projectIds.length > 0
      ? [
          ...visibleProjects.map((project) => ({
            value: project.id,
            label: project.archivedAt ? `${project.name} (archived)` : project.name,
            color: project.color,
          })),
          ...(filters.projectIds.includes(NO_PROJECT_FILTER)
            ? [{ value: NO_PROJECT_FILTER, label: "No list" }]
            : []),
        ]
      : [];
  const cycleOptions =
    props.cyclesEnabled && (props.cycles.length > 0 || filters.cycleIds.length > 0)
      ? [
          { value: ACTIVE_CYCLE_FILTER, label: "The one that is running" },
          ...props.cycles.map(({ cycle }) => ({
            value: cycle.id,
            label: cycle.name,
          })),
          { value: NO_CYCLE_FILTER, label: "No cycle" },
        ]
      : [];
  const moreActiveCount =
    (filters.planned.length > 0 ? 1 : 0) +
    (filters.estimates.length > 0 ? 1 : 0) +
    (filters.createdWindow !== "any" ? 1 : 0) +
    (filters.updatedWindow !== "any" ? 1 : 0) +
    (filters.completedWindow !== "any" ? 1 : 0);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={SECONDARY_BUTTON}
      >
        <ListFilter className="h-3.5 w-3.5" />
        Filter
        {props.activeCount > 0 && (
          <span className="rounded-full bg-accent px-1.5 text-2xs text-white">
            {props.activeCount}
          </span>
        )}
      </button>
      {open && (
        <>
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close filters"
            onClick={() => {
              setOpen(false);
              triggerRef.current?.focus();
            }}
            className="fixed inset-0 z-30 bg-black/40 sm:hidden"
          />
          <dialog
            open
            aria-label="Filter items"
            className="fixed inset-x-0 top-auto bottom-0 z-40 m-0 max-h-[75dvh] w-auto space-y-4 overflow-y-auto rounded-t-xl border border-border-strong bg-surface-elevated p-4 text-xs text-ink-primary shadow-2xl sm:absolute sm:inset-x-auto sm:top-full sm:bottom-auto sm:left-0 sm:mt-1 sm:w-96 sm:max-w-[calc(100vw-2rem)] sm:rounded-lg"
          >
            <Choices
              name="Status"
              options={props.statuses.map((st) => ({
                value: st.id,
                label: st.name,
                color: st.color,
              }))}
              chosen={filters.statusIds}
              onChange={(statusIds) => setFilters({ statusIds })}
            />
            <Choices
              name="Priority"
              options={PRIORITIES}
              chosen={filters.priorities}
              onChange={(priorities) => setFilters({ priorities })}
            />
            <Choices
              name="Waiting on"
              options={waitingOnChoices(props.showAgent || filters.waitingOn.includes("agent"))}
              chosen={filters.waitingOn}
              onChange={(waitingOn) => setFilters({ waitingOn })}
            />
            <Choices
              name="Labels"
              options={labelOptions}
              chosen={chosenLabels}
              onChange={(next) =>
                setFilters({
                  labelIds: next.filter((value) => value !== NO_LABEL_VALUE),
                  noLabel: next.includes(NO_LABEL_VALUE),
                })
              }
            />
            <Choices
              name="List"
              options={projectOptions}
              chosen={filters.projectIds}
              onChange={(projectIds) => setFilters({ projectIds })}
            />
            <Choices
              name="Cycle"
              options={cycleOptions}
              chosen={filters.cycleIds}
              onChange={(cycleIds) => setFilters({ cycleIds })}
            />
            <Choices
              name="Due"
              options={DUE_WINDOWS}
              chosen={filters.dueWindows}
              onChange={(dueWindows) => setFilters({ dueWindows })}
            />
            <Choices
              name="Blocked by other items"
              options={BLOCKED_STATES}
              chosen={filters.blockedState === "all" ? [] : [filters.blockedState]}
              onChange={(states) => setFilters({ blockedState: states.at(-1) ?? "all" })}
            />
            <details
              open={hasMoreFilters(filters)}
              className="group border-t border-border-subtle pt-3"
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-ink-secondary hover:text-ink-primary [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  aria-hidden="true"
                  className="h-3.5 w-3.5 transition-transform group-open:rotate-90"
                />
                More filters
                {moreActiveCount > 0 && (
                  <span className="rounded-full bg-accent px-1.5 text-2xs text-white">
                    {moreActiveCount}
                  </span>
                )}
              </summary>
              <div className="mt-3 space-y-4">
                <Choices
                  name="Planned"
                  options={PLANNED_WINDOWS}
                  chosen={filters.planned}
                  onChange={(planned) => setFilters({ planned })}
                />
                <Choices
                  name="Estimate"
                  options={ESTIMATE_FILTERS}
                  chosen={filters.estimates}
                  onChange={(estimates) => setFilters({ estimates })}
                />
                <Choices
                  name="Added"
                  options={ACTIVITY_WINDOWS}
                  chosen={filters.createdWindow === "any" ? [] : [filters.createdWindow]}
                  onChange={(windows) => setFilters({ createdWindow: windows.at(-1) ?? "any" })}
                />
                <Choices
                  name="Changed"
                  options={UPDATED_WINDOWS}
                  chosen={filters.updatedWindow === "any" ? [] : [filters.updatedWindow]}
                  onChange={(windows) => setFilters({ updatedWindow: windows.at(-1) ?? "any" })}
                />
                <Choices
                  name="Finished"
                  options={ACTIVITY_WINDOWS}
                  chosen={filters.completedWindow === "any" ? [] : [filters.completedWindow]}
                  onChange={(windows) => setFilters({ completedWindow: windows.at(-1) ?? "any" })}
                />
              </div>
            </details>
            <div className="flex items-center justify-between gap-3 border-t border-border-subtle pt-3 text-ink-primary">
              Show completed
              <Switch
                label="Show completed"
                checked={filters.showCompleted}
                onChange={(showCompleted) => setFilters({ showCompleted })}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              className={`${SECONDARY_BUTTON} w-full sm:hidden`}
            >
              Close
            </button>
          </dialog>
        </>
      )}
    </div>
  );
}

function Choices<Value extends string>(props: {
  name: string;
  options: ReadonlyArray<{ value: Value; label: string; color?: string }>;
  chosen: readonly Value[];
  onChange: (chosen: Value[]) => void;
}) {
  if (props.options.length === 0) return null;
  return (
    <fieldset>
      <legend className="mb-1.5 font-medium text-ink-secondary">{props.name}</legend>
      <div className="flex flex-wrap gap-1.5">
        {props.options.map((option) => {
          const isChosen = props.chosen.includes(option.value);
          return (
            <Pill
              key={option.value}
              pressed={isChosen}
              onClick={() =>
                props.onChange(
                  isChosen
                    ? props.chosen.filter((value) => value !== option.value)
                    : [...props.chosen, option.value],
                )
              }
            >
              {option.color && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: option.color }}
                />
              )}
              <span className="b4-bidi truncate">{option.label}</span>
            </Pill>
          );
        })}
      </div>
    </fieldset>
  );
}

function ActiveFilterChip(props: { filter: ActiveFilter; onRemove: () => void }) {
  const { field, value, missing } = props.filter;
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5 text-xs ${
        missing
          ? "border-warning/60 bg-warning/10 text-warning"
          : "border-border-strong text-ink-primary"
      }`}
    >
      {missing && <AlertTriangle className="h-3 w-3 shrink-0" />}
      <span className="truncate">
        {value ? (
          <>
            <span className={missing ? "text-warning" : "text-ink-secondary"}>{field}:</span>{" "}
            <Bidi className="b4-bidi">{value}</Bidi>
          </>
        ) : (
          field
        )}
      </span>
      <button
        type="button"
        aria-label={missing ? `Remove deleted filter: ${field}` : `Remove filter: ${field}`}
        onClick={props.onRemove}
        className="shrink-0 rounded-full p-0.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}

function SavedViews(props: {
  filtering: SpaceFiltersController;
  statuses: readonly Status[];
  labels: readonly Label[];
  projects: readonly BootstrapSpaceProject[];
  cycles: readonly CycleWithProgress[];
  cyclesLoaded: boolean;
}) {
  const { savedViews, activeView, isChanged, ...filtering } = props.filtering;
  const [isNaming, setIsNaming] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  return (
    <>
      {savedViews.length > 0 && (
        <fieldset
          aria-label="Saved views"
          className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
        >
          <Pill pressed={!activeView && !isChanged} onClick={filtering.showEverything}>
            All
          </Pill>
          {savedViews.map((view, index) =>
            renamingId === view.id ? (
              <NameForm
                key={view.id}
                label={`Rename view "${view.name}"`}
                initialName={view.name}
                disabled={filtering.isSaving}
                onCancel={() => setRenamingId(null)}
                onSave={async (name) => {
                  const res = await filtering.renameView(view, name);
                  if (res.ok) setRenamingId(null);
                  return res;
                }}
              />
            ) : (
              <SavedViewPill
                key={view.id}
                view={view}
                isActive={view.id === activeView?.id}
                hasMissing={viewHasMissingRefs(
                  view,
                  props.statuses,
                  props.labels,
                  props.cycles,
                  props.cyclesLoaded,
                  props.projects,
                )}
                canMoveLeft={index > 0}
                canMoveRight={index < savedViews.length - 1}
                disabled={filtering.isSaving}
                onShow={() => filtering.showView(view)}
                onRename={() => setRenamingId(view.id)}
                onMoveLeft={() => void filtering.moveView(view, -1)}
                onMoveRight={() => void filtering.moveView(view, 1)}
                onDelete={() => void filtering.deleteView(view)}
              />
            ),
          )}
        </fieldset>
      )}
      {isNaming ? (
        <NameForm
          disabled={filtering.isSaving}
          onCancel={() => setIsNaming(false)}
          onSave={async (name) => {
            const res = await filtering.addView(name);
            if (res.ok) setIsNaming(false);
            return res;
          }}
        />
      ) : (
        isChanged && (
          <div className="flex">
            {activeView && (
              <button
                type="button"
                disabled={filtering.isSaving}
                onClick={filtering.updateActiveView}
                className={QUIET_BUTTON}
              >
                Update “<Bidi>{activeView.name}</Bidi>”
              </button>
            )}
            <button
              type="button"
              disabled={filtering.isSaving}
              onClick={() => setIsNaming(true)}
              className={QUIET_BUTTON}
            >
              {activeView ? "Save as new view" : "Save view"}
            </button>
          </div>
        )
      )}
    </>
  );
}

function SavedViewPill(props: {
  view: SpaceSavedView;
  isActive: boolean;
  hasMissing: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  disabled?: boolean;
  onShow: () => void;
  onRename: () => void;
  onMoveLeft: () => void;
  onMoveRight: () => void;
  onDelete: () => void;
}) {
  const {
    view: { name },
    hasMissing,
  } = props;
  const menuEntries: MenuEntry[] = [
    { label: "Rename", icon: Pencil, disabled: props.disabled, onSelect: props.onRename },
    ...(props.canMoveLeft
      ? [
          {
            label: "Move left",
            icon: ArrowLeft,
            disabled: props.disabled,
            onSelect: props.onMoveLeft,
          },
        ]
      : []),
    ...(props.canMoveRight
      ? [
          {
            label: "Move right",
            icon: ArrowRight,
            disabled: props.disabled,
            onSelect: props.onMoveRight,
          },
        ]
      : []),
  ];

  if (!props.isActive) {
    return (
      <span className="inline-flex shrink-0 items-center">
        <Pill pressed={false} onClick={props.onShow} onDoubleClick={props.onRename}>
          {hasMissing && (
            <AlertTriangle aria-hidden="true" className="h-3 w-3 shrink-0 text-warning" />
          )}
          <span
            className="b4-bidi truncate"
            title={hasMissing ? "Uses a deleted filter" : undefined}
          >
            {name}
          </span>
          {hasMissing && <span className="sr-only"> (missing filter)</span>}
        </Pill>
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center rounded-full border border-accent bg-accent/15 pr-1 text-xs font-medium text-ink-primary forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]">
      <button
        type="button"
        aria-pressed={true}
        onClick={props.onShow}
        onDoubleClick={props.onRename}
        title={
          hasMissing ? "Uses a deleted filter. Double-click to rename" : "Double-click to rename"
        }
        className="b4-bidi inline-flex items-center gap-1 rounded-full py-1 pr-1 pl-2.5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent forced-colors:text-[HighlightText]"
      >
        {hasMissing && (
          <AlertTriangle aria-hidden="true" className="h-3 w-3 shrink-0 text-warning" />
        )}
        <span>{name}</span>
        {hasMissing && <span className="sr-only"> (missing filter)</span>}
      </button>
      <Menu
        label={`Actions for saved view "${name}"`}
        groups={[
          { entries: menuEntries },
          {
            entries: [
              {
                label: "Delete",
                icon: Trash2,
                danger: true,
                disabled: props.disabled,
                onSelect: props.onDelete,
              },
            ],
          },
        ]}
      />
      <button
        type="button"
        disabled={props.disabled}
        aria-label={`Delete saved view "${name}"`}
        title="Delete this view"
        onClick={props.onDelete}
        className="rounded-full p-0.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary disabled:opacity-40 forced-colors:text-[HighlightText]"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}

function NameForm(props: {
  label?: string;
  initialName?: string;
  disabled?: boolean;
  onSave: (name: string) => Promise<SaveViewNameResult> | SaveViewNameResult;
  onCancel: () => void;
}) {
  const [name, setName] = useState(props.initialName ?? "");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim() || props.disabled) return;
        const result = await props.onSave(name);
        if (!result.ok && result.error) setError(result.error);
      }}
      className="flex flex-wrap items-center gap-1.5"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label={props.label ?? "Name of the view"}
        aria-invalid={error ? true : undefined}
        value={name}
        maxLength={60}
        onChange={(e) => {
          setName(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") props.onCancel();
        }}
        placeholder="Name of the view"
        className="w-36 rounded-md border border-border-strong bg-surface-card px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
      />
      <button type="submit" disabled={!name.trim() || props.disabled} className={SECONDARY_BUTTON}>
        Save
      </button>
      <button type="button" onClick={props.onCancel} className={QUIET_BUTTON}>
        Cancel
      </button>
      {error && (
        <p role="alert" className="w-full text-xs text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

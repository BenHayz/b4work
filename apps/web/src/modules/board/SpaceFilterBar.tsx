import type { Label, SpaceSavedView, Status } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { countOf } from "@b4work/contracts/words";
import { ChevronRight, ListFilter, X } from "lucide-react";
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
import { Pill } from "../../ui/Pill.tsx";
import { SearchField } from "../../ui/SearchField.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { usePopover } from "../../ui/usePopover.ts";
import { type ActiveFilter, describeFilters, hasMoreFilters } from "./spaceFilters.ts";
import type { SpaceFiltersController } from "./useSpaceFilters.ts";

const NO_LABEL_VALUE = "__no_label__";

/** What shows on the page of a Space: a search, filters, saved views, and the view's own controls. */
export function SpaceFilterBar(props: {
  filtering: SpaceFiltersController;
  statuses: readonly Status[];
  labels: readonly Label[];
  showAgent: boolean;
  /** How many items match. Views that load their own items don't say. */
  count?: number;
  optionsRef: (element: HTMLElement | null) => void;
}) {
  const { filtering } = props;
  const active = describeFilters(filtering.filters, props.statuses, props.labels);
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
          showAgent={props.showAgent}
          activeCount={active.length}
        />
        <SavedViews filtering={filtering} />
        <div className="ml-auto flex items-center gap-2">
          {props.count !== undefined && (
            <span aria-live="polite" className="shrink-0 text-xs text-ink-muted">
              {countOf(props.count, "item")}
            </span>
          )}
          <div ref={props.optionsRef} className="contents" />
        </div>
      </div>
      {active.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {active.map((filter) => (
            <ActiveFilterChip
              key={filter.field}
              filter={filter}
              onRemove={() => filtering.setFilters(filter.off)}
            />
          ))}
          <button type="button" onClick={filtering.showEverything} className={QUIET_BUTTON}>
            Clear filters
          </button>
        </div>
      )}
    </div>
  );
}

function FilterMenu(props: {
  filtering: SpaceFiltersController;
  statuses: readonly Status[];
  labels: readonly Label[];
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
  const { field, value } = props.filter;
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border-strong py-0.5 pr-1 pl-2.5 text-xs text-ink-primary">
      <span className="truncate">
        {value ? (
          <>
            <span className="text-ink-secondary">{field}:</span>{" "}
            <Bidi className="b4-bidi">{value}</Bidi>
          </>
        ) : (
          field
        )}
      </span>
      <button
        type="button"
        aria-label={`Remove filter: ${field}`}
        onClick={props.onRemove}
        className="shrink-0 rounded-full p-0.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}

function SavedViews(props: { filtering: SpaceFiltersController }) {
  const { savedViews, activeView, isChanged, ...filtering } = props.filtering;
  const [isNaming, setIsNaming] = useState(false);
  return (
    <>
      {savedViews.length > 0 && (
        <fieldset
          aria-label="Saved views"
          className="flex min-w-0 max-w-full gap-1.5 overflow-x-auto"
        >
          <Pill pressed={!activeView && !isChanged} onClick={filtering.showEverything}>
            All
          </Pill>
          {savedViews.map((view) => (
            <SavedViewPill
              key={view.id}
              view={view}
              isActive={view.id === activeView?.id}
              disabled={filtering.isSaving}
              onShow={() => filtering.showView(view)}
              onDelete={() => filtering.deleteView(view)}
            />
          ))}
        </fieldset>
      )}
      {isNaming ? (
        <NameForm
          disabled={filtering.isSaving}
          onCancel={() => setIsNaming(false)}
          onSave={async (name) => {
            if (await filtering.addView(name)) setIsNaming(false);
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
  disabled?: boolean;
  onShow: () => void;
  onDelete: () => void;
}) {
  const { name } = props.view;
  if (!props.isActive) {
    return (
      <Pill pressed={false} onClick={props.onShow}>
        <span className="b4-bidi truncate">{name}</span>
      </Pill>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center rounded-full border border-accent bg-accent/15 pr-1 text-xs font-medium text-ink-primary forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]">
      <button
        type="button"
        aria-pressed={true}
        onClick={props.onShow}
        className="b4-bidi rounded-full py-1 pr-1 pl-2.5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent forced-colors:text-[HighlightText]"
      >
        {name}
      </button>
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
  disabled?: boolean;
  onSave: (name: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && !props.disabled) void props.onSave(name);
      }}
      className="flex items-center gap-1.5"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label="Name of the view"
        value={name}
        maxLength={60}
        onChange={(e) => setName(e.target.value)}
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
    </form>
  );
}

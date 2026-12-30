import type {
  FieldDefinition,
  Item,
  ItemPriority,
  TableSortKey,
  UpdateItemInput,
  WaitingOn,
} from "@b4work/contracts";
import {
  itemStatusChoices,
  selectedItemStatusId,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { capitalize } from "@b4work/contracts/words";
import { ArrowDown, ArrowUp, Columns3 } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { dayInWords, formatDoneDate, formatDoneTooltip, useTodayDateKey } from "../../lib/date.ts";
import { PRIORITIES } from "../../lib/priority.ts";
import { sortItems } from "../../lib/sortItems.ts";
import { useUpdateItem } from "../../lib/useItemMutations.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useNearScreen } from "../../lib/useNearScreen.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { waitingOnChoices } from "../../lib/waitingOn.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { DateField } from "../../ui/DateField.tsx";
import { QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { QuietSelect } from "../../ui/QuietSelect.tsx";
import { SelectBox } from "../../ui/SelectBox.tsx";
import { usePopover } from "../../ui/usePopover.ts";
import { FieldValue } from "../custom-fields/FieldValue.tsx";
import type { SpaceViewProps } from "../types.ts";
import { BulkSelectionBar } from "./BulkSelectionBar.tsx";
import { OlderDoneLine } from "./OlderDoneLine.tsx";
import { DEFAULT_SORT } from "./spaceFilters.ts";
import { type SpaceListShared, useSpaceList } from "./useSpaceList.ts";
import { ViewOptions } from "./ViewOptions.tsx";

const COLUMNS: ReadonlyArray<{ key: TableSortKey; label: string }> = [
  { key: "title", label: "Title" },
  { key: "status", label: "Status" },
  { key: "priority", label: "Priority" },
  { key: "waitingOn", label: "Waiting on" },
  { key: "scheduledFor", label: "Scheduled" },
  { key: "dueAt", label: "Due" },
];

/**
 * Room for the longest of these texts, unless that is very long, and for the control around it. The
 * unit "ch" is the width of a digit, and most letters are narrower.
 */
function roomFor(texts: readonly string[], control = "3rem"): string {
  const longest = Math.max(0, ...texts.map((text) => text.length));
  return `calc(${Math.min(longest, 28) * 0.85}ch + ${control})`;
}

/** Also for a day of another year, such as "Wed, Mar 31, 2027". */
const ROOM_FOR_A_DAY = "9.5rem";

function widthOfField({ type, label, options }: FieldDefinition): string {
  const forLabel = roomFor([label], "2.5rem");
  const forValue: Record<FieldDefinition["type"], string> = {
    checkbox: "0px",
    select: roomFor(options),
    date: ROOM_FOR_A_DAY,
    rating: "var(--stars)",
    number: "7rem",
    text: "10rem",
    url: "10rem",
  };
  return `max(${forLabel}, ${forValue[type]})`;
}

/** As long as nobody picks columns, the first few fields have one. */
const DEFAULT_FIELD_COUNT = 4;

const readFieldIds = (stored: unknown) => (Array.isArray(stored) ? (stored as string[]) : null);

export default function BoardTableView(props: SpaceViewProps) {
  const { space, statuses } = props.space;
  const todayKey = useTodayDateKey();
  const update = useUpdateItem();

  const [ownSort, setOwnSort] = useState(DEFAULT_SORT);
  const sort = props.filtering?.sort ?? ownSort;
  const setSort = props.filtering?.setSort ?? setOwnSort;
  const items = useMemo(
    () => sortItems(props.items, sort, statuses),
    [props.items, sort, statuses],
  );

  const [fieldIds, setFieldIds] = useStoredState(`b4work-table-fields:${space.id}`, readFieldIds);
  const allFields = useMemo(
    () => (props.customFieldsEnabled ? props.space.fieldDefinitions : []),
    [props.customFieldsEnabled, props.space.fieldDefinitions],
  );
  const fields = useMemo(
    () =>
      fieldIds
        ? allFields.filter((field) => fieldIds.includes(field.id))
        : allFields.slice(0, DEFAULT_FIELD_COUNT),
    [allFields, fieldIds],
  );

  const list = useSpaceList(props, items);
  const { selection } = list;
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const rowFocus = useListRowFocus<HTMLTableSectionElement>({
    itemIds,
    resetKey: `${space.id}:${sort.key}:${sort.ascending}`,
  });
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selection.someVisibleSelected;
  }, [selection.someVisibleSelected]);

  // Without these, the browser goes through the whole table whenever something in it changes, to find
  // out how wide the columns have to be. The title gets what is left.
  const widths = useMemo<Array<[key: string, width: string]>>(
    () => [
      ["status", roomFor(["Status", ...statuses.map((status) => status.name)])],
      ["priority", roomFor(["Priority"])],
      ["waitingOn", roomFor(waitingOnChoices(true).map(({ label }) => label))],
      ["scheduledFor", ROOM_FOR_A_DAY],
      ["dueAt", ROOM_FOR_A_DAY],
      ...fields.map((field): [string, string] => [field.id, widthOfField(field)]),
    ],
    [statuses, fields],
  );

  const updateRef = useRef(update);
  updateRef.current = update;
  const savePatch = useMemo(
    () => (id: string, patch: UpdateItemInput) => updateRef.current.mutate({ id, patch }),
    [],
  );
  const savePatchAsync = useMemo(
    () => (id: string, patch: UpdateItemInput) => updateRef.current.mutateAsync({ id, patch }),
    [],
  );
  const table = useMemo<Table>(
    () => ({ view: props, shared: list.shared, savePatch, savePatchAsync, fields, todayKey }),
    [props, list.shared, savePatch, savePatchAsync, fields, todayKey],
  );
  return (
    <div className={`space-y-3 ${selection.selectedCount > 0 ? "pb-20" : ""}`}>
      {allFields.length > 0 && (
        <ViewOptions slot={props.optionsSlot}>
          <FieldColumns
            all={allFields}
            shown={fields}
            onChange={setFieldIds}
            isDefault={fieldIds === null}
          />
        </ViewOptions>
      )}

      <div className="overflow-x-auto rounded-lg border border-border-subtle bg-surface-elevated">
        <table
          style={{
            minWidth: `calc(var(--title) + 2.25rem + ${widths.map(([, width]) => width).join(" + ")})`,
          }}
          className="w-full table-fixed border-separate border-spacing-0 text-left text-xs [--stars:8rem] [--title:13rem] sm:[--title:20rem] pointer-coarse:[--stars:10.5rem]"
        >
          <colgroup>
            <col className="w-9" />
            <col />
            {widths.map(([key, width]) => (
              <col key={key} style={{ width }} />
            ))}
          </colgroup>
          <thead>
            <tr className="text-ink-secondary">
              <th scope="col" className="sticky left-0 z-20 bg-surface-elevated pl-3">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  aria-label="Select all visible items"
                  checked={selection.allVisibleSelected}
                  disabled={items.length === 0}
                  onChange={selection.toggleAllVisible}
                  className="block h-4 w-4 accent-accent"
                />
              </th>
              {COLUMNS.map((column) => {
                const isSorted = sort.key === column.key;
                const Arrow = sort.ascending ? ArrowUp : ArrowDown;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={isSorted ? (sort.ascending ? "ascending" : "descending") : undefined}
                    className={`px-2 py-1 font-medium ${
                      column.key === "title"
                        ? "sticky left-9 z-10 border-r border-border-subtle bg-surface-elevated"
                        : ""
                    }`}
                  >
                    <button
                      type="button"
                      title={`Sort by ${column.label.toLowerCase()}`}
                      onClick={() =>
                        setSort({ key: column.key, ascending: !isSorted || !sort.ascending })
                      }
                      className="inline-flex items-center gap-1 rounded px-1.5 py-1.5 whitespace-nowrap focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {column.label}
                      {isSorted && <Arrow className="h-3 w-3 text-accent" />}
                    </button>
                  </th>
                );
              })}
              {fields.map((field) => (
                <th
                  key={field.id}
                  scope="col"
                  className={`b4-bidi truncate px-3.5 font-medium ${
                    field.type === "number" ? "text-right" : ""
                  }`}
                >
                  {field.label}
                </th>
              ))}
            </tr>
          </thead>

          <tbody
            ref={rowFocus.containerRef}
            onFocusCapture={rowFocus.onFocusCapture}
            className="*:*:border-t *:*:border-border-subtle"
          >
            {items.length === 0 && (
              <tr>
                <td
                  colSpan={COLUMNS.length + 1 + fields.length}
                  className="px-4 py-8 text-center text-sm text-ink-secondary"
                >
                  {props.filtering?.missingRefs.hasMissing
                    ? "No items match because a filter in this view was deleted."
                    : props.filtering?.isFiltering
                      ? "No items match these filters."
                      : (props.hiddenCompletedCount ?? 0) > 0
                        ? "Nothing open or done in the last two weeks."
                        : "No items yet. Add the first one above."}
                </td>
              </tr>
            )}
            {items.map((item) => (
              <TableRow
                key={item.id}
                item={item}
                table={table}
                rowIndex={list.places.get(item.id)}
                isFocused={list.focusedId === item.id}
                isSelected={selection.isSelected(item.id)}
              />
            ))}
          </tbody>
        </table>
        {(props.hiddenCompletedCount ?? 0) > 0 && props.recentCompletedCutoff && (
          <OlderDoneLine
            count={props.hiddenCompletedCount ?? 0}
            cutoffDateKey={props.recentCompletedCutoff}
            todayKey={todayKey}
            onShow={props.onShowOlderCompleted}
            className="border-t border-border-subtle px-3 py-2"
          />
        )}
      </div>

      <BulkSelectionBar view={props} selection={selection} />
    </div>
  );
}

/** What every row needs to know. */
interface Table {
  view: SpaceViewProps;
  shared: SpaceListShared;
  savePatch: (id: string, patch: UpdateItemInput) => void;
  savePatchAsync: (id: string, patch: UpdateItemInput) => Promise<unknown>;
  fields: readonly FieldDefinition[];
  todayKey: string;
}

const TableRow = memo(function TableRow(props: {
  item: Item;
  table: Table;
  rowIndex?: number;
  isFocused: boolean;
  isSelected: boolean;
}) {
  const { item, rowIndex, isFocused, isSelected } = props;
  const { view, shared, fields, todayKey } = props.table;
  const { ref, isNear, style } = useNearScreen(rowIndex);
  const isCanceled = shared.statusById.get(item.statusId ?? "")?.group === "canceled";
  const isClosed = Boolean(item.completedAt) || isCanceled;
  const doneLabel = item.completedAt ? formatDoneDate(item.completedAt, todayKey) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;
  // Cells that stay in place cover the others, so they can't be see-through
  const stickyCell = `sticky ${
    isSelected || isFocused ? "bg-surface-card" : "bg-surface-elevated group-hover:bg-surface-card"
  }`;
  return (
    <tr
      ref={ref}
      style={style}
      data-row-id={item.id}
      data-kb-item-id={item.id}
      data-kb-focused={isFocused ? "true" : undefined}
      className={`group ${
        isFocused
          ? "bg-accent/10 ring-1 ring-accent/70 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
          : isSelected
            ? "bg-accent/10"
            : "hover:bg-surface-hover/30"
      }`}
    >
      {isNear && (
        <td className={`${stickyCell} left-0 z-20 pl-3`}>
          <SelectBox
            title={item.title}
            checked={isSelected}
            selecting={true}
            onToggle={(shiftKey) => shared.toggleItem(item.id, shiftKey)}
          />
        </td>
      )}
      {/* The browser has work with every cell, and with everything that stays in place or is cut off,
          even far from the screen. So a row there is one cell with room for the whole title. */}
      <td
        colSpan={isNear ? 1 : COLUMNS.length + 1 + fields.length}
        className={`py-1.5 ${
          isNear ? `${stickyCell} left-9 z-10 border-r border-border-subtle px-3` : "pl-19"
        }`}
      >
        <div className="flex items-center gap-2.5">
          {isNear && (
            <CompleteButton
              title={item.title}
              done={Boolean(item.completedAt)}
              canceled={isCanceled}
              onToggle={() => shared.actions.toggleDone(item)}
            />
          )}
          <div className="min-w-0 flex-1">
            <button
              type="button"
              data-kb-item-trigger=""
              data-row-action="open"
              data-item-trigger={item.id}
              aria-label={
                item.parentTitle ? `${item.title}, part of ${item.parentTitle}` : undefined
              }
              onClick={() => view.onOpenItem(item.id)}
              className={`b4-bidi block max-w-full rounded text-left text-sm focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent ${
                isNear ? "truncate" : ""
              } ${isClosed ? "text-ink-muted line-through" : "text-ink-primary"}`}
            >
              {item.title}
            </button>
            {isNear && (
              <div className="mt-1 flex flex-wrap items-center gap-1 empty:hidden">
                <ItemBadges
                  // The rest has a column of its own
                  item={{
                    ...item,
                    priority: "none",
                    waitingOn: null,
                    scheduledFor: null,
                    dueAt: null,
                  }}
                  closed={isClosed}
                  todayKey={todayKey}
                  labelById={shared.labelById}
                  cycleName={item.cycleId ? shared.cycleNameById.get(item.cycleId) : undefined}
                  blockerCount={view.activeBlockerCounts?.[item.id]}
                  blockingCount={view.activeBlockingCounts?.[item.id]}
                  subtaskCount={view.subtaskCounts[item.id]}
                />
                {doneLabel && (
                  <span title={doneTooltip} className="text-2xs text-ink-muted">
                    {doneLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </td>
      {isNear && <TableFields item={item} table={props.table} />}
    </tr>
  );
});

/** The cells after the title, to change something right there. */
function TableFields(props: { item: Item; table: Table }) {
  const { item } = props;
  const { view, shared, savePatch, savePatchAsync, fields, todayKey } = props.table;
  const save = (patch: UpdateItemInput) => savePatch(item.id, patch);
  const inWords = (dateKey: string | undefined) =>
    dateKey ? capitalize(dayInWords(dateKey, todayKey)) : "—";
  const nameCell = (what: string) => `Table ${what} for "${item.title}"`;
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(view.space.space);
  const statusChoices = itemStatusChoices(view.space.statuses, item, { fullSubtaskStatuses });
  const selectedStatusId = selectedItemStatusId(view.space.statuses, item, { fullSubtaskStatuses });
  return (
    <>
      <td className="px-2">
        <QuietSelect
          aria-label={nameCell("status")}
          value={selectedStatusId}
          onChange={(e) => {
            const status = shared.statusById.get(e.target.value);
            if (status) shared.actions.setStatus(item, status);
          }}
        >
          {statusChoices.map((st) => (
            <option key={st.id} value={st.id}>
              {st.name}
            </option>
          ))}
        </QuietSelect>
      </td>
      <td className="px-2">
        <QuietSelect
          aria-label={nameCell("priority")}
          isEmpty={item.priority === "none"}
          value={item.priority}
          onChange={(e) => save({ priority: e.target.value as ItemPriority })}
        >
          {PRIORITIES.map(({ value, label }) => (
            <option key={value} value={value}>
              {value === "none" ? "—" : label}
            </option>
          ))}
        </QuietSelect>
      </td>
      <td className="px-2">
        <QuietSelect
          aria-label={nameCell("waiting")}
          isEmpty={item.waitingOn === null}
          value={item.waitingOn ?? "none"}
          onChange={(e) => {
            const who = e.target.value;
            save(
              who === "none"
                ? { waitingOn: null, waitingNote: null }
                : { waitingOn: who as WaitingOn },
            );
          }}
        >
          {waitingOnChoices(view.agentsEnabled !== false || item.waitingOn === "agent").map(
            ({ value, label }) => (
              <option key={value} value={value}>
                {value === "none" ? "—" : label}
              </option>
            ),
          )}
        </QuietSelect>
        {item.waitingOn === "other" && item.waitingNote?.trim() && (
          <p
            title={item.waitingNote.trim()}
            className="b4-bidi max-w-44 truncate px-1.5 text-2xs text-ink-muted"
          >
            {item.waitingNote.trim()}
          </p>
        )}
      </td>
      <td className="px-2">
        <DateField
          aria-label={nameCell("schedule")}
          value={item.scheduledFor ?? ""}
          words={inWords(item.scheduledFor ?? undefined)}
          onCommit={(date) => save({ scheduledFor: date })}
          className={QUIET_FIELD}
        />
      </td>
      <td className="px-2">
        <DateField
          aria-label={nameCell("due date")}
          value={item.dueAt?.slice(0, 10) ?? ""}
          words={inWords(item.dueAt?.slice(0, 10))}
          onCommit={(date) => save({ dueAt: date ? `${date}T23:59:59.000Z` : null })}
          className={QUIET_FIELD}
        />
      </td>
      {fields.map((field) => (
        <td key={field.id} className="px-2">
          <FieldValue
            aria-label={`${field.label} for "${item.title}"`}
            def={field}
            value={item.fields[field.key]}
            todayKey={todayKey}
            compact
            onSave={(value) => savePatchAsync(item.id, { fields: { [field.key]: value } })}
          />
        </td>
      ))}
    </>
  );
}

/** Which of the Space's own fields have a column. */
function FieldColumns(props: {
  all: readonly FieldDefinition[];
  shown: readonly FieldDefinition[];
  isDefault: boolean;
  /** `null` goes back to the first few. */
  onChange: (fieldIds: string[] | null) => void;
}) {
  const { all, shown } = props;
  const { open, setOpen, rootRef, triggerRef } = usePopover();
  const shownIds = shown.map((field) => field.id);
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
        <Columns3 className="h-3.5 w-3.5" />
        Fields ({shown.length}/{all.length})
      </button>
      {open && (
        <dialog
          open
          aria-label="Field columns"
          className="absolute top-full right-0 left-auto z-40 m-0 mt-1 w-56 rounded-lg border border-border-strong bg-surface-elevated p-2 text-xs text-ink-primary shadow-xl"
        >
          <div className="max-h-56 overflow-y-auto">
            {all.map((field) => {
              const isShown = shownIds.includes(field.id);
              return (
                <label
                  key={field.id}
                  className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1.5 text-ink-primary hover:bg-surface-hover"
                >
                  <input
                    type="checkbox"
                    checked={isShown}
                    onChange={() =>
                      props.onChange(
                        isShown
                          ? shownIds.filter((id) => id !== field.id)
                          : [...shownIds, field.id],
                      )
                    }
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span className="b4-bidi truncate">{field.label}</span>
                </label>
              );
            })}
          </div>
          <div className="mt-1 flex border-t border-border-subtle pt-1">
            <button
              type="button"
              disabled={shown.length === all.length}
              onClick={() => props.onChange(all.map((field) => field.id))}
              className={QUIET_BUTTON}
            >
              Show all
            </button>
            <button
              type="button"
              disabled={props.isDefault}
              onClick={() => props.onChange(null)}
              className={QUIET_BUTTON}
            >
              Reset
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
}

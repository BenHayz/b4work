import type { SearchFilterChip } from "@b4work/contracts/searchQuery";
import { X } from "lucide-react";
import { Pill } from "../../ui/Pill.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import type { Filters } from "./useFound.ts";

/** What to look for. Filters in the text, such as "is:open", take the place of their button. */
export function SearchFilters(props: {
  filters: Filters;
  onChange: (filters: Filters) => void;
  /** The filters in the text. */
  chips: readonly SearchFilterChip[];
  onRemoveChip: (chip: SearchFilterChip) => void;
  /** The Space whose page is open. */
  spaceName?: string;
  hasPages: boolean;
  hasHabits: boolean;
}) {
  const { filters, chips, spaceName, hasPages, hasHabits } = props;
  const isInText = (key: SearchFilterChip["key"]) => chips.some((chip) => chip.key === key);
  const change = (next: Partial<Filters>) => props.onChange({ ...filters, ...next });
  const typeOptions: Array<{ value: Filters["type"]; label: string }> = [
    { value: "all", label: "All" },
    { value: "item", label: "Items" },
    ...(hasPages ? [{ value: "page" as const, label: "Pages" }] : []),
    ...(hasHabits ? [{ value: "habit" as const, label: "Habits" }] : []),
  ];
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: prevents toolbar chrome clicks from taking focus out of the search input
    <div
      onMouseDown={(event) => event.preventDefault()}
      className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-3.5 py-2"
    >
      {(hasPages || hasHabits) && !isInText("entityType") && (
        <SegmentedControl
          label="What to look for"
          value={filters.type}
          options={typeOptions}
          onChange={(type) => change({ type })}
        />
      )}
      {!isInText("status") &&
        !isInText("statusGroup") &&
        filters.type !== "page" &&
        filters.type !== "habit" && (
          <Pill
            pressed={filters.isOpenOnly}
            onClick={() => change({ isOpenOnly: !filters.isOpenOnly })}
          >
            Open only
          </Pill>
        )}
      {spaceName && !isInText("space") && (
        <Pill
          pressed={filters.isHereOnly}
          onClick={() => change({ isHereOnly: !filters.isHereOnly })}
        >
          <span className="truncate">In {spaceName}</span>
        </Pill>
      )}
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex min-w-0 items-center gap-1 rounded-full border border-accent bg-accent/15 py-0.5 pr-1 pl-2.5 text-xs font-medium text-ink-primary"
        >
          <span className="truncate">{chip.label}</span>
          <button
            type="button"
            aria-label={`Remove the filter "${chip.label}"`}
            onClick={() => props.onRemoveChip(chip)}
            className="shrink-0 rounded-full p-1 text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

import { type LucideIcon, Plus } from "lucide-react";

export interface Addition {
  /** What it is called, such as "Time of day". */
  label: string;
  icon?: LucideIcon;
  disabled?: boolean;
  add: () => void;
}

/** What an item can have and doesn't have yet. */
export function AddParts(props: { additions: readonly Addition[] }) {
  if (props.additions.length === 0) return null;
  return (
    <fieldset aria-label="Add to this item" className="-mx-1.5 mt-1 flex flex-wrap">
      {props.additions.map(({ label, icon: Icon = Plus, disabled, add }) => (
        <button
          key={label}
          type="button"
          aria-label={`Add ${label[0]?.toLowerCase()}${label.slice(1)}`}
          disabled={disabled}
          onClick={add}
          className="inline-flex max-w-full items-center gap-1 rounded px-1.5 py-1 text-xs text-ink-muted outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 pointer-coarse:py-2"
        >
          <Icon className="h-3 w-3 shrink-0" />
          <span className="truncate">{label}</span>
        </button>
      ))}
    </fieldset>
  );
}

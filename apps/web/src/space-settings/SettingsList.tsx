import { ArrowDown, ArrowUp, Pencil, Trash2 } from "lucide-react";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";

export interface SettingsRow {
  id: string;
  name: string;
  /** Of the dot in front of the name. */
  color?: string;
  detail?: string;
  /** What else can be done with it. */
  actions?: readonly MenuEntry[];
  onEdit: () => void;
  /** Where the order counts: gives it another place, counted from 0. */
  onMove?: (place: number) => void;
  onDelete: () => void;
  /** There is something to answer before it goes. */
  asksToDelete?: boolean;
}

/** What a Space has of one kind, such as its labels. A click on one opens it. */
export function SettingsList({ rows }: { rows: readonly SettingsRow[] }) {
  return (
    <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
      {rows.map(({ id, name, color, detail, actions = [], onEdit, onMove, ...row }, place) => (
        <li
          key={id}
          className="flex items-center gap-1 pr-2 first:rounded-t-md last:rounded-b-md hover:bg-surface-hover/50"
        >
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={onEdit}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-2.5 pl-3.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          >
            {color && (
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
            )}
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5">
              <span className="b4-bidi min-w-0 break-words text-sm text-ink-primary">{name}</span>
              {detail && (
                <span className="b4-bidi min-w-0 truncate text-xs text-ink-secondary">
                  {detail}
                </span>
              )}
            </span>
          </button>
          <Menu
            label={`Actions for "${name}"`}
            groups={[
              { entries: [{ label: "Edit...", icon: Pencil, onSelect: onEdit }, ...actions] },
              {
                entries: onMove
                  ? [
                      {
                        label: "Move up",
                        icon: ArrowUp,
                        disabled: place === 0,
                        onSelect: () => onMove(place - 1),
                      },
                      {
                        label: "Move down",
                        icon: ArrowDown,
                        disabled: place === rows.length - 1,
                        onSelect: () => onMove(place + 1),
                      },
                    ]
                  : [],
              },
              {
                entries: [
                  {
                    label: row.asksToDelete ? "Delete..." : "Delete",
                    icon: Trash2,
                    danger: true,
                    onSelect: row.onDelete,
                  },
                ],
              },
            ]}
          />
        </li>
      ))}
    </ul>
  );
}

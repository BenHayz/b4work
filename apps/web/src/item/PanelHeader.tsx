import { X } from "lucide-react";
import type { ReactNode } from "react";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";

/** The top of the item panel. The way to close it is there right away, whatever else still loads. */
export function PanelHeader(props: {
  /** Where the item is. */
  place?: ReactNode;
  /** What can be done with it. */
  children?: ReactNode;
  onClose: () => void;
}) {
  return (
    <header className="b4-moves-window flex min-h-12 items-center gap-1 border-b border-border-subtle py-2 pr-3 pl-4">
      <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-ink-secondary">
        {props.place}
      </div>
      {props.children}
      <button
        type="button"
        aria-label="Close the item"
        title="Close (Esc)"
        onClick={props.onClose}
        className={TOOL_BUTTON}
      >
        <X className="h-4 w-4" />
      </button>
    </header>
  );
}

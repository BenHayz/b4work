import { ArrowLeft } from "lucide-react";
import { type RefObject, useId } from "react";
import { clearTrackedEditableField } from "../lib/shortcutState.ts";
import { DateField } from "./DateField.tsx";
import { FIELD } from "./fieldStyles.ts";

/** Inline date picker opened by "Pick a day…" in Snooze and the item menu. */
export function PickDayPanel(props: {
  /** The day the item is already on, or empty. */
  value: string;
  /** Set while the enclosing popover is dismissing so a synchronous blur never commits. */
  discardingRef: RefObject<boolean>;
  onSelectDate: (dateKey: string) => void;
  onBack: () => void;
}) {
  const { value, discardingRef, onSelectDate, onBack } = props;
  const inputId = useId();
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: stops row clicks from bubbling out of the popover
    // biome-ignore lint/a11y/noStaticElementInteractions: container click guard inside a dialog popover
    <div className="space-y-1.5 p-2" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label="Back"
          title="Back"
          onPointerDown={() => {
            discardingRef.current = true;
          }}
          onMouseDown={(e) => {
            e.preventDefault();
            discardingRef.current = true;
          }}
          onClick={(e) => {
            e.stopPropagation();
            discardingRef.current = true;
            clearTrackedEditableField();
            onBack();
          }}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <label htmlFor={inputId} className="text-[11px] font-medium text-ink-secondary">
          Pick a day
        </label>
      </div>
      <DateField
        id={inputId}
        value={value}
        opensItself
        onCommit={(dateKey) => {
          if (discardingRef.current || !dateKey) return;
          onSelectDate(dateKey);
        }}
        className={FIELD}
      />
    </div>
  );
}

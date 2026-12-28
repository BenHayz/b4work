import type { LucideIcon } from "lucide-react";
import { useId } from "react";

/** A few choices side by side, of which one is picked. */
export function SegmentedControl<Value extends string>(props: {
  label: string;
  value: Value;
  options: ReadonlyArray<{ value: Value; label: string; icon?: LucideIcon }>;
  onChange: (next: Value) => void;
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <fieldset
      aria-label={props.label}
      disabled={props.disabled}
      className={`flex w-fit min-w-0 max-w-full flex-wrap rounded-lg border border-border-subtle bg-surface-card p-0.5 text-xs dark:bg-surface-base${
        props.disabled ? " opacity-50" : ""
      }`}
    >
      {props.options.map(({ value, label, icon: Icon }) => (
        <label
          key={value}
          className="relative flex max-w-full items-center gap-1.5 rounded-md px-2.5 py-1 font-medium text-ink-secondary transition-colors hover:text-ink-primary has-checked:bg-surface-elevated has-checked:text-ink-primary has-checked:shadow-xs has-checked:ring-1 has-checked:ring-border-subtle dark:has-checked:bg-surface-hover dark:has-checked:ring-border-strong/70 forced-colors:has-checked:bg-[Highlight] forced-colors:has-checked:text-[HighlightText] has-focus-visible:ring-2 has-focus-visible:ring-accent has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-surface-base"
        >
          {/* Covers its label, so it is what gets clicked */}
          <input
            type="radio"
            name={name}
            value={value}
            disabled={props.disabled}
            checked={props.value === value}
            onChange={() => props.onChange(value)}
            className={`absolute inset-0 appearance-none focus-visible:outline-hidden ${
              props.disabled ? "cursor-not-allowed" : "cursor-pointer"
            }`}
          />
          {Icon && <Icon className="h-3.5 w-3.5" />}
          {label}
        </label>
      ))}
    </fieldset>
  );
}

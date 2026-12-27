import { Search, X } from "lucide-react";
import type { Ref } from "react";

/** Searches what is on the page as someone types. */
export function SearchField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Says what the button clears, when that isn't clear from the page. */
  clearLabel?: string;
  /** Takes all the room there is. */
  fill?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className={`relative min-w-40 flex-1 ${props.fill ? "" : "sm:max-w-60"}`}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
      <input
        ref={props.inputRef}
        type="search"
        dir="auto"
        maxLength={200}
        aria-label={props.label}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder ?? "Search items…"}
        className="w-full rounded-lg border border-border-subtle bg-surface-card py-1.5 pr-7 pl-8 text-xs text-ink-primary placeholder:text-ink-muted transition-colors focus-visible:outline-hidden hover:border-border-strong focus-visible:border-accent [&::-webkit-search-cancel-button]:hidden"
      />
      {props.value && (
        <button
          type="button"
          aria-label={props.clearLabel ?? "Clear search"}
          onClick={() => props.onChange("")}
          className="absolute top-1/2 right-1 -translate-y-1/2 rounded p-1 text-ink-secondary hover:text-ink-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

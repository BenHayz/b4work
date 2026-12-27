import type { ReactNode } from "react";

/** One of several choices that need a sentence to explain them. */
export function ChoiceCard(props: {
  /** The same for all the choices that belong together. */
  name: string;
  title: ReactNode;
  description: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <label className="flex cursor-pointer gap-3 rounded-[10px] border border-border-subtle bg-surface-card p-3.5 transition-colors hover:border-border-strong has-checked:border-accent has-checked:bg-accent/10 forced-colors:has-checked:border-2 forced-colors:has-checked:border-[Highlight] has-focus-visible:ring-2 has-focus-visible:ring-accent">
      <input
        type="radio"
        name={props.name}
        checked={props.checked}
        onChange={props.onSelect}
        className="mt-0.5 h-4 w-4 shrink-0 accent-accent focus-visible:outline-hidden"
      />
      <span>
        <span className="block text-sm font-medium text-ink-primary">{props.title}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-ink-secondary">
          {props.description}
        </span>
      </span>
    </label>
  );
}

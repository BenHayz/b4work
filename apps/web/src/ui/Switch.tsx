export function Switch(props: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-base disabled:cursor-not-allowed disabled:opacity-40 forced-colors:border ${
        props.checked ? "bg-accent" : "bg-border-strong"
      } ${
        props.disabled
          ? "forced-colors:border-[GrayText] forced-colors:bg-[ButtonFace]"
          : props.checked
            ? "forced-colors:border-[Highlight] forced-colors:bg-[Highlight]"
            : "forced-colors:border-[ButtonText] forced-colors:bg-[ButtonFace]"
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform forced-colors:border-2 ${
          props.checked
            ? "translate-x-4.5 forced-colors:translate-x-[calc(1.125rem-1px)]"
            : "translate-x-1 forced-colors:translate-x-[calc(0.25rem-1px)]"
        } ${
          props.disabled
            ? "forced-colors:border-[GrayText] forced-colors:bg-[GrayText]"
            : props.checked
              ? "forced-colors:border-[HighlightText] forced-colors:bg-[HighlightText]"
              : "forced-colors:border-[ButtonText] forced-colors:bg-[ButtonText]"
        }`}
      />
    </button>
  );
}

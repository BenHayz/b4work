const BUTTON =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-base disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

export const PRIMARY_BUTTON = `${BUTTON} bg-accent text-white hover:bg-accent-hover forced-colors:border forced-colors:border-[ButtonBorder]`;
export const SECONDARY_BUTTON = `${BUTTON} border border-border-subtle bg-surface-card text-ink-primary hover:border-border-strong hover:bg-surface-hover`;
/** For a button in a toolbar, pressed or not. */
export const TOOL_BUTTON =
  "inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 py-1 text-xs text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent aria-pressed:bg-accent/20 aria-pressed:text-ink-primary forced-colors:aria-pressed:border forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText] disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-9 pointer-coarse:min-w-9";
/** For a button that many rows repeat. */
export const QUIET_BUTTON = `${BUTTON} text-ink-secondary hover:bg-surface-hover hover:text-ink-primary`;

/** A key to press, the way it looks on a keyboard. */
export function Key({ children }: { children: string }) {
  return (
    <kbd className="min-w-5 rounded-md border border-border-subtle bg-surface-card px-1.5 py-0.5 text-center font-mono text-[10px] leading-4 text-ink-muted">
      {children}
    </kbd>
  );
}

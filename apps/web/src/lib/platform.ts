/** Shortcuts use ⌘ on Apple devices and Ctrl everywhere else, so labels have to follow. */
export function isApplePlatform(
  nav: Pick<Navigator, "platform" | "userAgent"> | undefined = globalThis.navigator,
): boolean {
  return /mac|iphone|ipad|ipod/i.test(`${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`);
}

/** `shortcutLabel("K")` is "⌘K" on a Mac and "Ctrl+K" elsewhere. */
export function shortcutLabel(key: string, options: { shift?: boolean } = {}): string {
  if (isApplePlatform()) return `⌘${options.shift ? "⇧" : ""}${key}`;
  return `Ctrl+${options.shift ? "Shift+" : ""}${key}`;
}

/** For words that can also stand inside a sentence, such as "today". */
export function capitalize(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "1 page", "3 pages". Only for words that take an s. */
export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** "3 items, 2 pages, and 1 habit", without what there is none of. */
export function describeCounts(
  counts: ReadonlyArray<readonly [count: number | undefined, noun: string]>,
): string {
  const parts = counts.flatMap(([count, noun]) => (count ? [countOf(count, noun)] : []));
  return new Intl.ListFormat("en").format(parts);
}

/** "552 KB", "1.4 MB", or "1.8 GB", matching Settings → Backups. */
export function formatByteSize(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe === 0) return "0 KB";
  const gigabytes = safe / (1024 * 1024 * 1024);
  if (gigabytes >= 1) return `${gigabytes.toFixed(1)} GB`;
  const megabytes = safe / (1024 * 1024);
  return megabytes < 1 ? `${Math.ceil(safe / 1024)} KB` : `${megabytes.toFixed(1)} MB`;
}

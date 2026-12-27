const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true });

/** Compares display names in natural Unicode order (case- and accent-grouped, with numeric ordering). */
export function compareNames(a: string, b: string): number {
  return NAME_COLLATOR.compare(a, b);
}

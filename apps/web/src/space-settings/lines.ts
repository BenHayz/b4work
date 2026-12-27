/** What someone typed into a list with one thing per line. */
export function readLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** What has to change before such a list can be saved. */
export function checkLines(
  lines: readonly string[],
  limits: { most: number; longest: number },
): string | null {
  const { most, longest } = limits;
  if (lines.length > most) return `There is room for ${most} lines, and these are ${lines.length}.`;
  const tooLong = lines.find((line) => line.length > longest);
  return tooLong ? `“${tooLong.slice(0, 40)}…” is longer than ${longest} letters.` : null;
}

/** Whether a version such as "1.6.0" came out before another one. */
export function isOlder(version: string, than: string): boolean {
  const parts = version.split(".").map(Number);
  const others = than.split(".").map(Number);
  const first = parts.findIndex((part, index) => part !== others[index]);
  return first !== -1 && (parts[first] ?? 0) < (others[first] ?? 0);
}

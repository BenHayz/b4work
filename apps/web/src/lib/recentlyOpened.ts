import { readStored, writeStored } from "./useStoredState.ts";

const KEY = "b4work-recent";
const MOST = 20;

/** The items and pages that were open in this browser, the last one first. */
export function readRecentlyOpened(): string[] {
  const stored = readStored(KEY);
  return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
}

export function rememberOpened(id: string): void {
  const others = readRecentlyOpened().filter((each) => each !== id);
  writeStored(KEY, [id, ...others].slice(0, MOST));
}

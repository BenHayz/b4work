import { useState } from "react";

/** What this browser remembers under a key. Older versions of the app stored plain text. */
export function readStored(key: string): unknown {
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(key);
    return stored === null ? null : JSON.parse(stored);
  } catch {
    return stored;
  }
}

/** Remembers a value, or forgets it when it is `null`. */
export function writeStored(key: string, value: unknown): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // A full or blocked storage only means that the choice is not remembered
  }
}

/** State that this browser remembers. `read` makes sure that what comes back is still valid. */
export function useStoredState<T>(
  key: string,
  read: (stored: unknown) => T,
): [value: T, setValue: (next: T) => void] {
  const [value, setValue] = useState(() => read(readStored(key)));
  return [
    value,
    (next) => {
      writeStored(key, next);
      setValue(next);
    },
  ];
}

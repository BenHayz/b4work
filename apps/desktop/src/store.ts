import { readFileSync, writeFileSync } from "node:fs";
import { USUAL_ADD_KEYS } from "@b4work/contracts/desktop";

/** What the app remembers itself. All else is in B4Work. */
interface Stored {
  addKeys: string | null;
  /** The choice in B4Work, so that the window has its color before the page is there. */
  theme: "system" | "light" | "dark";
}

const USUAL: Stored = { addKeys: USUAL_ADD_KEYS, theme: "system" };

export function openStore(file: string) {
  let stored = USUAL;
  try {
    stored = { ...USUAL, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    // The first start, or a file that got damaged
  }
  return {
    read: () => stored,
    change(change: Partial<Stored>): void {
      const text = JSON.stringify({ ...stored, ...change }, null, 2);
      if (text === JSON.stringify(stored, null, 2)) return; // Every page says its theme
      stored = JSON.parse(text);
      writeFileSync(file, `${text}\n`);
    },
  };
}

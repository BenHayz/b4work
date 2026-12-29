import { readFileSync, writeFileSync } from "node:fs";
import {
  isMenuBarBadgeMode,
  type MenuBarBadgeMode,
  USUAL_ADD_KEYS,
} from "@b4work/contracts/desktop";
import { isValidAccelerator } from "./validation.ts";

/** What the app remembers itself. All else is in B4Work. */
export interface Stored {
  addKeys: string | null;
  /** The choice in B4Work, so that the window has its color before the page is there. */
  theme: "system" | "light" | "dark";
  /** What the number beside the menu bar icon counts when no focus timer runs. */
  menuBarBadge: MenuBarBadgeMode;
}

const USUAL: Stored = { addKeys: USUAL_ADD_KEYS, theme: "system", menuBarBadge: "waiting" };

function normalizeStored(raw: unknown): Stored {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const addKeys =
    data.addKeys === null ? null : isValidAccelerator(data.addKeys) ? data.addKeys : USUAL.addKeys;
  const theme =
    data.theme === "system" || data.theme === "light" || data.theme === "dark"
      ? data.theme
      : USUAL.theme;
  const menuBarBadge = isMenuBarBadgeMode(data.menuBarBadge)
    ? data.menuBarBadge
    : USUAL.menuBarBadge;
  return { addKeys, theme, menuBarBadge };
}

export function openStore(file: string) {
  let stored = USUAL;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    stored = normalizeStored(raw);
    // Persist sanitized settings if malformed stored `addKeys` had to be repaired.
    if (
      raw &&
      typeof raw === "object" &&
      "addKeys" in raw &&
      (raw as Record<string, unknown>).addKeys !== stored.addKeys
    ) {
      try {
        writeFileSync(file, `${JSON.stringify(stored, null, 2)}\n`);
      } catch {
        // Read-only or unavailable directory; keep the normalized in-memory value
      }
    }
  } catch {
    // The first start, or a file that got damaged
  }
  return {
    read: () => stored,
    change(change: Partial<Stored>): void {
      const next = normalizeStored({ ...stored, ...change });
      const text = JSON.stringify(next, null, 2);
      if (text === JSON.stringify(stored, null, 2)) return; // Every page says its theme
      stored = next;
      writeFileSync(file, `${text}\n`);
    },
  };
}

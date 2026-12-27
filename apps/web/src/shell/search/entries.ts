import { fitOf, hasWords, searchWords } from "@b4work/contracts/searchWords";
import type { ReactNode } from "react";

/** One thing that the search window offers: to go to, to open, to do or to add. */
export interface Entry {
  /** Stays the same while someone types, so that what they picked stays picked. */
  id: string;
  kind: "place" | "action" | "thing" | "add" | "more";
  name: string;
  /** Parent item name for subtasks, shown next to the title rather than in the narrow right column. */
  parentName?: string;
  /** Says more about it, such as what it is a part of, or where something new goes. */
  detail?: string;
  /** Other words that people may look for. */
  words?: string;
  /** What does the same without this window, to press one after the other. */
  keys?: readonly string[];
  icon: ReactNode;
  isDone?: boolean;
  /** One of many that are alike, so it comes after the others. */
  isMinor?: boolean;
  /** The words around what was found, when the name doesn't have them. */
  excerpt?: { from?: string; text: string };
  /** What was understood of the text for something new. */
  details?: ReactNode;
  badges?: ReactNode;
  /** What Enter does together with ⌘ or Ctrl. */
  alternative?: { name: string; run: () => void };
  run: () => void;
}

export interface EntryGroup {
  id: string;
  /** Without one, screen readers still need to know what this is. */
  heading: { text: string; isHidden?: boolean };
  entries: readonly Entry[];
  /** Takes the place of the entries, or comes after them. */
  note?: ReactNode;
}

/** At equal names: going somewhere is what people do most, and changing something the least. */
const FIRST_KINDS: Entry["kind"][] = ["place", "thing", "action"];

/** What someone calls by its name. It shows first, without waiting for the server. */
export function pickByName(entries: readonly Entry[], typed: string): Entry[] {
  if (searchWords(typed).length === 0) return [];
  return entries
    .flatMap((entry) => {
      const fit = fitOf(entry.name, typed);
      // A word somewhere in the name of an action is no reason to do it
      const isMeant = entry.kind === "action" ? fit < 2 && typed.length > 1 : fit < 3;
      return isMeant && !entry.isMinor ? [{ entry, fit }] : [];
    })
    .sort(
      (a, b) =>
        a.fit - b.fit || FIRST_KINDS.indexOf(a.entry.kind) - FIRST_KINDS.indexOf(b.entry.kind),
    )
    .slice(0, 4)
    .map(({ entry }) => entry);
}

/** What these words describe in some other way. */
export function pickByWords(entries: readonly Entry[], typed: string): Entry[] {
  const words = searchWords(typed);
  if (words.length === 0 || typed.length < 2) return [];
  return entries
    .filter(
      ({ name, detail = "", words: others = "", isMinor }) =>
        hasWords(`${name} ${detail} ${others}`, words) &&
        // The name of a Space alone would bring up everything in it
        (!isMinor || words.some((word) => hasWords(name, [word]))),
    )
    .sort(
      (a, b) =>
        Number(Boolean(a.isMinor)) - Number(Boolean(b.isMinor)) ||
        fitOf(a.name, typed) - fitOf(b.name, typed),
    )
    .slice(0, 6);
}

/** Every entry only once, where it comes first. */
export function withoutRepeats(entries: readonly Entry[], before: readonly Entry[] = []): Entry[] {
  const seen = new Set(before.map(({ id }) => id));
  return entries.filter(({ id }) => {
    const isNew = !seen.has(id);
    seen.add(id);
    return isNew;
  });
}

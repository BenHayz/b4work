import type { FieldDefinition } from "@b4work/contracts";
import { useState } from "react";

/** What stays out of the way until an item uses it, or someone asks for it. */
export type PartName =
  | "subtasks"
  | "links"
  | "labels"
  | "estimate"
  | "time"
  | "repeat"
  | "cycle"
  | "note"
  | "agent";

export interface OptionalKeys<Key extends string = string> {
  has: (name: Key) => boolean;
  /** Whether someone has just asked for it. Then it gets the keyboard. */
  isNew: (name: Key) => boolean;
  add: (name: Key) => void;
}

export type Parts = OptionalKeys<PartName>;

/** Once shown, a part stays until the panel closes, so that clearing a value doesn't move the rest. */
export function useParts(inUse: Readonly<Record<PartName, boolean>>): Parts {
  const activeKeys = (Object.keys(inUse) as PartName[]).filter((name) => inUse[name]);
  return useOptionalKeys(activeKeys);
}

/** Same stay-open behavior for dynamic keys, such as custom fields on a subtask. */
export function useOptionalKeys<Key extends string>(activeKeys: readonly Key[]): OptionalKeys<Key> {
  const [shown, setShown] = useState<readonly Key[]>([]);
  const [newest, setNewest] = useState<Key | null>(null);

  const appeared = activeKeys.filter((key) => !shown.includes(key));
  if (appeared.length > 0) setShown([...shown, ...appeared]);

  return {
    has: (key) => activeKeys.includes(key) || shown.includes(key),
    isNew: (key) => newest === key,
    add: (key) => {
      setShown((before) => (before.includes(key) ? before : [...before, key]));
      setNewest(key);
    },
  };
}

/** Whether a custom field currently holds a value on an item. */
export function hasCustomFieldValue(def: FieldDefinition, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  switch (def.type) {
    case "checkbox":
      return value === true;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "rating":
      return typeof value === "number" && value > 0;
    default:
      return typeof value === "string" ? value.trim().length > 0 : Boolean(value);
  }
}

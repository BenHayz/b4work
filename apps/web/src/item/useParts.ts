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

export interface Parts {
  has: (name: PartName) => boolean;
  /** Whether someone has just asked for it. Then it gets the keyboard. */
  isNew: (name: PartName) => boolean;
  add: (name: PartName) => void;
}

/** Once shown, a part stays until the panel closes, so that clearing a value doesn't move the rest. */
export function useParts(inUse: Readonly<Record<PartName, boolean>>): Parts {
  const [shown, setShown] = useState<readonly PartName[]>([]);
  const [newest, setNewest] = useState<PartName | null>(null);

  const appeared = (Object.keys(inUse) as PartName[]).filter(
    (name) => inUse[name] && !shown.includes(name),
  );
  if (appeared.length > 0) setShown([...shown, ...appeared]);

  return {
    has: (name) => inUse[name] || shown.includes(name),
    isNew: (name) => newest === name,
    add: (name) => {
      setShown((before) => [...before, name]);
      setNewest(name);
    },
  };
}

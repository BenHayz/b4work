import type { BootstrapPayload, Item } from "@b4work/contracts";
import type { ItemActions } from "../lib/useItemActions.ts";
import type { ItemChange } from "../lib/useItemMutations.ts";
import type { ItemPlace } from "./useItemPlace.ts";

/** What every part of the item panel works with. */
export interface PartProps {
  item: Item;
  place: ItemPlace;
  bootstrap: BootstrapPayload;
  /** Changes with a message that offers to undo them. */
  actions: ItemActions;
  /** Changes it without one, because everyone can see what has changed. */
  save: (change: ItemChange) => Promise<void>;
}

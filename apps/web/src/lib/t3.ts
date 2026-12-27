import type { Item } from "@b4work/contracts";
import { createContext, useContext } from "react";

/** What someone can do in T3 Code, an app where agents run, each in a chat of its own. */
export interface T3 {
  /** Whether people can start agents there. It is off until they switch it on in the settings. */
  isOn: boolean;
  /** Whether an agent could start on the item. */
  canStart: (item: Item) => boolean;
  /** Whether one is on its way. That takes a few seconds. */
  isStarting: (item: Item) => boolean;
  /**
   * Starts one in the background, and tells what becomes of it. It asks where first if B4Work
   * can't tell, if an agent has the item already, or if it should.
   */
  start: (
    item: Item,
    options?: {
      asksWhere?: boolean;
      /** Saves what someone has just written, so that the agent reads it too. */
      saveText?: () => Promise<void>;
    },
  ) => void;
  /** Whether the item has a chat, as long as it is open. */
  hasChat: (item: Item) => boolean;
  /** Whether the item has a reply still waiting to reach T3 Code. */
  hasWaitingReply: (item: Item) => boolean;
  /** Shows the chat of the item in T3 Code. */
  openChat: (item: Item) => void;
}

export const T3_OFF: T3 = {
  isOn: false,
  canStart: () => false,
  isStarting: () => false,
  start: () => {},
  hasChat: () => false,
  hasWaitingReply: () => false,
  openChat: () => {},
};

export const T3Context = createContext(T3_OFF);

export const useT3 = (): T3 => useContext(T3Context);

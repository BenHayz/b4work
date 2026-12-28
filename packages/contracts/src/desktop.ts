// What the desktop app and the pages in its windows tell each other. A page finds the app under
// `window.b4workDesktop`, which isn't there in a browser.

/**
 * What the menus of the app ask a page for, or an item to open. The small window for a new item
 * gets "add" whenever it opens.
 */
export type DesktopCommand =
  | "add"
  | "search"
  | "find"
  | "findNext"
  | "findPrevious"
  | "sidebar"
  | "help"
  | "settings"
  | { item: string };

export interface DesktopFindResult {
  activeMatch: number;
  matches: number;
}

export interface DesktopSettings {
  /** Whether the app opens at login. "blocked" while the user still has to allow it in macOS. */
  atLogin: "on" | "off" | "blocked";
  /** What to press in any app to add an item, written like `USUAL_ADD_KEYS`. Null for nothing. */
  addKeys: string | null;
  /** Another app has these keys already. */
  areAddKeysTaken: boolean;
}

/** What to change, and the rest stays as it is. */
export interface DesktopSettingsChange {
  opensAtLogin?: boolean;
  addKeys?: string | null;
}

/** B for B4Work. Neither macOS nor common apps use these keys for something else. */
export const USUAL_ADD_KEYS = "Control+Command+B";

export interface DesktopApp {
  /** Brings the window of this page to the front, also after someone closed it. */
  showWindow(): Promise<void>;
  /** Says in the menu bar how much waits for the user. */
  showCount(count: number): Promise<void>;
  /** Gives menus and windows of the system the same colors as the page. */
  setTheme(theme: "system" | "light" | "dark"): Promise<void>;
  /** Starts B4Work when it isn't running any more. */
  start(): Promise<void>;
  /** Renews the desktop app's browser session cookie from the local daemon token. */
  renewSession(): Promise<boolean>;
  readSettings(): Promise<DesktopSettings>;
  changeSettings(change: DesktopSettingsChange): Promise<DesktopSettings>;
  /** Puts the small window for a new item away. */
  closeAddWindow(): Promise<void>;
  /** Opens an item in the usual window, from the small one. */
  openItem(itemId: string): Promise<void>;
  /** Finds text on the open page in this window. `isNew` starts a new search; false steps to the next match. */
  findInPage(text: string, options?: { forward?: boolean; isNew?: boolean }): Promise<void>;
  /** Clears find-in-page highlights in this window. */
  stopFindInPage(): Promise<void>;
  /** Opens a folder dialog on this window, returning the chosen path or null when canceled. */
  pickFolder(mode?: "copy" | "browse"): Promise<string | null>;
  /** Listens to what the app asks for. Returns how to stop. */
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  /** Listens to match counts from `findInPage`. Returns how to stop. */
  onFindResult(listener: (result: DesktopFindResult) => void): () => void;
}

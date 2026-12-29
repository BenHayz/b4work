import { join } from "node:path";
import {
  type DesktopGoPlace,
  type DesktopMenuBarState,
  formatMenuBarFocusDisplay,
  formatMenuBarTrayTitle,
  type MenuBarBadgeMode,
} from "@b4work/contracts/desktop";
import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  powerMonitor,
  Tray,
} from "electron";
import {
  buildDockMenuItems,
  buildGoMenuItems,
  buildHelpMenuItems,
  buildTrayMenuItems,
  EMPTY_MENU_BAR_STATE,
} from "./menuTemplates.ts";
import type { Windows } from "./windows.ts";

/** The menu at the top of the screen, including a live `Go` menu of enabled pages and Spaces. */
export function createAppMenu(windows: Windows) {
  const pageInFront = () => BrowserWindow.getFocusedWindow()?.webContents;
  let lastPlacesKey = "";

  function build(places: readonly DesktopGoPlace[]): void {
    const template: MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { label: "Settings…", accelerator: "Command+,", click: () => windows.send("settings") },
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          { label: "Add an Item…", accelerator: "Command+N", click: () => windows.send("add") },
          { label: "New Window", accelerator: "Shift+Command+N", click: windows.openAnother },
          { type: "separator" },
          { label: "Open in Browser", click: windows.openInBrowser },
          { label: "Print…", accelerator: "Command+P", click: () => pageInFront()?.print() },
          { type: "separator" },
          { role: "close" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { label: "Undo", accelerator: "Command+Z", click: () => windows.undo() },
          { label: "Redo", accelerator: "Shift+Command+Z", click: () => windows.redo() },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { role: "selectAll" },
          { type: "separator" },
          { label: "Find…", accelerator: "Command+F", click: () => windows.send("find") },
          { label: "Find Next", accelerator: "Command+G", click: () => windows.send("findNext") },
          {
            label: "Find Previous",
            accelerator: "Shift+Command+G",
            click: () => windows.send("findPrevious"),
          },
          { type: "separator" },
          {
            label: "Speech",
            submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }],
          },
        ],
      },
      {
        label: "View",
        submenu: [
          { label: "Search…", accelerator: "Command+K", click: () => windows.send("search") },
          {
            label: "Show or Hide Sidebar",
            accelerator: "Command+\\",
            click: () => windows.send("sidebar"),
          },
          { type: "separator" },
          {
            label: "Back",
            accelerator: "Command+[",
            click: () => windows.goBack(),
          },
          {
            label: "Forward",
            accelerator: "Command+]",
            click: () => windows.goForward(),
          },
          { role: "reload" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      {
        label: "Go",
        submenu: buildGoMenuItems(places, {
          onNavigate: (target) => windows.send({ navigate: target }),
        }),
      },
      { role: "windowMenu" },
      {
        role: "help",
        submenu: buildHelpMenuItems({
          onOpenGuide: () => windows.send({ navigate: { path: "/help" } }),
          onOpenShortcuts: () => windows.send("help"),
          onOpenWhatsNew: () => windows.send({ navigate: { path: "/settings/about" } }),
          onOpenTroubleshooting: () =>
            windows.send({ navigate: { path: "/help/when-something-is-wrong" } }),
        }),
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  build([]);
  return {
    updatePlaces(places: readonly DesktopGoPlace[]): void {
      const key = JSON.stringify(places);
      if (key === lastPlacesKey) return;
      lastPlacesKey = key;
      build(places);
    },
  };
}

/** The icon in the menu bar and the Dock icon menu, kept in sync with live workspace state. */
export function createMenuBarIcon(windows: Windows, initialBadgeMode: MenuBarBadgeMode) {
  // macOS colors pictures with "Template" in their name like the rest of the menu bar
  const tray = new Tray(join(import.meta.dirname, "menuBarTemplate.png"));
  tray.setToolTip("B4Work");

  let state: DesktopMenuBarState = EMPTY_MENU_BAR_STATE;
  let addKeys: string | null = null;
  let badgeMode: MenuBarBadgeMode = initialBadgeMode;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;

  function clearFocusTimer(): void {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  }

  function render(): void {
    clearFocusTimer();
    const nowMs = Date.now();
    tray.setTitle(formatMenuBarTrayTitle(state, badgeMode, nowMs));
    tray.setContextMenu(
      Menu.buildFromTemplate(
        buildTrayMenuItems(state, {
          addKeys,
          nowMs,
          onOpenMain: windows.showMain,
          onToggleAdd: windows.toggleAdd,
          onOpenItem: (itemId) => windows.send({ item: itemId }),
          onOpenApproval: (path, search) => windows.send({ navigate: { path, search } }),
          onOpenToday: () => windows.send({ navigate: { path: "/today" } }),
          onOpenFocus: () => windows.send("focusOpen"),
          onPauseFocus: () => windows.sendQuiet("focusPause"),
          onResumeFocus: () => windows.sendQuiet("focusResume"),
          onExtendFocus5: () => windows.sendQuiet("focusExtend5"),
          onStopFocus: () => windows.sendQuiet("focusStop"),
          onOpenSettings: () => windows.send("settings"),
        }),
      ),
    );
    app.dock?.setMenu(
      Menu.buildFromTemplate(
        buildDockMenuItems(state, {
          addKeys,
          onToggleAdd: windows.toggleAdd,
          onOpenToday: () => windows.send({ navigate: { path: "/today" } }),
          onStartFocus: () => windows.sendQuiet("focusStart"),
          onPauseFocus: () => windows.sendQuiet("focusPause"),
          onResumeFocus: () => windows.sendQuiet("focusResume"),
          onStopFocus: () => windows.sendQuiet("focusStop"),
        }),
      ),
    );

    if (state.focus) {
      const { nextTickMs } = formatMenuBarFocusDisplay(state.focus, nowMs);
      if (nextTickMs !== null) {
        focusTimer = setTimeout(render, nextTickMs);
        focusTimer.unref?.();
      }
    }
  }

  const onPowerResume = (): void => {
    if (state.focus) render();
  };
  if (typeof powerMonitor?.on === "function") {
    powerMonitor.on("resume", onPowerResume);
  }

  app.on("will-quit", () => {
    clearFocusTimer();
    if (typeof powerMonitor?.off === "function") {
      powerMonitor.off("resume", onPowerResume);
    } else if (typeof powerMonitor?.removeListener === "function") {
      powerMonitor.removeListener("resume", onPowerResume);
    }
  });

  return {
    showCount(count: number): void {
      state = { ...state, waitingCount: count };
      render();
    },
    updateState(next: DesktopMenuBarState): void {
      state = next;
      render();
    },
    showAddKeys(keys: string | null): void {
      addKeys = keys;
      render();
    },
    setBadgeMode(mode: MenuBarBadgeMode): void {
      badgeMode = mode;
      render();
    },
  };
}

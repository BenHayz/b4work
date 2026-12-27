import { join } from "node:path";
import { BrowserWindow, Menu, type MenuItemConstructorOptions, Tray, app } from "electron";
import type { Windows } from "./windows.ts";

/** The menu at the top of the screen. */
export function createAppMenu(windows: Windows): void {
  const pageInFront = () => BrowserWindow.getFocusedWindow()?.webContents;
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
        { role: "undo" },
        { role: "redo" },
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
          click: () => pageInFront()?.navigationHistory.goBack(),
        },
        {
          label: "Forward",
          accelerator: "Command+]",
          click: () => pageInFront()?.navigationHistory.goForward(),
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
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [{ label: "Keyboard Shortcuts", click: () => windows.send("help") }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** The icon in the menu bar. The Dock icon has the same menu. */
export function createMenuBarIcon(windows: Windows) {
  // macOS colors pictures with "Template" in their name like the rest of the menu bar
  const tray = new Tray(join(import.meta.dirname, "menuBarTemplate.png"));
  tray.setToolTip("B4Work");
  return {
    showCount: (count: number) => tray.setTitle(count > 0 ? String(count) : ""),
    showAddKeys(keys: string | null): void {
      const add: MenuItemConstructorOptions = {
        label: "Add an Item…",
        accelerator: keys ?? undefined,
        registerAccelerator: false,
        click: windows.toggleAdd,
      };
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: "Open B4Work", click: windows.showMain },
          add,
          { type: "separator" },
          { label: "Settings…", click: () => windows.send("settings") },
          { type: "separator" },
          { label: "Quit B4Work", role: "quit" },
        ]),
      );
      app.dock?.setMenu(Menu.buildFromTemplate([add]));
    },
  };
}

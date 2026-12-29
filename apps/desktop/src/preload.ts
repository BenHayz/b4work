import type { DesktopApp, DesktopFindResult } from "@b4work/contracts/desktop";
import { contextBridge, ipcRenderer } from "electron";
import { createCommandChannel } from "./commandChannel.ts";

// Runs before the page, and gives it nothing but these few functions of the app.
// Subscribe to "command" eagerly so cold-start `b4work://` deep links sent before React mounts
// are buffered and drained once the page registers `onCommand`.
const commands = createCommandChannel(ipcRenderer);

const b4workDesktop: DesktopApp = {
  showWindow: () => ipcRenderer.invoke("showWindow"),
  showCount: (count) => ipcRenderer.invoke("showCount", count),
  updateMenuBar: (state) => ipcRenderer.invoke("updateMenuBar", state),
  setTheme: (theme) => ipcRenderer.invoke("setTheme", theme),
  start: () => ipcRenderer.invoke("start"),
  renewSession: () => ipcRenderer.invoke("renewSession"),
  readSettings: () => ipcRenderer.invoke("readSettings"),
  changeSettings: (change) => ipcRenderer.invoke("changeSettings", change),
  closeAddWindow: () => ipcRenderer.invoke("closeAddWindow"),
  openItem: (itemId) => ipcRenderer.invoke("openItem", itemId),
  findInPage: (text, options) => ipcRenderer.invoke("findInPage", text, options),
  stopFindInPage: () => ipcRenderer.invoke("stopFindInPage"),
  pickFolder: (mode) => ipcRenderer.invoke("pickFolder", mode),
  onCommand: commands.onCommand,
  onFindResult: (listener) => {
    const onMessage = (_event: unknown, result: DesktopFindResult) => listener(result);
    ipcRenderer.on("find-result", onMessage);
    return () => void ipcRenderer.off("find-result", onMessage);
  },
};

contextBridge.exposeInMainWorld("b4workDesktop", b4workDesktop);

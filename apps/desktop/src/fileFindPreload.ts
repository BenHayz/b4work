import type { DesktopFindResult } from "@b4work/contracts/desktop";
import { contextBridge, ipcRenderer } from "electron";

interface DesktopFileFindBridge {
  find(text: string, options?: { forward?: boolean; isNew?: boolean }): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
  onResult(listener: (result: DesktopFindResult) => void): () => void;
  onFocus(listener: () => void): () => void;
}

const b4workFileFind: DesktopFileFindBridge = {
  find: (text, options) => ipcRenderer.invoke("fileFindInPage", text, options),
  stop: () => ipcRenderer.invoke("stopFileFindInPage"),
  close: () => ipcRenderer.invoke("closeFileFindBar"),
  onResult: (listener) => {
    const onMessage = (_event: unknown, result: DesktopFindResult) => listener(result);
    ipcRenderer.on("file-find-result", onMessage);
    return () => void ipcRenderer.off("file-find-result", onMessage);
  },
  onFocus: (listener) => {
    const onMessage = () => listener();
    ipcRenderer.on("file-find-focus", onMessage);
    return () => void ipcRenderer.off("file-find-focus", onMessage);
  },
};

contextBridge.exposeInMainWorld("b4workFileFind", b4workFileFind);

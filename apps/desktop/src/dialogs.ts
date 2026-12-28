import { type BrowserWindow, dialog, type OpenDialogOptions } from "electron";

/** Offers something to do. True if the user wants that, and false if they rather quit. */
export async function ask(message: string, detail: string, action: string): Promise<boolean> {
  const buttons = [action, "Quit"];
  const { response } = await dialog.showMessageBox({ message, detail, buttons, cancelId: 1 });
  return response === 0;
}

/** Tells about a problem. */
export async function tell(message: string, detail: string): Promise<void> {
  await dialog.showMessageBox({ type: "warning", message, detail });
}

/** Opens the desktop app's own folder dialog on `win`, returning the path or null if canceled. */
export async function pickFolder(
  win: BrowserWindow | null,
  mode: "copy" | "browse" = "copy",
): Promise<string | null> {
  const message =
    mode === "browse"
      ? "Choose folder to look for B4Work backups"
      : "Choose folder for B4Work backup copies";
  const options: OpenDialogOptions = {
    title: message,
    message,
    properties: mode === "browse" ? ["openDirectory"] : ["openDirectory", "createDirectory"],
  };
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] ?? null;
}

/** Whether a window may close although something in it isn't saved. */
export function mayLoseChanges(win: BrowserWindow): boolean {
  const choice = dialog.showMessageBoxSync(win, {
    type: "warning",
    message: "Some of your changes aren't saved yet",
    detail: "B4Work goes on trying to save them for as long as the window is there.",
    buttons: ["Stay", "Leave Without Them"],
  });
  return choice === 1;
}

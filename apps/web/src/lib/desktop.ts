import type { DesktopApp, DesktopCommand } from "@b4work/contracts/desktop";
import { useEffect, useRef } from "react";

declare global {
  interface Window {
    /** Only there in the windows of the desktop app. */
    b4workDesktop?: DesktopApp;
  }
}

/** Does what the desktop app asks for, most often because someone chose it in a menu. */
export function useDesktopCommands(run: (command: DesktopCommand) => void): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => window.b4workDesktop?.onCommand((command) => latest.current(command)), []);
}

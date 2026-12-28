import { join } from "node:path";
import type {
  DesktopCaptureDraft,
  DesktopCommand,
  DesktopFindResult,
} from "@b4work/contracts/desktop";
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  type IpcMainInvokeEvent,
  nativeTheme,
  screen,
  shell,
  type WebContents,
} from "electron";
import { fileTitleOf, kindOf, shouldUseExplicitPageTitle } from "./addresses.ts";
import { addContextMenu } from "./contextMenu.ts";
import { mayLoseChanges } from "./dialogs.ts";

const ADD_WINDOW = { width: 620, height: 420 };

const colorBehindPages = () => (nativeTheme.shouldUseDarkColors ? "#0a0a0a" : "#f5f7f8");
/** Plain text files and transparent SVGs paint no background of their own, so file windows stay white. */
const FILE_WINDOW_BACKGROUND = "#ffffff";

/**
 * The windows of the app. The main one only hides when someone closes it: its page goes on, and
 * tells about what agents need. Every other one is gone once it's closed.
 */
export function createWindows(options: {
  /** False at login, when nobody has asked for a window yet. */
  isShown: boolean;
  /** A page that someone went to or reloaded isn't there, so B4Work has probably stopped. */
  onLost: () => void;
}) {
  /** The address of B4Work, once it runs. */
  let home = "http://127.0.0.1";
  /** From then on windows close, and nothing should start or ask something any more. */
  let isQuitting = false;
  app.on("before-quit", () => {
    isQuitting = true;
  });
  /** Standalone windows for attached files keep a light background across dark/light switches. */
  const fileWindows = new WeakSet<BrowserWindow>();
  nativeTheme.on("updated", () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!fileWindows.has(win)) win.setBackgroundColor(colorBehindPages());
    }
  });

  function createWindow(more: BrowserWindowConstructorOptions): BrowserWindow {
    const { workAreaSize } = screen.getPrimaryDisplay();
    const win = new BrowserWindow({
      width: Math.min(1280, workAreaSize.width),
      height: Math.min(860, workAreaSize.height),
      // Smaller ones are laid out for phones, where nothing leaves room for the buttons of a window
      minWidth: 640,
      minHeight: 480,
      show: false,
      backgroundColor: colorBehindPages(),
      ...more,
    });
    addContextMenu(win);
    win.webContents.setWindowOpenHandler(({ url }) => {
      open(url);
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (event) => {
      if (kindOf(event.url, home) === "page") return;
      event.preventDefault();
      open(event.url);
    });
    win.webContents.on("will-prevent-unload", (event) => {
      show(win);
      if (mayLoseChanges(win)) return event.preventDefault();
      isQuitting = false;
      setTimeout(bringBack);
    });
    return win;
  }

  /** Latest active `findInPage` request id per window, so stale results after fast typing or close are ignored. */
  const latestFindRequest = new WeakMap<WebContents, number>();

  /** A window for B4Work itself. The page makes room for the buttons that are on top of it. */
  const createPageWindow = (more: BrowserWindowConstructorOptions = {}): BrowserWindow => {
    const win = createWindow({
      titleBarStyle: "hidden",
      titleBarOverlay: { height: 52 }, // As high as the top row of the sidebar
      trafficLightPosition: { x: 19, y: 19 },
      webPreferences: { preload: join(import.meta.dirname, "preload.cjs") },
      ...more,
    });
    win.webContents.on("found-in-page", (_event, result) => {
      if (win.isDestroyed()) return;
      if (latestFindRequest.get(win.webContents) !== result.requestId) return;
      win.webContents.send("find-result", {
        activeMatch: result.activeMatchOrdinal,
        matches: result.matches,
      } satisfies DesktopFindResult);
    });
    return win;
  };

  /**
   * A window for an attached file. Someone else may have made the file, so it has nothing of the
   * app, stays on a white background so plain text and transparent drawings stay readable in dark
   * mode, and keeps the file's name as its title when the file sets none of its own.
   */
  function createFileWindow(address: string): BrowserWindow {
    const fileTitle = fileTitleOf(address);
    const win = createWindow({
      width: 960,
      backgroundColor: FILE_WINDOW_BACKGROUND,
      ...(fileTitle ? { title: fileTitle } : {}),
    });
    fileWindows.add(win);
    if (fileTitle) {
      let hasExplicitTitle = false;
      win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) hasExplicitTitle = false;
      });
      win.on("page-title-updated", (event, title, explicitSet) => {
        if (shouldUseExplicitPageTitle(title, explicitSet)) {
          hasExplicitTitle = true;
          return;
        }
        event.preventDefault();
        if (!win.isDestroyed()) win.setTitle(fileTitle);
      });
      win.webContents.on("did-finish-load", () => {
        if (!hasExplicitTitle && !win.isDestroyed()) win.setTitle(fileTitle);
      });
    }
    return win;
  }

  /** Opens an address where it belongs. */
  function open(address: string): void {
    const kind = kindOf(address, home);
    if (kind === "outside") void shell.openExternal(address);
    if (kind === "page") openIn(createPageWindow(), address);
    // Someone else may have made the file, so its window has nothing of the app
    if (kind === "file") openIn(createFileWindow(address), address);
  }

  function openIn(win: BrowserWindow, address: string): void {
    win.once("ready-to-show", () => win.show());
    win.loadURL(address).catch(() => {
      if (win.isDestroyed() || win.isVisible()) return;
      win.destroy(); // B4Work has stopped, or the file is one to save instead of to show
      show(main);
    });
  }

  function show(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore();
    win.show();
    app.focus({ steal: true });
  }

  /** Has a window hide when someone closes it, so that it's there again at once. */
  function keepWhenClosed(win: BrowserWindow): void {
    win.on("close", (event) => {
      if (isQuitting) return;
      event.preventDefault();
      if (!win.isFullScreen()) return win.hide();
      win.once("leave-full-screen", () => win.hide());
      win.setFullScreen(false);
    });
    win.on("closed", () => setTimeout(bringBack));
  }

  let isOpening = false;
  function createMain(): BrowserWindow {
    const win = createPageWindow({ name: "main", windowStatePersistence: true });
    keepWhenClosed(win);
    win.webContents.on("did-fail-load", (_event, code, _reason, address, isMainFrame) => {
      const wasReplaced = code === -3; // By another page, before it was there
      const isPage = isMainFrame && kindOf(address, home) === "page";
      if (!isPage || wasReplaced || isOpening) return;
      // Until then, what happens to this page would look like it happened to the next one
      win.webContents.once("did-stop-loading", options.onLost);
    });
    return win;
  }

  let isAddLoaded = false;
  let isAddReady = false;
  let pendingAddCommand: DesktopCommand | null = null;
  function createAdd(): BrowserWindow {
    const win = createPageWindow({
      ...ADD_WINDOW,
      type: "panel", // The app that someone works in stays in front
      frame: false,
      titleBarStyle: "default",
      titleBarOverlay: false,
      resizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
    });
    keepWhenClosed(win);
    win.on("blur", () => win.hide());
    win.webContents.on("did-finish-load", () => {
      isAddReady = true;
      if (pendingAddCommand && !win.isDestroyed()) {
        const queued = pendingAddCommand;
        pendingAddCommand = null;
        win.webContents.send("command", queued);
      }
    });
    win.webContents.on("did-fail-load", () => {
      isAddLoaded = false; // It tries again when someone wants the window
      isAddReady = false;
    });
    isAddLoaded = false;
    isAddReady = false;
    return win;
  }

  let main = createMain();
  let add = createAdd();
  function loadAdd(): void {
    if (isAddLoaded || isQuitting) return;
    isAddLoaded = true;
    isAddReady = false;
    void add.loadURL(new URL("/add", home).href).catch(() => {});
  }

  function showAddWindow(command: DesktopCommand): void {
    loadAdd();
    const { x, y, width, height } = screen.getDisplayNearestPoint(
      screen.getCursorScreenPoint(),
    ).workArea;
    add.setPosition(
      Math.round(x + (width - ADD_WINDOW.width) / 2),
      Math.round(y + (height - ADD_WINDOW.height) * 0.3),
    );
    add.show();
    if (isAddReady) {
      pendingAddCommand = null;
      add.webContents.send("command", command);
    } else {
      pendingAddCommand = command;
    }
  }

  /** Someone wanted to quit, and then stayed because of something in one window. Others are gone. */
  function bringBack(): void {
    if (isQuitting) return;
    if (main.isDestroyed()) {
      main = createMain();
      void main.loadURL(home).catch(() => {});
    }
    if (add.isDestroyed()) {
      add = createAdd();
      loadAdd();
    }
  }

  return {
    showMain: () => show(main),
    /** Makes sure that there is a window, other than the small one. */
    showAny(): void {
      const isOpen = (win: BrowserWindow) => win !== add && win.isVisible();
      if (!BrowserWindow.getAllWindows().some(isOpen)) show(main);
    },
    showWindowOf(event: IpcMainInvokeEvent): void {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) show(win);
    },
    openAnother: () => openIn(createPageWindow(), home),

    isAt: (address: string) => home === address,
    areClosing: () => isQuitting,

    /** Shows that there is something to wait for. */
    showWaiting(): void {
      if (isQuitting) return;
      void main.loadFile(join(import.meta.dirname, "waiting.html"));
      if (options.isShown) main.show();
    },

    /** Shows B4Work, now that it runs at this address. */
    async load(address: string): Promise<void> {
      home = address;
      isAddLoaded = false;
      isAddReady = false;
      isOpening = true;
      try {
        await main.loadURL(home);
      } finally {
        isOpening = false;
      }
      if (options.isShown && !main.isVisible()) main.show();
      setTimeout(loadAdd, 2_000); // Before anyone needs it, but after the page they wait for
    },

    toggleAdd(): void {
      if (add.isVisible()) {
        add.hide();
        return;
      }
      showAddWindow("add");
    },
    /** Opens the floating add window pre-filled from a `b4work://add` link without hiding it if already visible. */
    openAddWith(draft: DesktopCaptureDraft): void {
      showAddWindow({ add: draft });
    },
    hideAdd: () => add.hide(),

    /** Opens the page in front in the browser. */
    openInBrowser(): void {
      const address = BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? home;
      void shell.openExternal(kindOf(address, home) ? address : home);
    },

    /** Gives a command from a menu to the page in front, or else to the main one. */
    send(command: DesktopCommand): void {
      const inFront = BrowserWindow.getFocusedWindow();
      const isPage = inFront && kindOf(inFront.webContents.getURL(), home) === "page";
      const win = isPage && inFront !== add ? inFront : main;
      show(win);
      win.webContents.send("command", command);
    },

    /** Sends a command to the hidden or visible main window without stealing focus from other apps. */
    sendQuiet(command: DesktopCommand): void {
      if (!main.isDestroyed()) {
        main.webContents.send("command", command);
      }
    },

    /** Runs `findInPage` for the requesting window and tracks its latest request id. */
    findInPage(
      event: IpcMainInvokeEvent,
      text: string,
      options?: { forward?: boolean; isNew?: boolean },
    ): void {
      if (event.sender.isDestroyed()) return;
      if (!text) {
        latestFindRequest.delete(event.sender);
        event.sender.stopFindInPage("clearSelection");
        return;
      }
      const requestId = event.sender.findInPage(text, {
        forward: options?.forward ?? true,
        // Electron's findNext: true begins a new search; false advances through the current matches
        findNext: options?.isNew ?? false,
      });
      latestFindRequest.set(event.sender, requestId);
    },

    /** Clears find-in-page highlights and invalidates any in-flight match updates. */
    stopFindInPage(event: IpcMainInvokeEvent): void {
      latestFindRequest.delete(event.sender);
      if (!event.sender.isDestroyed()) event.sender.stopFindInPage("clearSelection");
    },

    /** Whether a message comes from a page of B4Work, and not from something inside of it. */
    isFromPage({ senderFrame }: IpcMainInvokeEvent): boolean {
      return Boolean(
        senderFrame && !senderFrame.parent && kindOf(senderFrame.url, home) === "page",
      );
    },
  };
}
export type Windows = ReturnType<typeof createWindows>;

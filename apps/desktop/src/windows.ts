import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
  type Session,
  screen,
  session,
  shell,
  type WebContents,
  type WebPreferences,
} from "electron";
import {
  canNavigateHistory,
  decideNavigation,
  fileTitleOf,
  isAllowedFileSessionRequest,
  kindOf,
  originOf,
  shouldUseExplicitPageTitle,
} from "./addresses.ts";
import { addContextMenu } from "./contextMenu.ts";
import { createCrashTracker } from "./crashRecovery.ts";
import { ask, mayLoseChanges } from "./dialogs.ts";

const ADD_WINDOW = { width: 620, height: 420 };
const FILE_FIND_BAR = { width: 320, height: 44 };
const WAITING_PAGE = join(import.meta.dirname, "waiting.html");
const FILE_FIND_PAGE = join(import.meta.dirname, "fileFind.html");
const FILE_FIND_PAGE_URL = pathToFileURL(FILE_FIND_PAGE).href;

/** Explicit hardened renderer settings enforced on every BrowserWindow. */
export const HARDENED_WEB_PREFERENCES: Readonly<WebPreferences> = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webSecurity: true,
};

/** Non-persistent partition isolating untrusted attachment windows from the authenticated app session. */
export const FILE_WINDOW_PARTITION = "b4work-file";
/** Non-persistent partition isolating the tiny find bar attached to standalone file windows. */
export const FILE_FIND_BAR_PARTITION = "b4work-file-find";

const WINDOW_LOCAL_COMMANDS = new Set<DesktopCommand>([
  "add",
  "find",
  "findNext",
  "findPrevious",
  "search",
  "sidebar",
]);

const colorBehindPages = () => (nativeTheme.shouldUseDarkColors ? "#0a0a0a" : "#f5f7f8");
/** Plain text files and transparent SVGs paint no background of their own, so file windows stay white. */
const FILE_WINDOW_BACKGROUND = "#ffffff";

function isAbortedNavigationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { code?: unknown; errno?: unknown };
  return record.code === "ERR_ABORTED" || record.errno === -3 || record.code === -3;
}

function loadWaitingFile(win: BrowserWindow): void {
  try {
    void Promise.resolve(win.loadFile(WAITING_PAGE)).catch((err: unknown) => {
      if (isAbortedNavigationError(err)) return;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[b4work-desktop] failed to load waiting screen: ${message}`);
    });
  } catch (err) {
    if (isAbortedNavigationError(err)) return;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[b4work-desktop] failed to load waiting screen: ${message}`);
  }
}

function openExternalSafely(address: string): void {
  try {
    void Promise.resolve(shell.openExternal(address)).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[b4work-desktop] failed to open external URL: ${message}`);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[b4work-desktop] failed to open external URL: ${message}`);
  }
}

function rebasePageUrl(previousUrl: string, newHome: string): string {
  if (!previousUrl || !URL.canParse(previousUrl)) return newHome;
  try {
    const parsed = new URL(previousUrl);
    return new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, newHome).href;
  } catch {
    return newHome;
  }
}

/**
 * The windows of the app. The main one only hides when someone closes it: its page goes on, and
 * tells about what agents need. Every other one is gone once it's closed.
 */
export function createWindows(options: {
  /** False at login, when nobody has asked for a window yet. */
  isShown: boolean;
  /** A page that someone went to or reloaded isn't there, so B4Work has probably stopped. */
  onLost: () => void;
  /** Optional browser sign-in handoff resolver for `File → Open in Browser`. */
  resolveBrowserUrl?: (url: string) => Promise<string>;
}) {
  /** The address of B4Work, once it runs; null until `load()` resolves the live daemon URL. */
  let home: string | null = null;
  /** Whether the main window has already been shown once for this launch (so reconnects stay quiet if hidden). */
  let hasShownInitialMain = false;
  /** From then on windows close, and nothing should start or ask something any more. */
  let isQuitting = false;
  let mainCrashReloadTimer: ReturnType<typeof setTimeout> | null = null;
  let addPreloadTimer: ReturnType<typeof setTimeout> | null = null;
  let isPromptingMainCrash = false;
  /** Live page WebContents that last synced menu bar state (and holds fresh SSE state). */
  let menuBarContents: WebContents | null = null;

  app.on("before-quit", () => {
    isQuitting = true;
    if (mainCrashReloadTimer !== null) {
      clearTimeout(mainCrashReloadTimer);
      mainCrashReloadTimer = null;
    }
    if (addPreloadTimer !== null) {
      clearTimeout(addPreloadTimer);
      addPreloadTimer = null;
    }
  });

  /** Standalone windows for attached files keep a light background and strict session isolation. */
  const fileWindows = new WeakSet<BrowserWindow>();
  const fileWebContents = new WeakSet<WebContents>();
  interface FileFindBarState {
    win: BrowserWindow;
    isLoaded: boolean;
    isReady: boolean;
    query: string;
  }
  const fileFindBars = new Map<BrowserWindow, FileFindBarState>();
  const fileFindBarOwners = new WeakMap<BrowserWindow, BrowserWindow>();
  const fileFindBarWebContents = new WeakMap<WebContents, BrowserWindow>();
  let fileFindSession: Session | null = null;
  /** Open secondary page windows tracked so daemon disconnects recover them cleanly. */
  const secondaryWindows = new Map<BrowserWindow, { lastPageUrl: string; needsReload: boolean }>();

  const fileSession = session.fromPartition(FILE_WINDOW_PARTITION);
  fileSession.setPermissionCheckHandler(() => false);
  fileSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  fileSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedFileSessionRequest(details.url, home) });
  });

  function getFileFindSession(): Session {
    if (fileFindSession) return fileFindSession;
    const next = session.fromPartition(FILE_FIND_BAR_PARTITION);
    next.setPermissionCheckHandler(() => false);
    next.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    next.webRequest.onBeforeRequest((details, callback) => {
      callback({
        cancel: details.url !== FILE_FIND_PAGE_URL && details.url !== `file://${FILE_FIND_PAGE}`,
      });
    });
    fileFindSession = next;
    return next;
  }

  async function syncFileSessionCookie(): Promise<void> {
    if (!home) return;
    const rootUrl = new URL("/", home).href;
    const filesUrl = new URL("/files/", home).href;
    const cookies = await session.defaultSession.cookies.get({
      url: rootUrl,
      name: "b4work_token",
    });
    const cookie = cookies[0];
    if (!cookie?.value) {
      await fileSession.cookies.remove(filesUrl, "b4work_token").catch(() => {});
      return;
    }
    await fileSession.cookies.set({
      url: filesUrl,
      name: "b4work_token",
      value: cookie.value,
      httpOnly: true,
      sameSite: "strict",
      path: "/files/",
      ...(filesUrl.startsWith("https:") ? { secure: true } : {}),
    });
  }

  nativeTheme.on("updated", () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!fileWindows.has(win)) win.setBackgroundColor(colorBehindPages());
    }
  });

  function createWindow(
    more: BrowserWindowConstructorOptions,
    windowKind: "page" | "file",
  ): BrowserWindow {
    const { workAreaSize } = screen.getPrimaryDisplay();
    const { webPreferences, ...rest } = more;
    const win = new BrowserWindow({
      width: Math.min(1280, workAreaSize.width),
      height: Math.min(860, workAreaSize.height),
      // Smaller ones are laid out for phones, where nothing leaves room for the buttons of a window
      minWidth: 640,
      minHeight: 480,
      show: false,
      backgroundColor: colorBehindPages(),
      ...rest,
      webPreferences: {
        ...webPreferences,
        ...HARDENED_WEB_PREFERENCES,
      },
    });
    addContextMenu(win, {
      getHome: () => home,
      isFileWindow: windowKind === "file",
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      const decision = decideNavigation({
        windowKind,
        eventKind: "window-open",
        url,
        isMainFrame: true,
        home,
      });
      if (decision === "open") open(url);
      else if (decision === "open-external") openExternalSafely(url);
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (event) => {
      const decision = decideNavigation({
        windowKind,
        eventKind: "will-navigate",
        url: event.url,
        isMainFrame: true,
        home,
      });
      if (decision === "allow") return;
      event.preventDefault();
      if (decision === "open") open(event.url);
      else if (decision === "open-external") openExternalSafely(event.url);
    });
    win.webContents.on("will-redirect", (event) => {
      const decision = decideNavigation({
        windowKind,
        eventKind: "will-redirect",
        url: event.url,
        isMainFrame: event.isMainFrame,
        home,
      });
      if (decision !== "allow") event.preventDefault();
    });
    win.webContents.on("will-frame-navigate", (event) => {
      // Electron fires `will-frame-navigate` before `will-navigate`; cancelling a main-frame
      // navigation here suppresses `will-navigate` (and prevents opening outside/file links).
      // Let `will-navigate` handle main-frame navigations, and constrain subframes here.
      if (event.isMainFrame) return;
      const decision = decideNavigation({
        windowKind,
        eventKind: "will-frame-navigate",
        url: event.url,
        isMainFrame: false,
        home,
      });
      if (decision !== "allow") event.preventDefault();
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
  const createPageWindow = (
    more: BrowserWindowConstructorOptions = {},
    windowOptions?: { isSecondary?: boolean },
  ): BrowserWindow => {
    const { webPreferences, ...rest } = more;
    const win = createWindow(
      {
        titleBarStyle: "hidden",
        titleBarOverlay: { height: 52 }, // As high as the top row of the sidebar
        trafficLightPosition: { x: 19, y: 19 },
        ...rest,
        webPreferences: {
          ...webPreferences,
          preload: join(import.meta.dirname, "preload.cjs"),
        },
      },
      "page",
    );
    win.webContents.on("found-in-page", (_event, result) => {
      if (win.isDestroyed()) return;
      if (latestFindRequest.get(win.webContents) !== result.requestId) return;
      win.webContents.send("find-result", {
        activeMatch: result.activeMatchOrdinal,
        matches: result.matches,
      } satisfies DesktopFindResult);
    });
    if (windowOptions?.isSecondary) {
      const state = { lastPageUrl: home ?? "", needsReload: false };
      secondaryWindows.set(win, state);
      const secondaryCrashTracker = createCrashTracker({
        maxCrashes: 1,
        windowMs: 60_000,
        delaysMs: [500],
      });
      const notePageUrl = (url: string) => {
        if (home && kindOf(url, home) === "page") state.lastPageUrl = url;
      };
      win.webContents.on("did-navigate", (_event, url) => notePageUrl(url));
      win.webContents.on("did-navigate-in-page", (_event, url) => notePageUrl(url));
      win.webContents.on("did-finish-load", () => {
        if (home && kindOf(win.webContents.getURL(), home) === "page") {
          state.needsReload = false;
        }
      });
      win.webContents.on("did-fail-load", (_event, code, _reason, address, isMainFrame) => {
        const wasReplaced = code === -3;
        const isPage = isMainFrame && Boolean(home && kindOf(address, home) === "page");
        if (!isPage || wasReplaced || isQuitting || win.isDestroyed() || !win.isVisible()) return;
        state.lastPageUrl = address;
        state.needsReload = true;
        win.webContents.once("did-stop-loading", () => {
          if (!isQuitting && !win.isDestroyed()) options.onLost();
        });
      });
      win.webContents.on("render-process-gone", (_event, details) => {
        if (isQuitting || win.isDestroyed() || !home) return;
        const plan = secondaryCrashTracker.record(details.reason);
        if (plan.action === "ignore") return;
        if (plan.action === "reload") {
          const target = kindOf(state.lastPageUrl, home) === "page" ? state.lastPageUrl : home;
          void win.loadURL(target).catch(() => {
            if (!win.isDestroyed()) win.destroy();
          });
          return;
        }
        win.destroy();
      });
      win.on("closed", () => {
        secondaryWindows.delete(win);
      });
    }
    return win;
  };

  function runFindInContents(
    contents: WebContents,
    text: string,
    findOptions?: { forward?: boolean; isNew?: boolean },
  ): void {
    if (contents.isDestroyed()) return;
    if (!text) {
      latestFindRequest.delete(contents);
      contents.stopFindInPage("clearSelection");
      return;
    }
    const requestId = contents.findInPage(text, {
      forward: findOptions?.forward ?? true,
      // Electron's findNext: true begins a new search; false advances through the current matches
      findNext: findOptions?.isNew ?? false,
    });
    latestFindRequest.set(contents, requestId);
  }

  function positionFileFindBar(fileWin: BrowserWindow, barWin: BrowserWindow): void {
    if (fileWin.isDestroyed() || barWin.isDestroyed()) return;
    const rawBounds =
      typeof fileWin.getContentBounds === "function"
        ? fileWin.getContentBounds()
        : typeof fileWin.getBounds === "function"
          ? fileWin.getBounds()
          : null;
    if (!rawBounds) return;
    const x = Math.max(rawBounds.x, rawBounds.x + rawBounds.width - FILE_FIND_BAR.width - 16);
    const y = rawBounds.y + 12;
    barWin.setPosition(Math.round(x), Math.round(y));
  }

  function closeFileFindBarFor(fileWin: BrowserWindow): void {
    const bar = fileFindBars.get(fileWin);
    if (!bar) return;
    bar.query = "";
    if (!fileWin.isDestroyed()) {
      latestFindRequest.delete(fileWin.webContents);
      fileWin.webContents.stopFindInPage("clearSelection");
    }
    if (!bar.win.isDestroyed()) {
      bar.win.hide();
    }
    if (!fileWin.isDestroyed() && typeof fileWin.focus === "function") {
      fileWin.focus();
    }
  }

  function getOrCreateFileFindBar(fileWin: BrowserWindow): FileFindBarState {
    const existing = fileFindBars.get(fileWin);
    if (existing && !existing.win.isDestroyed()) return existing;

    const barWin = new BrowserWindow({
      parent: fileWin,
      width: FILE_FIND_BAR.width,
      height: FILE_FIND_BAR.height,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      show: false,
      backgroundColor: colorBehindPages(),
      webPreferences: {
        session: getFileFindSession(),
        preload: join(import.meta.dirname, "fileFindPreload.cjs"),
        ...HARDENED_WEB_PREFERENCES,
      },
    });
    const state: FileFindBarState = {
      win: barWin,
      isLoaded: false,
      isReady: false,
      query: "",
    };
    fileFindBars.set(fileWin, state);
    fileFindBarOwners.set(barWin, fileWin);
    fileFindBarWebContents.set(barWin.webContents, fileWin);

    barWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    barWin.webContents.on("will-navigate", (event) => event.preventDefault());
    barWin.webContents.on("will-redirect", (event) => event.preventDefault());
    barWin.webContents.on("will-frame-navigate", (event) => event.preventDefault());
    barWin.webContents.on("did-finish-load", () => {
      state.isReady = true;
      if (!barWin.isDestroyed() && barWin.isVisible()) {
        barWin.webContents.send("file-find-focus");
      }
    });
    barWin.webContents.on("did-fail-load", () => {
      state.isLoaded = false;
      state.isReady = false;
    });
    barWin.on("close", (event) => {
      if (isQuitting || fileWin.isDestroyed()) return;
      event.preventDefault();
      closeFileFindBarFor(fileWin);
    });
    barWin.on("closed", () => {
      if (fileFindBars.get(fileWin) === state) fileFindBars.delete(fileWin);
    });

    return state;
  }

  function openFileFindBar(fileWin: BrowserWindow): void {
    if (isQuitting || fileWin.isDestroyed()) return;
    const bar = getOrCreateFileFindBar(fileWin);
    if (!bar.isLoaded) {
      bar.isLoaded = true;
      bar.isReady = false;
      void Promise.resolve(bar.win.loadFile(FILE_FIND_PAGE)).catch((err: unknown) => {
        bar.isLoaded = false;
        bar.isReady = false;
        if (isAbortedNavigationError(err)) return;
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[b4work-desktop] failed to load file find bar: ${message}`);
      });
    }
    positionFileFindBar(fileWin, bar.win);
    bar.win.show();
    if (typeof bar.win.focus === "function") bar.win.focus();
    if (bar.isReady && !bar.win.isDestroyed()) {
      bar.win.webContents.send("file-find-focus");
    }
  }

  function stepFileFind(fileWin: BrowserWindow, forward: boolean): void {
    if (isQuitting || fileWin.isDestroyed()) return;
    const bar = fileFindBars.get(fileWin);
    if (!bar?.query) {
      openFileFindBar(fileWin);
      return;
    }
    runFindInContents(fileWin.webContents, bar.query, { forward, isNew: false });
  }

  /**
   * A window for an attached file. Someone else may have made the file, so it runs in an isolated
   * non-persistent session with no app preload, stays on a white background so plain text and
   * transparent drawings stay readable in dark mode, and keeps the file's name as its title when
   * the file sets none of its own.
   */
  function createFileWindow(address: string): BrowserWindow {
    const fileTitle = fileTitleOf(address);
    const win = createWindow(
      {
        width: 960,
        backgroundColor: FILE_WINDOW_BACKGROUND,
        webPreferences: { session: fileSession },
        ...(fileTitle ? { title: fileTitle } : {}),
      },
      "file",
    );
    fileWindows.add(win);
    fileWebContents.add(win.webContents);
    win.webContents.on("found-in-page", (_event, result) => {
      if (win.isDestroyed()) return;
      if (latestFindRequest.get(win.webContents) !== result.requestId) return;
      const bar = fileFindBars.get(win);
      if (bar && !bar.win.isDestroyed()) {
        bar.win.webContents.send("file-find-result", {
          activeMatch: result.activeMatchOrdinal,
          matches: result.matches,
        } satisfies DesktopFindResult);
      }
    });
    const repositionFindBar = () => {
      const bar = fileFindBars.get(win);
      if (bar && !bar.win.isDestroyed() && bar.win.isVisible()) {
        positionFileFindBar(win, bar.win);
      }
    };
    win.on("move", repositionFindBar);
    win.on("resize", repositionFindBar);
    win.on("closed", () => {
      const bar = fileFindBars.get(win);
      fileFindBars.delete(win);
      if (bar && !bar.win.isDestroyed()) bar.win.destroy();
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || win.isDestroyed()) return;
      win.destroy();
    });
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
    if (kind === "outside") openExternalSafely(address);
    if (kind === "page") openIn(createPageWindow({}, { isSecondary: true }), address);
    // Someone else may have made the file, so its window has nothing of the app
    if (kind === "file") {
      const win = createFileWindow(address);
      void openFileIn(win, address);
    }
  }

  async function openFileIn(win: BrowserWindow, address: string): Promise<void> {
    try {
      await syncFileSessionCookie();
    } catch {
      // Proceed even if cookie sync fails; server enforces auth on `/files/`
    }
    if (win.isDestroyed() || isQuitting) return;
    openIn(win, address);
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
    if (win === main) hasShownInitialMain = true;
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

  /** Loads `home` into the main window and clears prior history (such as `waiting.html`). */
  async function loadMainHome(win: BrowserWindow): Promise<void> {
    if (!home) return;
    await win.loadURL(home);
    if (!win.isDestroyed()) win.webContents.navigationHistory.clear();
  }

  let isOpening = false;
  const mainCrashTracker = createCrashTracker();
  function createMain(): BrowserWindow {
    const win = createPageWindow({ name: "main", windowStatePersistence: true });
    keepWhenClosed(win);
    win.webContents.on("did-fail-load", (_event, code, _reason, address, isMainFrame) => {
      const wasReplaced = code === -3; // By another page, before it was there
      const isPage = isMainFrame && Boolean(home && kindOf(address, home) === "page");
      if (!isPage || wasReplaced || isOpening) return;
      // Until then, what happens to this page would look like it happened to the next one
      win.webContents.once("did-stop-loading", options.onLost);
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (isQuitting || win.isDestroyed()) return;
      const plan = mainCrashTracker.record(details.reason);
      if (plan.action === "ignore") return;
      if (mainCrashReloadTimer !== null) {
        clearTimeout(mainCrashReloadTimer);
        mainCrashReloadTimer = null;
      }
      if (plan.action === "reload") {
        mainCrashReloadTimer = setTimeout(() => {
          mainCrashReloadTimer = null;
          if (isQuitting || win.isDestroyed()) return;
          if (home) void loadMainHome(win).catch(() => {});
          else loadWaitingFile(win);
        }, plan.delayMs);
        return;
      }
      if (isPromptingMainCrash) return;
      isPromptingMainCrash = true;
      void ask(
        "B4Work had to reload several times",
        "Its window stopped responding. Try reloading it, or quit B4Work.",
        "Reload",
      )
        .then((wantsReload) => {
          if (isQuitting) return;
          if (wantsReload) {
            mainCrashTracker.reset();
            if (!win.isDestroyed()) {
              if (home) void loadMainHome(win).catch(() => {});
              else loadWaitingFile(win);
            }
          } else {
            app.quit();
          }
        })
        .finally(() => {
          isPromptingMainCrash = false;
        });
    });
    win.on("closed", () => {
      if (mainCrashReloadTimer !== null) {
        clearTimeout(mainCrashReloadTimer);
        mainCrashReloadTimer = null;
      }
    });
    return win;
  }

  let isAddLoaded = false;
  let isAddReady = false;
  let addLoadGeneration = 0;
  let pendingAddCommand: DesktopCommand | null = null;
  const addCrashTracker = createCrashTracker();
  function createAdd(): BrowserWindow {
    const win = createPageWindow({
      ...ADD_WINDOW,
      minWidth: ADD_WINDOW.width,
      minHeight: ADD_WINDOW.height,
      type: "panel", // The app that someone works in stays in front
      frame: false,
      titleBarStyle: "default",
      titleBarOverlay: false,
      resizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
    });
    if (process.platform === "darwin") {
      if (typeof win.setVisibleOnAllWorkspaces === "function") {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      if (typeof win.setAlwaysOnTop === "function") {
        win.setAlwaysOnTop(true, "floating");
      }
    }
    keepWhenClosed(win);
    win.on("blur", () => win.hide());
    win.webContents.on("did-finish-load", () => {
      if (add !== win) return;
      isAddReady = true;
      if (pendingAddCommand && !win.isDestroyed()) {
        const queued = pendingAddCommand;
        pendingAddCommand = null;
        win.webContents.send("command", queued);
      }
    });
    win.webContents.on("did-fail-load", (_event, code, _reason, _url, isMainFrame) => {
      if (add !== win || isMainFrame === false || code === -3) return;
      isAddLoaded = false; // It tries again when someone wants the window
      isAddReady = false;
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (isQuitting || details.reason === "clean-exit") return;
      isAddLoaded = false;
      isAddReady = false;
      if (!win.isDestroyed() && win.isVisible()) {
        const plan = addCrashTracker.record(details.reason);
        if (plan.action === "reload") loadAdd();
        else win.hide();
      }
    });
    addLoadGeneration += 1;
    isAddLoaded = false;
    isAddReady = false;
    return win;
  }

  let main = createMain();
  let add = createAdd();
  function loadAdd(): void {
    if (isAddLoaded || isQuitting || !home) return;
    isAddLoaded = true;
    isAddReady = false;
    const target = add;
    const gen = ++addLoadGeneration;
    void target.loadURL(new URL("/add", home).href).catch(() => {
      if (add === target && addLoadGeneration === gen) {
        isAddLoaded = false;
        isAddReady = false;
      }
    });
  }

  function showAddWindow(command: DesktopCommand): void {
    if (isQuitting || !home) return;
    loadAdd();
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const bounds = typeof add.getBounds === "function" ? add.getBounds() : null;
    const panelWidth = bounds && bounds.width > 0 ? bounds.width : ADD_WINDOW.width;
    const panelHeight = bounds && bounds.height > 0 ? bounds.height : ADD_WINDOW.height;
    const idealX = Math.round(workArea.x + (workArea.width - panelWidth) / 2);
    const idealY = Math.round(workArea.y + (workArea.height - panelHeight) * 0.3);
    const maxX = Math.max(workArea.x, workArea.x + workArea.width - panelWidth);
    const maxY = Math.max(workArea.y, workArea.y + workArea.height - panelHeight);
    add.setPosition(
      Math.min(Math.max(idealX, workArea.x), maxX),
      Math.min(Math.max(idealY, workArea.y), maxY),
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
      if (home) void loadMainHome(main).catch(() => {});
    }
    if (add.isDestroyed()) {
      add = createAdd();
      loadAdd();
    }
  }

  function resolveFocusedTargetWindow(): BrowserWindow | null {
    const focused = BrowserWindow.getFocusedWindow();
    if (!focused || focused.isDestroyed()) return null;
    const fileOwner = fileFindBarOwners.get(focused);
    if (fileOwner) return fileOwner.isDestroyed() ? null : fileOwner;
    return focused;
  }

  function navigateFocusedPage(direction: "back" | "forward"): void {
    const win = BrowserWindow.getFocusedWindow();
    if (
      !win ||
      win.isDestroyed() ||
      win === add ||
      fileWindows.has(win) ||
      fileFindBarOwners.has(win)
    ) {
      return;
    }
    if (!home || kindOf(win.webContents.getURL(), home) !== "page") return;
    const { navigationHistory } = win.webContents;
    if (!canNavigateHistory(navigationHistory, direction, home)) return;
    if (direction === "back") navigationHistory.goBack();
    else navigationHistory.goForward();
  }

  /**
   * Routes Edit → Undo/Redo to the focused B4Work page window so workspace Undo/Redo, TipTap
   * history, and Markdown Find & Replace history run instead of being swallowed by Cocoa roles,
   * while keeping native webContents undo/redo for Quick Add, file windows, and other windows.
   */
  function runEditHistory(direction: "undo" | "redo"): void {
    const win = BrowserWindow.getFocusedWindow();
    if (!win || win.isDestroyed()) return;
    const isAppPage =
      home !== null &&
      win !== add &&
      !fileWindows.has(win) &&
      !fileFindBarOwners.has(win) &&
      kindOf(win.webContents.getURL(), home) === "page";
    if (isAppPage) {
      win.webContents.send("command", direction);
      return;
    }
    if (direction === "undo") win.webContents.undo();
    else win.webContents.redo();
  }

  return {
    showMain: () => show(main),
    /** Makes sure that there is a window, other than the small one. */
    showAny(): void {
      const isOpen = (win: BrowserWindow) =>
        win !== add && !fileFindBarOwners.has(win) && win.isVisible();
      if (!BrowserWindow.getAllWindows().some(isOpen)) show(main);
    },
    showWindowOf(event: IpcMainInvokeEvent): void {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) show(win);
    },
    openAnother: () => {
      if (home) openIn(createPageWindow({}, { isSecondary: true }), home);
    },

    isAt: (address: string) => home !== null && home === address,
    getHome: () => home,
    isFileWebContents: (contents: WebContents | null | undefined) =>
      Boolean(contents && fileWebContents.has(contents)),
    areClosing: () => isQuitting,

    /** Shows that there is something to wait for. */
    showWaiting(): void {
      if (isQuitting) return;
      loadWaitingFile(main);
      if (options.isShown && !hasShownInitialMain) {
        hasShownInitialMain = true;
        main.show();
      }
    },

    /** Shows B4Work, now that it runs at this address. */
    async load(address: string): Promise<void> {
      const previousHome = home;
      home = address;
      if (addPreloadTimer !== null) {
        clearTimeout(addPreloadTimer);
        addPreloadTimer = null;
      }
      addLoadGeneration += 1;
      isAddLoaded = false;
      isAddReady = false;
      isOpening = true;
      try {
        await loadMainHome(main);
      } finally {
        isOpening = false;
      }
      if (options.isShown && !hasShownInitialMain) {
        hasShownInitialMain = true;
        if (!main.isVisible()) main.show();
      }
      // Recover secondary windows that failed to load or were bound to an older daemon origin
      const originChanged = Boolean(previousHome && originOf(previousHome) !== originOf(address));
      for (const [secWin, secState] of secondaryWindows) {
        if (secWin.isDestroyed()) continue;
        if (!secState.needsReload && !originChanged) continue;
        secState.needsReload = false;
        const target = rebasePageUrl(secState.lastPageUrl, address);
        void secWin.loadURL(target).catch(() => {});
      }
      if (add.isVisible()) {
        loadAdd();
      } else {
        addPreloadTimer = setTimeout(() => {
          addPreloadTimer = null;
          loadAdd();
        }, 2_000); // Before anyone needs it, but after the page they wait for
      }
    },

    toggleAdd(): void {
      if (add.isVisible()) {
        add.hide();
        return;
      }
      if (!home || isQuitting) return;
      showAddWindow("add");
    },
    /** Opens the floating add window pre-filled from a `b4work://add` link without hiding it if already visible. */
    openAddWith(draft: DesktopCaptureDraft): void {
      if (!home || isQuitting) return;
      showAddWindow({ add: draft });
    },
    hideAdd: () => add.hide(),

    goBack: () => navigateFocusedPage("back"),
    goForward: () => navigateFocusedPage("forward"),
    undo: () => runEditHistory("undo"),
    redo: () => runEditHistory("redo"),

    /** Prints the focused page or attachment window, ignoring the floating Quick Add panel. */
    print(): void {
      const target = resolveFocusedTargetWindow();
      if (!target || target === add) return;
      target.webContents.print();
    },

    /** Opens the page in front in the browser (using a single-use auth handoff for B4Work pages). */
    openInBrowser(): void {
      if (!home) return;
      const focused = resolveFocusedTargetWindow();
      const rawUrl = focused && focused !== add ? focused.webContents.getURL() : home;
      const rawKind = kindOf(rawUrl, home);
      const target = rawKind === "page" || rawKind === "file" ? rawUrl : home;
      if (kindOf(target, home) === "page" && options.resolveBrowserUrl) {
        void Promise.resolve(options.resolveBrowserUrl(target))
          .catch(() => target)
          .then((resolved) => {
            if (!isQuitting) openExternalSafely(resolved);
          });
        return;
      }
      openExternalSafely(target);
    },

    /** Remembers the live page WebContents that most recently synced menu bar state. */
    noteMenuBarSender(contents: WebContents | null | undefined): void {
      if (
        !contents ||
        contents.isDestroyed() ||
        fileWebContents.has(contents) ||
        fileFindBarWebContents.has(contents) ||
        contents === add.webContents
      ) {
        return;
      }
      if (menuBarContents === contents) return;
      menuBarContents = contents;
      if (typeof contents.once === "function") {
        contents.once("destroyed", () => {
          if (menuBarContents === contents) menuBarContents = null;
        });
      }
    },

    /** Gives a command from a menu to the page in front, or else to the main one. */
    send(command: DesktopCommand): void {
      if (!home) return;
      const inFront = BrowserWindow.getFocusedWindow();
      if (inFront && !inFront.isDestroyed()) {
        if (inFront === add && WINDOW_LOCAL_COMMANDS.has(command)) {
          return;
        }
        const focusedFileWin = fileWindows.has(inFront)
          ? inFront
          : (fileFindBarOwners.get(inFront) ?? null);
        if (focusedFileWin) {
          if (command === "find") {
            openFileFindBar(focusedFileWin);
            return;
          }
          if (command === "findNext") {
            stepFileFind(focusedFileWin, true);
            return;
          }
          if (command === "findPrevious") {
            stepFileFind(focusedFileWin, false);
            return;
          }
          if (WINDOW_LOCAL_COMMANDS.has(command)) {
            return;
          }
        }
      }
      const isPage =
        inFront &&
        !inFront.isDestroyed() &&
        inFront !== add &&
        !fileWindows.has(inFront) &&
        !fileFindBarOwners.has(inFront) &&
        kindOf(inFront.webContents.getURL(), home) === "page";
      const win = isPage ? inFront : main;
      show(win);
      win.webContents.send("command", command);
    },

    /**
     * Sends a command without stealing focus from other apps, routing to the live page window
     * that last synced menu bar state (and holds fresh SSE state) or falling back to `main`.
     */
    sendQuiet(command: DesktopCommand): void {
      if (!home) return;
      if (menuBarContents?.isDestroyed()) {
        menuBarContents = null;
      }
      const hasLiveMenuBarTarget =
        menuBarContents !== null &&
        !menuBarContents.isDestroyed() &&
        !fileWebContents.has(menuBarContents) &&
        !fileFindBarWebContents.has(menuBarContents) &&
        menuBarContents !== add.webContents &&
        kindOf(menuBarContents.getURL(), home) === "page";
      const target = hasLiveMenuBarTarget
        ? menuBarContents
        : !main.isDestroyed()
          ? main.webContents
          : null;
      target?.send("command", command);
    },

    /** Runs `findInPage` for the requesting window and tracks its latest request id. */
    findInPage(
      event: IpcMainInvokeEvent,
      text: string,
      findOptions?: { forward?: boolean; isNew?: boolean },
    ): void {
      runFindInContents(event.sender, text, findOptions);
    },

    /** Clears find-in-page highlights and invalidates any in-flight match updates. */
    stopFindInPage(event: IpcMainInvokeEvent): void {
      latestFindRequest.delete(event.sender);
      if (!event.sender.isDestroyed()) event.sender.stopFindInPage("clearSelection");
    },

    /** Whether an IPC message comes from a trusted find bar attached to a standalone file window. */
    isFileFindBar(event: IpcMainInvokeEvent): boolean {
      const { sender, senderFrame } = event;
      return Boolean(
        !sender.isDestroyed() &&
          fileFindBarWebContents.has(sender) &&
          senderFrame &&
          !senderFrame.parent &&
          (senderFrame.url === FILE_FIND_PAGE_URL ||
            senderFrame.url === `file://${FILE_FIND_PAGE}`),
      );
    },

    /** Searches inside the standalone file window owned by the requesting find bar. */
    findInFileWindow(
      event: IpcMainInvokeEvent,
      text: string,
      findOptions?: { forward?: boolean; isNew?: boolean },
    ): void {
      const fileWin = fileFindBarWebContents.get(event.sender);
      if (!fileWin || fileWin.isDestroyed()) return;
      const bar = fileFindBars.get(fileWin);
      if (bar) bar.query = text;
      runFindInContents(fileWin.webContents, text, findOptions);
    },

    /** Clears highlights inside the standalone file window owned by the requesting find bar. */
    stopFindInFileWindow(event: IpcMainInvokeEvent): void {
      const fileWin = fileFindBarWebContents.get(event.sender);
      if (!fileWin || fileWin.isDestroyed()) return;
      const bar = fileFindBars.get(fileWin);
      if (bar) bar.query = "";
      latestFindRequest.delete(fileWin.webContents);
      fileWin.webContents.stopFindInPage("clearSelection");
    },

    /** Hides the requesting file find bar, clears highlights, and returns focus to the file window. */
    closeFileFindBar(event: IpcMainInvokeEvent): void {
      const fileWin = fileFindBarWebContents.get(event.sender);
      if (!fileWin) return;
      closeFileFindBarFor(fileWin);
    },

    /** Whether a message comes from a page of B4Work, and not from something inside of it. */
    isFromPage(event: IpcMainInvokeEvent): boolean {
      const { sender, senderFrame } = event;
      return Boolean(
        home &&
          !fileWebContents.has(sender) &&
          !fileFindBarWebContents.has(sender) &&
          senderFrame &&
          !senderFrame.parent &&
          kindOf(senderFrame.url, home) === "page",
      );
    },
  };
}
export type Windows = ReturnType<typeof createWindows>;

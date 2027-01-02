import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type DesktopApp, type DesktopSettings, parseB4WorkUrl } from "@b4work/contracts/desktop";
import {
  app,
  BrowserWindow,
  globalShortcut,
  type IpcMainInvokeEvent,
  ipcMain,
  nativeTheme,
  session,
} from "electron";
import { USUAL_DB_PATH } from "../../server/src/paths.ts";
import { isPermissionAllowed } from "./addresses.ts";
import { startDaemon } from "./daemon.ts";
import { ask, pickFolder, tell } from "./dialogs.ts";
import { createAppMenu, createMenuBarIcon } from "./menus.ts";
import { authenticateDesktopSession, resolveBrowserOpenUrl } from "./session.ts";
import { createShortcutController } from "./shortcuts.ts";
import { openStore } from "./store.ts";
import {
  validateCount,
  validateFindInPage,
  validateItemId,
  validateMenuBarState,
  validatePickFolderMode,
  validateSettingsChange,
  validateTheme,
} from "./validation.ts";
import { createWindows, type Windows } from "./windows.ts";

// The desktop app: windows, an icon in the menu bar, and keys that work in every other app. What it
// shows is the web app, which it gets from the B4Work that runs in the background with or without
// it. So nothing here knows about items or pages.

const dbPath = resolve(process.env.B4WORK_DB_PATH ?? USUAL_DB_PATH);
// Someone who tries something out has the usual app open next to it
if (dbPath !== USUAL_DB_PATH) app.setPath("userData", join(dirname(dbPath), "desktop"));
// A focus timer ends on time, also while the window is closed
app.commandLine.appendSwitch("disable-background-timer-throttling");

let pendingSchemeUrl: string | null = process.argv.find((arg) => /^b4work:/i.test(arg)) ?? null;
let schemeUrlHandler: ((url: string) => void) | null = null;

// macOS delivers `b4work://` links via `open-url`, which can fire before `whenReady()` resolves.
app.on("open-url", (event, url) => {
  event.preventDefault();
  if (schemeUrlHandler) schemeUrlHandler(url);
  else pendingSchemeUrl = url;
});

if (app.requestSingleInstanceLock()) {
  void app
    .whenReady()
    .then(run)
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[b4work-desktop] fatal startup error: ${message}`);
      void tell("B4Work couldn't start", message)
        .catch(() => {})
        .finally(() => app.quit());
    });
} else {
  app.quit();
}

async function run(): Promise<void> {
  if (!(await isInPlace())) return;

  const isLogin = app.getLoginItemSettings().wasOpenedAtLogin;
  const store = openStore(join(app.getPath("userData"), "settings.json"));
  nativeTheme.themeSource = store.read().theme;
  const windows = createWindows({
    isShown: !isLogin && !process.argv.includes("--hidden"),
    onLost: () => void start(),
    resolveBrowserUrl: (url) => resolveBrowserOpenUrl({ url, dbPath }),
  });
  const appMenu = createAppMenu(windows);
  const icon = createMenuBarIcon(windows, store.read().menuBarBadge);
  allowOnlyWhatB4WorkNeeds(windows);
  const shortcuts = createShortcutController({
    globalShortcut,
    store,
    onTrigger: windows.toggleAdd,
    onDisplayKeys: icon.showAddKeys,
  });
  shortcuts.applyInitial();
  app.on("activate", windows.showAny); // With a click in the Dock
  app.on("second-instance", (_event, argv) => {
    const schemeArg = argv.find((arg) => /^b4work:/i.test(arg));
    if (schemeArg) {
      if (schemeUrlHandler) schemeUrlHandler(schemeArg);
      else pendingSchemeUrl = schemeArg;
      return;
    }
    windows.showMain();
  });

  function dispatchSchemeUrl(rawUrl: string): void {
    const action = parseB4WorkUrl(rawUrl);
    if (!action) return;
    if (action.kind === "add") {
      windows.openAddWith(action.draft);
    } else if (action.kind === "item") {
      windows.send({ item: action.itemId });
    } else if (action.kind === "navigate") {
      windows.send({ navigate: { path: action.path } });
    } else {
      windows.showMain();
    }
  }

  interface StartOptions {
    /** Leaves the page as it is, because someone may be writing something there. */
    isOpen?: boolean;
    /** The user has just logged in, so the system is starting B4Work too. */
    isLogin?: boolean;
    isSecondTry?: boolean;
  }
  let daemonUrl: string | null = null;
  let starting: Promise<void> | null = null;
  let startupAbort: AbortController | null = null;
  app.on("before-quit", () => {
    startupAbort?.abort();
  });
  /** Makes sure that B4Work runs, and shows it. */
  function start(options: StartOptions = {}): Promise<void> {
    starting ??= startAndShow(options).finally(() => {
      starting = null;
    });
    return starting;
  }

  async function startAndShow(options: StartOptions): Promise<void> {
    const { isOpen = false, isLogin = false, isSecondTry = false } = options;
    if (windows.areClosing()) return;
    const abort = new AbortController();
    startupAbort = abort;
    const waiting = isOpen || isSecondTry ? undefined : setTimeout(windows.showWaiting, 300);
    try {
      const { url, problem } = await startDaemon({
        dbPath,
        version: app.getVersion(),
        isLogin,
        signal: abort.signal,
      });
      if (windows.areClosing() || abort.signal.aborted) return;
      daemonUrl = url;
      await authenticateDesktopSession({
        url,
        dbPath,
        cookies: session.defaultSession.cookies,
      });
      clearTimeout(waiting);
      if (windows.areClosing() || abort.signal.aborted) return;
      if (!isOpen || !windows.isAt(url)) await windows.load(url);
      if (!schemeUrlHandler) {
        schemeUrlHandler = dispatchSchemeUrl;
        if (pendingSchemeUrl) {
          const queued = pendingSchemeUrl;
          pendingSchemeUrl = null;
          dispatchSchemeUrl(queued);
        }
      }
      if (problem) await tell("The new version of B4Work doesn't work", problem);
    } catch (err) {
      clearTimeout(waiting);
      if (windows.areClosing() || abort.signal.aborted) return; // That's why it didn't work
      if (!isSecondTry) {
        // Something else may be starting it again at this moment, such as an update
        if (!isOpen) windows.showWaiting();
        await sleep(1_000, undefined, { signal: abort.signal }).catch(() => {});
        if (windows.areClosing() || abort.signal.aborted) return;
        return startAndShow({ isOpen, isSecondTry: true });
      }
      const { message } = err as Error;
      if (isOpen) return tell("B4Work doesn't start", message);
      if (await ask("B4Work doesn't start", message, "Try Again")) return startAndShow({});
      app.quit();
    } finally {
      if (startupAbort === abort) startupAbort = null;
    }
  }

  function readSettings(): DesktopSettings {
    const { status } = app.getLoginItemSettings();
    const { addKeys, menuBarBadge } = store.read();
    return {
      atLogin: status === "enabled" ? "on" : status === "requires-approval" ? "blocked" : "off",
      addKeys,
      areAddKeysTaken: addKeys !== null && !shortcuts.isRegistered(addKeys),
      menuBarBadge,
    };
  }

  type Questions = Required<Omit<DesktopApp, "onCommand" | "onFindResult">>;
  /** Answers pages of B4Work, and nothing else that loads in a window. */
  function answer<Name extends keyof Questions>(
    name: Name,
    run: (
      event: IpcMainInvokeEvent,
      ...input: Parameters<Questions[Name]>
    ) => Awaited<ReturnType<Questions[Name]>> | ReturnType<Questions[Name]>,
  ): void {
    ipcMain.handle(name, (event, ...input) =>
      windows.isFromPage(event)
        ? run(event, ...(input as Parameters<Questions[Name]>))
        : Promise.reject(new Error("Only for B4Work")),
    );
  }
  answer("showWindow", windows.showWindowOf);
  answer("showCount", (_event, count) => icon.showCount(validateCount(count)));
  answer("updateMenuBar", (event, state) => {
    const safeState = validateMenuBarState(state);
    windows.noteMenuBarSender(event.sender);
    icon.updateState(safeState);
    appMenu.updatePlaces(safeState.places);
  });
  answer("setTheme", (_event, theme) => {
    const safeTheme = validateTheme(theme);
    store.change({ theme: safeTheme });
    nativeTheme.themeSource = store.read().theme;
  });
  answer("start", () => start({ isOpen: true }));
  answer("renewSession", () =>
    daemonUrl
      ? authenticateDesktopSession({
          url: daemonUrl,
          dbPath,
          cookies: session.defaultSession.cookies,
        })
      : false,
  );
  answer("readSettings", readSettings);
  answer("changeSettings", (_event, rawChange) => {
    const { opensAtLogin, addKeys, menuBarBadge } = validateSettingsChange(rawChange);
    if (opensAtLogin !== undefined) app.setLoginItemSettings({ openAtLogin: opensAtLogin });
    if (addKeys !== undefined) shortcuts.update(addKeys);
    if (menuBarBadge !== undefined) {
      store.change({ menuBarBadge });
      icon.setBadgeMode(store.read().menuBarBadge);
    }
    return readSettings();
  });
  answer("closeAddWindow", windows.hideAdd);
  answer("openItem", (_event, item) => windows.send({ item: validateItemId(item) }));
  answer("findInPage", (event, text, options) => {
    const validated = validateFindInPage(text, options);
    windows.findInPage(event, validated.text, validated.options);
  });
  answer("stopFindInPage", windows.stopFindInPage);
  answer("pickFolder", (event, mode) =>
    pickFolder(BrowserWindow.fromWebContents(event.sender), validatePickFolderMode(mode)),
  );

  ipcMain.handle("fileFindInPage", (event, text, findOptions) => {
    if (!windows.isFileFindBar(event)) return Promise.reject(new Error("Only for B4Work"));
    const validated = validateFindInPage(text, findOptions);
    windows.findInFileWindow(event, validated.text, validated.options);
  });
  ipcMain.handle("stopFileFindInPage", (event) => {
    if (!windows.isFileFindBar(event)) return Promise.reject(new Error("Only for B4Work"));
    windows.stopFindInFileWindow(event);
  });
  ipcMain.handle("closeFileFindBar", (event) => {
    if (!windows.isFileFindBar(event)) return Promise.reject(new Error("Only for B4Work"));
    windows.closeFileFindBar(event);
  });

  await start({ isLogin });
}

/** B4Work also works while no window is open, so the app has to stay where it is. */
async function isInPlace(): Promise<boolean> {
  const isTrial = !app.isPackaged || dbPath !== USUAL_DB_PATH || Boolean(process.env.B4WORK_URL);
  if (isTrial || app.isInApplicationsFolder()) return true;
  const wantsToMove = await ask(
    "Put B4Work in your Applications folder",
    "It goes on working in the background after you close it, so it needs to stay in one place.",
    "Move to Applications",
  );
  try {
    // Opens the app again from there
    if (wantsToMove && app.moveToApplicationsFolder()) return false;
  } catch (err) {
    await tell("That didn't work. Move it there yourself.", (err as Error).message);
  }
  app.quit();
  return false;
}

/** Pages can show notifications and copy something, and never ask for a camera or the like. */
function allowOnlyWhatB4WorkNeeds(windows: Windows): void {
  const { defaultSession } = session;
  defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    isPermissionAllowed({
      permission,
      requestingOrigin,
      requestingUrl: details?.requestingUrl,
      webContentsUrl: contents && !contents.isDestroyed() ? contents.getURL() : null,
      isMainFrame: details?.isMainFrame,
      isFileWindow: windows.isFileWebContents(contents),
      home: windows.getHome(),
    }),
  );
  defaultSession.setPermissionRequestHandler((contents, permission, answer, details) =>
    answer(
      isPermissionAllowed({
        permission,
        requestingOrigin: details?.requestingUrl,
        requestingUrl: details?.requestingUrl,
        webContentsUrl: !contents.isDestroyed() ? contents.getURL() : null,
        isMainFrame: details?.isMainFrame,
        isFileWindow: windows.isFileWebContents(contents),
        home: windows.getHome(),
      }),
    ),
  );
}

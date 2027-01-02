import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DesktopCommand, USUAL_ADD_KEYS } from "@b4work/contracts/desktop";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canNavigateHistory,
  decideNavigation,
  isAllowedFileSessionRequest,
  isPermissionAllowed,
  isSafeDownloadUrl,
} from "../addresses.ts";
import { createCommandChannel } from "../commandChannel.ts";
import { createCrashTracker } from "../crashRecovery.ts";
import { parseOverrideUrl, startDaemon } from "../daemon.ts";
import { authenticateDesktopSession, readDesktopDaemonToken } from "../session.ts";
import { createShortcutController } from "../shortcuts.ts";
import { openStore } from "../store.ts";
import { ensureSystemPathDirs } from "../terminalPath.ts";
import {
  isValidAccelerator,
  validateCount,
  validateFindInPage,
  validateItemId,
  validateMenuBarState,
  validatePickFolderMode,
  validateSettingsChange,
  validateTheme,
} from "../validation.ts";

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "b4work-desktop-sec-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("desktop security & reliability helpers", () => {
  const home = "http://127.0.0.1:4310";

  it("blocks file windows from navigating or redirecting to app pages and constrains subframes", () => {
    // Page windows: allow same-origin pages, open external/files on main nav, deny bad redirects/subframes
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-navigate",
        url: `${home}/settings`,
        isMainFrame: true,
        home,
      }),
    ).toBe("allow");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-navigate",
        url: "https://example.com/guide",
        isMainFrame: true,
        home,
      }),
    ).toBe("open");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-frame-navigate",
        url: "https://example.com/guide",
        isMainFrame: true,
        home,
      }),
    ).toBe("deny");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-redirect",
        url: "https://evil.example/phish",
        isMainFrame: true,
        home,
      }),
    ).toBe("deny");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-redirect",
        url: `${home}/files/abc/evil.svg`,
        isMainFrame: true,
        home,
      }),
    ).toBe("deny");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-frame-navigate",
        url: "https://evil.example/frame",
        isMainFrame: false,
        home,
      }),
    ).toBe("deny");
    expect(
      decideNavigation({
        windowKind: "page",
        eventKind: "will-frame-navigate",
        url: "about:blank",
        isMainFrame: false,
        home,
      }),
    ).toBe("allow");

    // File windows: strictly forbid navigating/redirecting/opening app "page" URLs
    for (const eventKind of [
      "window-open",
      "will-navigate",
      "will-redirect",
      "will-frame-navigate",
    ] as const) {
      expect(
        decideNavigation({
          windowKind: "file",
          eventKind,
          url: `${home}/today`,
          isMainFrame: true,
          home,
        }),
        `file ${eventKind} -> page`,
      ).toBe("deny");
      expect(
        decideNavigation({
          windowKind: "file",
          eventKind,
          url: `${home}/api/items`,
          isMainFrame: false,
          home,
        }),
        `file subframe ${eventKind} -> /api/`,
      ).toBe("deny");
    }

    // External http(s) clicks in PDFs open externally; file:// and custom schemes are denied
    expect(
      decideNavigation({
        windowKind: "file",
        eventKind: "window-open",
        url: "https://example.com/docs",
        isMainFrame: true,
        home,
      }),
    ).toBe("open-external");
    expect(
      decideNavigation({
        windowKind: "file",
        eventKind: "window-open",
        url: "obsidian://open?vault=Notes",
        isMainFrame: true,
        home,
      }),
    ).toBe("deny");
    expect(
      decideNavigation({
        windowKind: "file",
        eventKind: "will-redirect",
        url: `${home}/files/abc/doc.pdf`,
        isMainFrame: true,
        home,
      }),
    ).toBe("allow");
    expect(
      decideNavigation({
        windowKind: "file",
        eventKind: "will-frame-navigate",
        url: "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
        isMainFrame: false,
        home,
      }),
    ).toBe("allow");
  });

  it("restricts the isolated file-window session network filter to /files/ and PDF viewer internals", () => {
    expect(isAllowedFileSessionRequest(`${home}/files/3fa9/offer.pdf`, home)).toBe(true);
    expect(
      isAllowedFileSessionRequest(
        "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
        home,
      ),
    ).toBe(true);
    expect(isAllowedFileSessionRequest("chrome-untrusted://pdf/index.html", home)).toBe(true);
    expect(isAllowedFileSessionRequest("blob:null/1234", home)).toBe(true);
    expect(isAllowedFileSessionRequest("data:image/png;base64,AAAA", home)).toBe(true);

    expect(isAllowedFileSessionRequest(`${home}/api/items`, home)).toBe(false);
    expect(isAllowedFileSessionRequest(`${home}/api/auth/session`, home)).toBe(false);
    expect(isAllowedFileSessionRequest(`${home}/today`, home)).toBe(false);
    expect(isAllowedFileSessionRequest(`${home}/files/../api/items`, home)).toBe(false);
    expect(isAllowedFileSessionRequest(`${home}/files/%2e%2e/api/items`, home)).toBe(false);
    expect(isAllowedFileSessionRequest("ws://127.0.0.1:4310/api/stream", home)).toBe(false);
    expect(isAllowedFileSessionRequest("https://attacker.example/leak", home)).toBe(false);
    expect(isAllowedFileSessionRequest("file:///etc/passwd", home)).toBe(false);
  });

  it("scopes permissions strictly to homeOrigin non-file page windows", () => {
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: home,
        requestingUrl: `${home}/today`,
        webContentsUrl: `${home}/today`,
        isMainFrame: true,
        isFileWindow: false,
        home,
      }),
    ).toBe(true);
    expect(
      isPermissionAllowed({
        permission: "clipboard-sanitized-write",
        requestingOrigin: `${home}/`,
        requestingUrl: `${home}/s/garden`,
        webContentsUrl: `${home}/s/garden`,
        isMainFrame: true,
        isFileWindow: false,
        home,
      }),
    ).toBe(true);

    // Denied: unwanted permissions, wrong origin, file windows, /files/ URLs, file: URLs, subframes, unloaded home
    expect(
      isPermissionAllowed({
        permission: "media",
        requestingOrigin: home,
        isFileWindow: false,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: "https://evil.example",
        isFileWindow: false,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: home,
        requestingUrl: `${home}/today`,
        isFileWindow: true,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: home,
        requestingUrl: `${home}/files/abc/offer.pdf`,
        isFileWindow: false,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: "file:///Applications/B4Work.app/waiting.html",
        isFileWindow: false,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: home,
        isMainFrame: false,
        isFileWindow: false,
        home,
      }),
    ).toBe(false);
    expect(
      isPermissionAllowed({
        permission: "notifications",
        requestingOrigin: home,
        isFileWindow: false,
        home: null,
      }),
    ).toBe(false);
  });

  it("validates image download URLs before calling downloadURL", () => {
    expect(isSafeDownloadUrl(`${home}/files/abc/photo.png`)).toBe(true);
    expect(isSafeDownloadUrl("https://images.example.com/pic.jpg")).toBe(true);
    expect(isSafeDownloadUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeDownloadUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeDownloadUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isSafeDownloadUrl("ftp://example.com/a.png")).toBe(false);
    expect(isSafeDownloadUrl("")).toBe(false);

    // File windows only permit downloading same-origin /files/ URLs
    expect(isSafeDownloadUrl(`${home}/files/abc/photo.png`, { home, fileOnly: true })).toBe(true);
    expect(isSafeDownloadUrl("https://images.example.com/pic.jpg", { home, fileOnly: true })).toBe(
      false,
    );
    expect(isSafeDownloadUrl(`${home}/api/items`, { home, fileOnly: true })).toBe(false);
  });

  it("validates B4WORK_URL and refuses leaking daemon.token when B4WORK_URL is set unsafely", async () => {
    expect(parseOverrideUrl("http://127.0.0.1:4310")).toBe("http://127.0.0.1:4310");
    expect(parseOverrideUrl("https://b4work.example.com/")).toBe("https://b4work.example.com/");
    expect(() => parseOverrideUrl("file:///etc/passwd")).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseOverrideUrl("javascript:alert(1)")).toThrow(/http:\/\/ or https:\/\//);
    const urlWithAuth = new URL("http://127.0.0.1:4310");
    urlWithAuth.username = "alex";
    urlWithAuth.password = "example";
    expect(() => parseOverrideUrl(urlWithAuth.href)).toThrow(/username/);
    expect(() => parseOverrideUrl("not a url")).toThrow(/not a valid address/);

    await expect(
      startDaemon({
        dbPath: join(folder, "state.sqlite"),
        version: "1.7.0",
        isLogin: false,
        env: { B4WORK_URL: "file:///Applications/Calculator.app" },
      }),
    ).rejects.toThrow(/http:\/\/ or https:\/\//);

    const dbDir = mkdtempSync(join(folder, "override-auth-"));
    const dbPath = join(dbDir, "state.sqlite");
    const secretToken = "real-user-daemon-token-999999999999";
    writeFileSync(join(dbDir, "daemon.token"), `${secretToken}\n`, { mode: 0o600 });

    const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
    const setCookie = vi.fn(async () => {});

    // 1. B4WORK_URL WITHOUT B4WORK_DB_PATH -> NEVER reads daemon.token (remote OR loopback)
    expect(readDesktopDaemonToken(dbPath, { B4WORK_URL: "https://attacker.example" })).toBeNull();
    expect(readDesktopDaemonToken(dbPath, { B4WORK_URL: "http://127.0.0.1:9999" })).toBeNull();
    expect(
      await authenticateDesktopSession({
        url: "https://attacker.example",
        dbPath,
        cookies: { set: setCookie },
        env: { B4WORK_URL: "https://attacker.example" },
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();

    // 2. B4WORK_URL WITH explicit B4WORK_DB_PATH, but non-loopback target -> NEVER reads daemon.token
    expect(
      readDesktopDaemonToken(dbPath, {
        B4WORK_URL: "https://attacker.example",
        B4WORK_DB_PATH: dbPath,
      }),
    ).toBeNull();
    expect(
      readDesktopDaemonToken(dbPath, {
        B4WORK_URL: "http://192.168.1.50:4310",
        B4WORK_DB_PATH: dbPath,
      }),
    ).toBeNull();

    // 3. B4WORK_URL WITH explicit B4WORK_DB_PATH + live .pid file on a DIFFERENT port -> refused
    writeFileSync(
      `${dbPath}.pid`,
      JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: 4321 }),
    );
    expect(
      readDesktopDaemonToken(dbPath, {
        B4WORK_URL: "http://127.0.0.1:9999",
        B4WORK_DB_PATH: dbPath,
      }),
    ).toBeNull();

    // 4. B4WORK_URL WITH explicit B4WORK_DB_PATH + matching loopback .pid port -> allowed
    expect(
      readDesktopDaemonToken(dbPath, {
        B4WORK_URL: "http://127.0.0.1:4321",
        B4WORK_DB_PATH: dbPath,
      }),
    ).toBe(secretToken);

    // 5. Explicit B4WORK_TOKEN always works even with remote B4WORK_URL
    expect(
      readDesktopDaemonToken(dbPath, {
        B4WORK_URL: "https://remote.example.com",
        B4WORK_TOKEN: "explicit-token-1234567890",
      }),
    ).toBe("explicit-token-1234567890");
  });

  it("ensures standard system directories remain present in PATH", () => {
    expect(ensureSystemPathDirs("/opt/homebrew/bin")).toBe(
      "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
    expect(ensureSystemPathDirs("/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin")).toBe(
      "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
  });

  it("buffers cold-start and unmounted commands until a subscriber registers without replaying", () => {
    const emitter = new EventEmitter();
    const channel = createCommandChannel({
      on(ch, listener) {
        emitter.on(ch, listener);
      },
    });

    const coldCommands: DesktopCommand[] = [
      { add: { text: "Buy cedar oil", url: "https://example.com/oil" } },
      { item: "item-42" },
      { navigate: { path: "/today" } },
    ];
    for (const cmd of coldCommands) {
      emitter.emit("command", {}, cmd);
    }

    // First subscriber drains all buffered commands in exact FIFO order
    const firstReceived: DesktopCommand[] = [];
    const unsubscribeFirst = channel.onCommand((cmd) => firstReceived.push(cmd));
    expect(firstReceived).toEqual(coldCommands);

    // Live command arrives while subscribed -> delivered immediately
    emitter.emit("command", {}, "search");
    expect(firstReceived).toEqual([...coldCommands, "search"]);

    // Second subscribe does NOT replay already-drained commands
    unsubscribeFirst();
    const secondReceived: DesktopCommand[] = [];
    const unsubscribeSecond = channel.onCommand((cmd) => secondReceived.push(cmd));
    expect(secondReceived).toEqual([]);

    // Unmount gap: command arriving while no subscriber is attached is buffered for next mount
    unsubscribeSecond();
    emitter.emit("command", {}, { item: "item-99" });
    const thirdReceived: DesktopCommand[] = [];
    channel.onCommand((cmd) => thirdReceived.push(cmd));
    expect(thirdReceived).toEqual([{ item: "item-99" }]);
  });

  it("bounds renderer crash retries within 60s and ignores clean-exit", () => {
    let clock = 10_000;
    const tracker = createCrashTracker({ now: () => clock });

    expect(tracker.record("clean-exit")).toEqual({ action: "ignore" });
    expect(tracker.record("crashed")).toEqual({ action: "reload", attempt: 1, delayMs: 500 });
    clock += 1_000;
    expect(tracker.record("oom")).toEqual({ action: "reload", attempt: 2, delayMs: 1_500 });
    clock += 1_000;
    expect(tracker.record("killed")).toEqual({ action: "reload", attempt: 3, delayMs: 3_000 });
    clock += 1_000;
    expect(tracker.record("crashed")).toEqual({ action: "prompt", attempt: 4 });

    // After resetting (e.g. user clicked Reload) or after 60s quiet period, retries start fresh
    tracker.reset();
    expect(tracker.record("crashed")).toEqual({ action: "reload", attempt: 1, delayMs: 500 });
    clock += 61_000;
    expect(tracker.record("crashed")).toEqual({ action: "reload", attempt: 1, delayMs: 500 });
  });

  it("validates accelerators, sanitizes broken stored addKeys, and tests shortcuts before saving", () => {
    expect(isValidAccelerator(USUAL_ADD_KEYS)).toBe(true);
    expect(isValidAccelerator("Control+Option+Shift+Command+F19")).toBe(true);
    expect(isValidAccelerator("CmdOrCtrl+Shift+Space")).toBe(true);
    expect(isValidAccelerator("Alt+Up")).toBe(true);

    for (const bad of [
      "",
      "   ",
      "Control+",
      "+B",
      "B",
      "Control+Command",
      "Command+Cmd+B",
      "NotAKey+B",
      "Control+NotAKey",
      "Control+😀",
      "Control+B\n",
      null,
      123,
    ]) {
      expect(isValidAccelerator(bad), String(bad)).toBe(false);
    }

    // Malformed stored addKeys on disk is sanitized back to USUAL_ADD_KEYS on openStore
    const file = join(folder, "malformed-settings.json");
    writeFileSync(
      file,
      JSON.stringify({ addKeys: "Broken+Shortcut+Key", theme: "dark", menuBarBadge: "today" }),
    );
    const store = openStore(file);
    expect(store.read()).toEqual({
      addKeys: USUAL_ADD_KEYS,
      theme: "dark",
      menuBarBadge: "today",
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      addKeys: USUAL_ADD_KEYS,
      theme: "dark",
      menuBarBadge: "today",
    });

    // Runtime shortcut controller tests registration BEFORE writing to store and catches throws
    const displayed: Array<string | null> = [];
    let throwFor = new Set<string>(["Control+Shift+Z"]);
    const registered = new Set<string>();
    const mockShortcut = {
      register: vi.fn((keys: string) => {
        if (throwFor.has(keys)) throw new Error("Conversion failure");
        registered.add(keys);
        return true;
      }),
      isRegistered: vi.fn((keys: string) => {
        if (throwFor.has(keys)) throw new Error("Conversion failure");
        return registered.has(keys);
      }),
      unregisterAll: vi.fn(() => {
        registered.clear();
      }),
    };

    const controller = createShortcutController({
      globalShortcut: mockShortcut,
      store,
      onTrigger: () => {},
      onDisplayKeys: (k) => displayed.push(k),
    });

    controller.applyInitial();
    expect(store.read().addKeys).toBe(USUAL_ADD_KEYS);
    expect(controller.isRegistered(USUAL_ADD_KEYS)).toBe(true);

    // Invalid or throwing update refuses without modifying store and restores prior shortcut
    expect(() => controller.update("Bad+Key")).toThrow(/Invalid shortcut keys/);
    expect(store.read().addKeys).toBe(USUAL_ADD_KEYS);
    expect(() => controller.update("Control+Shift+Z")).toThrow(/Invalid shortcut keys/);
    expect(store.read().addKeys).toBe(USUAL_ADD_KEYS);
    expect(registered.has(USUAL_ADD_KEYS)).toBe(true);

    // Startup recovery when even stored accelerator throws: falls back to null if USUAL also throws
    throwFor = new Set<string>([USUAL_ADD_KEYS]);
    controller.applyInitial();
    expect(store.read().addKeys).toBeNull();
    expect(controller.isRegistered("Bad+Key")).toBe(false);
    expect(controller.isRegistered(USUAL_ADD_KEYS)).toBe(false);
  });

  it("validates all IPC payloads strictly at the main-process boundary", () => {
    expect(validateTheme("dark")).toBe("dark");
    expect(() => validateTheme("sepia")).toThrow();
    expect(() => validateTheme(null)).toThrow();

    expect(validateCount(0)).toBe(0);
    expect(validateCount(12)).toBe(12);
    expect(() => validateCount(-1)).toThrow();
    expect(() => validateCount(1.5)).toThrow();
    expect(() => validateCount(Number.NaN)).toThrow();
    expect(() => validateCount("3")).toThrow();

    expect(validateItemId("item_123-abc")).toBe("item_123-abc");
    expect(() => validateItemId("../secret")).toThrow();
    expect(() => validateItemId("")).toThrow();
    expect(() => validateItemId(42)).toThrow();

    expect(validateFindInPage("hello", { forward: false, isNew: true })).toEqual({
      text: "hello",
      options: { forward: false, isNew: true },
    });
    expect(validateFindInPage("", undefined)).toEqual({
      text: "",
      options: { forward: true, isNew: false },
    });
    expect(() => validateFindInPage(123, undefined)).toThrow();
    expect(() => validateFindInPage("a", { forward: "yes" })).toThrow();

    expect(validatePickFolderMode(undefined)).toBe("copy");
    expect(validatePickFolderMode("browse")).toBe("browse");
    expect(() => validatePickFolderMode("delete")).toThrow();

    expect(
      validateSettingsChange({ opensAtLogin: true, addKeys: null, menuBarBadge: "today" }),
    ).toEqual({ opensAtLogin: true, addKeys: null, menuBarBadge: "today" });
    expect(() => validateSettingsChange(null)).toThrow();
    expect(() => validateSettingsChange({ opensAtLogin: "yes" })).toThrow();
    expect(() => validateSettingsChange({ addKeys: "Bad+Shortcut" })).toThrow();
    expect(() => validateSettingsChange({ menuBarBadge: "invalid" })).toThrow();

    const validMenuBar = {
      waitingCount: 2,
      waitingItems: [{ kind: "item", id: "i1", label: "Check fence" }],
      todayEnabled: true,
      today: {
        doneCount: 1,
        totalCount: 3,
        openCount: 2,
        nextItems: [{ id: "i2", title: "Call" }],
      },
      focus: {
        id: "f1",
        label: "Write",
        startedAt: "2026-12-28T10:00:00.000Z",
        plannedMinutes: 25,
        status: "running",
      },
      places: [{ id: "today", name: "Today", path: "/today", key: "T", section: "pages" }],
    };
    expect(validateMenuBarState(validMenuBar)).toEqual(validMenuBar);
    expect(() => validateMenuBarState(null)).toThrow();
    expect(() => validateMenuBarState({ ...validMenuBar, waitingCount: -1 })).toThrow();
    expect(() =>
      validateMenuBarState({
        ...validMenuBar,
        places: [{ id: "x", name: "Evil", path: "https://evil.example", section: "pages" }],
      }),
    ).toThrow();
    expect(() =>
      validateMenuBarState({
        ...validMenuBar,
        places: [{ id: "x", name: "Evil", path: "//evil.example", section: "pages" }],
      }),
    ).toThrow();
  });

  it("refuses Back/Forward history navigation to file:// waiting.html or non-page entries", () => {
    const makeHistory = (entries: string[], activeIndex: number) => ({
      canGoBack: () => activeIndex > 0,
      canGoForward: () => activeIndex < entries.length - 1,
      getActiveIndex: () => activeIndex,
      getEntryAtIndex: (idx: number) => (entries[idx] ? { url: entries[idx] } : null),
    });

    // Previous entry is waiting.html (file://) -> refused
    expect(
      canNavigateHistory(
        makeHistory(["file:///Applications/B4Work.app/waiting.html", `${home}/today`], 1),
        "back",
        home,
      ),
    ).toBe(false);

    // Previous entry is a /files/ attachment -> refused
    expect(
      canNavigateHistory(
        makeHistory([`${home}/files/abc/doc.pdf`, `${home}/today`], 1),
        "back",
        home,
      ),
    ).toBe(false);

    // Normal B4Work page history -> allowed
    expect(
      canNavigateHistory(makeHistory([`${home}/today`, `${home}/settings`], 1), "back", home),
    ).toBe(true);
    expect(
      canNavigateHistory(makeHistory([`${home}/today`, `${home}/settings`], 0), "forward", home),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Electron-mocked integration tests for windows.ts, contextMenu.ts, menus.ts, preload.ts
// ---------------------------------------------------------------------------

interface MockWebContents extends EventEmitter {
  url: string;
  destroyed: boolean;
  windowOpenHandler: ((details: { url: string }) => { action: string }) | null;
  historyEntries: string[];
  historyIndex: number;
  navigationHistory: {
    clear: ReturnType<typeof vi.fn>;
    canGoBack: () => boolean;
    canGoForward: () => boolean;
    getActiveIndex: () => number;
    getEntryAtIndex: (index: number) => { url: string } | null;
    goBack: ReturnType<typeof vi.fn>;
    goForward: ReturnType<typeof vi.fn>;
  };
  send: ReturnType<typeof vi.fn>;
  getURL: () => string;
  isDestroyed: () => boolean;
  setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => void;
  downloadURL: ReturnType<typeof vi.fn>;
  copyImageAt: ReturnType<typeof vi.fn>;
  replaceMisspelling: ReturnType<typeof vi.fn>;
  findInPage: ReturnType<typeof vi.fn>;
  stopFindInPage: ReturnType<typeof vi.fn>;
  undo: ReturnType<typeof vi.fn>;
  redo: ReturnType<typeof vi.fn>;
  print: ReturnType<typeof vi.fn>;
  session: { addWordToSpellCheckerDictionary: ReturnType<typeof vi.fn> };
}

class MockBrowserWindow extends EventEmitter {
  static instances: MockBrowserWindow[] = [];
  static focused: MockBrowserWindow | null = null;
  static getAllWindows = () => MockBrowserWindow.instances.filter((w) => !w.destroyed);
  static getFocusedWindow = () => MockBrowserWindow.focused;
  static fromWebContents = (wc: unknown) =>
    MockBrowserWindow.instances.find((w) => w.webContents === wc) ?? null;

  readonly options: Record<string, unknown>;
  readonly webContents: MockWebContents;
  visible = false;
  destroyed = false;
  title = "";
  backgroundColor = "";
  bounds: { x: number; y: number; width: number; height: number };

  constructor(options: Record<string, unknown>) {
    super();
    this.options = options;
    this.title = typeof options.title === "string" ? options.title : "";
    this.backgroundColor =
      typeof options.backgroundColor === "string" ? options.backgroundColor : "";
    this.bounds = {
      x: 0,
      y: 0,
      width: typeof options.width === "number" ? options.width : 1280,
      height: typeof options.height === "number" ? options.height : 860,
    };

    const wc = Object.assign(new EventEmitter(), {
      url: "",
      destroyed: false,
      windowOpenHandler: null as ((details: { url: string }) => { action: string }) | null,
      historyEntries: [] as string[],
      historyIndex: -1,
      navigationHistory: {
        clear: vi.fn(() => {
          const current = wc.historyEntries[wc.historyIndex];
          wc.historyEntries = current ? [current] : [];
          wc.historyIndex = current ? 0 : -1;
        }),
        canGoBack: () => wc.historyIndex > 0,
        canGoForward: () => wc.historyIndex >= 0 && wc.historyIndex < wc.historyEntries.length - 1,
        getActiveIndex: () => wc.historyIndex,
        getEntryAtIndex: (idx: number) =>
          wc.historyEntries[idx] ? { url: wc.historyEntries[idx] } : null,
        goBack: vi.fn(() => {
          if (wc.historyIndex > 0) {
            wc.historyIndex -= 1;
            wc.url = wc.historyEntries[wc.historyIndex] ?? wc.url;
          }
        }),
        goForward: vi.fn(() => {
          if (wc.historyIndex < wc.historyEntries.length - 1) {
            wc.historyIndex += 1;
            wc.url = wc.historyEntries[wc.historyIndex] ?? wc.url;
          }
        }),
      },
      send: vi.fn(),
      getURL: () => wc.url,
      isDestroyed: () => wc.destroyed,
      setWindowOpenHandler: (fn: (details: { url: string }) => { action: string }) => {
        wc.windowOpenHandler = fn;
      },
      downloadURL: vi.fn(),
      copyImageAt: vi.fn(),
      replaceMisspelling: vi.fn(),
      findInPage: vi.fn(() => 1),
      stopFindInPage: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      print: vi.fn(),
      session: { addWordToSpellCheckerDictionary: vi.fn() },
    }) as MockWebContents;

    this.webContents = wc;
    MockBrowserWindow.instances.push(this);
  }

  loadURL = vi.fn(async (url: string) => {
    this.webContents.url = url;
    this.webContents.historyEntries = this.webContents.historyEntries.slice(
      0,
      this.webContents.historyIndex + 1,
    );
    this.webContents.historyEntries.push(url);
    this.webContents.historyIndex = this.webContents.historyEntries.length - 1;
  });

  loadFile = vi.fn(async (filePath: string) => {
    const fileUrl = `file://${filePath}`;
    this.webContents.url = fileUrl;
    this.webContents.historyEntries.push(fileUrl);
    this.webContents.historyIndex = this.webContents.historyEntries.length - 1;
  });

  show = vi.fn(() => {
    this.visible = true;
  });
  focus = vi.fn();
  hide = vi.fn(() => {
    this.visible = false;
  });
  destroy = vi.fn(() => {
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.emit("closed");
  });
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  isMinimized = () => false;
  restore = vi.fn();
  isFullScreen = () => false;
  setFullScreen = vi.fn();
  setPosition = vi.fn((x: number, y: number) => {
    this.bounds.x = x;
    this.bounds.y = y;
  });
  getBounds = vi.fn(() => ({ ...this.bounds }));
  getContentBounds = vi.fn(() => ({ ...this.bounds }));
  setVisibleOnAllWorkspaces = vi.fn();
  setAlwaysOnTop = vi.fn();
  setTitle = vi.fn((t: string) => {
    this.title = t;
  });
  setBackgroundColor = vi.fn((c: string) => {
    this.backgroundColor = c;
  });
}

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe("Electron integration behavior (windows, contextMenu, preload, menus)", () => {
  const home = "http://127.0.0.1:4310";
  let openExternalMock: ReturnType<typeof vi.fn>;
  let showMessageBoxMock: ReturnType<typeof vi.fn>;
  let menuBuildMock: ReturnType<typeof vi.fn>;
  let lastBuiltMenu: Array<{ label?: string; click?: () => void }>;
  let fileSessionBeforeRequest:
    | ((details: { url: string }, cb: (res: { cancel: boolean }) => void) => void)
    | null;
  let fileSessionPermCheck: (() => boolean) | null;
  let fileSessionPermReq: ((c: unknown, p: string, cb: (ok: boolean) => void) => void) | null;
  let fileSessionCookiesSet: ReturnType<typeof vi.fn>;
  let defaultSessionCookiesGet: ReturnType<typeof vi.fn>;
  let appEmitter: EventEmitter;
  let powerMonitorEmitter: EventEmitter;
  let displayWorkArea: { x: number; y: number; width: number; height: number };
  let lastTray: {
    setToolTip: ReturnType<typeof vi.fn>;
    setTitle: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
  } | null;
  let exposedBridge: Record<string, unknown> | null;
  let ipcRendererEmitter: EventEmitter;

  beforeEach(() => {
    vi.resetModules();
    MockBrowserWindow.instances = [];
    MockBrowserWindow.focused = null;
    openExternalMock = vi.fn(async () => {});
    showMessageBoxMock = vi.fn(async () => ({ response: 0 }));
    lastBuiltMenu = [];
    menuBuildMock = vi.fn((items: Array<{ label?: string; click?: () => void }>) => {
      lastBuiltMenu = items;
      return { popup: vi.fn() };
    });
    fileSessionBeforeRequest = null;
    fileSessionPermCheck = null;
    fileSessionPermReq = null;
    fileSessionCookiesSet = vi.fn(async () => {});
    defaultSessionCookiesGet = vi.fn(async () => [{ name: "b4work_token", value: "sess-123" }]);
    appEmitter = new EventEmitter();
    powerMonitorEmitter = new EventEmitter();
    displayWorkArea = { x: 0, y: 0, width: 1440, height: 900 };
    lastTray = null;
    exposedBridge = null;
    ipcRendererEmitter = new EventEmitter();

    vi.doMock("electron", () => ({
      app: Object.assign(appEmitter, {
        name: "B4Work",
        focus: vi.fn(),
        quit: vi.fn(),
        dock: { setMenu: vi.fn() },
      }),
      BrowserWindow: MockBrowserWindow,
      clipboard: { writeText: vi.fn() },
      contextBridge: {
        exposeInMainWorld: vi.fn((_name: string, api: Record<string, unknown>) => {
          exposedBridge = api;
        }),
      },
      dialog: {
        showMessageBox: showMessageBoxMock,
        showMessageBoxSync: vi.fn(() => 0),
        showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      },
      ipcRenderer: {
        invoke: vi.fn(),
        on: (ch: string, fn: (...args: unknown[]) => void) => ipcRendererEmitter.on(ch, fn),
        off: (ch: string, fn: (...args: unknown[]) => void) => ipcRendererEmitter.off(ch, fn),
      },
      Menu: {
        buildFromTemplate: menuBuildMock,
        setApplicationMenu: vi.fn(),
      },
      nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
      powerMonitor: powerMonitorEmitter,
      screen: {
        getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 } }),
        getDisplayNearestPoint: () => ({ workArea: displayWorkArea }),
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      },
      session: {
        defaultSession: {
          cookies: { get: defaultSessionCookiesGet },
        },
        fromPartition: vi.fn((partition: string) => ({
          partition,
          setPermissionCheckHandler: (fn: () => boolean) => {
            fileSessionPermCheck = fn;
          },
          setPermissionRequestHandler: (
            fn: (c: unknown, p: string, cb: (ok: boolean) => void) => void,
          ) => {
            fileSessionPermReq = fn;
          },
          webRequest: {
            onBeforeRequest: (
              fn: (details: { url: string }, cb: (res: { cancel: boolean }) => void) => void,
            ) => {
              fileSessionBeforeRequest = fn;
            },
          },
          cookies: {
            set: fileSessionCookiesSet,
            remove: vi.fn(async () => {}),
          },
        })),
      },
      shell: { openExternal: openExternalMock },
      Tray: vi.fn(function MockTray() {
        lastTray = {
          setToolTip: vi.fn(),
          setTitle: vi.fn(),
          setContextMenu: vi.fn(),
        };
        return lastTray;
      }),
    }));
  });

  it("hardens all windows, isolates file windows, clears waiting.html history, and guards Back/Forward", async () => {
    const { createWindows, FILE_WINDOW_PARTITION, HARDENED_WEB_PREFERENCES } = await import(
      "../windows.ts"
    );
    const { session } = await import("electron");

    const windows = createWindows({ isShown: true, onLost: () => {} });
    expect(session.fromPartition).toHaveBeenCalledWith(FILE_WINDOW_PARTITION);
    expect(FILE_WINDOW_PARTITION.startsWith("persist:")).toBe(false);

    const [rawMainWin, rawAddWin] = MockBrowserWindow.instances;
    const mainWin = must(rawMainWin, "mainWin");
    const addWin = must(rawAddWin, "addWin");
    expect(mainWin.options.webPreferences).toMatchObject(HARDENED_WEB_PREFERENCES);
    expect(addWin.options.webPreferences).toMatchObject(HARDENED_WEB_PREFERENCES);

    // Waiting page loads first, then real home loads -> navigationHistory is cleared!
    windows.showWaiting();
    expect(mainWin.webContents.historyEntries[0]).toMatch(/^file:.*waiting\.html$/);
    await windows.load(home);
    expect(mainWin.webContents.navigationHistory.clear).toHaveBeenCalledOnce();
    expect(mainWin.webContents.historyEntries).toEqual([home]);

    // Even if a file:// entry were still behind in history, goBack() refuses it
    mainWin.webContents.historyEntries = ["file:///waiting.html", `${home}/today`];
    mainWin.webContents.historyIndex = 1;
    mainWin.webContents.url = `${home}/today`;
    MockBrowserWindow.focused = mainWin;
    windows.goBack();
    expect(mainWin.webContents.navigationHistory.goBack).not.toHaveBeenCalled();

    // Navigating between two real B4Work pages succeeds
    mainWin.webContents.historyEntries = [`${home}/today`, `${home}/settings`];
    mainWin.webContents.historyIndex = 1;
    mainWin.webContents.url = `${home}/settings`;
    windows.goBack();
    expect(mainWin.webContents.navigationHistory.goBack).toHaveBeenCalledOnce();

    // Quick Add window is refused by goBack() / goForward()
    addWin.webContents.historyEntries = [`${home}/today`, `${home}/add`];
    addWin.webContents.historyIndex = 1;
    addWin.webContents.url = `${home}/add`;
    MockBrowserWindow.focused = addWin;
    windows.goBack();
    expect(addWin.webContents.navigationHistory.goBack).not.toHaveBeenCalled();

    // Opening an attachment creates an isolated file window with scoped cookie and blocked /api/*
    const fileUrl = `${home}/files/3fa9c2e17b04d8153fa9c2e17b04d815/offer.pdf`;
    mainWin.webContents.windowOpenHandler?.({ url: fileUrl });
    await vi.waitFor(() => expect(fileSessionCookiesSet).toHaveBeenCalledOnce());
    expect(fileSessionCookiesSet).toHaveBeenCalledWith({
      url: `${home}/files/`,
      name: "b4work_token",
      value: "sess-123",
      httpOnly: true,
      sameSite: "strict",
      path: "/files/",
    });

    const fileWin = must(MockBrowserWindow.instances[2], "fileWin");
    expect(fileWin.options.webPreferences).toMatchObject(HARDENED_WEB_PREFERENCES);
    expect((fileWin.options.webPreferences as Record<string, unknown>).preload).toBeUndefined();
    expect(windows.isFileWebContents(fileWin.webContents as never)).toBe(true);
    expect(windows.isFileWebContents(mainWin.webContents as never)).toBe(false);

    // File window is refused by goBack() / goForward()
    fileWin.webContents.historyEntries = [`${home}/today`, fileUrl];
    fileWin.webContents.historyIndex = 1;
    fileWin.webContents.url = fileUrl;
    MockBrowserWindow.focused = fileWin;
    windows.goBack();
    expect(fileWin.webContents.navigationHistory.goBack).not.toHaveBeenCalled();

    // File session denies all permissions and blocks /api/* while allowing /files/*
    expect(fileSessionPermCheck?.()).toBe(false);
    const permAnswer = vi.fn();
    fileSessionPermReq?.(null, "notifications", permAnswer);
    expect(permAnswer).toHaveBeenCalledWith(false);

    const apiCb = vi.fn();
    fileSessionBeforeRequest?.({ url: `${home}/api/items` }, apiCb);
    expect(apiCb).toHaveBeenCalledWith({ cancel: true });
    const fileCb = vi.fn();
    fileSessionBeforeRequest?.({ url: fileUrl }, fileCb);
    expect(fileCb).toHaveBeenCalledWith({ cancel: false });

    // File window blocks will-navigate, will-redirect, and will-frame-navigate to "page" URLs
    const navEv = { url: `${home}/today`, preventDefault: vi.fn() };
    fileWin.webContents.emit("will-navigate", navEv);
    expect(navEv.preventDefault).toHaveBeenCalledOnce();

    const redirEv = { url: `${home}/settings`, isMainFrame: true, preventDefault: vi.fn() };
    fileWin.webContents.emit("will-redirect", redirEv);
    expect(redirEv.preventDefault).toHaveBeenCalledOnce();

    const frameEv = { url: `${home}/api/items`, isMainFrame: false, preventDefault: vi.fn() };
    fileWin.webContents.emit("will-frame-navigate", frameEv);
    expect(frameEv.preventDefault).toHaveBeenCalledOnce();

    // Realistic Electron ordering: `will-frame-navigate` fires BEFORE `will-navigate`.
    // Main-frame `will-frame-navigate` must NOT preventDefault() (which would suppress
    // `will-navigate`) and must NOT duplicate external opens.
    let extFramePrevented = false;
    const extFrame = {
      url: "https://example.com/out",
      isMainFrame: true,
      preventDefault: vi.fn(() => {
        extFramePrevented = true;
      }),
    };
    const extNav = { url: "https://example.com/out", preventDefault: vi.fn() };
    mainWin.webContents.emit("will-frame-navigate", extFrame);
    expect(extFrame.preventDefault).not.toHaveBeenCalled();
    if (!extFramePrevented) mainWin.webContents.emit("will-navigate", extNav);
    expect(extNav.preventDefault).toHaveBeenCalledOnce();
    expect(openExternalMock).toHaveBeenCalledTimes(1);
    expect(openExternalMock).toHaveBeenCalledWith("https://example.com/out");

    // Subframe `will-frame-navigate` IS prevented immediately without opening externally
    const subFrame = {
      url: "https://evil.example/subframe",
      isMainFrame: false,
      preventDefault: vi.fn(),
    };
    mainWin.webContents.emit("will-frame-navigate", subFrame);
    expect(subFrame.preventDefault).toHaveBeenCalledOnce();
    expect(openExternalMock).toHaveBeenCalledTimes(1);

    // 3xx redirects to external URLs are prevented without calling openExternal
    const extRedir = {
      url: "https://evil.example/redirect",
      isMainFrame: true,
      preventDefault: vi.fn(),
    };
    mainWin.webContents.emit("will-redirect", extRedir);
    expect(extRedir.preventDefault).toHaveBeenCalledOnce();
    expect(openExternalMock).toHaveBeenCalledTimes(1);

    // File window: main-frame `will-frame-navigate` defers to `will-navigate`, which opens
    // external http(s) links once and denies "page" navigations without calling openExternal
    let fileExtPrevented = false;
    const fileExtFrame = {
      url: "https://example.com/from-pdf",
      isMainFrame: true,
      preventDefault: vi.fn(() => {
        fileExtPrevented = true;
      }),
    };
    const fileExtNav = { url: "https://example.com/from-pdf", preventDefault: vi.fn() };
    fileWin.webContents.emit("will-frame-navigate", fileExtFrame);
    expect(fileExtFrame.preventDefault).not.toHaveBeenCalled();
    if (!fileExtPrevented) fileWin.webContents.emit("will-navigate", fileExtNav);
    expect(fileExtNav.preventDefault).toHaveBeenCalledOnce();
    expect(openExternalMock).toHaveBeenCalledTimes(2);
    expect(openExternalMock).toHaveBeenLastCalledWith("https://example.com/from-pdf");
  });

  it("wires Edit -> Undo/Redo, File -> Print, and View -> Back/Forward in menus.ts through windows", async () => {
    const { createAppMenu } = await import("../menus.ts");
    const goBack = vi.fn();
    const goForward = vi.fn();
    const undo = vi.fn();
    const redo = vi.fn();
    const print = vi.fn();
    createAppMenu({
      goBack,
      goForward,
      undo,
      redo,
      print,
      send: vi.fn(),
      openAnother: vi.fn(),
      openInBrowser: vi.fn(),
    } as never);

    const fileMenu = lastBuiltMenu.find((item) => item.label === "File") as
      | { submenu?: Array<{ label?: string; click?: () => void }> }
      | undefined;
    fileMenu?.submenu?.find((item) => item.label === "Print…")?.click?.();
    expect(print).toHaveBeenCalledOnce();

    const editMenu = lastBuiltMenu.find((item) => item.label === "Edit") as
      | {
          submenu?: Array<{
            label?: string;
            role?: string;
            accelerator?: string;
            click?: () => void;
          }>;
        }
      | undefined;
    const undoItem = editMenu?.submenu?.find((item) => item.label === "Undo");
    const redoItem = editMenu?.submenu?.find((item) => item.label === "Redo");
    expect(undoItem?.role).toBeUndefined();
    expect(undoItem?.accelerator).toBe("Command+Z");
    expect(redoItem?.role).toBeUndefined();
    expect(redoItem?.accelerator).toBe("Shift+Command+Z");
    undoItem?.click?.();
    redoItem?.click?.();
    expect(undo).toHaveBeenCalledOnce();
    expect(redo).toHaveBeenCalledOnce();

    const viewMenu = lastBuiltMenu.find((item) => item.label === "View") as
      | { submenu?: Array<{ label?: string; click?: () => void }> }
      | undefined;
    viewMenu?.submenu?.find((item) => item.label === "Back")?.click?.();
    viewMenu?.submenu?.find((item) => item.label === "Forward")?.click?.();
    expect(goBack).toHaveBeenCalledOnce();
    expect(goForward).toHaveBeenCalledOnce();
  });

  it("routes windows.undo()/redo() via IPC to focused B4Work pages and falls back to native webContents for Quick Add and file windows", async () => {
    const { createWindows } = await import("../windows.ts");
    const windows = createWindows({ isShown: true, onLost: () => {} });
    await windows.load(home);

    const [mainWin, addWin] = MockBrowserWindow.instances as [MockBrowserWindow, MockBrowserWindow];

    // Focused main page window receives IPC "undo" / "redo"
    MockBrowserWindow.focused = mainWin;
    windows.undo();
    windows.redo();
    expect(mainWin.webContents.send).toHaveBeenNthCalledWith(1, "command", "undo");
    expect(mainWin.webContents.send).toHaveBeenNthCalledWith(2, "command", "redo");
    expect(mainWin.webContents.undo).not.toHaveBeenCalled();
    expect(mainWin.webContents.redo).not.toHaveBeenCalled();

    // Focused Quick Add panel falls back to native webContents.undo()/redo()
    windows.toggleAdd();
    MockBrowserWindow.focused = addWin;
    addWin.webContents.send.mockClear();
    windows.undo();
    windows.redo();
    expect(addWin.webContents.send).not.toHaveBeenCalled();
    expect(addWin.webContents.undo).toHaveBeenCalledOnce();
    expect(addWin.webContents.redo).toHaveBeenCalledOnce();

    // Focused standalone file window falls back to native webContents.undo()/redo()
    mainWin.webContents.windowOpenHandler?.({
      url: `${home}/files/1234567890abcdef1234567890abcdef/form.pdf`,
    });
    await Promise.resolve();
    const fileWin = must(MockBrowserWindow.instances.at(-1), "fileWin");
    MockBrowserWindow.focused = fileWin;
    windows.undo();
    windows.redo();
    expect(fileWin.webContents.send).not.toHaveBeenCalled();
    expect(fileWin.webContents.undo).toHaveBeenCalledOnce();
    expect(fileWin.webContents.redo).toHaveBeenCalledOnce();

    // No focused window is a clean no-op
    MockBrowserWindow.focused = null;
    mainWin.webContents.send.mockClear();
    windows.undo();
    windows.redo();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
  });

  it("recovers from render-process-gone on main, add, and secondary page windows", async () => {
    vi.useFakeTimers();
    try {
      const { createWindows } = await import("../windows.ts");
      const windows = createWindows({ isShown: true, onLost: () => {} });
      await windows.load(home);

      const [mainWin, addWin] = MockBrowserWindow.instances as [
        MockBrowserWindow,
        MockBrowserWindow,
      ];

      // Quick Add loads once; when hidden and crashed, state resets so next toggleAdd reloads it
      windows.toggleAdd();
      expect(addWin.loadURL).toHaveBeenCalledTimes(1);
      addWin.hide();
      addWin.webContents.emit("render-process-gone", {}, { reason: "clean-exit" });
      windows.toggleAdd(); // clean-exit did NOT reset isAddLoaded
      expect(addWin.loadURL).toHaveBeenCalledTimes(1);

      // Real crash while visible reloads /add immediately
      addWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      expect(addWin.loadURL).toHaveBeenCalledTimes(2);

      // Real crash while hidden resets state and reloads on next open
      addWin.hide();
      addWin.webContents.emit("render-process-gone", {}, { reason: "oom" });
      expect(addWin.loadURL).toHaveBeenCalledTimes(2);
      windows.toggleAdd();
      expect(addWin.loadURL).toHaveBeenCalledTimes(3);

      // Main window ignores clean-exit, retries up to 3 times with backoff, then prompts on 4th
      mainWin.loadURL.mockClear();
      mainWin.webContents.emit("render-process-gone", {}, { reason: "clean-exit" });
      vi.advanceTimersByTime(5_000);
      expect(mainWin.loadURL).not.toHaveBeenCalled();

      mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      vi.advanceTimersByTime(500);
      expect(mainWin.loadURL).toHaveBeenCalledTimes(1);

      mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      vi.advanceTimersByTime(1_500);
      expect(mainWin.loadURL).toHaveBeenCalledTimes(2);

      mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      vi.advanceTimersByTime(3_000);
      expect(mainWin.loadURL).toHaveBeenCalledTimes(3);

      // 4th rapid crash triggers calm recovery prompt instead of infinite reloading
      mainWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      await Promise.resolve();
      expect(showMessageBoxMock).toHaveBeenCalledOnce();

      // Secondary page window reloads once, then destroys on repeated rapid crash
      windows.openAnother();
      const secondaryWin = must(MockBrowserWindow.instances.at(-1), "secondaryWin");
      expect(secondaryWin.loadURL).toHaveBeenCalledTimes(1);
      secondaryWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      expect(secondaryWin.loadURL).toHaveBeenCalledTimes(2);
      secondaryWin.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      expect(secondaryWin.destroy).toHaveBeenCalledOnce();

      // bringBack() clears main navigation history after recreating a destroyed main window
      mainWin.destroy();
      vi.advanceTimersByTime(10);
      await Promise.resolve();
      const rebuiltMain = must(
        MockBrowserWindow.instances.find((w) => !w.destroyed && w.options.name === "main"),
        "rebuiltMain",
      );
      expect(rebuiltMain.loadURL).toHaveBeenCalledWith(home);
      expect(rebuiltMain.webContents.navigationHistory.clear).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses unsafe params.srcURL in contextMenu before offering or calling downloadURL", async () => {
    const { addContextMenu } = await import("../contextMenu.ts");
    const win = new MockBrowserWindow({});
    addContextMenu(win as never, { getHome: () => home, isFileWindow: false });

    // Unsafe file:// image URL omits Save Picture…
    win.webContents.emit(
      "context-menu",
      {},
      {
        mediaType: "image",
        srcURL: "file:///etc/passwd",
        x: 10,
        y: 20,
        dictionarySuggestions: [],
        isEditable: false,
        linkURL: "",
        misspelledWord: "",
        selectionText: "",
      },
    );
    expect(lastBuiltMenu.map((item) => item.label)).toEqual(["Copy Picture"]);
    expect(win.webContents.downloadURL).not.toHaveBeenCalled();

    // Valid https:// image URL offers Save Picture… and calls downloadURL
    win.webContents.emit(
      "context-menu",
      {},
      {
        mediaType: "image",
        srcURL: "https://example.com/photo.png",
        x: 10,
        y: 20,
        dictionarySuggestions: [],
        isEditable: false,
        linkURL: "",
        misspelledWord: "",
        selectionText: "",
      },
    );
    const saveItem = lastBuiltMenu.find((item) => item.label === "Save Picture…");
    expect(saveItem).toBeDefined();
    saveItem?.click?.();
    expect(win.webContents.downloadURL).toHaveBeenCalledWith("https://example.com/photo.png");
  });

  it("buffers cold-start commands eagerly in preload.ts before onCommand is subscribed", async () => {
    await import("../preload.ts");
    const bridge = must(exposedBridge, "exposedBridge");

    // Emit cold-start b4work://add and b4work://item IPC commands before React mounts
    ipcRendererEmitter.emit("command", {}, { add: { text: "Draft task" } });
    ipcRendererEmitter.emit("command", {}, { item: "abc-123" });

    const received: DesktopCommand[] = [];
    const onCommand = bridge.onCommand as (listener: (cmd: DesktopCommand) => void) => () => void;
    const unsubscribe = onCommand((cmd) => received.push(cmd));
    expect(received).toEqual([{ add: { text: "Draft task" } }, { item: "abc-123" }]);
    unsubscribe();
  });

  it("sizes Quick Add to 620x420 with macOS full-screen visibility and clamps position inside workArea", async () => {
    const originalPlatform = process.platform;
    const setPlatform = (value: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { value, configurable: true });
    };

    try {
      setPlatform("darwin");
      const { createWindows } = await import("../windows.ts");
      const windows = createWindows({ isShown: true, onLost: () => {} });
      await windows.load(home);

      const addWin = must(MockBrowserWindow.instances[1], "addWin");
      expect(addWin.options).toMatchObject({
        width: 620,
        height: 420,
        minWidth: 620,
        minHeight: 420,
      });
      expect(addWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
        visibleOnFullScreen: true,
      });
      expect(addWin.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");

      // Normal display with macOS menu bar offset
      displayWorkArea = { x: 0, y: 25, width: 1440, height: 875 };
      windows.toggleAdd();
      expect(addWin.setPosition).toHaveBeenLastCalledWith(410, 162);
      addWin.hide();

      // Tiny display smaller than Quick Add -> clamped to workArea origin, never under menu bar
      displayWorkArea = { x: 40, y: 38, width: 500, height: 360 };
      windows.toggleAdd();
      expect(addWin.setPosition).toHaveBeenLastCalledWith(40, 38);
      addWin.hide();

      // Uses actual window bounds from getBounds() when clamping
      addWin.bounds.width = 700;
      addWin.bounds.height = 500;
      displayWorkArea = { x: 100, y: 25, width: 650, height: 460 };
      windows.toggleAdd();
      expect(addWin.setPosition).toHaveBeenLastCalledWith(100, 25);
      addWin.hide();

      // Secondary display at negative X stays cleanly within its own workArea
      addWin.bounds.width = 620;
      addWin.bounds.height = 420;
      displayWorkArea = { x: -1920, y: 25, width: 1920, height: 1055 };
      windows.toggleAdd();
      expect(addWin.setPosition).toHaveBeenLastCalledWith(-1270, 216);

      // Non-macOS skips macOS-only workspace/floating calls
      MockBrowserWindow.instances = [];
      setPlatform("linux");
      createWindows({ isShown: true, onLost: () => {} });
      const linuxAddWin = must(MockBrowserWindow.instances[1], "linuxAddWin");
      expect(linuxAddWin.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
      expect(linuxAddWin.setAlwaysOnTop).not.toHaveBeenCalled();
    } finally {
      setPlatform(originalPlatform);
    }
  });

  it("keeps menu bar focus countdown running after cancelled before-quit, refreshes on resume, and cleans up on will-quit", async () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-28T10:00:00.000Z");
    vi.setSystemTime(startMs);
    try {
      const { createMenuBarIcon } = await import("../menus.ts");
      const stubWindows = {
        showMain: vi.fn(),
        toggleAdd: vi.fn(),
        send: vi.fn(),
        sendQuiet: vi.fn(),
      };
      const icon = createMenuBarIcon(stubWindows as never, "waiting");
      const tray = must(lastTray, "tray");

      icon.updateState({
        waitingCount: 0,
        waitingItems: [],
        todayEnabled: true,
        today: null,
        focus: {
          id: "focus-1",
          label: "Deep work",
          startedAt: new Date(startMs).toISOString(),
          plannedMinutes: 25,
          status: "running",
        },
        places: [],
      });
      expect(tray.setTitle).toHaveBeenLastCalledWith("25 min");

      // Cancelled quit fires `before-quit` without `will-quit` -> timer MUST stay alive
      appEmitter.emit("before-quit");
      vi.advanceTimersByTime(60_000);
      expect(tray.setTitle).toHaveBeenLastCalledWith("24 min");

      // System wake (`powerMonitor` resume) immediately refreshes tray title after sleep drift
      vi.setSystemTime(Date.now() + 5 * 60_000);
      powerMonitorEmitter.emit("resume");
      expect(tray.setTitle).toHaveBeenLastCalledWith("19 min");

      // Real quit (`will-quit`) clears the focus timer and detaches the resume listener
      const titleCallsBeforeQuit = tray.setTitle.mock.calls.length;
      appEmitter.emit("will-quit");
      vi.advanceTimersByTime(120_000);
      powerMonitorEmitter.emit("resume");
      expect(tray.setTitle.mock.calls.length).toBe(titleCallsBeforeQuit);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles rejected loadFile(waiting.html), shell.openExternal, and app.whenReady without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const { createWindows } = await import("../windows.ts");
      const windows = createWindows({ isShown: true, onLost: () => {} });
      const mainWin = must(MockBrowserWindow.instances[0], "mainWin");

      // 1. Aborted waiting.html load (-3 / ERR_ABORTED) is ignored silently
      mainWin.loadFile.mockRejectedValueOnce(
        Object.assign(new Error("ERR_ABORTED (-3)"), { code: "ERR_ABORTED", errno: -3 }),
      );
      windows.showWaiting();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(errorSpy).not.toHaveBeenCalled();

      // 2. Unexpected waiting.html load error logs cleanly without crashing
      mainWin.loadFile.mockRejectedValueOnce(new Error("ENOENT: missing waiting.html"));
      windows.showWaiting();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to load waiting screen: ENOENT: missing waiting.html"),
      );

      // 3. Rejected shell.openExternal logs cleanly across navigation and openInBrowser
      await windows.load(home);
      errorSpy.mockClear();
      openExternalMock.mockRejectedValue(new Error("No default browser configured"));

      const extNav = { url: "https://example.com/guide", preventDefault: vi.fn() };
      mainWin.webContents.emit("will-navigate", extNav);
      windows.openInBrowser();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to open external URL: No default browser configured"),
      );

      // 4. Fatal app.whenReady().then(run) failure in main.ts logs cleanly and quits even if dialog fails
      errorSpy.mockClear();
      vi.resetModules();
      const mainQuit = vi.fn();
      const mainDialogFail = vi.fn(async () => {
        throw new Error("dialog unavailable");
      });
      const prevDbPath = process.env.B4WORK_DB_PATH;
      process.env.B4WORK_DB_PATH = join(folder, "startup-fail.sqlite");
      try {
        vi.doMock("electron", () => ({
          app: Object.assign(new EventEmitter(), {
            name: "B4Work",
            setPath: vi.fn(),
            commandLine: { appendSwitch: vi.fn() },
            requestSingleInstanceLock: () => true,
            whenReady: () => Promise.reject(new Error("Electron boot failed")),
            quit: mainQuit,
          }),
          BrowserWindow: MockBrowserWindow,
          dialog: { showMessageBox: mainDialogFail, showMessageBoxSync: vi.fn(() => 0) },
          globalShortcut: { register: vi.fn(), isRegistered: vi.fn(), unregisterAll: vi.fn() },
          ipcMain: { handle: vi.fn() },
          Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
          nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
          powerMonitor: new EventEmitter(),
          screen: {
            getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 } }),
            getDisplayNearestPoint: () => ({ workArea: displayWorkArea }),
            getCursorScreenPoint: () => ({ x: 100, y: 100 }),
          },
          session: { defaultSession: {}, fromPartition: vi.fn() },
          shell: { openExternal: vi.fn(async () => {}) },
          Tray: vi.fn(),
        }));
        await import("../main.ts");
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("fatal startup error: Electron boot failed"),
        );
        expect(mainQuit).toHaveBeenCalledOnce();
      } finally {
        if (prevDbPath === undefined) delete process.env.B4WORK_DB_PATH;
        else process.env.B4WORK_DB_PATH = prevDbPath;
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      errorSpy.mockRestore();
    }
  });

  it("routes windows.sendQuiet to the live page window that last updated the menu bar, falling back to main", async () => {
    const { createWindows } = await import("../windows.ts");
    const windows = createWindows({ isShown: true, onLost: () => {} });
    await windows.load(home);

    const [mainWin, addWin] = MockBrowserWindow.instances as [MockBrowserWindow, MockBrowserWindow];

    // Default (before any secondary window updates menu bar) routes to main
    windows.sendQuiet("focusStart");
    expect(mainWin.webContents.send).toHaveBeenCalledWith("command", "focusStart");

    // Open a secondary page window holding live SSE state and record it as menu bar sender
    windows.openAnother();
    const secondaryWin = must(MockBrowserWindow.instances.at(-1), "secondaryWin");
    await Promise.resolve();
    windows.noteMenuBarSender(secondaryWin.webContents as never);

    mainWin.webContents.send.mockClear();
    secondaryWin.webContents.send.mockClear();
    windows.sendQuiet("focusPause");
    expect(secondaryWin.webContents.send).toHaveBeenCalledWith("command", "focusPause");
    expect(mainWin.webContents.send).not.toHaveBeenCalled();

    // Quick Add and file windows are ignored by noteMenuBarSender
    windows.noteMenuBarSender(addWin.webContents as never);
    mainWin.webContents.windowOpenHandler?.({
      url: `${home}/files/1234567890abcdef1234567890abcdef/plan.pdf`,
    });
    await Promise.resolve();
    const fileWin = must(MockBrowserWindow.instances.at(-1), "fileWin");
    windows.noteMenuBarSender(fileWin.webContents as never);

    secondaryWin.webContents.send.mockClear();
    windows.sendQuiet("focusExtend5");
    expect(secondaryWin.webContents.send).toHaveBeenCalledWith("command", "focusExtend5");

    // Once the secondary window closes, sendQuiet falls back cleanly to main
    secondaryWin.destroy();
    mainWin.webContents.send.mockClear();
    windows.sendQuiet("focusResume");
    expect(mainWin.webContents.send).toHaveBeenCalledWith("command", "focusResume");
  });

  it("guards startup before home is set, recovers stuck Quick Add loads, keeps hidden main quiet on reconnect, and recovers failed secondary windows", async () => {
    const onLost = vi.fn();
    const { createWindows } = await import("../windows.ts");
    const windows = createWindows({ isShown: true, onLost });
    const [mainWin, addWin] = MockBrowserWindow.instances as [MockBrowserWindow, MockBrowserWindow];

    // 1. Before load(home), home is null and startup-triggered actions do not hit portless 127.0.0.1
    expect(windows.getHome()).toBeNull();
    expect(windows.isAt("http://127.0.0.1")).toBe(false);
    const preStartCb = vi.fn();
    fileSessionBeforeRequest?.({ url: "http://127.0.0.1/files/abc/doc.pdf" }, preStartCb);
    expect(preStartCb).toHaveBeenCalledWith({ cancel: true });

    windows.toggleAdd();
    windows.openAddWith({ text: "Early capture" });
    windows.openAnother();
    windows.openInBrowser();
    windows.send("find");
    windows.sendQuiet("focusStart");
    expect(addWin.show).not.toHaveBeenCalled();
    expect(addWin.loadURL).not.toHaveBeenCalled();
    expect(MockBrowserWindow.instances).toHaveLength(2);
    expect(openExternalMock).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();

    // 2. Initial load shows main once; hiding main keeps background reconnects quiet
    await windows.load(home);
    expect(mainWin.show).toHaveBeenCalledTimes(1);
    expect(mainWin.isVisible()).toBe(true);

    mainWin.hide();
    expect(mainWin.isVisible()).toBe(false);
    windows.showWaiting();
    expect(mainWin.show).toHaveBeenCalledTimes(1);
    expect(mainWin.isVisible()).toBe(false);
    await windows.load(home);
    expect(mainWin.show).toHaveBeenCalledTimes(1);
    expect(mainWin.isVisible()).toBe(false);

    // 3. Failed add.loadURL resets isAddLoaded so Quick Add retries on the next open
    addWin.loadURL.mockRejectedValueOnce(new Error("ERR_CONNECTION_REFUSED"));
    windows.toggleAdd();
    expect(addWin.loadURL).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    addWin.hide();
    windows.toggleAdd();
    expect(addWin.loadURL).toHaveBeenCalledTimes(2);
    addWin.hide();

    // 4. Visible secondary window hitting did-fail-load calls onLost and recovers on reconnect (including port change)
    windows.openAnother();
    const secondaryWin = must(MockBrowserWindow.instances.at(-1), "secondaryWin");
    secondaryWin.show();
    secondaryWin.webContents.emit("did-navigate", {}, `${home}/s/garden?view=list`);
    secondaryWin.webContents.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      `${home}/s/garden?view=list`,
      true,
    );
    secondaryWin.webContents.emit("did-stop-loading");
    expect(onLost).toHaveBeenCalledOnce();

    // Healthy second secondary window on same origin is NOT reloaded when origin stays unchanged
    windows.openAnother();
    const healthySecondary = must(MockBrowserWindow.instances.at(-1), "healthySecondary");
    healthySecondary.show();
    healthySecondary.loadURL.mockClear();
    secondaryWin.loadURL.mockClear();

    await windows.load(home);
    expect(secondaryWin.loadURL).toHaveBeenCalledWith(`${home}/s/garden?view=list`);
    expect(healthySecondary.loadURL).not.toHaveBeenCalled();

    // When daemon restarts on a new port, ALL open secondary windows rebase onto the new origin
    const newHome = "http://127.0.0.1:4399";
    secondaryWin.loadURL.mockClear();
    healthySecondary.loadURL.mockClear();
    await windows.load(newHome);
    expect(secondaryWin.loadURL).toHaveBeenCalledWith(`${newHome}/s/garden?view=list`);
    expect(healthySecondary.loadURL).toHaveBeenCalledWith(`${newHome}/`);
  });

  it("prevents window-local menu shortcuts from hijacking Quick Add or file windows and enables Cmd+F search in file windows", async () => {
    const { createWindows, FILE_FIND_BAR_PARTITION, HARDENED_WEB_PREFERENCES } = await import(
      "../windows.ts"
    );
    const windows = createWindows({ isShown: true, onLost: () => {} });
    await windows.load(home);
    const [mainWin, addWin] = MockBrowserWindow.instances as [MockBrowserWindow, MockBrowserWindow];

    // 1. Focused Quick Add ignores window-local commands and Print instead of hijacking to main
    windows.toggleAdd();
    MockBrowserWindow.focused = addWin;
    mainWin.show.mockClear();
    mainWin.webContents.send.mockClear();
    for (const cmd of ["find", "findNext", "findPrevious", "search", "sidebar", "add"] as const) {
      windows.send(cmd);
    }
    windows.print();
    expect(mainWin.show).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
    expect(addWin.webContents.print).not.toHaveBeenCalled();

    // Non-local navigation/item commands from Quick Add still reach main
    windows.send({ item: "item-42" });
    expect(mainWin.show).toHaveBeenCalledOnce();
    expect(mainWin.webContents.send).toHaveBeenCalledWith("command", { item: "item-42" });

    // 2. Focused standalone file window blocks search/sidebar/add hijack, allows Print, and searches via isolated find bar
    const fileUrl = `${home}/files/3fa9c2e17b04d8153fa9c2e17b04d815/report.pdf`;
    mainWin.webContents.windowOpenHandler?.({ url: fileUrl });
    await vi.waitFor(() => expect(MockBrowserWindow.instances).toHaveLength(3));
    const fileWin = must(MockBrowserWindow.instances[2], "fileWin");
    fileWin.show();
    MockBrowserWindow.focused = fileWin;
    mainWin.show.mockClear();
    mainWin.webContents.send.mockClear();

    for (const cmd of ["search", "sidebar", "add"] as const) {
      windows.send(cmd);
    }
    expect(mainWin.show).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();

    // Print works on the focused file window
    windows.print();
    expect(fileWin.webContents.print).toHaveBeenCalledOnce();

    // Cmd+F opens a lazily created isolated child find bar without touching main or adding preload to fileWin
    windows.send("find");
    expect(mainWin.show).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
    expect((fileWin.options.webPreferences as Record<string, unknown>).preload).toBeUndefined();
    expect(MockBrowserWindow.instances).toHaveLength(4);
    const findBarWin = must(MockBrowserWindow.instances[3], "findBarWin");
    expect(findBarWin.options.parent).toBe(fileWin);
    expect(findBarWin.options.webPreferences).toMatchObject(HARDENED_WEB_PREFERENCES);
    expect(
      (findBarWin.options.webPreferences as { session?: { partition?: string } }).session
        ?.partition,
    ).toBe(FILE_FIND_BAR_PARTITION);
    expect(findBarWin.loadFile).toHaveBeenCalledWith(expect.stringMatching(/fileFind\.html$/));
    expect(findBarWin.show).toHaveBeenCalledOnce();
    expect(findBarWin.focus).toHaveBeenCalledOnce();

    // IPC sender guard accepts ONLY the file find bar's own main frame
    const validEvent = {
      sender: findBarWin.webContents,
      senderFrame: { parent: null, url: findBarWin.webContents.url },
    } as never;
    const spoofedFileEvent = {
      sender: fileWin.webContents,
      senderFrame: { parent: null, url: findBarWin.webContents.url },
    } as never;
    expect(windows.isFileFindBar(validEvent)).toBe(true);
    expect(windows.isFileFindBar(spoofedFileEvent)).toBe(false);

    // Typing in the find bar runs findInPage on fileWin and forwards matching results to the find bar
    fileWin.webContents.findInPage.mockReturnValueOnce(7);
    windows.findInFileWindow(validEvent, "invoice", { forward: true, isNew: true });
    expect(fileWin.webContents.findInPage).toHaveBeenLastCalledWith("invoice", {
      forward: true,
      findNext: true,
    });
    fileWin.webContents.emit(
      "found-in-page",
      {},
      { requestId: 7, activeMatchOrdinal: 1, matches: 4 },
    );
    expect(findBarWin.webContents.send).toHaveBeenLastCalledWith("file-find-result", {
      activeMatch: 1,
      matches: 4,
    });

    // Cmd+G and Shift+Cmd+G advance matches inside fileWin without hijacking focus to main
    MockBrowserWindow.focused = fileWin;
    windows.send("findNext");
    expect(fileWin.webContents.findInPage).toHaveBeenLastCalledWith("invoice", {
      forward: true,
      findNext: false,
    });
    MockBrowserWindow.focused = findBarWin;
    windows.send("findPrevious");
    expect(fileWin.webContents.findInPage).toHaveBeenLastCalledWith("invoice", {
      forward: false,
      findNext: false,
    });
    expect(mainWin.show).not.toHaveBeenCalled();

    // Print while find bar is focused still prints the owner file window
    fileWin.webContents.print.mockClear();
    windows.print();
    expect(fileWin.webContents.print).toHaveBeenCalledOnce();

    // Closing the find bar clears highlights, hides the bar, and focuses the file window
    windows.closeFileFindBar(validEvent);
    expect(fileWin.webContents.stopFindInPage).toHaveBeenCalledWith("clearSelection");
    expect(findBarWin.hide).toHaveBeenCalledOnce();
    expect(fileWin.focus).toHaveBeenCalledOnce();

    // Destroying the file window cleans up its child find bar
    fileWin.destroy();
    expect(findBarWin.destroy).toHaveBeenCalledOnce();
  });

  it("ignores legacy showCount once updateState has populated menu bar state", async () => {
    const { createMenuBarIcon } = await import("../menus.ts");
    const stubWindows = {
      showMain: vi.fn(),
      toggleAdd: vi.fn(),
      send: vi.fn(),
      sendQuiet: vi.fn(),
    };
    const icon = createMenuBarIcon(stubWindows as never, "waiting");
    const tray = must(lastTray, "tray");

    // Legacy showCount works before full state arrives
    icon.showCount(2);
    expect(tray.setTitle).toHaveBeenLastCalledWith("2");

    // Full state arrives -> subsequent stale showCount(0) cannot clobber waitingCount
    icon.updateState({
      waitingCount: 4,
      waitingItems: [{ kind: "proposal", id: "p1", label: "Approve: Move task", path: "/s/work" }],
      todayEnabled: false,
      today: null,
      focus: null,
      places: [],
    });
    expect(tray.setTitle).toHaveBeenLastCalledWith("4");

    tray.setTitle.mockClear();
    icon.showCount(0);
    expect(tray.setTitle).not.toHaveBeenCalled();
  });

  it("exchanges an auth handoff URL in openInBrowser for B4Work pages but not for file windows", async () => {
    const resolveBrowserUrl = vi.fn(async (url: string) => `${url}?handoff=secret-code`);
    const { createWindows } = await import("../windows.ts");
    const windows = createWindows({ isShown: true, onLost: () => {}, resolveBrowserUrl });
    await windows.load(home);
    const mainWin = must(MockBrowserWindow.instances[0], "mainWin");

    // Focused main page -> resolves handoff code
    mainWin.webContents.url = `${home}/today`;
    MockBrowserWindow.focused = mainWin;
    windows.openInBrowser();
    await vi.waitFor(() =>
      expect(openExternalMock).toHaveBeenLastCalledWith(`${home}/today?handoff=secret-code`),
    );
    expect(resolveBrowserUrl).toHaveBeenCalledWith(`${home}/today`);

    // Rejected handoff resolver falls back cleanly to raw page URL
    resolveBrowserUrl.mockRejectedValueOnce(new Error("timeout"));
    windows.openInBrowser();
    await vi.waitFor(() => expect(openExternalMock).toHaveBeenLastCalledWith(`${home}/today`));

    // Focused file window opens the file URL directly without calling handoff
    const fileUrl = `${home}/files/3fa9c2e17b04d8153fa9c2e17b04d815/notes.txt`;
    mainWin.webContents.windowOpenHandler?.({ url: fileUrl });
    await vi.waitFor(() => expect(MockBrowserWindow.instances).toHaveLength(3));
    const fileWin = must(MockBrowserWindow.instances[2], "fileWin");
    fileWin.webContents.url = fileUrl;
    MockBrowserWindow.focused = fileWin;
    resolveBrowserUrl.mockClear();
    openExternalMock.mockClear();
    windows.openInBrowser();
    expect(resolveBrowserUrl).not.toHaveBeenCalled();
    expect(openExternalMock).toHaveBeenCalledWith(fileUrl);
  });
});

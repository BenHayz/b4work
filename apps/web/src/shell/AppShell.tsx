import type { BackupInfo, BootstrapPayload } from "@b4work/contracts";
import { type DesktopCaptureDraft, isFocusSessionPaused } from "@b4work/contracts/desktop";
import {
  Link,
  useElementScrollRestoration,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { Menu, PanelLeftOpen, Search } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { tryOpenActiveEditorFind, tryStepEditorFind } from "../editor/editorFindRegistry.ts";
import { tryOpenActiveEditorLink } from "../editor/editorLinkRegistry.ts";
import { tryRunActiveEditorHistory } from "../editor/editorUndoRegistry.ts";
import { PanelHeader } from "../item/PanelHeader.tsx";
import {
  ApiError,
  api,
  getPendingRestartSaves,
  isNoAnswerError,
  subscribePendingRestartSaves,
} from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { useDesktopCommands } from "../lib/desktop.ts";
import { stopStrayFiles } from "../lib/files.ts";
import {
  capturePanelFocusOrigin,
  restorePanelFocus,
  useRegisterItemPanel,
} from "../lib/itemPanel.ts";
import { lazyRetry } from "../lib/lazyRetry.tsx";
import { isModuleOn } from "../lib/modules.ts";
import {
  clearInputOpening,
  isFindBarOpen,
  isModalOrDialogOpen,
  isTextEditableElement,
  markInputOpening,
} from "../lib/shortcutState.ts";
import { keyLabel, keyLabels } from "../lib/shortcuts.ts";
import { activeSpaces } from "../lib/spaces.ts";
import { useDesktopMenuBar } from "../lib/useDesktopMenuBar.ts";
import { useDocumentTitle } from "../lib/useDocumentTitle.ts";
import { useFocusTimer } from "../lib/useFocusTimer.ts";
import { useIsWide } from "../lib/useIsWide.ts";
import type { LiveSyncStatus } from "../lib/useLiveSync.ts";
import { useOpenPage } from "../lib/useOpenPage.ts";
import { useStoredState } from "../lib/useStoredState.ts";
import { useUndoLast } from "../lib/useUndoLast.ts";
import { preloadModuleViews } from "../modules/registry.ts";
import { RestoreBackupDialog } from "../settings/RestoreBackupDialog.tsx";
import { AppName } from "../ui/AppName.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { Key } from "../ui/Key.tsx";
import { isModalOpen } from "../ui/useModal.ts";
import { readCorruptDatabaseError } from "./DamagedDatabaseScreen.tsx";
import { FindBar, type FindBarHandle } from "./FindBar.tsx";
import { FocusTimerButton } from "./FocusTimerButton.tsx";
import { ShortcutsDialog, useWorkspaceShortcuts } from "./KeyboardShortcuts.tsx";
import { NewSpaceDialog } from "./NewSpaceDialog.tsx";
import { Sidebar, trapTabKeyInContainer } from "./Sidebar.tsx";
import { SidePanel } from "./SidePanel.tsx";
import { SyncStatus } from "./SyncStatus.tsx";
import type { SearchMode } from "./search/SearchWindow.tsx";
import { LazyProjectDialog, T3Provider } from "./T3Provider.tsx";

const LazySearchWindow = lazyRetry(() =>
  import("./search/SearchWindow.tsx").then((m) => ({ default: m.SearchWindow })),
);
const LazyItemPanel = lazyRetry(() =>
  import("../item/ItemPanel.tsx").then((m) => ({ default: m.ItemPanel })),
);
const LazyFocusWindow = lazyRetry(() =>
  import("./FocusWindow.tsx").then((m) => ({ default: m.FocusWindow })),
);
const LazyWelcomeDialog = lazyRetry(() =>
  import("./WelcomeDialog.tsx").then((m) => ({ default: m.WelcomeDialog })),
);

/** Matches a shortened hex/hyphen item ID prefix (6–35 chars; excludes full 36-char UUIDs). */
const SHORT_HEX_ITEM_PREFIX_RE = /^[0-9a-f][0-9a-f-]{5,34}$/i;

export function preloadSearchWindow(): Promise<void> {
  return LazySearchWindow.preload().catch(() => {});
}

export function preloadItemPanel(): Promise<void> {
  return LazyItemPanel.preload().catch(() => {});
}

/** Preloads lightweight shell overlays (search, item panel, focus, project dialog). */
export function preloadShellChunks(): Promise<void> {
  return Promise.allSettled([
    LazySearchWindow.preload(),
    LazyItemPanel.preload(),
    LazyFocusWindow.preload(),
    LazyProjectDialog.preload(),
  ]).then(() => undefined);
}

/** Loads all lightweight pages and overlays once the initial screen settles, so nobody waits. */
function useLoadAhead(extra?: () => void): void {
  const extraRef = useRef(extra);
  extraRef.current = extra;
  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    const run = () => {
      void preloadShellChunks();
      void preloadModuleViews();
      extraRef.current?.();
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(run, { timeout: 200 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(run, 150);
    return () => clearTimeout(timer);
  }, []);
}

interface ShellProps {
  bootstrap: BootstrapPayload;
  syncStatus: LiveSyncStatus;
  refetchError?: Error | null;
  onRetryBootstrap: () => void;
  /** Additional lightweight route chunks to preload once the shell is idle. */
  onLoadAhead?: () => void;
  /** Text (and optional URL/notes) to capture from a link such as `/?capture=Buy%20milk&url=…`. Nothing is saved until Enter. */
  linkedCapture?: DesktopCaptureDraft | string;
  selectedItemId?: string;
  selectedItemFind?: string;
  onClearItemFind?: () => void;
  onOpenItem: (itemId: string, find?: string) => void;
  onCloseItem: () => void;
  focusWindowOpen: boolean;
  onOpenFocusWindow: () => void;
  onCloseFocusWindow: () => void;
  children: ReactNode;
}

/** What is around every page: the sidebar, the item panel, and the windows that open anywhere. */
export function AppShell(props: ShellProps) {
  return (
    <T3Provider bootstrap={props.bootstrap}>
      <Frame {...props} />
    </T3Provider>
  );
}

function Frame(props: ShellProps) {
  const { bootstrap, linkedCapture } = props;
  const navigate = useNavigate();
  const router = useRouter();
  const mainRef = useRef<HTMLElement | null>(null);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isWide = useIsWide();
  const pendingRestartSaves = useSyncExternalStore(
    subscribePendingRestartSaves,
    getPendingRestartSaves,
  );
  const [search, setSearch] = useState<{
    mode: SearchMode;
    text?: string;
    url?: string;
    notes?: string;
    openingToken?: number;
  } | null>(() => {
    if (linkedCapture === undefined || bootstrap.isFirstRun) return null;
    if (typeof linkedCapture === "string") {
      return { mode: "add", text: linkedCapture };
    }
    return {
      mode: "add",
      text: linkedCapture.text,
      url: linkedCapture.url,
      notes: linkedCapture.notes,
    };
  });
  const searchOpeningTokenRef = useRef<number | null>(null);
  const itemOpenRequestRef = useRef(0);
  const latestOnOpenItemRef = useRef(props.onOpenItem);
  latestOnOpenItemRef.current = props.onOpenItem;
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (searchOpeningTokenRef.current !== null) {
        clearInputOpening(searchOpeningTokenRef.current);
        searchOpeningTokenRef.current = null;
      }
    };
  }, []);
  const [openDialog, setOpenDialog] = useState<"help" | "newSpace" | null>(null);
  const [restoringBackup, setRestoringBackup] = useState<{
    backup: BackupInfo;
    moment: string;
  } | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isPanelOverlay, setIsPanelOverlay] = useState(false);
  const [isCollapsed, setIsCollapsed] = useStoredState("b4work-sidebar-collapsed", Boolean);
  const drawerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreDrawerFocusRef = useRef(false);
  const wasDrawerModalRef = useRef(false);
  const findBarRef = useRef<FindBarHandle | null>(null);
  const isDrawerModal = isDrawerOpen && !isWide;
  const isItemModalOverlay = Boolean(props.selectedItemId) && isPanelOverlay;
  const closeDrawer = useCallback((restoreFocus: boolean) => {
    restoreDrawerFocusRef.current = restoreFocus;
    setIsDrawerOpen(false);
  }, []);
  useRegisterItemPanel(
    props.selectedItemId
      ? {
          itemId: props.selectedItemId,
          onOpenItem: props.onOpenItem,
          onClose: props.onCloseItem,
        }
      : null,
  );

  const cancelPendingSearch = () => {
    if (searchOpeningTokenRef.current !== null) {
      clearInputOpening(searchOpeningTokenRef.current);
      searchOpeningTokenRef.current = null;
    }
  };

  const openSearchWindow = (mode: SearchMode) => {
    const token = markInputOpening({
      captureKeys: true,
      onCancel: () => {
        if (searchOpeningTokenRef.current === token) {
          searchOpeningTokenRef.current = null;
        }
        setSearch(null);
      },
    });
    searchOpeningTokenRef.current = token;
    if (LazySearchWindow.isLoaded()) {
      setSearch({ mode, openingToken: token });
      return;
    }
    // Load before mounting <LazySearchWindow> so React never hits Suspense's 300ms fallback
    // throttle, while the input-opening guard captures any letters typed meanwhile.
    void LazySearchWindow.preload().then(
      () => {
        if (!isMountedRef.current || searchOpeningTokenRef.current !== token) return;
        setSearch({ mode, openingToken: token });
      },
      () => {
        if (!isMountedRef.current || searchOpeningTokenRef.current !== token) return;
        clearInputOpening(token);
        searchOpeningTokenRef.current = null;
        setSearch({ mode });
      },
    );
  };

  const { openPage } = useOpenPage({ bootstrap, spaceId: null });
  const focusTimer = useFocusTimer();
  const session = isModuleOn(bootstrap, "today") ? bootstrap.activeFocusSession : null;
  const commands = {
    search: () => {
      closeDrawer(false);
      if (search || searchOpeningTokenRef.current !== null) {
        cancelPendingSearch();
        setSearch(null);
        return;
      }
      openSearchWindow("search");
    },
    add: () => openSearchWindow("add"),
    ...useUndoLast(bootstrap, {
      onNavigate: (to) => void navigate({ to }),
      onOpenItem: props.onOpenItem,
      onOpenPage: (id, spaceId) => openPage({ id, spaceId: spaceId ?? null }),
    }),
    sidebar: () => setIsCollapsed(!isCollapsed),
    help: () => setOpenDialog((open) => (open ? null : "help")),
  };
  const openWindow = search ? "search" : openDialog === "help" ? "help" : undefined;
  useWorkspaceShortcuts({ bootstrap, commands, openWindow });
  useDesktopCommands((command) => {
    if (typeof command === "object") {
      if (bootstrap.isFirstRun) return;
      if ("item" in command) {
        const requestId = ++itemOpenRequestRef.current;
        cancelPendingSearch();
        setSearch(null);
        setOpenDialog(null);
        closeDrawer(false);
        if (props.focusWindowOpen) props.onCloseFocusWindow();
        const itemId = command.item.trim();
        if (!itemId) return;
        if (!SHORT_HEX_ITEM_PREFIX_RE.test(itemId)) {
          props.onOpenItem(itemId);
          return;
        }
        void api
          .listItems({
            idPrefix: itemId.toLowerCase(),
            includeCompleted: true,
            includeArchived: true,
            limit: 2,
          })
          .then(
            ({ items }) => {
              if (!isMountedRef.current || itemOpenRequestRef.current !== requestId) return;
              const resolvedId = items.length === 1 && items[0] ? items[0].id : itemId;
              latestOnOpenItemRef.current(resolvedId);
            },
            () => {
              if (!isMountedRef.current || itemOpenRequestRef.current !== requestId) return;
              latestOnOpenItemRef.current(itemId);
            },
          );
        return;
      }
      if ("navigate" in command) {
        itemOpenRequestRef.current += 1;
        cancelPendingSearch();
        setSearch(null);
        setOpenDialog(null);
        closeDrawer(false);
        if (props.focusWindowOpen) props.onCloseFocusWindow();
        void navigate({ to: command.navigate.path, search: command.navigate.search });
        return;
      }
      if ("add" in command) {
        itemOpenRequestRef.current += 1;
        cancelPendingSearch();
        setOpenDialog(null);
        closeDrawer(false);
        if (props.focusWindowOpen) props.onCloseFocusWindow();
        setSearch({
          mode: "add",
          text: command.add.text,
          url: command.add.url,
          notes: command.add.notes,
        });
        return;
      }
      return;
    }
    if (command === "undo" || command === "redo") {
      const editorResult = tryRunActiveEditorHistory(command);
      if (editorResult === "handled") return;
      if (editorResult === "native" || isTextEditableElement(document.activeElement)) {
        if (typeof document.execCommand === "function") {
          document.execCommand(command);
        }
        return;
      }
      if (bootstrap.isFirstRun || isModalOrDialogOpen()) return;
      commands[command]();
      return;
    }
    if (bootstrap.isFirstRun) return;
    if (command === "focusOpen") {
      if (session) props.onOpenFocusWindow();
      return;
    }
    if (command === "focusStart") {
      if (isModuleOn(bootstrap, "today") && !session && !focusTimer.isBusy) {
        void focusTimer.start({ plannedMinutes: 25 });
      }
      return;
    }
    if (command === "focusPause") {
      if (session && !isFocusSessionPaused(session) && !focusTimer.isBusy) {
        void focusTimer.pause(session);
      }
      return;
    }
    if (command === "focusResume") {
      if (session && isFocusSessionPaused(session) && !focusTimer.isBusy) {
        void focusTimer.resume(session);
      }
      return;
    }
    if (command === "focusExtend5") {
      if (session && session.plannedMinutes !== null && !focusTimer.isBusy) {
        void focusTimer.extend(session, 5);
      }
      return;
    }
    if (command === "focusStop") {
      if (session && !focusTimer.isBusy) {
        void focusTimer.finish(session);
      }
      return;
    }
    // The same as for the keys: nothing happens behind a dialog, or before the first steps
    if (isModalOpen() && command !== openWindow) return;
    if (command === "settings") void navigate({ to: "/settings" });
    else if (command === "search") {
      if (!search && searchOpeningTokenRef.current === null && tryOpenActiveEditorLink()) return;
      commands.search();
    } else if (command === "find") {
      if (tryOpenActiveEditorFind()) findBarRef.current?.close();
      else findBarRef.current?.open();
    } else if (command === "findNext") {
      if (!tryStepEditorFind(true)) findBarRef.current?.step(true);
    } else if (command === "findPrevious") {
      if (!tryStepEditorFind(false)) findBarRef.current?.step(false);
    } else commands[command]();
  });
  useDesktopMenuBar(bootstrap);
  useDocumentTitle(pathname, bootstrap);
  useLoadAhead(props.onLoadAhead);
  useEffect(stopStrayFiles, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the drawer covers the page it leads to
  useEffect(() => {
    restoreDrawerFocusRef.current = false;
    setIsDrawerOpen(false);
  }, [pathname]);
  useEffect(() => {
    if (!isWide) return;
    restoreDrawerFocusRef.current = false;
    setIsDrawerOpen(false);
  }, [isWide]);
  useLayoutEffect(() => {
    const wasOpen = wasDrawerModalRef.current;
    wasDrawerModalRef.current = isDrawerModal;
    if (!wasOpen || isDrawerModal) return;
    if (!restoreDrawerFocusRef.current) return;
    restoreDrawerFocusRef.current = false;
    if (isModalOrDialogOpen() || isFindBarOpen()) return;
    drawerTriggerRef.current?.focus({ preventScroll: true });
  }, [isDrawerModal]);
  useEffect(() => {
    if (!isDrawerModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isModalOpen() || isFindBarOpen()) {
        return;
      }
      if (document.querySelector('[role="menu"]')) return;
      event.preventDefault();
      closeDrawer(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDrawerModal, closeDrawer]);

  /** For what opens on top of the page: the drawer would still be there afterwards. */
  const leavingDrawer = (run: () => void) => () => {
    closeDrawer(false);
    run();
  };

  const isBarShown = !isWide || isCollapsed;
  const isOffline = props.syncStatus === "offline";
  const corruptRefetch = readCorruptDatabaseError(props.refetchError);
  const showBanner = isOffline || Boolean(props.refetchError);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-surface-base text-ink-primary md:flex-row">
      {isDrawerModal && (
        <button
          type="button"
          aria-label="Close navigation menu"
          tabIndex={-1}
          onClick={() => closeDrawer(true)}
          className="fixed inset-0 z-30 bg-black/60 md:hidden"
        />
      )}
      <Sidebar
        bootstrap={bootstrap}
        syncStatus={props.syncStatus}
        isDrawerOpen={isDrawerModal}
        onCloseDrawer={() => closeDrawer(true)}
        onNavigateDrawer={() => closeDrawer(false)}
        isCollapsed={isCollapsed}
        onCollapse={commands.sidebar}
        inert={isItemModalOverlay && !isDrawerModal}
        onSearch={leavingDrawer(commands.search)}
        onNewSpace={leavingDrawer(() => setOpenDialog("newSpace"))}
        onShowShortcuts={leavingDrawer(commands.help)}
        onOpenItem={props.onOpenItem}
        timer={
          session &&
          !isBarShown && <FocusTimerButton session={session} onOpen={props.onOpenFocusWindow} />
        }
      />

      <div
        inert={isDrawerModal || undefined}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {isBarShown && (
          <header
            inert={isItemModalOverlay || undefined}
            // The open drawer is on top of it, and has a button there
            className={`b4-title-bar ${isDrawerModal ? "" : "b4-moves-window"} flex min-h-13 shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-elevated py-1 pr-3`}
          >
            {isWide ? (
              <button
                type="button"
                aria-label="Expand sidebar"
                title={`Show the sidebar (${keyLabels("sidebar").join(" or ")})`}
                onClick={commands.sidebar}
                className={SECONDARY_BUTTON}
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            ) : (
              <button
                ref={drawerTriggerRef}
                type="button"
                aria-label="Open navigation menu"
                aria-expanded={isDrawerModal}
                onClick={() => setIsDrawerOpen(true)}
                className={SECONDARY_BUTTON}
              >
                <Menu className="h-4 w-4" />
              </button>
            )}
            <div className="mr-auto">
              <AppName />
            </div>
            <SyncStatus status={props.syncStatus} />
            {session && (
              <FocusTimerButton session={session} compact onOpen={props.onOpenFocusWindow} />
            )}
            <button
              type="button"
              aria-label="Search or add an item"
              onClick={commands.search}
              className={SECONDARY_BUTTON}
            >
              <Search className="h-4 w-4" />
              {isWide && <Key>{keyLabel("search")}</Key>}
            </button>
          </header>
        )}
        {showBanner && (
          <div
            role="alert"
            inert={isItemModalOverlay || undefined}
            className={`flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-2 text-xs text-ink-primary ${
              corruptRefetch ? "border-danger/40 bg-danger/10" : "border-warning/30 bg-warning/10"
            }`}
          >
            <span>
              {corruptRefetch ? (
                <>
                  Your B4Work database is damaged.{" "}
                  {corruptRefetch.lastGoodBackup
                    ? `Your last good backup is from ${formatMoment(corruptRefetch.lastGoodBackup.createdAt)}.`
                    : "Open Backups to restore a copy."}
                </>
              ) : isOffline ? (
                <>
                  {pendingRestartSaves > 0
                    ? "B4Work isn't running. Still trying to save your last change…"
                    : "B4Work isn't running, so nothing is saved right now."}
                  {!window.b4workDesktop && (
                    <>
                      {" "}
                      Start it with <code>b4work start</code>.
                    </>
                  )}
                </>
              ) : props.refetchError &&
                !isNoAnswerError(props.refetchError) &&
                props.refetchError instanceof ApiError ? (
                props.refetchError.message
              ) : (
                "B4Work doesn't answer right now. You see what was there before."
              )}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {corruptRefetch?.lastGoodBackup && (
                <button
                  type="button"
                  onClick={() => {
                    const lastGood = corruptRefetch.lastGoodBackup;
                    if (!lastGood) return;
                    setRestoringBackup({
                      backup: {
                        filename: lastGood.filename,
                        createdAt: lastGood.createdAt,
                        sizeBytes: 0,
                      },
                      moment: formatMoment(lastGood.createdAt),
                    });
                  }}
                  className={PRIMARY_BUTTON}
                >
                  Restore last good backup
                </button>
              )}
              {corruptRefetch && (
                <Link
                  to="/settings/$section"
                  params={{ section: "backups" }}
                  className={SECONDARY_BUTTON}
                >
                  Open Backups
                </Link>
              )}
              {!corruptRefetch && (
                <button type="button" onClick={props.onRetryBootstrap} className={SECONDARY_BUTTON}>
                  {isOffline && window.b4workDesktop ? "Start it" : "Try again"}
                </button>
              )}
            </div>
          </div>
        )}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main
            ref={mainRef}
            data-scroll-restoration-id="main"
            inert={isItemModalOverlay || undefined}
            className="min-w-0 flex-1 overflow-y-auto px-(--page-side) py-(--page-space) [--page-side:--spacing(4)] [--page-space:--spacing(5)] sm:[--page-side:--spacing(6)] md:[--page-side:--spacing(8)] md:[--page-space:--spacing(7)]"
          >
            {!isBarShown && !showBanner && (
              <div className="b4-moves-window -mx-(--page-side) -mt-(--page-space) h-(--page-space)" />
            )}
            <ErrorBoundary resetKey={pathname} label="this screen">
              {props.children}
            </ErrorBoundary>
          </main>
          {Boolean(router.options.scrollRestoration) && <MainScrollRestorer mainRef={mainRef} />}

          {props.selectedItemId && (
            <SidePanel hasSidebar={!isBarShown} onOverlayChange={setIsPanelOverlay}>
              {(isOverlay) => (
                <ErrorBoundary
                  key={props.selectedItemId}
                  label="this item"
                  message="Something went wrong while showing this item."
                  wrapFallback={(content) => (
                    <BrokenItemPanel
                      itemId={props.selectedItemId as string}
                      overlay={isOverlay}
                      onClose={props.onCloseItem}
                    >
                      {content}
                    </BrokenItemPanel>
                  )}
                >
                  <Suspense
                    fallback={
                      <aside
                        data-item-panel
                        data-item-panel-id={props.selectedItemId}
                        className={
                          isOverlay
                            ? "fixed inset-y-0 right-0 z-40 w-full max-w-md border-l border-border-subtle bg-surface-elevated p-5 text-xs text-ink-secondary shadow-2xl"
                            : "w-full border-l border-border-subtle bg-surface-elevated p-5 text-xs text-ink-secondary"
                        }
                      >
                        Loading…
                      </aside>
                    }
                  >
                    <LazyItemPanel
                      key={props.selectedItemId}
                      itemId={props.selectedItemId as string}
                      find={props.selectedItemFind}
                      onFindConsumed={props.onClearItemFind}
                      bootstrap={bootstrap}
                      overlay={isOverlay}
                      onOpenItem={props.onOpenItem}
                      onClose={props.onCloseItem}
                    />
                  </Suspense>
                </ErrorBoundary>
              )}
            </SidePanel>
          )}
        </div>
      </div>

      {window.b4workDesktop && <FindBar ref={findBarRef} />}

      {search && (
        <Suspense fallback={null}>
          <LazySearchWindow
            mode={search.mode}
            text={search.text}
            initialUrl={search.url}
            initialNotes={search.notes}
            openingToken={search.openingToken}
            bootstrap={bootstrap}
            commands={{
              ...commands,
              newSpace: () => setOpenDialog("newSpace"),
              openFocusWindow: props.onOpenFocusWindow,
            }}
            onOpenItem={props.onOpenItem}
            onClose={() => {
              cancelPendingSearch();
              setSearch(null);
            }}
          />
        </Suspense>
      )}

      {props.focusWindowOpen && session && (
        <Suspense fallback={null}>
          <LazyFocusWindow
            key={session.id}
            session={session}
            onClose={props.onCloseFocusWindow}
            onOpenItem={props.onOpenItem}
          />
        </Suspense>
      )}

      {openDialog === "help" && (
        <ShortcutsDialog bootstrap={bootstrap} onClose={() => setOpenDialog(null)} />
      )}
      {openDialog === "newSpace" && (
        <NewSpaceDialog
          templates={bootstrap.spaceTemplates}
          onClose={() => setOpenDialog(null)}
          onCreated={(slug) => {
            setOpenDialog(null);
            void navigate({ to: "/s/$slug", params: { slug } });
          }}
        />
      )}

      {restoringBackup && (
        <RestoreBackupDialog
          backup={restoringBackup.backup}
          moment={restoringBackup.moment}
          onClose={() => setRestoringBackup(null)}
        />
      )}

      {/* The settings are open to someone who wants to restore a backup instead */}
      {bootstrap.isFirstRun && !pathname.startsWith("/settings") && (
        <Suspense fallback={null}>
          <LazyWelcomeDialog
            bootstrap={bootstrap}
            onDone={(next) => {
              const firstSpace = activeSpaces(next.spaces)[0]?.space;
              if (isModuleOn(next, "today")) void navigate({ to: "/today" });
              else if (firstSpace) {
                void navigate({ to: "/s/$slug", params: { slug: firstSpace.slug } });
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/** Keeps a broken item panel closable via both the header Close button and Escape. */
function BrokenItemPanel(props: {
  itemId: string;
  overlay: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { itemId, overlay, onClose, children } = props;
  const panelRef = useRef<HTMLElement | null>(null);
  const latestItemIdRef = useRef(itemId);
  latestItemIdRef.current = itemId;

  useLayoutEffect(() => {
    capturePanelFocusOrigin(itemId);
    if (isModalOrDialogOpen() || isFindBarOpen()) return;
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      panel.focus({ preventScroll: true });
    }
  }, [itemId]);

  useEffect(
    () => () => {
      restorePanelFocus(latestItemIdRef.current);
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isModalOpen() || isFindBarOpen()) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!overlay) return;
    const onKeyDown = (event: KeyboardEvent) => {
      trapTabKeyInContainer(panelRef.current, event);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [overlay]);

  return (
    <>
      {overlay && (
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          onClick={onClose}
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs"
        />
      )}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is only set when role="dialog" is active in overlay mode */}
      <aside
        ref={panelRef}
        tabIndex={-1}
        role={overlay ? "dialog" : undefined}
        aria-modal={overlay ? true : undefined}
        aria-label="Item"
        data-item-panel
        data-item-panel-id={itemId}
        data-overlay={overlay ? "true" : undefined}
        className={
          overlay
            ? "fixed inset-y-0 right-0 z-40 flex w-full max-w-md shrink-0 flex-col border-l border-border-subtle bg-surface-elevated shadow-2xl focus-visible:outline-hidden"
            : "flex w-full shrink-0 flex-col border-l border-border-subtle bg-surface-elevated focus-visible:outline-hidden"
        }
      >
        <PanelHeader onClose={onClose} />
        <div className="p-5">{children}</div>
      </aside>
    </>
  );
}

const SCROLL_RESTORE_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);
const SCROLL_RESTORE_TIMEOUT_MS = 2_500;

/**
 * Finishes restoring `<main>`'s saved scroll offset when content mounts asynchronously (such as
 * after a full reload or an uncached query on Back), and steps aside as soon as the offset is
 * reached or the user scrolls.
 */
function MainScrollRestorer({ mainRef }: { mainRef: RefObject<HTMLElement | null> }) {
  const locationKey = useRouterState({
    select: (state) => state.location.state.__TSR_key ?? state.location.href,
  });
  const saved = useElementScrollRestoration({ id: "main" });
  const targetX = saved?.scrollX ?? 0;
  const targetY = saved?.scrollY ?? 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-runs when navigating to another history entry
  useLayoutEffect(() => {
    const main = mainRef.current;
    if (!main || (targetY <= 0 && targetX <= 0)) return;

    const apply = (): boolean => {
      if (targetX > 0) main.scrollLeft = targetX;
      if (targetY > 0) main.scrollTop = targetY;
      return Math.abs(main.scrollTop - targetY) <= 1 && Math.abs(main.scrollLeft - targetX) <= 1;
    };

    if (apply()) return;

    let done = false;
    let observer: MutationObserver | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const stop = () => {
      if (done) return;
      done = true;
      observer?.disconnect();
      observer = null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      main.removeEventListener("wheel", stop);
      main.removeEventListener("touchstart", stop);
      main.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", onKeyDown);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (SCROLL_RESTORE_KEYS.has(event.key)) stop();
    };

    observer = new MutationObserver(() => {
      if (apply()) stop();
    });
    observer.observe(main, { childList: true, subtree: true });
    main.addEventListener("wheel", stop, { passive: true });
    main.addEventListener("touchstart", stop, { passive: true });
    main.addEventListener("pointerdown", stop, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    timer = setTimeout(stop, SCROLL_RESTORE_TIMEOUT_MS);

    return stop;
  }, [locationKey, mainRef, targetX, targetY]);

  return null;
}

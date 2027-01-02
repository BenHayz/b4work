import type { BootstrapPayload, Item, ModuleId, Page } from "@b4work/contracts";
import type { DesktopCaptureDraft } from "@b4work/contracts/desktop";
import { stripTrackingParams, validateItemLinkUrl } from "@b4work/contracts/itemLinks";
import { cleanLine, cleanText } from "@b4work/contracts/text";
import { REVIEWED_WEEKS, weekToReview } from "@b4work/contracts/weeklyReview";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Navigate,
  Outlet,
  useNavigate,
  useParams,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { RotateCcw } from "lucide-react";
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { LazyPageEditor } from "./editor/lazyPageEditor.ts";
import { findHelpTopic, HELP_TOPICS } from "./help/sections.ts";
import { ApiError, api, isNoAnswerError } from "./lib/api.ts";
import { useTodayDateKey } from "./lib/date.ts";
import { lazyRetry } from "./lib/lazyRetry.tsx";
import { isModuleOn } from "./lib/modules.ts";
import { queryKeys } from "./lib/queryKeys.ts";
import { rememberOpened } from "./lib/recentlyOpened.ts";
import { activeSpaces } from "./lib/spaces.ts";
import { useFirstStepOpened } from "./lib/useFirstSteps.ts";
import { reconnectLiveSync, useLiveSync } from "./lib/useLiveSync.ts";
import { useNotifications } from "./lib/useNotifications.ts";
import { useOpenPage } from "./lib/useOpenPage.ts";
import { useRestore } from "./lib/useRestore.ts";
import {
  getWebModule,
  preloadGlobalModulePath,
  preloadSpaceView,
  WEB_MODULES,
} from "./modules/registry.ts";
import { findSettingsSection, SETTINGS_SECTIONS } from "./settings/sections.ts";
import { AppShell, preloadItemPanel, preloadSearchWindow } from "./shell/AppShell.tsx";
import { DamagedDatabaseScreen, readCorruptDatabaseError } from "./shell/DamagedDatabaseScreen.tsx";
import { spaceSettingsPath, spaceSettingsSections } from "./space-settings/sections.ts";
import { Bidi } from "./ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "./ui/buttonStyles.ts";
import { ErrorBoundary } from "./ui/ErrorBoundary.tsx";
import { LoadError } from "./ui/LoadError.tsx";

const LazyHistoryView = lazyRetry(() =>
  import("./history/HistoryView.tsx").then((m) => ({ default: m.HistoryView })),
);
const LazyHelpView = lazyRetry(() =>
  import("./help/HelpView.tsx").then((m) => ({ default: m.HelpView })),
);
const LazySettingsView = lazyRetry(() =>
  import("./settings/SettingsView.tsx").then((m) => ({ default: m.SettingsView })),
);
const LazySpaceView = lazyRetry(() =>
  import("./shell/SpaceView.tsx").then((m) => ({ default: m.SpaceView })),
);
const LazySpaceListView = lazyRetry(() =>
  import("./lists/SpaceListView.tsx").then((m) => ({ default: m.SpaceListView })),
);
const LazyArchivedSpacesPage = lazyRetry(() =>
  import("./shell/ArchivedSpacesPage.tsx").then((m) => ({ default: m.ArchivedSpacesPage })),
);
const LazySpaceSettingsPage = lazyRetry(() =>
  import("./space-settings/SpaceSettingsPage.tsx").then((m) => ({ default: m.SpaceSettingsPage })),
);
const LazyWeeklyReviewPage = lazyRetry(() =>
  import("./modules/review/WeeklyReviewPage.tsx").then((m) => ({ default: m.WeeklyReviewPage })),
);
const LazyViewsPage = lazyRetry(() =>
  import("./shell/ViewsPage.tsx").then((m) => ({ default: m.ViewsPage })),
);
const LazyAddWindow = lazyRetry(() =>
  import("./shell/AddWindow.tsx").then((m) => ({ default: m.AddWindow })),
);

const INITIAL_PRELOAD_TIMEOUT_MS = 1_000;

/** Preloads all lightweight non-module route pages in the background. */
export function preloadRouteViews(): void {
  void Promise.allSettled([
    LazyHistoryView.preload(),
    LazyHelpView.preload(),
    LazySettingsView.preload(),
    LazySpaceView.preload(),
    LazySpaceListView.preload(),
    LazyArchivedSpacesPage.preload(),
    LazySpaceSettingsPage.preload(),
    LazyWeeklyReviewPage.preload(),
    LazyViewsPage.preload(),
  ]);
}

/**
 * Preloads the lazy chunk(s) needed for the current initial URL before React's first render so the
 * screen never stalls on Suspense's 300ms fallback throttle. Never throws.
 */
export async function preloadInitialRoute(
  pathname = window.location.pathname,
  search = window.location.search,
): Promise<void> {
  const params = new URLSearchParams(search);
  const tasks: Promise<unknown>[] = [];

  if (pathname === ADD_WINDOW) {
    tasks.push(LazyAddWindow.preload(), preloadSearchWindow());
  } else {
    tasks.push(preloadSearchWindow());
    if (params.get("item")) {
      tasks.push(preloadItemPanel());
    }
    if (pathname === "/" || pathname === "/today") {
      tasks.push(preloadGlobalModulePath("/today") ?? Promise.resolve());
    } else if (pathname === "/activity") {
      tasks.push(LazyHistoryView.preload());
    } else if (pathname === "/help" || pathname.startsWith("/help/")) {
      tasks.push(LazyHelpView.preload());
    } else if (pathname === "/views") {
      tasks.push(LazyViewsPage.preload());
    } else if (pathname === "/review") {
      tasks.push(LazyWeeklyReviewPage.preload());
    } else if (pathname === "/settings" || pathname.startsWith("/settings/")) {
      tasks.push(LazySettingsView.preload());
    } else if (pathname === "/spaces/archived") {
      tasks.push(LazyArchivedSpacesPage.preload());
    } else if (/^\/s\/[^/]+\/settings(?:\/|$)/.test(pathname)) {
      tasks.push(LazySpaceSettingsPage.preload());
    } else if (/^\/s\/[^/]+\/[lp]\/[^/]+\/?$/.test(pathname)) {
      tasks.push(LazySpaceListView.preload(), preloadSpaceView("list"));
    } else if (/^\/s\/[^/]+\/?$/.test(pathname)) {
      const view = params.get("view") ?? undefined;
      tasks.push(LazySpaceView.preload(), preloadSpaceView(view));
      if (view === "pages") tasks.push(LazyPageEditor.preload());
    } else if (/^\/pages\/[^/]+\/?$/.test(pathname)) {
      const mod = preloadGlobalModulePath("/pages");
      if (mod) tasks.push(mod);
      tasks.push(LazyPageEditor.preload());
    } else if (/^\/items\/[^/]+\/?$/.test(pathname)) {
      tasks.push(preloadItemPanel());
    } else {
      const mod = preloadGlobalModulePath(pathname);
      if (mod) tasks.push(mod);
      if (pathname === "/pages") tasks.push(LazyPageEditor.preload());
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, INITIAL_PRELOAD_TIMEOUT_MS);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

interface ShellContextValue {
  bootstrap: BootstrapPayload;
  openItem: (itemId: string, find?: string) => void;
  openFocusWindow: () => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error("ShellContext not ready");
  return ctx;
}

interface RootSearch {
  item?: string;
  itemFind?: string;
  page?: string;
  find?: string;
  heading?: string;
  view?: string;
  space?: string;
  q?: string;
  cycle?: string;
  habit?: string;
  habitDate?: string;
  savedView?: string;
  date?: string;
  section?: string;
  thread?: string;
  batch?: string;
  capture?: string;
  url?: string;
  notes?: string;
}

const FILTERED_SPACE_VIEWS = new Set(["list", "kanban", "table", "calendar"]);

function isValidCalendarDateKey(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

const ADD_WINDOW = "/add";

function Root() {
  const isAlone = useRouterState({ select: ({ location }) => location.pathname === ADD_WINDOW });
  return isAlone ? <Outlet /> : <RootLayout />;
}

/** Everything that is around the pages, and what they all need. */
function RootLayout() {
  const todayKey = useTodayDateKey();
  const navigate = useNavigate();
  const search = useSearch({ from: "__root__" });
  // Read once: the redirect from "/" to the start page drops it from the address
  const [linkedCapture] = useState<DesktopCaptureDraft | undefined>(() => {
    if (search.capture === undefined && search.url === undefined && search.notes === undefined) {
      return undefined;
    }
    const text = search.capture ? cleanLine(search.capture).trim().slice(0, 1000) : "";
    let url: string | undefined;
    if (search.url) {
      const checked = validateItemLinkUrl(stripTrackingParams(search.url));
      if (checked.ok) url = checked.url;
    }
    const notes = search.notes
      ? cleanText(search.notes).trim().slice(0, 10_000) || undefined
      : undefined;
    return {
      text,
      ...(url ? { url } : {}),
      ...(notes ? { notes } : {}),
    };
  });
  const [focusWindowOpen, setFocusWindowOpen] = useState(false);

  const openFocusWindow = useCallback(() => {
    setFocusWindowOpen(true);
  }, []);

  const closeFocusWindow = useCallback(() => {
    setFocusWindowOpen(false);
  }, []);

  const bootstrap = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  // Every day asks anew. Until the answer is there, the one of the day before keeps the page open.
  const lastData = useRef(bootstrap.data);
  if (bootstrap.data) lastData.current = bootstrap.data;
  const data = bootstrap.data ?? lastData.current;

  // The timer can end elsewhere, such as in a terminal. The next one must not open the window again.
  const hasActiveFocus = Boolean(data?.activeFocusSession);
  const todayEnabled = Boolean(
    data?.modules.some((m) => m.manifest.id === "today" && m.effectiveEnabled),
  );
  useEffect(() => {
    if (focusWindowOpen && (!hasActiveFocus || !todayEnabled)) {
      setFocusWindowOpen(false);
    }
  }, [focusWindowOpen, hasActiveFocus, todayEnabled]);

  const openItem = useCallback(
    (itemId: string, itemFind?: string) => {
      void navigate({
        to: ".",
        resetScroll: false,
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          item: itemId,
          itemFind: itemFind?.trim() || undefined,
        }),
      });
    },
    [navigate],
  );

  // The search window lists what was open last
  useEffect(() => {
    if (search.item) rememberOpened(search.item);
  }, [search.item]);
  useEffect(() => {
    if (search.page) rememberOpened(search.page);
  }, [search.page]);

  const isAuthRequired = bootstrap.error instanceof ApiError && bootstrap.error.status === 401;
  const onAlert = useNotifications(data, openItem);
  const syncStatus = useLiveSync(onAlert, { enabled: !isAuthRequired });

  // Reloading the page must not offer the same text again
  useEffect(() => {
    if (search.capture === undefined && search.url === undefined && search.notes === undefined) {
      return;
    }
    void navigate({
      to: ".",
      replace: true,
      resetScroll: false,
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        capture: undefined,
        url: undefined,
        notes: undefined,
      }),
    });
  }, [navigate, search.capture, search.url, search.notes]);

  const closeItem = useCallback(() => {
    void navigate({
      to: ".",
      resetScroll: false,
      search: (prev: Record<string, unknown>) => {
        const { item: _removed, itemFind: _removedItemFind, ...rest } = prev;
        return rest;
      },
    });
  }, [navigate]);

  const clearItemFind = useCallback(() => {
    void navigate({
      to: ".",
      replace: true,
      resetScroll: false,
      search: (prev: Record<string, unknown>) => ({ ...prev, itemFind: undefined }),
    });
  }, [navigate]);

  /** The desktop app can also start it when no daemon answered. */
  const retry = useMutation({
    mutationFn: async () => {
      if (!bootstrap.error || isNoAnswerError(bootstrap.error)) {
        await window.b4workDesktop?.start();
      }
      reconnectLiveSync();
      await bootstrap.refetch();
    },
  });

  // Shown when the daemon asks for the key (network bind, or "Ask for the key in a new browser")
  if (bootstrap.error instanceof ApiError && bootstrap.error.status === 401) {
    return (
      <RemoteUnlockScreen
        onUnlocked={() => {
          reconnectLiveSync();
          void bootstrap.refetch();
        }}
      />
    );
  }

  // Never unmount the workspace for transient network errors if cached data already exists!
  if (!data) {
    if (bootstrap.isLoading) {
      return (
        <div className="b4-moves-window flex h-dvh items-center justify-center bg-surface-base text-sm text-ink-secondary">
          Opening B4Work…
        </div>
      );
    }

    const corruptDetails = readCorruptDatabaseError(bootstrap.error);
    if (corruptDetails) {
      return (
        <DamagedDatabaseScreen
          details={corruptDetails}
          retrying={retry.isPending}
          onRetry={() => retry.mutate()}
        />
      );
    }

    if (!isNoAnswerError(bootstrap.error)) {
      const errorMessage =
        bootstrap.error instanceof ApiError && bootstrap.error.message
          ? bootstrap.error.message
          : "Something went wrong while opening B4Work.";
      return (
        <div className="b4-moves-window flex h-dvh flex-col items-center justify-center bg-surface-base p-6">
          <div
            role="alert"
            className="w-full max-w-md space-y-3 rounded-xl border border-warning/40 bg-surface-elevated p-6 text-left shadow-xl"
          >
            <h1 className="text-base font-semibold text-ink-primary">B4Work couldn't open</h1>
            <p className="text-sm leading-relaxed text-ink-secondary">{errorMessage}</p>
            <button
              type="button"
              disabled={retry.isPending}
              onClick={() => retry.mutate()}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              Try again
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="b4-moves-window flex h-dvh flex-col items-center justify-center gap-3 bg-surface-base p-6 text-center">
        <p className="text-base font-medium text-ink-primary">B4Work is not running</p>
        {!window.b4workDesktop && (
          <p className="max-w-md text-sm text-ink-secondary">
            Start it by running <code>b4work start</code> in a terminal. <code>b4work status</code>{" "}
            says more.
          </p>
        )}
        <button
          type="button"
          disabled={retry.isPending}
          onClick={() => retry.mutate()}
          className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {window.b4workDesktop ? "Start it" : "Try again"}
        </button>
      </div>
    );
  }

  return (
    <ShellContext.Provider value={{ bootstrap: data, openItem, openFocusWindow }}>
      <AppShell
        bootstrap={data}
        syncStatus={syncStatus}
        refetchError={bootstrap.isError ? bootstrap.error : null}
        onRetryBootstrap={() => retry.mutate()}
        onLoadAhead={preloadRouteViews}
        linkedCapture={linkedCapture}
        selectedItemId={search.item}
        selectedItemFind={search.itemFind}
        onClearItemFind={clearItemFind}
        onOpenItem={openItem}
        onCloseItem={closeItem}
        focusWindowOpen={focusWindowOpen}
        onOpenFocusWindow={openFocusWindow}
        onCloseFocusWindow={closeFocusWindow}
      >
        <Outlet />
      </AppShell>
    </ShellContext.Provider>
  );
}

export function RemoteUnlockScreen(props: { onUnlocked: () => void }) {
  const [token, setToken] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const login = useMutation({
    mutationFn: (value: string) => api.loginSession(value),
    onSuccess: () => {
      setErrorMsg(null);
      props.onUnlocked();
    },
    onError: (err) => {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "That isn't the right token. Check ~/.b4work/daemon.token (or B4WORK_TOKEN) and try again.",
      );
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || login.isPending) return;
    login.mutate(trimmed);
  }

  return (
    <div className="flex h-dvh items-center justify-center bg-surface-base p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm space-y-4 rounded-xl border border-border-strong bg-surface-elevated p-6 shadow-2xl"
      >
        <div>
          <h1 className="text-lg font-semibold text-ink-primary">Open B4Work</h1>
          <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
            Enter the token to open B4Work in this browser. On the computer running B4Work, it is in{" "}
            <code>~/.b4work/daemon.token</code> (or set with <code>B4WORK_TOKEN</code>).
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="b4work-auth-token" className="block text-xs text-ink-secondary">
            Token
          </label>
          <input
            id="b4work-auth-token"
            type="password"
            autoComplete="current-password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Paste token"
            className="w-full rounded-md border border-border-subtle bg-surface-card px-3 py-2 font-mono text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
          />
          {errorMsg && <p className="text-xs text-red-300">{errorMsg}</p>}
        </div>

        <button
          type="submit"
          disabled={!token.trim() || login.isPending}
          className="w-full rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50 forced-colors:border forced-colors:border-[ButtonBorder]"
        >
          {login.isPending ? "Opening…" : "Open"}
        </button>
      </form>
    </div>
  );
}

function IndexRedirect() {
  const { bootstrap } = useShell();
  const search = useSearch({ from: "__root__" });
  // The welcome dialog is open, and goes on to the start page itself
  if (bootstrap.isFirstRun) return null;
  const keepItem = search.item
    ? { item: search.item, ...(search.itemFind ? { itemFind: search.itemFind } : {}) }
    : undefined;
  const todayEnabled = bootstrap.modules.some(
    (m) => m.manifest.id === "today" && m.effectiveEnabled,
  );
  if (todayEnabled) {
    return <Navigate to="/today" search={keepItem} replace />;
  }
  const firstSpace = activeSpaces(bootstrap.spaces)[0];
  if (firstSpace) {
    return (
      <Navigate to="/s/$slug" params={{ slug: firstSpace.space.slug }} search={keepItem} replace />
    );
  }
  return (
    <Navigate to="/settings/$section" params={{ section: "modules" }} search={keepItem} replace />
  );
}

function ModuleRouteHost(props: { moduleId: ModuleId }) {
  const { bootstrap, openItem, openFocusWindow } = useShell();
  const search = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const moduleState = bootstrap.modules.find((m) => m.manifest.id === props.moduleId);
  const webMod = getWebModule(props.moduleId);
  const todayEnabled = bootstrap.modules.some(
    (m) => m.manifest.id === "today" && m.effectiveEnabled,
  );

  // The welcome dialog is open. Which modules a page may use is only known after it.
  if (bootstrap.isFirstRun) return null;

  if (!moduleState?.effectiveEnabled || !webMod.routeComponent) {
    return <Navigate to="/settings/$section" params={{ section: "modules" }} replace />;
  }

  const handleChangeDateKey =
    props.moduleId === "today"
      ? (nextDate: string | undefined) => {
          void navigate({
            to: ".",
            replace: true,
            search: (prev: Record<string, unknown>) => {
              if (!nextDate) {
                const { date: _removed, ...rest } = prev;
                return rest;
              }
              return { ...prev, date: nextDate };
            },
          });
        }
      : undefined;

  const Component = webMod.routeComponent;
  return (
    <ErrorBoundary key={props.moduleId} label={moduleState.manifest.name}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading module...</p>}>
        <Component
          bootstrap={bootstrap}
          moduleState={moduleState}
          onOpenItem={openItem}
          onOpenFocusWindow={todayEnabled ? openFocusWindow : undefined}
          selectedDateKey={props.moduleId === "today" ? search.date : undefined}
          onChangeDateKey={handleChangeDateKey}
          selectedView={search.view}
          selectedHabitId={props.moduleId === "habits" ? search.habit : undefined}
          selectedHabitDate={props.moduleId === "habits" ? search.habitDate : undefined}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function HomeLink(props: { bootstrap: BootstrapPayload }) {
  const todayEnabled = isModuleOn(props.bootstrap, "today");
  const firstSpace = activeSpaces(props.bootstrap.spaces)[0];
  if (todayEnabled) {
    return (
      <Link to="/today" className={SECONDARY_BUTTON}>
        Go to Today
      </Link>
    );
  }
  if (firstSpace) {
    return (
      <Link to="/s/$slug" params={{ slug: firstSpace.space.slug }} className={SECONDARY_BUTTON}>
        Go to {firstSpace.space.name}
      </Link>
    );
  }
  return (
    <Link to="/settings/$section" params={{ section: "modules" }} className={SECONDARY_BUTTON}>
      Open Settings
    </Link>
  );
}

function SpaceNotFound() {
  return (
    <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
      <h1 className="text-lg font-semibold text-ink-primary">This Space isn't here</h1>
      <p className="text-sm text-ink-secondary">
        It may have been deleted. You can restore it from the trash in the history.
      </p>
      <Link to="/activity" search={{ section: "trash" }} className={SECONDARY_BUTTON}>
        Open the trash
      </Link>
    </div>
  );
}

function RouteNotFound() {
  const { bootstrap } = useShell();
  return (
    <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
      <h1 className="text-lg font-semibold text-ink-primary">This page isn't here</h1>
      <p className="text-sm text-ink-secondary">That address doesn't match anything in B4Work.</p>
      <div className="flex flex-wrap gap-2">
        <HomeLink bootstrap={bootstrap} />
      </div>
    </div>
  );
}

const DIRECT_ID_PREFIX_RE = /^[0-9a-f-]{6,35}$/i;
const TRASH_ID_PREFIX_RE = /^[0-9a-f-]{6,36}$/i;

type ResolvedDirectTarget<T> =
  | { kind: "found"; value: T }
  | { kind: "ambiguous"; matches: T[] }
  | { kind: "not_found" }
  | { kind: "module_disabled"; message: string };

function DirectTargetMissing(props: {
  entityType: "page" | "item";
  rawId: string;
  bootstrap: BootstrapPayload;
}) {
  const { entityType, rawId, bootstrap } = props;
  const { restore, isBusy } = useRestore();
  const canLookupTrash = TRASH_ID_PREFIX_RE.test(rawId.trim());
  const trash = useQuery({
    queryKey: queryKeys.trash(entityType, rawId),
    queryFn: () => api.listTrash({ entityType, idPrefix: rawId.trim().toLowerCase() }),
    enabled: canLookupTrash,
  });
  const entry = trash.data?.entries[0];
  const noun = entityType === "page" ? "page" : "item";

  return (
    <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
      <h1 className="text-lg font-semibold text-ink-primary">This {noun} isn't here</h1>
      {entry ? (
        <>
          <p className="text-sm text-ink-secondary">
            “<Bidi>{entry.title}</Bidi>” is in the trash.
            {entry.parentSpaceDeleted ? " To get it back, restore its Space first." : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            {!entry.parentSpaceDeleted && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => restore(entry)}
                className={SECONDARY_BUTTON}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restore
              </button>
            )}
            <Link to="/activity" search={{ section: "trash" }} className={SECONDARY_BUTTON}>
              Open the trash
            </Link>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-ink-secondary">
            It may have been deleted. You can restore it from the trash in the history.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link to="/activity" search={{ section: "trash" }} className={SECONDARY_BUTTON}>
              Open the trash
            </Link>
            <HomeLink bootstrap={bootstrap} />
          </div>
        </>
      )}
    </div>
  );
}

function DirectPageRoutePage() {
  const { pageId } = useParams({ from: "/pages/$pageId" });
  const search = useSearch({ from: "__root__" });
  const { bootstrap } = useShell();
  const trimmed = pageId.trim();
  const pagesModule = bootstrap.modules.find((m) => m.manifest.id === "pages");

  const resolved = useQuery<ResolvedDirectTarget<Page>>({
    queryKey: ["direct-page", trimmed],
    enabled: !bootstrap.isFirstRun && pagesModule?.globalMode !== "disabled",
    queryFn: async () => {
      try {
        const { page } = await api.getPage(trimmed);
        return { kind: "found", value: page };
      } catch (err) {
        if (err instanceof ApiError && err.code === "MODULE_DISABLED") {
          return { kind: "module_disabled", message: err.message };
        }
        if (err instanceof ApiError && err.status === 404) {
          if (DIRECT_ID_PREFIX_RE.test(trimmed)) {
            const { pages } = await api.listPages({
              idPrefix: trimmed.toLowerCase(),
              limit: 5,
            });
            if (pages.length === 1 && pages[0]) return { kind: "found", value: pages[0] };
            if (pages.length > 1) return { kind: "ambiguous", matches: pages };
          }
          return { kind: "not_found" };
        }
        throw err;
      }
    },
  });

  if (bootstrap.isFirstRun) return null;

  if (pagesModule?.globalMode === "disabled" || resolved.data?.kind === "module_disabled") {
    return (
      <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
        <h1 className="text-lg font-semibold text-ink-primary">Pages is turned off</h1>
        <p className="text-sm text-ink-secondary">
          {resolved.data?.kind === "module_disabled"
            ? resolved.data.message
            : "Turn Pages on in Settings to open this page."}
        </p>
        <Link to="/settings/$section" params={{ section: "modules" }} className={SECONDARY_BUTTON}>
          Open Modules settings
        </Link>
      </div>
    );
  }

  if (resolved.isError) {
    return (
      <LoadError
        message={
          resolved.error instanceof ApiError ? resolved.error.message : "Could not load this page."
        }
        onRetry={() => void resolved.refetch()}
      />
    );
  }

  if (!resolved.data) {
    return <p className="text-sm text-ink-secondary">Loading page…</p>;
  }

  if (resolved.data.kind === "not_found") {
    return <DirectTargetMissing entityType="page" rawId={trimmed} bootstrap={bootstrap} />;
  }

  if (resolved.data.kind === "ambiguous") {
    const pagesOnEverywhere = Boolean(
      pagesModule && pagesModule.globalMode === "enabled" && pagesModule.effectiveEnabled,
    );
    return (
      <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
        <h1 className="text-lg font-semibold text-ink-primary">Several pages match this address</h1>
        <ul className="space-y-2">
          {resolved.data.matches.map((page) => {
            const space = bootstrap.spaces.find((s) => s.space.id === page.spaceId);
            const target =
              !pagesOnEverywhere && space
                ? {
                    to: "/s/$slug" as const,
                    params: { slug: space.space.slug },
                    search: { view: "pages", page: page.id },
                  }
                : { to: "/pages" as const, search: { page: page.id } };
            return (
              <li key={page.id}>
                <Link {...target} className={SECONDARY_BUTTON}>
                  <Bidi>{page.title}</Bidi>
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  const page = resolved.data.value;
  const pageSearch = {
    page: page.id,
    ...(search.find ? { find: search.find } : {}),
    ...(search.heading ? { heading: search.heading } : {}),
  };
  const pagesOnEverywhere = Boolean(
    pagesModule && pagesModule.globalMode === "enabled" && pagesModule.effectiveEnabled,
  );
  if (pagesOnEverywhere) {
    return <Navigate to="/pages" search={pageSearch} replace />;
  }
  const space = bootstrap.spaces.find((s) => s.space.id === page.spaceId);
  if (space?.modules.some((m) => m.manifest.id === "pages" && m.effectiveEnabled)) {
    return (
      <Navigate
        to="/s/$slug"
        params={{ slug: space.space.slug }}
        search={{ view: "pages", ...pageSearch }}
        replace
      />
    );
  }
  return (
    <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
      <h1 className="text-lg font-semibold text-ink-primary">Pages is turned off</h1>
      <p className="text-sm text-ink-secondary">Pages is off where this page lives.</p>
      <Link to="/settings/$section" params={{ section: "modules" }} className={SECONDARY_BUTTON}>
        Open Modules settings
      </Link>
    </div>
  );
}

function DirectItemRoutePage() {
  const { itemId } = useParams({ from: "/items/$itemId" });
  const search = useSearch({ from: "__root__" });
  const { bootstrap } = useShell();
  const trimmed = itemId.trim();

  const resolved = useQuery<ResolvedDirectTarget<Item>>({
    queryKey: ["direct-item", trimmed],
    enabled: !bootstrap.isFirstRun,
    queryFn: async () => {
      try {
        const { item } = await api.getItem(trimmed);
        return { kind: "found", value: item };
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          if (DIRECT_ID_PREFIX_RE.test(trimmed)) {
            const { items } = await api.listItems({
              idPrefix: trimmed.toLowerCase(),
              includeCompleted: true,
              includeArchived: true,
              limit: 5,
            });
            if (items.length === 1 && items[0]) return { kind: "found", value: items[0] };
            if (items.length > 1) return { kind: "ambiguous", matches: items };
          }
          return { kind: "not_found" };
        }
        throw err;
      }
    },
  });

  if (bootstrap.isFirstRun) return null;

  if (resolved.isError) {
    return (
      <LoadError
        message={
          resolved.error instanceof ApiError ? resolved.error.message : "Could not load this item."
        }
        onRetry={() => void resolved.refetch()}
      />
    );
  }

  if (!resolved.data) {
    return <p className="text-sm text-ink-secondary">Loading item…</p>;
  }

  if (resolved.data.kind === "not_found") {
    return <DirectTargetMissing entityType="item" rawId={trimmed} bootstrap={bootstrap} />;
  }

  const itemDestination = (item: Item) => {
    const itemSearch = {
      item: item.id,
      ...(search.itemFind ? { itemFind: search.itemFind } : {}),
    };
    const space = activeSpaces(bootstrap.spaces).find((s) => s.space.id === item.spaceId);
    if (space) {
      return { to: "/s/$slug" as const, params: { slug: space.space.slug }, search: itemSearch };
    }
    if (isModuleOn(bootstrap, "today")) {
      return { to: "/today" as const, search: itemSearch };
    }
    const firstSpace = activeSpaces(bootstrap.spaces)[0];
    if (firstSpace) {
      return {
        to: "/s/$slug" as const,
        params: { slug: firstSpace.space.slug },
        search: itemSearch,
      };
    }
    return { to: "/activity" as const, search: itemSearch };
  };

  if (resolved.data.kind === "ambiguous") {
    return (
      <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
        <h1 className="text-lg font-semibold text-ink-primary">Several items match this address</h1>
        <ul className="space-y-2">
          {resolved.data.matches.map((item) => (
            <li key={item.id}>
              <Link {...itemDestination(item)} className={SECONDARY_BUTTON}>
                <Bidi>{item.title}</Bidi>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  if (resolved.data.kind !== "found") {
    return <DirectTargetMissing entityType="item" rawId={trimmed} bootstrap={bootstrap} />;
  }

  return <Navigate {...itemDestination(resolved.data.value)} replace />;
}

/** Goes somewhere else once a Space is gone. */
function useLeaveSpace(): (spaceId: string) => void {
  const { bootstrap } = useShell();
  const navigate = useNavigate();
  return (spaceId) => {
    const other = activeSpaces(bootstrap.spaces).find(({ space }) => space.id !== spaceId);
    void navigate({
      to: isModuleOn(bootstrap, "today")
        ? "/today"
        : other
          ? `/s/${other.space.slug}`
          : "/settings/modules",
    });
  };
}

function ArchivedSpacesRoutePage() {
  const { bootstrap } = useShell();
  return (
    <ErrorBoundary label="Archived Spaces">
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading archived Spaces...</p>}>
        <LazyArchivedSpacesPage bootstrap={bootstrap} />
      </Suspense>
    </ErrorBoundary>
  );
}

function SpaceRoutePage() {
  const { slug } = useParams({ from: "/s/$slug" });
  const search = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const { bootstrap, openItem } = useShell();
  const leaveSpace = useLeaveSpace();
  const entry = bootstrap.spaces.find((s) => s.space.slug === slug);
  useFirstStepOpened(bootstrap, "open_space", entry !== undefined);
  const handleSavedViewApplied = useCallback(
    (switchToViewId?: string) => {
      void navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (prev: Record<string, unknown>) => {
          const { savedView: _removedSavedView, ...rest } = prev;
          return switchToViewId ? { ...rest, view: switchToViewId } : rest;
        },
      });
    },
    [navigate],
  );

  const handleChangeView = useCallback(
    (viewId: string, options?: { replace: boolean }) => {
      void navigate({
        to: ".",
        resetScroll: !options?.replace,
        search: (prev: Record<string, unknown>) => {
          const {
            cycle,
            habit,
            habitDate,
            q,
            date: _removedDate,
            savedView: _removedSavedView,
            ...rest
          } = prev;
          return {
            ...rest,
            ...(FILTERED_SPACE_VIEWS.has(viewId) ? { q } : {}),
            ...(viewId === "cycles" ? { cycle } : {}),
            ...(viewId === "habits" ? { habit, habitDate } : {}),
            view: viewId,
          };
        },
        ...options,
      });
    },
    [navigate],
  );

  const handleChangeSearchText = useCallback(
    (nextText: string) =>
      navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          q: nextText || undefined,
        }),
      }),
    [navigate],
  );

  if (!entry) return <SpaceNotFound />;

  // Keyed by space.id so switching Spaces never leaks local draft state or error screens
  return (
    <ErrorBoundary key={entry.space.id} label={entry.space.name}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading Space...</p>}>
        <LazySpaceView
          key={entry.space.id}
          entry={entry}
          spaces={bootstrap.spaces}
          labels={bootstrap.labels}
          pins={bootstrap.pins}
          sample={bootstrap.sample}
          hasActiveFocus={Boolean(bootstrap.activeFocusSession)}
          dailyCapacityMinutes={bootstrap.dailyCapacityMinutes ?? null}
          initialView={search.view}
          initialSearchText={search.q}
          initialCycleId={search.cycle}
          initialHabitId={search.habit}
          initialHabitDate={search.habitDate}
          initialSavedViewId={search.savedView}
          onSavedViewApplied={handleSavedViewApplied}
          onChangeView={handleChangeView}
          onChangeSearchText={handleChangeSearchText}
          onSpaceDeleted={() => leaveSpace(entry.space.id)}
          onOpenItem={openItem}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function SpaceListRoutePage() {
  const { slug, listSlug } = useParams({ from: "/s/$slug/l/$listSlug" });
  const search = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const { bootstrap, openItem } = useShell();
  const handleChangeSearchText = useCallback(
    (nextText: string) =>
      navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          q: nextText || undefined,
        }),
      }),
    [navigate],
  );
  const entry = bootstrap.spaces.find((s) => s.space.slug === slug);
  if (!entry) return <SpaceNotFound />;
  const list = (entry.lists ?? []).find((l) => l.slug === listSlug);
  if (!list) {
    return (
      <div className="mx-auto max-w-xl space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
        <h1 className="text-lg font-semibold text-ink-primary">This list isn't here</h1>
        <p className="text-sm text-ink-secondary">
          It may have been renamed or deleted. You can check the lists in {entry.space.name} or
          restore it from the trash.
        </p>
        <div className="flex flex-wrap gap-2">
          <Link
            to="/s/$slug"
            params={{ slug: entry.space.slug }}
            search={{ view: "overview" }}
            className={SECONDARY_BUTTON}
          >
            Back to {entry.space.name}
          </Link>
          <Link to="/activity" search={{ section: "trash" }} className={SECONDARY_BUTTON}>
            Open the trash
          </Link>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary key={`${entry.space.id}:${list.id}`} label={list.name}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading...</p>}>
        <LazySpaceListView
          key={list.id}
          entry={entry}
          list={list}
          spaces={bootstrap.spaces}
          labels={bootstrap.labels}
          pins={bootstrap.pins}
          hasActiveFocus={Boolean(bootstrap.activeFocusSession)}
          dailyCapacityMinutes={bootstrap.dailyCapacityMinutes ?? null}
          initialSearchText={search.q}
          onChangeSearchText={handleChangeSearchText}
          onListDeleted={() => {
            void navigate({
              to: "/s/$slug",
              params: { slug: entry.space.slug },
              search: { view: "overview" },
            });
          }}
          onListRenamed={(nextSlug) => {
            void navigate({
              to: "/s/$slug/l/$listSlug",
              params: { slug: entry.space.slug, listSlug: nextSlug },
              replace: true,
            });
          }}
          onOpenItem={openItem}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function LegacySpaceProjectRedirect() {
  const { slug, projectSlug } = useParams({ from: "/s/$slug/p/$projectSlug" });
  return <Navigate to="/s/$slug/l/$listSlug" params={{ slug, listSlug: projectSlug }} replace />;
}

function SpaceSettingsRoutePage() {
  const { slug, section } = useParams({ from: "/s/$slug/settings/$section" });
  const { bootstrap } = useShell();
  const leaveSpace = useLeaveSpace();
  const entry = bootstrap.spaces.find(({ space }) => space.slug === slug);
  if (!entry) return <SpaceNotFound />;
  // The section of a module is gone while that module is off
  const found = spaceSettingsSections(entry).find(({ id }) => id === section);
  if (!found) return <SpaceSettingsRedirect />;
  return (
    <ErrorBoundary key={`${slug}:${found.id}`} label={`Space settings: ${found.label}`}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading settings...</p>}>
        <LazySpaceSettingsPage
          entry={entry}
          labels={bootstrap.labels}
          spaces={bootstrap.spaces}
          sectionId={found.id}
          onDeleted={() => leaveSpace(entry.space.id)}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function SpaceSettingsRedirect() {
  const { slug = "" } = useParams({ strict: false });
  return <Navigate to={spaceSettingsPath(slug, "general")} replace />;
}

function SettingsRoutePage() {
  const { bootstrap, openItem } = useShell();
  const { openPage } = useOpenPage({ bootstrap, spaceId: null });
  const { section } = useParams({ from: "/settings/$section" });
  const found = findSettingsSection(section);
  useFirstStepOpened(bootstrap, "open_settings", found !== undefined);
  if (!found) return <SettingsRedirect />;
  return (
    <ErrorBoundary key={found.id} label={`Settings: ${found.label}`}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading settings...</p>}>
        <LazySettingsView
          bootstrap={bootstrap}
          sectionId={found.id}
          onOpenItem={openItem}
          onOpenPage={(id, spaceId) => openPage({ id, spaceId: spaceId ?? null })}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function SettingsRedirect() {
  return <Navigate to="/settings/$section" params={{ section: SETTINGS_SECTIONS[0].id }} replace />;
}

function HelpRoutePage() {
  const { topic } = useParams({ from: "/help/$topic" });
  const found = findHelpTopic(topic);
  if (!found) return <HelpRedirect />;
  return (
    <ErrorBoundary resetKey={found.id} label={`Help: ${found.label}`}>
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading guide...</p>}>
        <LazyHelpView topicId={found.id} />
      </Suspense>
    </ErrorBoundary>
  );
}

function HelpRedirect() {
  return <Navigate to="/help/$topic" params={{ topic: HELP_TOPICS[0].id }} replace />;
}

function HistoryRoutePage() {
  const { bootstrap, openItem } = useShell();
  const { openPage } = useOpenPage({ bootstrap, spaceId: null });
  const search = useSearch({ from: "__root__" });
  return (
    <ErrorBoundary
      resetKey={`${search.section ?? "all"}:${search.thread ?? ""}:${search.batch ?? ""}`}
      label="History"
    >
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading history...</p>}>
        <LazyHistoryView
          modules={bootstrap.modules}
          section={search.section}
          threadId={search.thread}
          batchId={search.batch}
          onOpenItem={openItem}
          onOpenPage={(id, spaceId) => openPage({ id, spaceId: spaceId ?? null })}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function ViewsRoutePage() {
  const { bootstrap, openItem } = useShell();
  const search = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const handleSelectViewId = useCallback(
    (viewId: string, options?: { replace: boolean }) => {
      void navigate({
        to: ".",
        resetScroll: !options?.replace,
        search: (prev: Record<string, unknown>) => {
          const { q: _removedQ, ...rest } = prev;
          return { ...rest, view: viewId };
        },
        ...options,
      });
    },
    [navigate],
  );
  const handleChangeSearchText = useCallback(
    (nextText: string) =>
      navigate({
        to: ".",
        replace: true,
        resetScroll: false,
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          q: nextText || undefined,
        }),
      }),
    [navigate],
  );
  return (
    <ErrorBoundary resetKey={search.view ?? "default"} label="Views">
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading views...</p>}>
        <LazyViewsPage
          bootstrap={bootstrap}
          initialViewId={search.view}
          initialSearchText={search.q}
          onSelectViewId={handleSelectViewId}
          onChangeSearchText={handleChangeSearchText}
          onOpenItem={openItem}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function ReviewRoutePage() {
  const { bootstrap, openItem } = useShell();
  const search = useSearch({ from: "__root__" });
  const navigate = useNavigate();
  const todayKey = useTodayDateKey();
  if (bootstrap.isFirstRun) return null;
  if (!isModuleOn(bootstrap, "today")) {
    return <Navigate to="/settings/$section" params={{ section: "modules" }} replace />;
  }
  const picked = REVIEWED_WEEKS.find((week) => search.view === `${week}-week`);
  const rawWeekStart = search.view?.startsWith("week-") ? search.view.slice(5) : undefined;
  const weekStart = rawWeekStart && isValidCalendarDateKey(rawWeekStart) ? rawWeekStart : undefined;
  const activeWeek = picked ?? weekToReview(todayKey);
  return (
    <ErrorBoundary resetKey={weekStart ?? activeWeek} label="Weekly review">
      <Suspense fallback={<p className="text-sm text-ink-secondary">Loading the review...</p>}>
        <LazyWeeklyReviewPage
          bootstrap={bootstrap}
          week={activeWeek}
          weekStart={weekStart}
          onChangeWeek={(week) => {
            void navigate({
              to: ".",
              search: (prev: Record<string, unknown>) => ({ ...prev, view: `${week}-week` }),
            });
          }}
          onChangeWeekStart={(monday) => {
            if (!monday) return;
            void navigate({
              to: ".",
              search: (prev: Record<string, unknown>) => ({ ...prev, view: `week-${monday}` }),
            });
          }}
          onOpenItem={openItem}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function AddRoutePage() {
  if (!window.b4workDesktop) return <Navigate to="/" replace />;
  return (
    <ErrorBoundary label="Adding items">
      <Suspense fallback={null}>
        <LazyAddWindow />
      </Suspense>
    </ErrorBoundary>
  );
}

const rootRoute = createRootRoute({
  validateSearch: (search: Record<string, unknown>): RootSearch => ({
    item: typeof search.item === "string" && search.item.length > 0 ? search.item : undefined,
    itemFind:
      typeof search.itemFind === "string" && search.itemFind.length > 0
        ? search.itemFind
        : undefined,
    page: typeof search.page === "string" && search.page.length > 0 ? search.page : undefined,
    find: typeof search.find === "string" && search.find.length > 0 ? search.find : undefined,
    heading:
      typeof search.heading === "string" && search.heading.length > 0 ? search.heading : undefined,
    view: typeof search.view === "string" && search.view.length > 0 ? search.view : undefined,
    space: typeof search.space === "string" && search.space.length > 0 ? search.space : undefined,
    q: typeof search.q === "string" && search.q.length > 0 ? search.q : undefined,
    cycle: typeof search.cycle === "string" && search.cycle.length > 0 ? search.cycle : undefined,
    habit: typeof search.habit === "string" && search.habit.length > 0 ? search.habit : undefined,
    habitDate:
      typeof search.habitDate === "string" && isValidCalendarDateKey(search.habitDate)
        ? search.habitDate
        : undefined,
    savedView:
      typeof search.savedView === "string" && search.savedView.length > 0
        ? search.savedView
        : undefined,
    date:
      typeof search.date === "string" && isValidCalendarDateKey(search.date)
        ? search.date
        : undefined,
    section:
      typeof search.section === "string" && search.section.length > 0 ? search.section : undefined,
    thread:
      typeof search.thread === "string" && search.thread.length > 0 ? search.thread : undefined,
    batch: typeof search.batch === "string" && search.batch.length > 0 ? search.batch : undefined,
    capture: typeof search.capture === "string" ? search.capture : undefined,
    url: typeof search.url === "string" && search.url.length > 0 ? search.url : undefined,
    notes: typeof search.notes === "string" ? search.notes : undefined,
  }),
  component: Root,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: IndexRedirect,
});

const addRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ADD_WINDOW,
  component: AddRoutePage,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsRedirect,
});

const settingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/$section",
  component: SettingsRoutePage,
});

const helpRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/help",
  component: HelpRedirect,
});

const helpTopicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/help/$topic",
  component: HelpRoutePage,
});

const historyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/activity",
  component: HistoryRoutePage,
});

const viewsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/views",
  component: ViewsRoutePage,
});

const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/review",
  component: ReviewRoutePage,
});

const spaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug",
  component: SpaceRoutePage,
});

const spaceListRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug/l/$listSlug",
  component: SpaceListRoutePage,
});

const legacySpaceProjectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug/p/$projectSlug",
  component: LegacySpaceProjectRedirect,
});

const archivedSpacesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/spaces/archived",
  component: ArchivedSpacesRoutePage,
});

const spaceSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug/settings",
  component: SpaceSettingsRedirect,
});

const spaceSettingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug/settings/$section",
  component: SpaceSettingsRoutePage,
});

const directPageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pages/$pageId",
  component: DirectPageRoutePage,
});

const directItemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/items/$itemId",
  component: DirectItemRoutePage,
});

// Dynamically derive global module routes from WEB_MODULES
const moduleRoutes = Object.values(WEB_MODULES).flatMap((mod) => {
  if (!mod.nav || !mod.routeComponent) return [];
  return [
    createRoute({
      getParentRoute: () => rootRoute,
      path: mod.nav.path,
      component: () => <ModuleRouteHost moduleId={mod.id} />,
    }),
  ];
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  addRoute,
  settingsRoute,
  settingsSectionRoute,
  helpRoute,
  helpTopicRoute,
  historyRoute,
  viewsRoute,
  reviewRoute,
  archivedSpacesRoute,
  spaceRoute,
  spaceListRoute,
  legacySpaceProjectRoute,
  spaceSettingsRoute,
  spaceSettingsSectionRoute,
  directPageRoute,
  directItemRoute,
  ...moduleRoutes,
]);

/**
 * Parses URL search parameters directly as raw strings via `URLSearchParams` so capture titles,
 * URLs, notes, and find queries are never JSON-parsed or coerced (e.g. `{"port":4310}`, `[1,2,3]`,
 * `"Ship by Friday"`, `0042`, `true`, `null`).
 */
export function parseAppSearch(searchStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = searchStr.startsWith("?") ? searchStr.slice(1) : searchStr;
  if (!raw) return out;
  for (const [key, value] of new URLSearchParams(raw)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!Object.hasOwn(out, key)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Serializes URL search parameters cleanly via `URLSearchParams` to match `parseAppSearch`
 * without JSON-quoting string values.
 */
export function stringifyAppSearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined || value === null) continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function createAppRouter() {
  return createRouter({
    routeTree,
    scrollRestoration: true,
    scrollToTopSelectors: ['[data-scroll-restoration-id="main"]'],
    parseSearch: parseAppSearch,
    stringifySearch: stringifyAppSearch,
    defaultNotFoundComponent: RouteNotFound,
  });
}

export const router = createAppRouter();

import type { BootstrapPayload, PinnedEntry } from "@b4work/contracts";
import { BUILTIN_SMART_VIEWS } from "@b4work/contracts/smartViews";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AlertCircle,
  ArrowUpCircle,
  Check,
  Keyboard,
  Loader2,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { api } from "../lib/api.ts";
import { isAt, listPlaces, type Place } from "../lib/places.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { keyLabel, keyLabels } from "../lib/shortcuts.ts";
import { useAppUpdate, usePostUpdateToast } from "../lib/useAppUpdate.ts";
import type { LiveSyncStatus } from "../lib/useLiveSync.ts";
import { useOpenPage } from "../lib/useOpenPage.ts";
import { AppName } from "../ui/AppName.tsx";
import { Key } from "../ui/Key.tsx";
import { NavItem } from "../ui/NavItem.tsx";
import { PlaceIcon } from "../ui/PlaceIcon.tsx";
import { ThingIcon } from "../ui/ThingIcon.tsx";
import { SyncStatus } from "./SyncStatus.tsx";

const ICON_BUTTON =
  "rounded-md p-1 text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent";

/** The way to every page. On a phone, it slides in over the page. */
export function Sidebar(props: {
  bootstrap: BootstrapPayload;
  syncStatus: LiveSyncStatus;
  /** On a phone. */
  isDrawerOpen: boolean;
  onCloseDrawer: () => void;
  /** Everywhere else. */
  isCollapsed: boolean;
  onCollapse: () => void;
  onSearch: () => void;
  onNewSpace: () => void;
  onShowShortcuts: () => void;
  onOpenItem: (itemId: string) => void;
  /** The running focus timer. */
  timer: ReactNode;
}) {
  const { bootstrap } = props;
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const places = listPlaces(bootstrap);
  const pins = bootstrap.pins ?? [];
  const {
    version,
    update,
    install,
    availableVersion,
    isInstalling,
    installPhaseLabel,
    pendingReloadVersion,
    installUpdate,
    dismiss: dismissUpdate,
    reloadNow,
  } = useAppUpdate();
  usePostUpdateToast(version);

  const listOf = (part: Place["sidebar"]) =>
    places
      .filter(({ sidebar }) => sidebar === part)
      .map(({ id, name, path, icon, color, count }) => (
        <NavItem
          key={id}
          to={path}
          active={isAt(pathname, { path })}
          icon={<PlaceIcon icon={icon} color={color} />}
          label={name}
          badge={count || null}
        />
      ));

  return (
    <aside
      className={`${
        props.isDrawerOpen ? "fixed inset-y-0 left-0 z-40 flex shadow-2xl" : "hidden"
      } w-64 shrink-0 flex-col border-r border-border-subtle bg-surface-elevated md:static md:z-auto md:shadow-none ${
        props.isCollapsed ? "md:hidden" : "md:flex"
      }`}
    >
      <div className="b4-title-bar b4-moves-window flex h-13 shrink-0 items-center gap-2 pr-4">
        <div className="mr-auto">
          <AppName />
        </div>
        <SyncStatus status={props.syncStatus} />
        <button
          type="button"
          aria-label="Collapse sidebar"
          title={`Hide the sidebar (${keyLabels("sidebar").join(" or ")})`}
          onClick={props.onCollapse}
          className={`${ICON_BUTTON} max-md:hidden`}
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
        <button
          type="button"
          aria-label="Close navigation"
          onClick={props.onCloseDrawer}
          className={`${ICON_BUTTON} md:hidden`}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-3">
        <button
          type="button"
          onClick={props.onSearch}
          className="flex w-full items-center gap-2 rounded-lg border border-border-subtle bg-surface-base px-2.5 py-1.5 text-xs text-ink-muted transition-colors focus-visible:outline-hidden hover:border-border-strong hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Search className="h-3.5 w-3.5 shrink-0" />
          <span className="mr-auto">Search or add an item</span>
          <span className="max-md:hidden">
            <Key>{keyLabel("search")}</Key>
          </span>
        </button>
      </div>

      <nav aria-label="Workspace navigation" className="flex-1 space-y-5 overflow-y-auto p-3">
        <div className="space-y-0.5">{listOf("top")}</div>

        {pins.length > 0 && (
          <div className="space-y-0.5">
            <Heading>Pinned</Heading>
            {pins.map((pin) => (
              <PinnedThing
                key={`${pin.entityType}:${pin.id}`}
                bootstrap={bootstrap}
                pin={pin}
                onOpenItem={props.onOpenItem}
                onOpened={props.onCloseDrawer}
              />
            ))}
          </div>
        )}

        <div className="space-y-0.5">
          <Heading
            action={
              <button
                type="button"
                onClick={props.onNewSpace}
                aria-label="New Space"
                title="New Space"
                className={ICON_BUTTON}
              >
                <Plus className="h-4 w-4" />
              </button>
            }
          >
            Spaces
          </Heading>
          {listOf("spaces")}
          {bootstrap.spaces.length === 0 && (
            <p className="px-2.5 py-1.5 text-xs text-ink-secondary">
              None yet. Add one for each project or part of your life.
            </p>
          )}
        </div>
      </nav>

      {props.timer && <div className="flex flex-col px-3 pb-3">{props.timer}</div>}

      <SidebarUpdateCard
        availableVersion={availableVersion}
        canOneClickInstall={Boolean(update?.install.supported)}
        installPhase={install?.phase ?? "idle"}
        progressPercent={install?.progressPercent ?? null}
        isInstalling={isInstalling}
        installPhaseLabel={installPhaseLabel}
        pendingReloadVersion={pendingReloadVersion}
        onInstall={() => installUpdate.mutate()}
        onDismiss={dismissUpdate}
        onReload={reloadNow}
        onNavigate={props.onCloseDrawer}
      />

      <div className="space-y-0.5 border-t border-border-subtle p-3">
        {listOf("bottom")}
        <button
          type="button"
          onClick={props.onShowShortcuts}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover/60 hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent max-md:hidden"
        >
          <Keyboard className="h-4 w-4 shrink-0" />
          <span className="mr-auto">Shortcuts</span>
          <Key>{keyLabel("help")}</Key>
        </button>
      </div>
    </aside>
  );
}

function Heading(props: { children: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between pr-1 pl-2.5 text-[11px] font-medium text-ink-muted">
      {props.children}
      {props.action}
    </div>
  );
}

function SidebarUpdateCard(props: {
  availableVersion: string | null;
  canOneClickInstall: boolean;
  installPhase: string;
  progressPercent: number | null;
  isInstalling: boolean;
  installPhaseLabel: string;
  pendingReloadVersion: string | null;
  onInstall: () => void;
  onDismiss: () => void;
  onReload: () => void;
  onNavigate: () => void;
}) {
  if (props.pendingReloadVersion) {
    return (
      <div className="px-3 pb-3">
        <div className="space-y-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-2.5 text-xs text-ink-primary">
          <div className="flex items-center gap-2 font-medium">
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="truncate">Updated to v{props.pendingReloadVersion}</span>
          </div>
          <button
            type="button"
            onClick={props.onReload}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-white transition-colors focus-visible:outline-hidden hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
          >
            <RefreshCw className="h-3 w-3" />
            Reload now
          </button>
        </div>
      </div>
    );
  }

  if (props.isInstalling) {
    return (
      <div className="px-3 pb-3">
        <output className="block space-y-2 rounded-lg border border-accent/35 bg-accent/10 p-2.5 text-xs text-ink-primary">
          <div className="flex items-center gap-2 font-medium">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-link" />
            <span className="truncate">{props.installPhaseLabel || "Updating B4Work…"}</span>
          </div>
          <div
            aria-hidden="true"
            className="h-1 w-full overflow-hidden rounded-full bg-surface-card"
          >
            <div
              className={`h-full rounded-full bg-accent transition-[width] duration-300 ${
                props.progressPercent === null ? "w-2/3 animate-pulse" : ""
              }`}
              style={
                props.progressPercent !== null ? { width: `${props.progressPercent}%` } : undefined
              }
            />
          </div>
        </output>
      </div>
    );
  }

  if (!props.availableVersion) return null;

  if (props.installPhase === "failed") {
    return (
      <div className="px-3 pb-3">
        <div className="space-y-2 rounded-lg border border-danger/35 bg-danger/10 p-2.5 text-xs text-ink-primary">
          <div className="flex items-center justify-between gap-1">
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
              <span className="truncate">Update v{props.availableVersion} failed</span>
            </span>
            <button
              type="button"
              aria-label={`Dismiss update v${props.availableVersion}`}
              title="Dismiss"
              onClick={props.onDismiss}
              className={ICON_BUTTON}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            {props.canOneClickInstall && (
              <button
                type="button"
                onClick={props.onInstall}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-accent px-2 py-1 text-[11px] font-medium text-white transition-colors focus-visible:outline-hidden hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
              >
                Retry
              </button>
            )}
            <Link
              to="/settings/$section"
              params={{ section: "about" }}
              onClick={props.onNavigate}
              className="inline-flex flex-1 items-center justify-center rounded-md border border-border-subtle bg-surface-base/70 px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              Details
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (props.canOneClickInstall) {
    return (
      <div className="px-3 pb-3">
        <div className="space-y-2 rounded-lg border border-accent/35 bg-accent/10 p-2.5 text-xs text-ink-primary">
          <div className="flex items-center justify-between gap-1">
            <Link
              to="/settings/$section"
              params={{ section: "about" }}
              onClick={props.onNavigate}
              className="flex min-w-0 flex-1 items-center gap-1.5 font-medium focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-link" />
              <span className="truncate">Update available · v{props.availableVersion}</span>
            </Link>
            <button
              type="button"
              aria-label={`Dismiss update v${props.availableVersion}`}
              title="Dismiss"
              onClick={props.onDismiss}
              className={ICON_BUTTON}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={props.onInstall}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-colors focus-visible:outline-hidden hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
            >
              Update now
            </button>
            <Link
              to="/settings/$section"
              params={{ section: "about" }}
              onClick={props.onNavigate}
              className="inline-flex items-center justify-center rounded-md px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              Notes
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-3 pb-3">
      <div className="flex items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 pr-1 text-xs text-ink-primary">
        <Link
          to="/settings/$section"
          params={{ section: "about" }}
          onClick={props.onNavigate}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 font-medium transition-colors focus-visible:outline-hidden hover:bg-accent/10 focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-link" />
          <span className="truncate">Update available · v{props.availableVersion}</span>
        </Link>
        <button
          type="button"
          aria-label={`Dismiss update v${props.availableVersion}`}
          title="Dismiss"
          onClick={props.onDismiss}
          className={ICON_BUTTON}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

function PinnedThing(props: {
  bootstrap: BootstrapPayload;
  pin: PinnedEntry;
  onOpenItem: (itemId: string) => void;
  onOpened: () => void;
}) {
  const { bootstrap, pin } = props;
  const { entityType, id, title } = pin;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname, search } = useRouterState({ select: (state) => state.location });
  const { item, page, view } = search as { item?: string; page?: string; view?: string };
  const { openPage } = useOpenPage({ bootstrap, spaceId: null });
  const unpin = useMutation({
    mutationFn: () => api.togglePin({ entityType, id }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix }),
  });
  const isOpen =
    entityType === "item"
      ? item === id
      : entityType === "page"
        ? page === id
        : pathname === "/views" && (view ?? BUILTIN_SMART_VIEWS[0]?.id) === id;
  const isDone = entityType === "item" && pin.completed;
  return (
    <div
      className={`group flex items-center rounded-lg pr-1 text-[13px] transition-colors ${
        isOpen
          ? "bg-surface-hover font-medium text-ink-primary forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
          : "text-ink-secondary hover:bg-surface-hover/60 hover:text-ink-primary"
      }`}
    >
      <button
        type="button"
        aria-current={isOpen || undefined}
        onClick={() => {
          if (entityType === "item") props.onOpenItem(id);
          else if (entityType === "page") openPage(pin);
          else void navigate({ to: "/views", search: { view: id } });
          props.onOpened();
        }}
        className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-md py-1.5 pl-2.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
          isOpen ? "forced-colors:text-[HighlightText]" : ""
        }`}
      >
        <ThingIcon
          type={entityType}
          isDone={isDone}
          color={entityType === "smart_view" ? null : pin.spaceColor}
          icon={entityType === "smart_view" ? pin.icon : undefined}
        />
        <span
          className={`b4-bidi truncate ${
            isDone
              ? `text-ink-muted line-through ${isOpen ? "forced-colors:text-[HighlightText]" : ""}`
              : ""
          }`}
        >
          {title}
        </span>
      </button>
      <button
        type="button"
        aria-label={`Unpin "${title}"`}
        title="Unpin"
        disabled={unpin.isPending}
        onClick={() => unpin.mutate()}
        className={`${ICON_BUTTON} shrink-0 focus-visible:opacity-100 md:opacity-0 md:group-hover:opacity-100 ${
          isOpen ? "forced-colors:text-[HighlightText]" : ""
        }`}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

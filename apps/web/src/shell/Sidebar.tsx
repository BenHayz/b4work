import type {
  BootstrapPayload,
  BootstrapSpaceProject,
  PinnedEntry,
  SpaceWithMeta,
} from "@b4work/contracts";
import { isOpenProjectStatus } from "@b4work/contracts/projects";
import { BUILTIN_SMART_VIEWS } from "@b4work/contracts/smartViews";
import { countOf } from "@b4work/contracts/words";
import {
  type Announcements,
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  MouseSensor,
  type ScreenReaderInstructions,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FolderKanban,
  GripVertical,
  Keyboard,
  List,
  Loader2,
  PanelLeftClose,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { isModuleOn } from "../lib/modules.ts";
import { isAt, listPlaces, type Place } from "../lib/places.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { keyLabel, keyLabels } from "../lib/shortcuts.ts";
import { activeSpaces, archivedSpaces } from "../lib/spaces.ts";
import { useAppUpdate, usePostUpdateToast } from "../lib/useAppUpdate.ts";
import type { LiveSyncStatus } from "../lib/useLiveSync.ts";
import { useOpenPage } from "../lib/useOpenPage.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SpaceProjectDialog } from "../projects/SpaceProjectDialog.tsx";
import { spaceSettingsPath } from "../space-settings/sections.ts";
import { AppName } from "../ui/AppName.tsx";
import { Bidi } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Key } from "../ui/Key.tsx";
import { Menu } from "../ui/Menu.tsx";
import { NavItem } from "../ui/NavItem.tsx";
import { PlaceIcon } from "../ui/PlaceIcon.tsx";
import { ThingIcon } from "../ui/ThingIcon.tsx";
import { isModalOpen } from "../ui/useModal.ts";
import { SyncStatus } from "./SyncStatus.tsx";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isVisibleFocusable(el: HTMLElement, root: HTMLElement | null): boolean {
  if (el.closest("[hidden], [inert]") !== null) return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.tabIndex < 0) return false;
  const elStyle = window.getComputedStyle(el);
  if (elStyle.display === "none" || elStyle.visibility === "hidden") return false;
  for (let node = el.parentElement; node && node !== root; node = node.parentElement) {
    if (window.getComputedStyle(node).display === "none") return false;
  }
  return true;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isVisibleFocusable(el, container),
  );
}

/** Keeps Tab / Shift+Tab cycling inside a modal overlay container while allowing native inner navigation. */
export function trapTabKeyInContainer(container: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.defaultPrevented || isModalOpen() || !container) return;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (active?.closest("[data-find-bar]")) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return;
  }
  const first = focusables[0] as HTMLElement;
  const last = focusables[focusables.length - 1] as HTMLElement;
  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus({ preventScroll: true });
    return;
  }
  if (event.shiftKey) {
    if (active === first || active === container) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  } else if (active === container) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

const ICON_BUTTON =
  "rounded-md p-1 text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent";

/** The way to every page. On a phone, it slides in over the page. */
export function Sidebar(props: {
  bootstrap: BootstrapPayload;
  syncStatus: LiveSyncStatus;
  /** On a phone or narrow/zoomed window. */
  isDrawerOpen: boolean;
  onCloseDrawer: () => void;
  /** Closes the drawer when navigating to a page or opening an item. */
  onNavigateDrawer?: () => void;
  /** Everywhere else. */
  isCollapsed: boolean;
  onCollapse: () => void;
  /** Prevents interaction when an overlay panel covers the shell. */
  inert?: boolean;
  onSearch: () => void;
  onNewSpace: () => void;
  onShowShortcuts: () => void;
  onOpenItem: (itemId: string) => void;
  /** The running focus timer. */
  timer: ReactNode;
}) {
  const { bootstrap } = props;
  const onNavigate = props.onNavigateDrawer ?? props.onCloseDrawer;
  const asideRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasDrawerOpenRef = useRef(false);
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  useLayoutEffect(() => {
    const wasOpen = wasDrawerOpenRef.current;
    wasDrawerOpenRef.current = props.isDrawerOpen;
    if (!props.isDrawerOpen || wasOpen) return;
    const aside = asideRef.current;
    const closeButton = closeButtonRef.current;
    if (closeButton && isVisibleFocusable(closeButton, aside)) {
      closeButton.focus({ preventScroll: true });
      return;
    }
    const first = aside ? getFocusableElements(aside)[0] : undefined;
    (first ?? aside)?.focus({ preventScroll: true });
  }, [props.isDrawerOpen]);

  useEffect(() => {
    if (!props.isDrawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      trapTabKeyInContainer(asideRef.current, event);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.isDrawerOpen]);
  const places = listPlaces(bootstrap);
  const pins = bootstrap.pins ?? [];
  const openSpaces = useMemo(() => activeSpaces(bootstrap.spaces), [bootstrap.spaces]);
  const putAwaySpaces = useMemo(() => archivedSpaces(bootstrap.spaces), [bootstrap.spaces]);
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
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal is only set when role="dialog" is active in drawer mode
    <aside
      ref={asideRef}
      tabIndex={props.isDrawerOpen ? -1 : undefined}
      role={props.isDrawerOpen ? "dialog" : undefined}
      aria-modal={props.isDrawerOpen ? true : undefined}
      aria-label={props.isDrawerOpen ? "Navigation" : undefined}
      inert={props.inert || undefined}
      className={`${
        props.isDrawerOpen ? "fixed inset-y-0 left-0 z-40 flex shadow-2xl" : "hidden"
      } w-64 shrink-0 flex-col border-r border-border-subtle bg-surface-elevated focus-visible:outline-hidden md:static md:z-auto md:shadow-none ${
        props.isCollapsed ? "md:hidden" : "md:flex"
      }`}
    >
      <div className="b4-title-bar b4-moves-window flex min-h-13 shrink-0 items-center gap-2 py-1 pr-4">
        <div className="mr-auto">
          <AppName />
        </div>
        <SyncStatus status={props.syncStatus} />
        <button
          type="button"
          aria-label="Collapse sidebar"
          title={`Hide the sidebar (${keyLabels("sidebar").join(" or ")})`}
          tabIndex={props.isDrawerOpen ? -1 : undefined}
          onClick={props.onCollapse}
          className={`${ICON_BUTTON} max-md:hidden`}
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
        <button
          ref={closeButtonRef}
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
                onOpened={onNavigate}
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
          <SidebarSpacesList
            bootstrap={bootstrap}
            spaces={openSpaces}
            pathname={pathname}
            onNavigate={onNavigate}
          />
          {putAwaySpaces.length > 0 && (
            <NavItem
              to="/spaces/archived"
              active={isAt(pathname, { path: "/spaces/archived" })}
              icon={<Archive className="h-3.5 w-3.5 text-ink-muted" />}
              label="Archived"
              badge={putAwaySpaces.length}
            />
          )}
          {openSpaces.length === 0 && putAwaySpaces.length === 0 && (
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
        onNavigate={onNavigate}
      />

      <div className="space-y-0.5 border-t border-border-subtle p-3">
        {listOf("bottom")}
        <button
          type="button"
          tabIndex={props.isDrawerOpen ? -1 : undefined}
          onClick={props.onShowShortcuts}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-compact text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover/60 hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent max-md:hidden"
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
    <div className="flex min-h-7 items-center justify-between pr-1 pl-2.5 text-2xs font-medium text-ink-muted">
      {props.children}
      {props.action}
    </div>
  );
}

const SPACE_DRAG_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable: "To reorder a Space, drag it in the sidebar or use Move up and Move down in its menu.",
};

function SidebarSpacesList(props: {
  bootstrap: BootstrapPayload;
  spaces: readonly SpaceWithMeta[];
  pathname: string;
  onNavigate: () => void;
}) {
  const { bootstrap, spaces, pathname, onNavigate } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const change = useUndoableChange();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [collapsedSpaces, setCollapsedSpaces] = useState<Record<string, boolean>>({});
  const [creatingListInSpace, setCreatingListInSpace] = useState<SpaceWithMeta | null>(null);
  const [editingListTarget, setEditingListTarget] = useState<{
    space: SpaceWithMeta;
    project: BootstrapSpaceProject;
  } | null>(null);
  const [deletingListTarget, setDeletingListTarget] = useState<{
    space: SpaceWithMeta;
    project: BootstrapSpaceProject;
  } | null>(null);
  const spacesRef = useRef(spaces);
  spacesRef.current = spaces;

  function invalidateListCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function toggleListKind(project: BootstrapSpaceProject): void {
    const nextKind = project.kind === "list" ? "project" : "list";
    change.mutate({
      topic: `project:${project.id}:kind`,
      run: async (options) => {
        await api.updateProject(project.id, { kind: nextKind }, options);
        invalidateListCaches();
        return nextKind === "project"
          ? `Turned “${project.name}” into a project`
          : `Converted “${project.name}” back to a list`;
      },
    });
  }

  function toggleListArchive(space: SpaceWithMeta, project: BootstrapSpaceProject): void {
    const nextArchivedAt = project.archivedAt ? null : new Date().toISOString();
    const noun = project.kind === "list" ? "list" : "project";
    const isViewing = pathname === `/s/${space.space.slug}/p/${project.slug}`;
    change.mutate({
      topic: `project:${project.id}:archivedAt`,
      run: async (options) => {
        await api.updateProject(project.id, { archivedAt: nextArchivedAt }, options);
        invalidateListCaches();
        if (isViewing && nextArchivedAt) {
          void navigate({ to: "/s/$slug", params: { slug: space.space.slug } });
        }
        return nextArchivedAt
          ? `Archived ${noun} “${project.name}”`
          : `Unarchived ${noun} “${project.name}”`;
      },
    });
  }

  function confirmDeleteList(target: {
    space: SpaceWithMeta;
    project: BootstrapSpaceProject;
  }): void {
    const { space, project } = target;
    const noun = project.kind === "list" ? "list" : "project";
    const isViewing = pathname === `/s/${space.space.slug}/p/${project.slug}`;
    setDeletingListTarget(null);
    change.mutate({
      topic: `project:${project.id}:delete`,
      run: async (options) => {
        await api.deleteProject(project.id, options);
        invalidateListCaches();
        if (isViewing) {
          void navigate({ to: "/s/$slug", params: { slug: space.space.slug } });
        }
        return `Deleted ${noun} “${project.name}”`;
      },
    });
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const accessibility = useMemo(() => {
    const labelFor = (id: string) => {
      const sp = spacesRef.current.find((entry) => entry.space.id === id);
      return sp ? `"${sp.space.name}"` : "Space";
    };
    const indexFor = (id: string) => spacesRef.current.findIndex((entry) => entry.space.id === id);
    const announcements: Announcements = {
      onDragStart({ active }) {
        const id = String(active.id);
        const idx = indexFor(id);
        const count = spacesRef.current.length;
        return idx >= 0
          ? `Picked up ${labelFor(id)}. ${idx + 1} of ${count}.`
          : `Picked up ${labelFor(id)}.`;
      },
      onDragOver({ over }) {
        if (!over) return undefined;
        const idx = indexFor(String(over.id));
        return idx >= 0 ? `${idx + 1} of ${spacesRef.current.length}.` : undefined;
      },
      onDragEnd({ active, over }) {
        const id = String(active.id);
        if (!over) return `Dropped ${labelFor(id)}. Not moved.`;
        const idx = indexFor(String(over.id));
        return idx >= 0
          ? `Dropped ${labelFor(id)}, ${idx + 1} of ${spacesRef.current.length}.`
          : `Dropped ${labelFor(id)}.`;
      },
      onDragCancel({ active }) {
        return `Cancelled moving ${labelFor(String(active.id))}.`;
      },
    };
    return { announcements, screenReaderInstructions: SPACE_DRAG_INSTRUCTIONS };
  }, []);

  function commitOrder(nextOrder: readonly SpaceWithMeta[], movedSpaceId: string): void {
    const moved = nextOrder.find((entry) => entry.space.id === movedSpaceId);
    const nextIds = nextOrder.map((entry) => entry.space.id);
    const previousData = queryClient.getQueriesData<BootstrapPayload>({
      queryKey: queryKeys.bootstrapPrefix,
    });
    // Optimistically apply the new order across bootstrap caches
    queryClient.setQueriesData<BootstrapPayload>(
      { queryKey: queryKeys.bootstrapPrefix },
      (loaded) => {
        if (!loaded) return loaded;
        const activeById = new Map(
          loaded.spaces.filter((s) => !s.space.archivedAt).map((s) => [s.space.id, s]),
        );
        let cursor = 0;
        const reordered = loaded.spaces.map((entry) => {
          if (entry.space.archivedAt) return entry;
          const id = nextIds[cursor];
          cursor += 1;
          return (id ? activeById.get(id) : undefined) ?? entry;
        });
        return { ...loaded, spaces: reordered };
      },
    );
    change.mutate({
      topic: "spaces:order",
      run: async (options) => {
        try {
          await api.reorderSpaces({ spaceIds: nextIds, movedSpaceId }, options);
        } catch (err) {
          for (const [key, data] of previousData) {
            queryClient.setQueryData(key, data);
          }
          throw err;
        }
        return moved ? `Moved the Space “${moved.space.name}”` : "Reordered Spaces";
      },
    });
  }

  function moveSpaceBy(spaceId: string, delta: -1 | 1): void {
    const from = spaces.findIndex((entry) => entry.space.id === spaceId);
    const to = from + delta;
    if (from === -1 || to < 0 || to >= spaces.length) return;
    commitOrder(arrayMove([...spaces], from, to), spaceId);
  }

  function archiveSpace(entry: SpaceWithMeta): void {
    const { space } = entry;
    const isViewing = isAt(pathname, { path: `/s/${space.slug}` });
    change.mutate({
      topic: `space:${space.id}:archivedAt`,
      run: async (options) => {
        const { space: updated } = await api.updateSpace(
          space.id,
          { archivedAt: new Date().toISOString() },
          options,
        );
        queryClient.setQueriesData<BootstrapPayload>(
          { queryKey: queryKeys.bootstrapPrefix },
          (loaded) =>
            loaded && {
              ...loaded,
              spaces: loaded.spaces.map((item) =>
                item.space.id === space.id ? { ...item, space: updated } : item,
              ),
            },
        );
        if (isViewing) {
          const other = spaces.find((s) => s.space.id !== space.id);
          void navigate({
            to: isModuleOn(bootstrap, "today")
              ? "/today"
              : other
                ? `/s/${other.space.slug}`
                : "/settings/modules",
          });
        }
        return `Archived the Space “${space.name}”`;
      },
    });
  }

  function onDragStart({ active }: DragStartEvent): void {
    setDraggedId(String(active.id));
  }

  function onDragEnd({ active, over }: DragEndEvent): void {
    setDraggedId(null);
    if (!over || active.id === over.id) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    const from = spaces.findIndex((entry) => entry.space.id === activeId);
    const to = spaces.findIndex((entry) => entry.space.id === overId);
    if (from === -1 || to === -1 || from === to) return;
    commitOrder(arrayMove([...spaces], from, to), activeId);
  }

  if (spaces.length === 0) return null;

  const draggedEntry = draggedId ? spaces.find((entry) => entry.space.id === draggedId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={accessibility}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setDraggedId(null)}
    >
      <SortableContext
        items={spaces.map((entry) => entry.space.id)}
        strategy={verticalListSortingStrategy}
      >
        <div className="space-y-0.5">
          {spaces.map((entry, index) => (
            <SortableSpaceRow
              key={entry.space.id}
              entry={entry}
              index={index}
              count={spaces.length}
              pathname={pathname}
              active={
                pathname === `/s/${entry.space.slug}` ||
                pathname.startsWith(`/s/${entry.space.slug}/settings`)
              }
              projectsExpanded={!collapsedSpaces[entry.space.id]}
              onToggleProjects={() =>
                setCollapsedSpaces((prev) => ({
                  ...prev,
                  [entry.space.id]: !prev[entry.space.id],
                }))
              }
              onNavigate={onNavigate}
              onMoveUp={() => moveSpaceBy(entry.space.id, -1)}
              onMoveDown={() => moveSpaceBy(entry.space.id, 1)}
              onNewList={() => setCreatingListInSpace(entry)}
              onEditList={(project) => setEditingListTarget({ space: entry, project })}
              onToggleListKind={toggleListKind}
              onToggleListArchive={(project) => toggleListArchive(entry, project)}
              onDeleteList={(project) => setDeletingListTarget({ space: entry, project })}
              onOpenSettings={() => {
                onNavigate();
                void navigate({ to: spaceSettingsPath(entry.space.slug, "general") });
              }}
              onArchive={() => archiveSpace(entry)}
            />
          ))}
        </div>
      </SortableContext>
      {creatingListInSpace && (
        <SpaceProjectDialog
          spaceId={creatingListInSpace.space.id}
          spaceName={creatingListInSpace.space.name}
          defaultColor={creatingListInSpace.space.color}
          defaultKind="list"
          onSaved={(created) => {
            onNavigate();
            void navigate({
              to: "/s/$slug/p/$projectSlug",
              params: { slug: creatingListInSpace.space.slug, projectSlug: created.slug },
            });
          }}
          onClose={() => setCreatingListInSpace(null)}
        />
      )}
      {editingListTarget && (
        <SpaceProjectDialog
          spaceId={editingListTarget.space.space.id}
          spaceName={editingListTarget.space.space.name}
          project={editingListTarget.project}
          onClose={() => setEditingListTarget(null)}
        />
      )}
      {deletingListTarget && (
        <Dialog
          title={`Delete ${deletingListTarget.project.kind === "list" ? "list" : "project"} “${deletingListTarget.project.name}”?`}
          onClose={() => setDeletingListTarget(null)}
          actions={
            <button
              type="button"
              onClick={() => confirmDeleteList(deletingListTarget)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete {deletingListTarget.project.kind === "list" ? "list" : "project"}
            </button>
          }
        >
          <p>
            Moves “<Bidi>{deletingListTarget.project.name}</Bidi>”
            {deletingListTarget.project.totalItems > 0
              ? ` and its ${countOf(deletingListTarget.project.totalItems, "item")}`
              : ""}{" "}
            to the trash. You can undo right away or restore{" "}
            {deletingListTarget.project.totalItems > 0 ? "them" : "it"} from Trash later.
          </p>
        </Dialog>
      )}
      <DragOverlay>
        {draggedEntry && (
          <div className="flex items-center justify-between rounded-lg border border-border-strong bg-surface-elevated px-2.5 py-1.5 text-compact font-medium text-ink-primary shadow-lg">
            <span className="flex min-w-0 items-center gap-2.5">
              <span className="shrink-0">
                <PlaceIcon color={draggedEntry.space.color} />
              </span>
              <span className="b4-bidi truncate">{draggedEntry.space.name}</span>
            </span>
            {draggedEntry.itemCount > 0 && (
              <span className="rounded-md bg-surface-card px-1.5 py-0.5 text-2xs tabular-nums text-ink-muted">
                {draggedEntry.itemCount}
              </span>
            )}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}

function SortableSpaceRow(props: {
  entry: SpaceWithMeta;
  index: number;
  count: number;
  pathname: string;
  active: boolean;
  projectsExpanded: boolean;
  onToggleProjects: () => void;
  onNavigate: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onNewList: () => void;
  onEditList: (project: BootstrapSpaceProject) => void;
  onToggleListKind: (project: BootstrapSpaceProject) => void;
  onToggleListArchive: (project: BootstrapSpaceProject) => void;
  onDeleteList: (project: BootstrapSpaceProject) => void;
  onOpenSettings: () => void;
  onArchive: () => void;
}) {
  const { entry, index, count, pathname, active, projectsExpanded } = props;
  const { space, itemCount } = entry;
  const allProjects = entry.projects ?? [];
  const activeListCount = allProjects.filter((project) => project.archivedAt === null).length;
  const visibleProjects = allProjects.filter(
    (project) =>
      (project.archivedAt === null &&
        (project.kind === "list" || isOpenProjectStatus(project.status))) ||
      pathname === `/s/${space.slug}/p/${project.slug}`,
  );
  const rowRef = useRef<HTMLDivElement | null>(null);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: space.id,
  });
  const { onKeyDown: _ignoredKeyDown, ...pointerListeners } = listeners ?? {};

  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
  };

  return (
    <div
      ref={(node) => {
        rowRef.current = node;
        setNodeRef(node);
      }}
      style={style}
      className={isDragging ? "opacity-40" : undefined}
    >
      <div
        className={`group relative flex items-center rounded-lg pr-1 text-compact transition-colors ${
          active
            ? "bg-surface-hover font-medium text-ink-primary forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
            : "text-ink-secondary hover:bg-surface-hover/60 hover:text-ink-primary"
        }`}
      >
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          aria-roledescription={undefined}
          aria-label={`Drag "${space.name}"`}
          title="Drag, or press Space and use the arrow keys"
          className={`absolute top-1 left-0 z-10 flex h-6 w-3 cursor-grab items-center justify-center rounded text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:hidden ${
            active ? "forced-colors:text-[HighlightText]" : ""
          }`}
        >
          <GripVertical className="h-3 w-3" />
        </button>
        <Link
          to="/s/$slug"
          params={{ slug: space.slug }}
          aria-current={active ? "page" : undefined}
          onClick={props.onNavigate}
          onContextMenu={(e) => {
            const trigger = rowRef.current?.querySelector<HTMLButtonElement>(
              'button[aria-haspopup="menu"]',
            );
            if (!trigger) return;
            e.preventDefault();
            trigger.click();
          }}
          {...pointerListeners}
          className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md py-1.5 pr-1.5 pl-2.5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
            active ? "forced-colors:text-[HighlightText]" : ""
          }`}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0">
              <PlaceIcon color={space.color} />
            </span>
            <span className="b4-bidi truncate">{space.name}</span>
          </span>
          {itemCount > 0 && (
            <span
              className={`rounded-md bg-surface-card px-1.5 py-0.5 text-2xs tabular-nums text-ink-muted ${
                active
                  ? "forced-colors:border forced-colors:border-[HighlightText] forced-colors:bg-transparent forced-colors:text-[HighlightText]"
                  : ""
              }`}
            >
              {itemCount}
            </span>
          )}
        </Link>
        {visibleProjects.length > 0 && (
          <button
            type="button"
            aria-label={
              projectsExpanded ? `Hide lists in ${space.name}` : `Show lists in ${space.name}`
            }
            aria-expanded={projectsExpanded}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={props.onToggleProjects}
            className="shrink-0 rounded p-0.5 text-ink-muted transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
          >
            {projectsExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        <button
          type="button"
          aria-label={`New list in ${space.name}`}
          title={`New list in ${space.name}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={props.onNewList}
          className="shrink-0 rounded p-0.5 text-ink-muted opacity-0 transition-opacity focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent max-md:opacity-100"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        <div
          className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Menu
            label={`Options for ${space.name}`}
            groups={[
              {
                entries: [{ label: "New list", icon: Plus, onSelect: props.onNewList }],
              },
              {
                entries: [
                  ...(index > 0
                    ? [{ label: "Move up", icon: ArrowUp, onSelect: props.onMoveUp }]
                    : []),
                  ...(index < count - 1
                    ? [{ label: "Move down", icon: ArrowDown, onSelect: props.onMoveDown }]
                    : []),
                ],
              },
              {
                entries: [
                  { label: "Settings", icon: Settings2, onSelect: props.onOpenSettings },
                  { label: "Archive Space", icon: Archive, onSelect: props.onArchive },
                ],
              },
            ]}
          />
        </div>
      </div>
      {visibleProjects.length > 0 && projectsExpanded && (
        <ul aria-label={`Lists in ${space.name}`} className="mt-0.5 space-y-0.5 pl-4">
          {visibleProjects.map((project) => {
            const projectPath = `/s/${space.slug}/p/${project.slug}`;
            const isProjectActive = pathname === projectPath;
            const isProject = project.kind === "project";
            const canArchiveOrDelete = project.archivedAt !== null || activeListCount > 1;
            const badge = isProject
              ? project.totalItems > 0
                ? `${project.doneItems}/${project.totalItems}`
                : project.openItems > 0
                  ? String(project.openItems)
                  : null
              : project.openItems > 0
                ? String(project.openItems)
                : null;
            return (
              <li
                key={project.id}
                className={`group/list flex items-center rounded-md pr-1 text-xs transition-colors ${
                  isProjectActive
                    ? "bg-surface-hover font-medium text-ink-primary forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
                    : "text-ink-secondary hover:bg-surface-hover/60 hover:text-ink-primary"
                }`}
              >
                <Link
                  to="/s/$slug/p/$projectSlug"
                  params={{ slug: space.slug, projectSlug: project.slug }}
                  aria-current={isProjectActive ? "page" : undefined}
                  onClick={props.onNavigate}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md py-1 pr-1.5 pl-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {isProject ? (
                      <FolderKanban
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: project.color }}
                      />
                    ) : (
                      <List
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: project.color }}
                      />
                    )}
                    <span className="b4-bidi truncate">{project.name}</span>
                  </span>
                  {badge && (
                    <span className="shrink-0 rounded bg-surface-card px-1.5 py-0.5 text-2xs tabular-nums text-ink-muted">
                      {badge}
                    </span>
                  )}
                </Link>
                <div
                  className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover/list:opacity-100 max-md:opacity-100"
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <Menu
                    label={`Options for ${isProject ? "project" : "list"} "${project.name}"`}
                    groups={[
                      {
                        entries: [
                          {
                            label: "Edit",
                            icon: Pencil,
                            onSelect: () => props.onEditList(project),
                          },
                          {
                            label: isProject ? "Convert back to list" : "Turn into a project",
                            icon: isProject ? List : FolderKanban,
                            onSelect: () => props.onToggleListKind(project),
                          },
                          ...(canArchiveOrDelete
                            ? [
                                {
                                  label: project.archivedAt ? "Unarchive" : "Archive",
                                  icon: project.archivedAt ? ArchiveRestore : Archive,
                                  onSelect: () => props.onToggleListArchive(project),
                                },
                              ]
                            : []),
                        ],
                      },
                      ...(canArchiveOrDelete
                        ? [
                            {
                              entries: [
                                {
                                  label: `Delete ${isProject ? "project" : "list"}`,
                                  icon: Trash2,
                                  danger: true,
                                  onSelect: () => props.onDeleteList(project),
                                },
                              ],
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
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
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-accent px-2 py-1 text-2xs font-medium text-white transition-colors focus-visible:outline-hidden hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
              >
                Retry
              </button>
            )}
            <Link
              to="/settings/$section"
              params={{ section: "about" }}
              onClick={props.onNavigate}
              className="inline-flex flex-1 items-center justify-center rounded-md border border-border-subtle bg-surface-base/70 px-2 py-1 text-2xs font-medium text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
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
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-accent px-2.5 py-1 text-2xs font-medium text-white transition-colors focus-visible:outline-hidden hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
            >
              Update now
            </button>
            <Link
              to="/settings/$section"
              params={{ section: "about" }}
              onClick={props.onNavigate}
              className="inline-flex items-center justify-center rounded-md px-2 py-1 text-2xs font-medium text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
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
      className={`group flex items-center rounded-lg pr-1 text-compact transition-colors ${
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

import type { BootstrapPayload, Item, ItemComment, ItemTimelineResponse } from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts/date";
import { findWebUrlsInText, readItemLinks, shortAddress } from "@b4work/contracts/itemLinks";
import { replaceWikiLinkWithItemMention } from "@b4work/contracts/itemMentions";
import { subtaskStatusName, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Bot,
  ChevronRight,
  Copy,
  CornerDownRight,
  CornerLeftUp,
  ExternalLink,
  Files,
  FileText,
  GitBranch,
  Hash,
  LayoutTemplate,
  Link2,
  Play,
  Timer,
  Trash2,
  Unlink,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { describeItem, useCopyItem } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { formatHumanDateKey } from "../lib/date.ts";
import { isItemInActiveList } from "../lib/itemPanel.ts";
import { isItemOpen } from "../lib/items.ts";
import { isModuleOn } from "../lib/modules.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  acquireShortcutFieldGuard,
  isChordEventConsumed,
  isFieldGoneSuppressed,
  isFindBarOpen,
  isGChordActive,
  isModalOrDialogOpen,
  isTextEditableElement,
} from "../lib/shortcutState.ts";
import { plainShortcutKey } from "../lib/shortcuts.ts";
import { useT3 } from "../lib/t3.ts";
import { startTimeOf, timeOfDay } from "../lib/timeOfDay.ts";
import { useCopyText } from "../lib/useCopyText.ts";
import { useIsWide } from "../lib/useIsWide.ts";
import { useItemActions } from "../lib/useItemActions.ts";
import { type ItemChange, UPDATE_ITEM, useUpdateItem } from "../lib/useItemMutations.ts";
import { PRIORITY_KEY_MAP } from "../lib/useListKeyboardNav.ts";
import { useOpenPage } from "../lib/useOpenPage.ts";
import { useTextDraft } from "../lib/useTextDraft.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { PendingProposalsNotice } from "../modules/agents/PendingProposalsNotice.tsx";
import { PageMentions } from "../modules/pages/PageMentions.tsx";
import { AutoGrowTextarea } from "../ui/AutoGrowTextarea.tsx";
import { Bidi } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { ChoosePageDialog } from "../ui/ChoosePageDialog.tsx";
import { CompleteButton } from "../ui/CompleteButton.tsx";
import { DraftProblem } from "../ui/DraftProblem.tsx";
import { LengthNotice } from "../ui/LengthNotice.tsx";
import { Menu } from "../ui/Menu.tsx";
import { PageOrItemDialog } from "../ui/PageOrItemDialog.tsx";
import { PickItemDialog } from "../ui/PickItemDialog.tsx";
import { PinButton } from "../ui/PinButton.tsx";
import { PlaceIcon } from "../ui/PlaceIcon.tsx";
import { Section } from "../ui/Section.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import { type Addition, AddParts } from "./AddParts.tsx";
import { AgentButton } from "./AgentButton.tsx";
import { HandOffDialog } from "./HandOffDialog.tsx";
import { ItemBlockers } from "./ItemBlockers.tsx";
import { ItemComments } from "./ItemComments.tsx";
import { ItemFields } from "./ItemFields.tsx";
import { ItemFocusTime } from "./ItemFocusTime.tsx";
import { ItemLinks } from "./ItemLinks.tsx";
import { ItemNotes } from "./ItemNotes.tsx";
import { ItemPages } from "./ItemPages.tsx";
import { itemStore, textOf } from "./itemStore.ts";
import { PanelHeader } from "./PanelHeader.tsx";
import type { PartProps } from "./partProps.ts";
import { SaveTemplateDialog } from "./SaveTemplateDialog.tsx";
import { useItemPlace } from "./useItemPlace.ts";
import { hasCustomFieldValue, type PartName, useOptionalKeys, useParts } from "./useParts.ts";

const MOST_LETTERS_IN_TITLE = 240;

/** Who has changed the notes last. */
const lastEditOf = ({ entries }: ItemTimelineResponse) =>
  entries.findLast(
    (entry) =>
      entry.entryType === "event" &&
      !entry.isUndone &&
      entry.changes.some(({ field }) => field === "description"),
  ) ?? null;

export function OpenItem(props: {
  detail: Awaited<ReturnType<typeof api.getItem>>;
  find?: string;
  onFindConsumed?: () => void;
  bootstrap: BootstrapPayload;
  overlay?: boolean;
  onOpenItem: (itemId: string, find?: string) => void;
  onClose: () => void;
}) {
  const { detail, bootstrap, onOpenItem, onClose } = props;
  const {
    item,
    parent,
    ancestors,
    subtasks,
    blockedBy = [],
    blocking = [],
    linkedPages = [],
  } = detail;
  const queryClient = useQueryClient();
  const isWide = useIsWide();
  const actions = useItemActions();
  const update = useUpdateItem();
  const change = useUndoableChange();
  const copyText = useCopyText();
  const copyItem = useCopyItem(bootstrap);
  const place = useItemPlace(item, bootstrap);
  const draftRef = useRef<ReturnType<typeof useTextDraft>["draft"] | null>(null);
  const {
    openPage,
    openPageByTitle,
    pageOrItem,
    isMakingPage,
    confirmMakePage,
    confirmLinkItem,
    closePageOrItem,
    ambiguousPages,
    chooseAmbiguousPage,
    closeAmbiguousPages,
  } = useOpenPage({
    bootstrap,
    spaceId: item.spaceId,
    onOpenItem,
    onReplaceWikiLink: (targetTitle, targetItem) => {
      const currentDraft = draftRef.current;
      if (!currentDraft) return;
      const { content, replacements } = replaceWikiLinkWithItemMention(
        currentDraft.getState().contentMd,
        targetTitle,
        targetItem,
      );
      if (replacements > 0) {
        currentDraft.writeText(content);
        void currentDraft.save().catch(() => {});
      }
    },
  });
  const { entry, branch, hasAgents, hasPages, hasToday } = place;
  const isOpen = isItemOpen(item, entry);
  const t3 = useT3();
  const hasChat = t3.isOn && Boolean(detail.hasT3Chat);

  const { draft, state } = useTextDraft(
    item.id,
    useMemo(() => textOf(item), [item]),
    {
      store: () => itemStore(item.id, queryClient),
      reopen: () => onOpenItem(item.id),
    },
  );
  draftRef.current = draft;
  const { data: itemBacklinks } = useQuery({
    queryKey: queryKeys.itemBacklinks(item.id),
    queryFn: () => api.getItemBacklinks(item.id),
  });
  const lastEdit = useQuery({
    queryKey: queryKeys.itemTimeline(item.id),
    queryFn: () => api.getItemTimeline(item.id),
    select: lastEditOf,
  });
  const globalAgentsOn = bootstrap.modules.some(
    (m) => m.manifest.id === "agents" && m.globalMode === "enabled",
  );
  const { data: pendingProposalsData } = useQuery({
    enabled: hasAgents,
    queryKey: queryKeys.proposalsForItem(item.id),
    queryFn: () => api.listProposals({ status: "pending", itemId: item.id, limit: 20 }),
  });
  const pendingProposals = pendingProposalsData?.proposals ?? [];
  const saveText = () => draft.save().catch(() => {}); // The panel says when that didn't work
  /** As the screen shows it, saved or not. */
  const shown: Item = {
    ...item,
    title: state.title.trim() || item.title,
    description: state.contentMd,
  };
  const isSaving = useIsMutating({ mutationKey: UPDATE_ITEM }) > 0 || state.status === "saving";

  const shortcutContextRef = useRef({
    shown,
    actions,
    hasToday,
    hasActiveFocus: Boolean(bootstrap.activeFocusSession),
    isOpen,
  });
  shortcutContextRef.current = {
    shown,
    actions,
    hasToday,
    hasActiveFocus: Boolean(bootstrap.activeFocusSession),
    isOpen,
  };

  // Fallback shortcuts when an item is open without an active list owning it (e.g. from search,
  // Kanban, Space overview, Today's Due soon / Needs me, or a subtask).
  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing) return;
      const key = plainShortcutKey(e);
      if (!key) return;
      if (isChordEventConsumed(e) || isGChordActive() || isFieldGoneSuppressed(e)) return;
      if (isTextEditableElement(e.target) || isModalOrDialogOpen() || isFindBarOpen()) return;

      const {
        shown: current,
        actions: currentActions,
        hasToday: canSchedule,
        hasActiveFocus,
        isOpen: isCurrentOpen,
      } = shortcutContextRef.current;
      if (isItemInActiveList(current.id)) return;

      if (key === "x") {
        e.preventDefault();
        currentActions.toggleDone(current);
        return;
      }

      const prio = PRIORITY_KEY_MAP[key];
      if (prio) {
        e.preventDefault();
        currentActions.setPriority(current, prio);
        return;
      }

      if (current.archivedAt) return;

      if (key === "e") {
        e.preventDefault();
        currentActions.archive(current);
        return;
      }

      if (key === "t" && canSchedule) {
        e.preventDefault();
        currentActions.scheduleToday(current);
        return;
      }

      if (key === "m" && canSchedule) {
        e.preventDefault();
        currentActions.scheduleTomorrow(current);
        return;
      }

      if (key === "l") {
        e.preventDefault();
        currentActions.moveToLater(current);
        return;
      }

      if (key === "f" && canSchedule && !hasActiveFocus && isCurrentOpen) {
        e.preventDefault();
        currentActions.startFocus(current);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, []);

  const replyRef = useRef<HTMLTextAreaElement | null>(null);
  const isShownRef = useRef(false);
  useEffect(() => {
    isShownRef.current = true;
    return () => {
      isShownRef.current = false;
    };
  }, []);

  const [dialog, setDialog] = useState<"handOff" | "template" | "blocker" | "parent" | null>(null);
  const closeDialog = () => setDialog(null);
  const parts = useParts({
    subtasks: subtasks.length > 0,
    links: readItemLinks(item.meta).length > 0,
    labels: item.labelIds.length > 0,
    estimate: item.estimatedMinutes !== null,
    time: timeOfDay(item) !== "any" || startTimeOf(item) !== null,
    repeat: item.repeatRule !== null,
    cycle: item.cycleId !== null,
    note: (item.waitingOn !== null && item.waitingOn !== "date") || item.waitingNote !== null,
    agent: item.waitingOn === "agent" || item.agentRef !== null,
  });

  const ownFields = entry && isModuleOn(entry, "custom_fields") ? entry.fieldDefinitions : [];
  const customFields = useOptionalKeys(
    ownFields.filter((def) => hasCustomFieldValue(def, item.fields[def.key])).map((def) => def.key),
  );

  const part: PartProps = {
    item,
    place,
    bootstrap,
    actions,
    save: (change: ItemChange) =>
      update.mutateAsync({ id: item.id, patch: change }).then(
        () => {},
        () => {}, // Every failed change already shows a message
      ),
  };

  /** What the panel knows besides the item itself, for an agent. */
  const describeMore = (comments: readonly ItemComment[] = detail.comments ?? []) => ({
    parent,
    cycle: place.cycles.find(({ id }) => id === item.cycleId),
    subtasks,
    blockedBy,
    blocking,
    linkedPages,
    comments,
  });

  const addPage = () =>
    change.mutate({
      run: async (options) => {
        const { page } = await api.createPage(
          {
            title: `${shown.title.slice(0, 190)} · Notes`,
            contentMd: "",
            spaceId: item.spaceId,
            linkedItemId: item.id,
          },
          options,
        );
        openPage(page);
        return `Added the page "${page.title}"`;
      },
    });

  const duplicate = () =>
    change.mutate({
      run: async (options) => {
        await saveText();
        const input = { includeSubtasks: true };
        const copy = await api.duplicateItem(item.id, input, options);
        const { subtasks, truncatedSubtaskCount } = copy;
        const without = truncatedSubtaskCount > 0 && ` with its first ${subtasks.length} subtasks`;
        return {
          message: `Duplicated "${shown.title}"${without || ""}`,
          next: { label: "Open", run: () => onOpenItem(copy.item.id) },
        };
      },
    });

  const remove = () =>
    actions.remove(shown, {
      before: saveText, // So that all of it is there again after "Undo"
      after: () => {
        draft.discard();
        if (isShownRef.current) onClose();
      },
    });

  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(entry?.space);
  const breadcrumb = useMemo(() => {
    if (ancestors && ancestors.length > 0) return ancestors;
    if (parent && item.parentId) return [{ id: parent.id, title: parent.title }];
    return [];
  }, [ancestors, parent, item.parentId]);

  const optional = (label: string, name: PartName, isPossible = true): Addition[] =>
    isPossible && !parts.has(name) ? [{ label, add: () => parts.add(name) }] : [];
  const additions: Addition[] = [
    ...optional("Subtask", "subtasks"),
    ...optional("Link", "links"),
    ...(blockedBy.length === 0 ? [{ label: "Blocker", add: () => setDialog("blocker") }] : []),
    ...(hasPages && linkedPages.length === 0
      ? [{ label: "Page", disabled: change.isPending, add: addPage }]
      : []),
    ...optional("Labels", "labels"),
    ...optional("Estimate", "estimate"),
    ...optional("Time of day", "time"),
    ...optional("Repeat", "repeat"),
    ...optional("Cycle", "cycle", place.cycles.length > 0),
    ...(item.parentId !== null && !fullSubtaskStatuses
      ? ownFields
          .filter((def) => !customFields.has(def.key))
          .map((def) => ({
            key: `field:${def.id}`,
            label: def.label,
            add: () => customFields.add(def.key),
          }))
      : []),
    ...(isOpen && branch && !parts.has("agent")
      ? [
          {
            key: "branch",
            label: `Link to ${branch}`,
            ariaLabel: `Link to ${branch}`,
            title: `Save branch “${branch}” in this item's Agent field`,
            icon: GitBranch,
            add: () => void part.save({ agentRef: branch }),
          },
        ]
      : []),
  ];

  const titleLength = state.title.trim().length;
  const isTitleTooLong = titleLength > MOST_LETTERS_IN_TITLE;
  const titleUrls = useMemo(() => findWebUrlsInText(state.title), [state.title]);

  function onTitleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") draft.writeTitle(item.title);
    if (event.key !== "Escape" && event.key !== "Enter") return;
    event.preventDefault();
    if (event.key === "Enter" && isTitleTooLong) return;
    const panel = event.currentTarget.closest<HTMLElement>("[data-item-panel]");
    if (panel) panel.focus({ preventScroll: true });
    else event.currentTarget.blur();
  }

  const group = entry?.statuses.find(({ id }) => id === item.statusId)?.group;
  const rawStartedStatus =
    group === "backlog" || group === "todo"
      ? entry?.statuses.find((status) => status.group === "in_progress")
      : null;
  const startedStatus =
    rawStartedStatus && item.parentId !== null && !fullSubtaskStatuses
      ? { ...rawStartedStatus, name: subtaskStatusName("in_progress") }
      : rawStartedStatus;
  const canceledStatusIds = new Set(
    entry?.statuses.filter((status) => status.group === "canceled").map((status) => status.id) ??
      [],
  );
  const countedSubtasks = subtasks.filter((sub) => !canceledStatusIds.has(sub.statusId ?? ""));
  const doneCount = countedSubtasks.filter(({ completedAt }) => completedAt).length;
  const canceledCount = subtasks.length - countedSubtasks.length;
  const subtaskSectionCount =
    countedSubtasks.length > 0
      ? `${doneCount} of ${countedSubtasks.length} done`
      : canceledCount > 0
        ? `${canceledCount} canceled`
        : undefined;

  return (
    <>
      <PanelHeader
        onClose={onClose}
        place={
          <>
            {entry && (
              <Link
                to="/s/$slug"
                params={{ slug: entry.space.slug }}
                // When the item overlays the page, close it so it doesn't cover the Space
                search={(props.overlay ?? !isWide) ? {} : { item: item.id }}
                title={`Go to ${entry.space.name}`}
                className="-ml-1 inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 focus-visible:outline-hidden hover:text-ink-primary hover:underline focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PlaceIcon color={entry.space.color} />
                <span className="b4-bidi truncate">{entry.space.name}</span>
              </Link>
            )}
            {isSaving && <span className="b4-appear-late shrink-0 text-ink-muted">Saving…</span>}
          </>
        }
      >
        {isOpen && hasToday && (
          <button
            type="button"
            aria-label="Focus for 25 minutes"
            title={
              bootstrap.activeFocusSession
                ? bootstrap.activeFocusSession.status === "paused"
                  ? "The focus timer is paused"
                  : "The focus timer is already running"
                : "Focus for 25 minutes"
            }
            disabled={Boolean(bootstrap.activeFocusSession)}
            onClick={() => actions.startFocus(item)}
            className={TOOL_BUTTON}
          >
            <Timer className="h-4 w-4" />
          </button>
        )}
        {!item.archivedAt && <PinButton entityType="item" id={item.id} pins={bootstrap.pins} />}
        <AgentButton
          item={shown}
          hasChat={hasChat}
          saveText={saveText}
          onHandOff={isOpen && hasAgents ? () => setDialog("handOff") : undefined}
        />
        <Menu
          label="More actions"
          groups={[
            {
              entries: t3.canStart(item)
                ? [
                    {
                      label: hasChat ? "Start a new chat..." : "Work on it in another project...",
                      icon: Play,
                      disabled: t3.isStarting(item),
                      onSelect: () => t3.start(shown, { saveText, asksWhere: true }),
                    },
                    {
                      label: "Hand off to an agent...",
                      icon: Bot,
                      onSelect: () => setDialog("handOff"),
                    },
                  ]
                : [],
            },
            {
              entries: [
                {
                  label: "Duplicate",
                  icon: Files,
                  disabled: change.isPending,
                  onSelect: duplicate,
                },
                {
                  label: item.parentId !== null ? "Move under another item…" : "Move under…",
                  icon: CornerDownRight,
                  onSelect: () => setDialog("parent"),
                },
                ...(item.parentId !== null
                  ? [
                      {
                        label: "Make an item of its own",
                        icon: Unlink,
                        onSelect: () => actions.makeStandalone(shown),
                      },
                    ]
                  : []),
                ...(entry
                  ? [
                      {
                        label: "Save as a template...",
                        icon: LayoutTemplate,
                        onSelect: () => setDialog("template"),
                      },
                    ]
                  : []),
              ],
            },
            {
              entries: [
                {
                  label: hasAgents ? "Copy as agent prompt" : "Copy as Markdown",
                  icon: hasAgents ? Copy : FileText,
                  onSelect: () => void copyItem(shown, describeMore()),
                },
                {
                  label: "Copy link",
                  icon: Link2,
                  onSelect: () => {
                    const address = window.b4workDesktop
                      ? `b4work://item/${item.id}`
                      : `${window.location.origin}/?item=${encodeURIComponent(item.id)}`;
                    void copyText(address, "the link", `It is ${address}.`);
                  },
                },
                {
                  label: "Copy the ID",
                  icon: Hash,
                  onSelect: () => void copyText(item.id, "the ID", `It is ${item.id}.`),
                },
              ],
            },
            {
              entries: [
                item.archivedAt
                  ? {
                      label: "Restore",
                      icon: ArchiveRestore,
                      onSelect: () => actions.restore(shown),
                    }
                  : { label: "Archive", icon: Archive, onSelect: () => actions.archive(shown) },
                { label: "Delete", icon: Trash2, danger: true, onSelect: remove },
              ],
            },
          ]}
        />
      </PanelHeader>

      <div className="flex-1 space-y-5 overflow-y-auto p-(--page-space) [--page-space:--spacing(5)]">
        <PendingProposalsNotice
          proposals={pendingProposals}
          spaceSlug={entry?.space.slug}
          globalAgentsOn={globalAgentsOn}
        />
        {item.archivedAt && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface-card px-3 py-2 text-xs text-ink-secondary">
            <p className="min-w-0 flex-1">
              Archived on {formatHumanDateKey(getLocalDateKey(new Date(item.archivedAt)))}. It
              doesn't show in lists until you restore it.
            </p>
            <button
              type="button"
              onClick={() => actions.restore(shown)}
              className={SECONDARY_BUTTON}
            >
              Restore
            </button>
          </div>
        )}
        <div>
          {breadcrumb.length > 0 && (
            <nav
              aria-label="Parent items"
              className="mb-1 flex flex-wrap items-center gap-1 text-xs text-ink-secondary"
            >
              <CornerLeftUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {breadcrumb.map((anc, idx) => (
                <span key={anc.id} className="inline-flex min-w-0 max-w-full items-center gap-1">
                  {idx > 0 && (
                    <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenItem(anc.id)}
                    className="inline-flex max-w-full items-center rounded text-left focus-visible:outline-hidden hover:text-ink-primary hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span className="truncate">
                      {idx === 0 && breadcrumb.length === 1 ? (
                        <>
                          Part of <Bidi className="b4-bidi">{anc.title}</Bidi>
                        </>
                      ) : (
                        <Bidi className="b4-bidi">{anc.title}</Bidi>
                      )}
                    </span>
                  </button>
                </span>
              ))}
            </nav>
          )}
          <div className="flex items-start gap-2.5">
            <span className="flex h-7 items-center">
              <CompleteButton
                title={shown.title}
                done={Boolean(item.completedAt)}
                canceled={group === "canceled"}
                onToggle={() => actions.toggleDone(shown)}
              />
            </span>
            <AutoGrowTextarea
              aria-label="Item title"
              aria-invalid={isTitleTooLong || undefined}
              value={state.title}
              onChange={(event) =>
                draft.writeTitle(event.target.value.replaceAll(/\s*\n\s*/g, " "))
              }
              onKeyDown={onTitleKey}
              onBlur={(event) => {
                // Not when someone only goes to another window, and comes back to the title
                if (document.activeElement === event.currentTarget) return;
                if (isTitleTooLong) return;
                void draft.finishTitle().catch(() => {});
              }}
              className="-ml-1 min-w-0 flex-1 rounded text-base font-semibold leading-snug text-ink-primary focus-within:bg-surface-card *:px-1 *:py-0.5 after:px-1 after:py-0.5"
            />
          </div>
          <LengthNotice
            length={titleLength}
            max={MOST_LETTERS_IN_TITLE}
            label="A title"
            className="mt-1 pl-7"
          />
          {titleUrls.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 pl-7">
              {titleUrls.map((found) => (
                <a
                  key={found.url}
                  href={found.url}
                  target="_blank"
                  rel="noreferrer"
                  title={found.url}
                  className="inline-flex max-w-full items-center gap-1 rounded text-xs text-link focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="b4-bidi truncate">{found.label ?? shortAddress(found.url)}</span>
                </a>
              ))}
            </div>
          )}
        </div>
        <div>
          <ItemFields
            {...part}
            parts={parts}
            customFields={customFields}
            parentTitle={parent?.title ?? item.parentTitle}
            onPickParent={() => setDialog("parent")}
            onReply={() => replyRef.current?.focus()}
          />
          <AddParts additions={additions} />
        </div>
        <ItemNotes
          value={state.contentMd}
          onChange={draft.writeText}
          onSave={() => draft.save()}
          todayKey={actions.todayKey}
          itemId={item.id}
          spaceId={item.spaceId}
          spaces={bootstrap.spaces}
          onOpenPage={hasPages ? openPageByTitle.mutate : undefined}
          onOpenItem={onOpenItem}
          onToggleItem={actions.toggleDone}
        />
        {parts.has("subtasks") && (
          <Section title="Subtasks" count={subtaskSectionCount}>
            <SubtaskChecklist
              parentItem={item}
              statuses={entry?.statuses}
              autoFocus={parts.isNew("subtasks")}
              onOpenItem={onOpenItem}
            />
          </Section>
        )}
        {parts.has("links") && <ItemLinks {...part} startsAdding={parts.isNew("links")} />}
        <ItemBlockers
          {...part}
          blockedBy={blockedBy}
          blocking={blocking}
          onAdd={() => setDialog("blocker")}
          onOpenItem={onOpenItem}
        />
        {(hasPages || linkedPages.length > 0) && (
          <ItemPages
            pages={linkedPages}
            itemSpaceId={item.spaceId}
            spaces={bootstrap.spaces}
            canAdd={hasPages}
            isBusy={change.isPending}
            onAdd={addPage}
            onOpenPage={openPage}
          />
        )}
        {itemBacklinks && itemBacklinks.backlinks.length > 0 && (
          <PageMentions
            mentions={itemBacklinks.backlinks}
            onOpenPage={openPage}
            onOpenItem={onOpenItem}
          />
        )}
        {hasToday && (
          <ItemFocusTime
            itemId={item.id}
            isRunning={bootstrap.activeFocusSession?.itemId === item.id}
            isPaused={
              bootstrap.activeFocusSession?.itemId === item.id &&
              bootstrap.activeFocusSession?.status === "paused"
            }
          />
        )}
        <ItemComments
          item={item}
          spaces={bootstrap.spaces}
          find={props.find}
          onFindConsumed={props.onFindConsumed}
          agentsOn={hasAgents}
          hasChat={hasChat}
          boxRef={replyRef}
          onAccept={() => actions.acceptWork(shown)}
          onOpenItem={onOpenItem}
          onOpenPage={hasPages ? openPageByTitle.mutate : undefined}
        />
        <DraftProblem
          draft={draft}
          state={state}
          lastEdit={lastEdit}
          history="the history of this item"
        />
      </div>

      {dialog === "handOff" && (
        <HandOffDialog
          item={item}
          startedStatus={startedStatus ?? null}
          saveText={saveText}
          describe={(handedOff, comment) =>
            describeItem(bootstrap, handedOff, describeMore([...(detail.comments ?? []), comment]))
          }
          onClose={closeDialog}
        />
      )}
      {dialog === "template" && entry && (
        <SaveTemplateDialog
          item={shown}
          subtasks={subtasks}
          space={entry.space}
          labels={bootstrap.labels}
          onClose={closeDialog}
        />
      )}
      {dialog === "parent" && (
        <PickItemDialog
          title={item.parentId !== null ? "Move under another item" : "Move under an item"}
          spaces={bootstrap.spaces}
          spaceId={item.spaceId}
          pickedId={item.parentId}
          sameSpaceOnly
          without={[item.id, ...subtasks.map(({ id }) => id)]}
          actions={
            item.parentId !== null ? (
              <button
                type="button"
                onClick={() => {
                  actions.makeStandalone(shown);
                  closeDialog();
                }}
                className={SECONDARY_BUTTON}
              >
                Make top-level
              </button>
            ) : undefined
          }
          onPick={(nextParent) => actions.setParent(shown, nextParent)}
          onClose={closeDialog}
        >
          <p>
            Pick an item in {entry ? entry.space.name : "No Space"} to nest “{shown.title}” under.
          </p>
        </PickItemDialog>
      )}
      {dialog === "blocker" && (
        <PickItemDialog
          title="What blocks this?"
          spaces={bootstrap.spaces}
          spaceId={item.spaceId}
          onlyOpen
          without={[item.id, ...item.blockedByIds, ...blocking.map(({ id }) => id)]}
          onPick={(other) =>
            void part.save(({ blockedByIds }) => ({
              blockedByIds: [...new Set([...blockedByIds, other.id])],
            }))
          }
          onClose={closeDialog}
        >
          <p>This item shows as blocked until the one that you pick is done.</p>
        </PickItemDialog>
      )}
      <PageOrItemDialog
        choice={pageOrItem}
        spaces={bootstrap.spaces}
        isCreatingPage={isMakingPage}
        onMakePage={confirmMakePage}
        onLinkItem={confirmLinkItem}
        onClose={closePageOrItem}
      />
      <ChoosePageDialog
        choice={ambiguousPages}
        spaces={bootstrap.spaces}
        onPick={chooseAmbiguousPage}
        onClose={closeAmbiguousPages}
      />
    </>
  );
}

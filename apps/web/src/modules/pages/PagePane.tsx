import type {
  EffectiveModuleState,
  Page,
  PageRevision,
  PinnedEntry,
  SpaceWithMeta,
  UpdatePageInput,
} from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import { replaceWikiLinkWithItemMention } from "@b4work/contracts/itemMentions";
import { applyDiffHunk, type DiffHunk } from "@b4work/contracts/textDiff";
import { extractMarkdownHeadings } from "@b4work/contracts/wikiLinks";
import {
  countMarkdownWords,
  formatCount,
  formatSelectedWordCount,
  formatWordCount,
  type TextLengthCount,
} from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Copy,
  Download,
  Files,
  History,
  LayoutTemplate,
  Link2,
  ListTree,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { LazyPageEditor } from "../../editor/lazyPageEditor.ts";
import type { PageEditorHandle } from "../../editor/PageEditor.tsx";
import { RawMarkdownRecovery } from "../../editor/RawMarkdownRecovery.tsx";
import { areAgentsOn } from "../../lib/agents.ts";
import { ApiError, api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { momentInWords, useTodayDateKey } from "../../lib/date.ts";
import { keepPage, lastEditQuery, UNTITLED } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { isFindBarOpen, isModalOrDialogOpen } from "../../lib/shortcutState.ts";
import { resolveShortcutKey } from "../../lib/shortcuts.ts";
import { pickableSpaces } from "../../lib/spaces.ts";
import type { DraftState } from "../../lib/textDraft.ts";
import { useCopyText } from "../../lib/useCopyText.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { useRestore } from "../../lib/useRestore.ts";
import { useDeletedDraftView, useTextDraft } from "../../lib/useTextDraft.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { AutoGrowTextarea } from "../../ui/AutoGrowTextarea.tsx";
import { Bidi } from "../../ui/BidiText.tsx";
import { SECONDARY_BUTTON, TOOL_BUTTON } from "../../ui/buttonStyles.ts";
import { ChoosePageDialog } from "../../ui/ChoosePageDialog.tsx";
import { DraftProblem } from "../../ui/DraftProblem.tsx";
import { ErrorBoundary } from "../../ui/ErrorBoundary.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { MarkdownPreview } from "../../ui/MarkdownPreview.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { PageOrItemDialog } from "../../ui/PageOrItemDialog.tsx";
import { PickItemDialog } from "../../ui/PickItemDialog.tsx";
import { PinButton } from "../../ui/PinButton.tsx";
import { PendingProposalsNotice } from "../agents/PendingProposalsNotice.tsx";
import { PageMentions } from "./PageMentions.tsx";
import { SaveTemplateDialog, StartWithTemplate, usePageTemplates } from "./PageTemplates.tsx";
import { PageVersions, type TakeBackPartInput } from "./PageVersions.tsx";
import { pageStore } from "./pageStore.ts";

const MOST_LETTERS_IN_TITLE = 200;
const JUST_MADE_MS = 10_000;
const NOT_IN_LINKS = /[[\]|#]/;

function splitContentLines(text: string): string[] {
  return text ? text.replaceAll("\r\n", "\n").split("\n") : [];
}

/**
 * Verifies that the lines a `DiffHunk` expects to replace (and immediate anchors for pure
 * insertions or blank-line hunks) still match `currentText` before applying it.
 */
function hunkMatchesText(currentText: string, hunk: DiffHunk, baseText?: string): boolean {
  const currentLines = splitContentLines(currentText);
  if (hunk.oldStart < 0 || hunk.oldEnd < hunk.oldStart || hunk.oldEnd > currentLines.length) {
    return false;
  }
  const expectedRemoved = hunk.lines
    .filter((line) => line.kind === "remove")
    .map((line) => line.text);
  const actualRemoved = currentLines.slice(hunk.oldStart, hunk.oldEnd);
  if (actualRemoved.length !== expectedRemoved.length) return false;
  for (let i = 0; i < expectedRemoved.length; i += 1) {
    if (actualRemoved[i] !== expectedRemoved[i]) return false;
  }
  if (
    baseText !== undefined &&
    currentText.replaceAll("\r\n", "\n") !== baseText.replaceAll("\r\n", "\n") &&
    (expectedRemoved.length === 0 || expectedRemoved.every((line) => line.trim() === ""))
  ) {
    const baseLines = splitContentLines(baseText);
    const beforeMatches =
      hunk.oldStart === 0 || currentLines[hunk.oldStart - 1] === baseLines[hunk.oldStart - 1];
    const afterMatches =
      hunk.oldEnd >= baseLines.length
        ? hunk.oldEnd === currentLines.length
        : currentLines[hunk.oldEnd] === baseLines[hunk.oldEnd];
    if (!beforeMatches || !afterMatches) return false;
  }
  return true;
}

interface PagePaneProps {
  id: string;
  /** Search words to scroll to and highlight when opened from ⌘K */
  find?: string;
  /** Called once `find` has been applied so the URL can drop the one-shot query param */
  onFindConsumed?: () => void;
  /** Heading text or slug to scroll to when opened via `[[Page#Heading]]` */
  heading?: string;
  /** Called once `heading` has been applied so the URL can drop the one-shot query param */
  onHeadingConsumed?: () => void;
  modules: readonly EffectiveModuleState[];
  spaces: readonly SpaceWithMeta[];
  pins: readonly PinnedEntry[];
  /** The Space whose tab this is in */
  tabSpaceId: string | undefined;
  onOpenItem: (itemId: string) => void;
  /** Shows something else, after the user has deleted the page */
  onDeleted: (pageId: string) => Promise<void>;
}

const isGone = (error: Error | null) => error instanceof ApiError && error.status === 404;

/** One page, to read and to write. */
export function PagePane(props: PagePaneProps) {
  const { id } = props;
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.page(id),
    queryFn: () => api.getPage(id),
  });
  if (isGone(error)) {
    return <DeletedPage key={id} id={id} />;
  }
  if (data) return <OpenPage key={id} {...props} page={data.page} />;
  if (!error) return <p className="text-sm text-ink-secondary">Loading...</p>;
  return (
    <LoadError
      message={error instanceof ApiError ? error.message : "Could not load this page."}
      onRetry={() => void refetch()}
    />
  );
}

/** When a page was deleted elsewhere (including while someone was writing in it). */
function DeletedPage({ id }: { id: string }) {
  const { restore, isBusy } = useRestore();
  const { hasUnsaved, title: draftTitle } = useDeletedDraftView(id);
  const messageRef = useRef<HTMLDivElement | null>(null);
  const { data, isPending } = useQuery({
    queryKey: queryKeys.trash("page", id),
    queryFn: () => api.listTrash({ entityType: "page", idPrefix: id }),
  });
  const entry = data?.entries[0];

  useEffect(() => {
    if (isPending || isModalOrDialogOpen() || isFindBarOpen()) return;
    messageRef.current?.focus({ preventScroll: true });
  }, [isPending]);

  const title = entry?.title ?? draftTitle;
  return (
    <div
      ref={messageRef}
      tabIndex={-1}
      role="status"
      className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
    >
      {hasUnsaved && title ? (
        <>
          <p>
            {entry?.parentSpaceDeleted ? (
              <>
                “<Bidi>{title}</Bidi>” was deleted while you were writing.
              </>
            ) : (
              <>
                “<Bidi>{title}</Bidi>” was deleted while you were writing. Restore it, and your text
                is saved.
              </>
            )}
          </p>
          {entry && !entry.parentSpaceDeleted ? (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => restore(entry)}
              className={SECONDARY_BUTTON}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Restore
            </button>
          ) : (
            <p>
              {entry?.parentSpaceDeleted
                ? "To get it back and save your text, restore its Space first in the "
                : "As long as it is in the "}
              <Link to="/activity" search={{ section: "trash" }} className="text-link underline">
                trash
              </Link>
              {entry?.parentSpaceDeleted ? "." : ", you can put it back."}
            </p>
          )}
        </>
      ) : (
        <>
          <p>
            This page was deleted. As long as it is in the{" "}
            <Link to="/activity" search={{ section: "trash" }} className="text-link underline">
              trash
            </Link>
            , you can put it back.
          </p>
          {entry && !entry.parentSpaceDeleted && (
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
        </>
      )}
    </div>
  );
}

function OpenPage(props: PagePaneProps & { page: Page }) {
  const { page, modules, spaces, tabSpaceId, onOpenItem } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const offerUndo = useOfferUndo();
  const copyText = useCopyText();
  const todayKey = useTodayDateKey();
  const actions = useItemActions();
  const templates = usePageTemplates();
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
    bootstrap: { modules, spaces },
    spaceId: page.spaceId,
    tabSpaceId,
    onOpenItem,
    onReplaceWikiLink: (targetTitle, item) => {
      const currentDraft = draftRef.current;
      if (!currentDraft) return;
      const { content, replacements } = replaceWikiLinkWithItemMention(
        currentDraft.getState().contentMd,
        targetTitle,
        item,
      );
      if (replacements > 0) {
        currentDraft.writeText(content);
        void currentDraft.save().catch(() => {});
      }
    },
  });
  const { draft, state } = useTextDraft(page.id, page, {
    store: () => pageStore(page.id, queryClient, offerUndo),
    reopen: () => openPage(page),
  });
  draftRef.current = draft;
  const { title, contentMd } = state;
  const lastEdit = useQuery(lastEditQuery(page.id));
  const isEmpty = contentMd.trim() === "";
  const save = () => void draft.save().catch(() => {}); // The page says when that didn't work

  const rootRef = useRef<HTMLElement | null>(null);
  const headerActionsRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const editorRef = useRef<PageEditorHandle | null>(null);
  const [dialog, setDialog] = useState<"versions" | "template" | "item" | null>(null);
  const [editorResetCount, setEditorResetCount] = useState(0);
  const [selectionCount, setSelectionCount] = useState<TextLengthCount | null>(null);
  const wordCounts = useMemo(() => countMarkdownWords(contentMd), [contentMd]);

  // What someone types next is the title of a new page, or its text if it has a title already
  const [start] = useState(() => {
    if (!isEmpty) return "top";
    if (title === UNTITLED) return "title";
    return Date.now() - Date.parse(page.createdAt) < JUST_MADE_MS ? "text" : "top";
  });
  const initialFindRef = useRef(props.find);
  const initialHeadingRef = useRef(props.heading);
  useEffect(() => {
    if (initialFindRef.current || initialHeadingRef.current) return;
    rootRef.current?.closest("main")?.scrollTo({ top: 0 });
    if (start !== "title") return;
    titleRef.current?.focus();
    titleRef.current?.select();
  }, [start]);

  const { data: links } = useQuery({
    queryKey: queryKeys.pageBacklinks(page.id),
    queryFn: () => api.getPageBacklinks(page.id),
  });
  const agentsAvailable = areAgentsOn({ modules, spaces }, page.spaceId);
  const canHaveNoSpace = modules.some(
    (m) => m.manifest.id === "pages" && m.globalMode === "enabled",
  );
  const globalAgentsOn = modules.some(
    (m) => m.manifest.id === "agents" && m.globalMode === "enabled",
  );
  const pageSpaceSlug = page.spaceId
    ? spaces.find(({ space }) => space.id === page.spaceId)?.space.slug
    : undefined;
  const { data: pendingProposalsData } = useQuery({
    enabled: agentsAvailable,
    queryKey: queryKeys.proposalsForPage(page.id),
    queryFn: () => api.listProposals({ status: "pending", pageId: page.id, limit: 20 }),
  });
  const pendingProposals = pendingProposalsData?.proposals ?? [];
  const missingPages = useMemo(
    () => links?.outgoing.filter(({ pageId }) => !pageId).map(({ target }) => target),
    [links],
  );

  const change = useMutation({
    mutationFn: (patch: Pick<UpdatePageInput, "spaceId" | "listId" | "linkedItemId">) =>
      api.updatePage(page.id, patch),
    onSuccess: ({ page: updated }, patch) => {
      keepPage(queryClient, updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesListPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.pageBacklinksPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesGraphPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      if (patch.linkedItemId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.itemBacklinksPrefix });
      }
      if (patch.spaceId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
        if (tabSpaceId !== undefined && updated.spaceId !== tabSpaceId) {
          const destSpace = updated.spaceId
            ? spaces.find((s) => s.space.id === updated.spaceId)
            : undefined;
          if (destSpace?.modules.some((m) => m.manifest.id === "pages" && m.effectiveEnabled)) {
            void navigate({
              to: "/s/$slug",
              params: { slug: destSpace.space.slug },
              search: { view: "pages", page: updated.id },
            });
          } else {
            openPage(updated);
          }
        } else if (
          tabSpaceId === undefined &&
          updated.spaceId !== page.spaceId &&
          !canHaveNoSpace
        ) {
          openPage(updated);
        }
      }
    },
  });

  const duplicate = useMutation({
    mutationFn: async () => {
      const batchId = createClientBatchId();
      const copy = await api.createPage(
        {
          title: `${title.trim().slice(0, MOST_LETTERS_IN_TITLE - 7)} (copy)`,
          contentMd,
          spaceId: page.spaceId,
          linkedItemId: page.linkedItemId,
        },
        { batchId },
      );
      openPage(keepPage(queryClient, copy.page));
      offerUndo("Made a copy, and opened it", batchId);
    },
  });

  const remove = useMutation({
    mutationFn: async () => {
      // First, so that all of it is there again after "Undo"
      await draft.save().catch(() => {});
      const batchId = createClientBatchId();
      await api.deletePage(page.id, { batchId });
      draft.discard();
      offerUndo(`Deleted “${title}”`, batchId);
      await props.onDeleted(page.id);
    },
  });

  const makeItem = useMutation({
    mutationFn: async (line: {
      text: string;
      addMention: (id: string, title?: string) => string;
    }) => {
      await draft.save(); // First, so that "Undo" leaves alone what someone wrote before
      const batchId = createClientBatchId();
      const { item } = await api.createItem(
        {
          title: line.text.slice(0, 240),
          spaceId: page.spaceId,
          type: "task",
          description: `From [[${title.trim()}]]`,
        },
        { batchId },
      );
      draft.writeText(line.addMention(item.id, item.title));
      await draft.save({ batchId });
      offerUndo(`Made “${item.title}” an item`, batchId);
    },
  });

  async function applyServerRestore(
    patch: UpdatePageInput,
    batchId: string,
    titleChanged: boolean,
  ): Promise<Page> {
    let savedPage: Page;
    try {
      const res = await api.updatePage(page.id, patch, { batchId });
      savedPage = res.page;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.page(page.id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.pageRevisions(page.id) });
      }
      throw error;
    }
    keepPage(queryClient, savedPage);
    draft.receive(savedPage);
    // Let draft.receive's microtask update live draft state before callers close or inspect it
    await Promise.resolve();
    if (titleChanged) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemBacklinksPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.pageRevisions(page.id) });
    setEditorResetCount((count) => count + 1);
    return savedPage;
  }

  async function goBackTo(version: PageRevision) {
    await draft.save(); // What is there now stays a version too
    const latestPage =
      queryClient.getQueryData<{ page: Page }>(queryKeys.page(page.id))?.page ?? page;
    const batchId = createClientBatchId();
    const titleChanged = version.title !== latestPage.title;
    await applyServerRestore(
      {
        title: version.title,
        contentMd: version.contentMd,
        ...(titleChanged ? { refactorWikiLinks: !NOT_IN_LINKS.test(version.title) } : {}),
        expectedVersion: latestPage.version,
      },
      batchId,
      titleChanged,
    );
    offerUndo("Went back to an earlier version", batchId);
  }

  async function takeBackPart(part: TakeBackPartInput): Promise<string> {
    await draft.save(); // What is there now stays a version too
    const freshContentMd = draft.getState().contentMd;
    const latestPage =
      queryClient.getQueryData<{ page: Page }>(queryKeys.page(page.id))?.page ?? page;
    const batchId = createClientBatchId();
    if ("hunk" in part) {
      if (!hunkMatchesText(freshContentMd, part.hunk, part.baseContentMd)) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.page(page.id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.pageRevisions(page.id) });
        throw new Error(
          "Those lines changed while Versions was open. Review the updated differences and try again.",
        );
      }
      await applyServerRestore(
        {
          contentMd: applyDiffHunk(freshContentMd, part.hunk),
          expectedVersion: latestPage.version,
        },
        batchId,
        false,
      );
      return batchId;
    }
    await applyServerRestore(
      {
        title: part.title,
        refactorWikiLinks: !NOT_IN_LINKS.test(part.title),
        expectedVersion: latestPage.version,
      },
      batchId,
      part.title !== latestPage.title,
    );
    return batchId;
  }

  async function undoTakeBack(batchId: string): Promise<void> {
    await api.undoBatch(batchId);
    const { page: restored } = await api.getPage(page.id);
    keepPage(queryClient, restored);
    draft.receive(restored);
    await Promise.resolve();
    setEditorResetCount((count) => count + 1);
    void queryClient.invalidateQueries({ queryKey: queryKeys.pageRevisions(page.id) });
  }

  async function openVersions() {
    await draft.save().catch(() => {}); // So that the latest one is what the page shows
    setDialog("versions");
  }

  const titleLength = title.trim().length;
  const isTitleTooLong = titleLength > MOST_LETTERS_IN_TITLE;

  function onTitleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!isTitleTooLong) editorRef.current?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      draft.writeTitle(page.title);
      const nextControl =
        headerActionsRef.current?.querySelector<HTMLElement>("button:not(:disabled)");
      if (nextControl) nextControl.focus({ preventScroll: true });
      else rootRef.current?.focus({ preventScroll: true });
    } else if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      resolveShortcutKey(event) === "s"
    ) {
      event.preventDefault();
      if (!isTitleTooLong) save();
    }
  }

  return (
    <article ref={rootRef} tabIndex={-1} aria-label={title} className="space-y-3 outline-none">
      <header>
        <div className="flex items-start gap-2">
          <AutoGrowTextarea
            ref={titleRef}
            aria-label="Page title"
            aria-invalid={isTitleTooLong || undefined}
            value={title}
            onChange={(e) => draft.writeTitle(e.target.value.replaceAll(/\s*\n\s*/g, " "))}
            onKeyDown={onTitleKey}
            onBlur={(e) => {
              // Not when someone only goes to another window, and comes back to the title
              if (document.activeElement === e.currentTarget) return;
              if (isTitleTooLong) return;
              void draft.finishTitle().catch(() => {});
            }}
            className="-ml-1.5 min-w-0 flex-1 rounded text-xl font-semibold text-ink-primary *:px-1.5 after:px-1.5 focus-within:bg-surface-card"
          />
          <div ref={headerActionsRef} className="flex items-center gap-1">
            <PinButton entityType="page" id={page.id} pins={props.pins} />
            <Menu
              label="More actions"
              groups={[
                {
                  entries: [
                    {
                      label: "Find and replace…",
                      icon: Search,
                      onSelect: () => editorRef.current?.openFind(),
                    },
                    { label: "Versions", icon: History, onSelect: () => void openVersions() },
                    {
                      label: "Duplicate",
                      icon: Files,
                      disabled: duplicate.isPending,
                      onSelect: () => duplicate.mutate(),
                    },
                    {
                      label: "Save as a template...",
                      icon: LayoutTemplate,
                      disabled: isEmpty,
                      onSelect: () => setDialog("template"),
                    },
                    {
                      label: page.linkedItemId ? "Change the linked item..." : "Link to an item...",
                      icon: Link2,
                      onSelect: () => setDialog("item"),
                    },
                  ],
                },
                {
                  entries: [
                    {
                      label: "Copy as Markdown",
                      icon: Copy,
                      onSelect: () => void copyText(contentMd, "the page as Markdown"),
                    },
                    {
                      label: "Download",
                      icon: Download,
                      onSelect: () => download(title, contentMd),
                    },
                  ],
                },
                {
                  entries: [
                    {
                      label: "Delete",
                      icon: Trash2,
                      danger: true,
                      disabled: remove.isPending,
                      onSelect: () => remove.mutate(),
                    },
                  ],
                },
              ]}
            />
          </div>
        </div>
        <LengthNotice
          length={titleLength}
          max={MOST_LETTERS_IN_TITLE}
          label="A title"
          className="mt-1"
        />
        <div className="-ml-1.5 flex flex-wrap items-center gap-x-1 text-xs text-ink-secondary">
          <SpaceMenu
            page={page}
            spaces={spaces}
            onChange={(spaceId) => change.mutate({ spaceId })}
          />
          {page.kind === "doc" && (
            <ListMenu
              page={page}
              spaces={spaces}
              onChange={(listId) => change.mutate({ listId })}
            />
          )}
          <EditedBy
            edit={lastEdit.data}
            status={state.status}
            onClick={() => void openVersions()}
          />
          <WordCount total={wordCounts} selected={selectionCount} />
          <Outline markdown={contentMd} onChoose={(line) => editorRef.current?.goToLine(line)} />
          {page.linkedItemId && <LinkedItem itemId={page.linkedItemId} onOpen={onOpenItem} />}
        </div>
      </header>

      <PendingProposalsNotice
        proposals={pendingProposals}
        spaceSlug={pageSpaceSlug}
        globalAgentsOn={globalAgentsOn}
      />

      <ErrorBoundary
        key={page.id}
        resetKey={editorResetCount}
        label="this page"
        fallback={({ retry }) => (
          <RawMarkdownRecovery
            label={title.trim() || "Page"}
            value={contentMd}
            title="This page can't be shown with its formatting"
            message="Something went wrong while showing the formatted page. You can repair or clear the Markdown below and save, or choose another page."
            onSave={async (nextMarkdown) => {
              draft.writeText(nextMarkdown);
              await draft.save();
            }}
            onRetry={retry}
          />
        )}
      >
        <Suspense fallback={<TextWithoutEditor markdown={contentMd} />}>
          <LazyPageEditor
            ref={editorRef}
            label={title.trim() || "Page"}
            value={contentMd}
            onChange={draft.writeText}
            placeholder="Write something, or type / to insert"
            autoFocus={start === "text"}
            todayKey={todayKey}
            pageId={page.id}
            spaceId={page.spaceId}
            spaces={spaces}
            templates={templates}
            missingPages={missingPages}
            find={props.find}
            onFindConsumed={props.onFindConsumed}
            heading={props.heading}
            onHeadingConsumed={props.onHeadingConsumed}
            onSave={save}
            onSelectionChange={setSelectionCount}
            onOpenPage={openPageByTitle.mutate}
            onOpenItem={onOpenItem}
            onToggleItem={actions.toggleDone}
            onMakeItem={(text, addMention) => makeItem.mutateAsync({ text, addMention })}
          />
        </Suspense>
      </ErrorBoundary>

      <DraftProblem
        draft={draft}
        state={state}
        lastEdit={lastEdit}
        history="the versions of this page"
      />
      {isEmpty && page.kind === "doc" && (
        <StartWithTemplate
          todayKey={todayKey}
          onPick={(template) => {
            if ([UNTITLED, ""].includes(title.trim())) draft.writeTitle(template.title);
            draft.writeText(template.contentMd);
            save();
          }}
        />
      )}
      {links && links.backlinks.length > 0 && (
        <PageMentions mentions={links.backlinks} onOpenPage={openPage} onOpenItem={onOpenItem} />
      )}

      {dialog === "versions" && (
        <PageVersions
          pageId={page.id}
          currentTitle={title}
          currentContentMd={contentMd}
          onGoBack={goBackTo}
          onTakeBackPart={takeBackPart}
          onUndoTakeBack={undoTakeBack}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "template" && (
        <SaveTemplateDialog title={title} contentMd={contentMd} onClose={() => setDialog(null)} />
      )}
      <PageOrItemDialog
        choice={pageOrItem}
        spaces={spaces}
        isCreatingPage={isMakingPage}
        onMakePage={confirmMakePage}
        onLinkItem={confirmLinkItem}
        onClose={closePageOrItem}
      />
      <ChoosePageDialog
        choice={ambiguousPages}
        spaces={spaces}
        onPick={chooseAmbiguousPage}
        onClose={closeAmbiguousPages}
      />
      {dialog === "item" && (
        <PickItemDialog
          title="Link to an item"
          spaces={spaces}
          spaceId={page.spaceId}
          pickedId={page.linkedItemId}
          actions={
            page.linkedItemId && (
              <button
                type="button"
                onClick={() => {
                  change.mutate({ linkedItemId: null });
                  setDialog(null);
                }}
                className={SECONDARY_BUTTON}
              >
                Remove the link
              </button>
            )
          }
          onPick={(item) => change.mutate({ linkedItemId: item.id })}
          onClose={() => setDialog(null)}
        >
          <p>The page then shows up in the item too.</p>
        </PickItemDialog>
      )}
    </article>
  );
}

/** What a page looks like in the moment before its editor is there. */
function TextWithoutEditor({ markdown }: { markdown: string }) {
  return (
    <div className="rounded-lg border border-border-subtle bg-surface-elevated">
      <div className="h-[2.5625rem] border-b border-border-subtle" />
      <MarkdownPreview
        markdown={markdown}
        linkRemoteImages
        className="min-h-80 p-4 text-prose sm:px-6"
      />
    </div>
  );
}

function SpaceMenu(props: {
  page: Page;
  spaces: readonly SpaceWithMeta[];
  onChange: (spaceId: string) => void;
}) {
  const { spaceId } = props.page;
  const choices = pickableSpaces(props.spaces, spaceId).filter(
    ({ space, modules }) =>
      space.id === spaceId ||
      modules.some(({ manifest, effectiveEnabled }) => manifest.id === "pages" && effectiveEnabled),
  );
  if (choices.length === 0) return null;
  const currentSpace = choices.find(({ space }) => space.id === spaceId)?.space;
  return (
    <Menu
      tool
      label="Space"
      value={
        currentSpace
          ? currentSpace.archivedAt
            ? `${currentSpace.name} (archived)`
            : currentSpace.name
          : "Space"
      }
      groups={[
        {
          entries: choices.map(({ space: { id, name, color, archivedAt } }) => ({
            label: archivedAt ? `${name} (archived)` : name,
            color,
            checked: spaceId === id,
            onSelect: () => {
              if (spaceId !== id) props.onChange(id);
            },
          })),
        },
      ]}
    />
  );
}

function ListMenu(props: {
  page: Page;
  spaces: readonly SpaceWithMeta[];
  onChange: (listId: string | null) => void;
}) {
  const { spaceId, listId } = props.page;
  const spaceEntry = props.spaces.find(({ space }) => space.id === spaceId);
  const lists = (spaceEntry?.lists ?? []).filter(
    (list) => list.archivedAt === null || list.id === listId,
  );
  if (lists.length === 0) return null;
  const currentList = listId ? lists.find((l) => l.id === listId) : undefined;
  return (
    <Menu
      tool
      label="List"
      value={
        currentList
          ? currentList.archivedAt
            ? `${currentList.name} (archived)`
            : currentList.name
          : "No list"
      }
      groups={[
        {
          entries: [
            {
              label: "No list (whole Space)",
              checked: listId === null,
              onSelect: () => {
                if (listId !== null) props.onChange(null);
              },
            },
            ...lists.map((list) => ({
              label: list.archivedAt ? `${list.name} (archived)` : list.name,
              color: list.color,
              checked: listId === list.id,
              onSelect: () => {
                if (listId !== list.id) props.onChange(list.id);
              },
            })),
          ],
        },
      ]}
    />
  );
}

/** Whether the page is saved, and who has changed it last. A click shows its versions. */
function EditedBy(props: {
  edit: PageRevision | null | undefined;
  status: DraftState["status"];
  onClick: () => void;
}) {
  const { edit, status } = props;
  const by = edit && edit.actorType !== "user" ? `by ${actorName(edit)} ` : "";
  const text =
    status === "stuck"
      ? "Not saved"
      : status !== "saved"
        ? "Saving..."
        : edit
          ? `Edited ${by}${momentInWords(edit.createdAt)}`
          : "Saved";
  return (
    <button type="button" title="Show the versions" onClick={props.onClick} className={TOOL_BUTTON}>
      {text}
    </button>
  );
}

/** Quietly shows how many words are on the page, or in the current text selection. */
function WordCount(props: { total: TextLengthCount; selected: TextLengthCount | null }) {
  const { total, selected } = props;
  if (total.words === 0 && !selected) return null;
  const minutes = Math.max(1, Math.ceil(total.words / 200));
  const label = selected
    ? formatSelectedWordCount(selected.words, total.words)
    : formatWordCount(total.words);
  const title = selected
    ? `${formatWordCount(selected.words)} selected (${formatCount(selected.characters)} characters) · ${formatWordCount(total.words)} total (${minutes} min read)`
    : `${formatWordCount(total.words)} · ${minutes} min read · ${formatCount(total.characters)} characters`;
  return (
    <span data-word-count title={title} className="px-1.5 py-1 text-xs tabular-nums text-ink-muted">
      {label}
    </span>
  );
}

/** Goes to a heading of the page. */
function Outline(props: { markdown: string; onChoose: (line: number) => void }) {
  const headings = useMemo(() => extractMarkdownHeadings(props.markdown), [props.markdown]);
  if (headings.length < 2) return null;
  const highest = Math.min(...headings.map(({ level }) => level));
  return (
    <Menu
      tool
      wide
      label="Outline"
      icon={ListTree}
      groups={[
        {
          entries: headings.map(({ level, text, line }) => ({
            label: `${"\u2003".repeat(level - highest)}${text}`,
            onSelect: () => props.onChoose(line),
          })),
        },
      ]}
    />
  );
}

function LinkedItem(props: { itemId: string; onOpen: (itemId: string) => void }) {
  const { itemId } = props;
  const { data } = useQuery({
    queryKey: queryKeys.item(itemId),
    queryFn: () => api.getItem(itemId),
    retry: false,
  });
  if (!data) return null;
  return (
    <button
      type="button"
      onClick={() => props.onOpen(itemId)}
      className={`${TOOL_BUTTON} min-w-0 max-w-full shrink`}
    >
      <Link2 className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">
        Belongs to <Bidi className="b4-bidi">{data.item.title}</Bidi>
      </span>
    </button>
  );
}

function download(title: string, contentMd: string): void {
  const name = title
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, 80);
  const url = URL.createObjectURL(new Blob([contentMd], { type: "text/markdown;charset=utf-8" }));
  const link = Object.assign(document.createElement("a"), {
    href: url,
    download: `${name.replaceAll(/^-+|-+$/g, "") || "page"}.md`,
  });
  link.click();
  URL.revokeObjectURL(url);
}

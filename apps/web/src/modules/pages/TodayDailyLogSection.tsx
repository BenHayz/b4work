import type { Page } from "@b4work/contracts";
import { replaceWikiLinkWithItemMention } from "@b4work/contracts/itemMentions";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useRef } from "react";
import { useEditableText } from "../../editor/useEditableText.tsx";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { formatHumanDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { lastEditQuery } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import type { SavedText, TextStore } from "../../lib/textDraft.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { useTextDraft } from "../../lib/useTextDraft.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ChoosePageDialog } from "../../ui/ChoosePageDialog.tsx";
import { DraftProblem } from "../../ui/DraftProblem.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { PageOrItemDialog } from "../../ui/PageOrItemDialog.tsx";
import type { TodaySectionProps } from "../types.ts";

function resolveDefaultDailyLogSpaceId(
  bootstrap: TodaySectionProps["bootstrap"],
): string | undefined {
  if (bootstrap.inboxListId) {
    const owner = bootstrap.spaces.find(
      (entry) =>
        entry.space.archivedAt === null &&
        (entry.lists ?? []).some((l) => l.id === bootstrap.inboxListId),
    );
    if (owner) return owner.space.id;
  }
  const active = bootstrap.spaces.filter((entry) => entry.space.archivedAt === null);
  const personal = active.find(
    (entry) =>
      entry.space.slug === "personal" || entry.space.name.trim().toLowerCase() === "personal",
  );
  return personal?.space.id ?? active[0]?.space.id;
}

const loadLog = (dateKey: string, spaceId?: string) =>
  api.listPages({
    kind: "daily_log",
    dateKey,
    ...(spaceId ? { spaceId } : {}),
    includeContent: true,
  });

/** A day has no log until someone writes one. */
const emptyLog = (dateKey: string): SavedText => ({
  title: `Daily log · ${formatHumanDateKey(dateKey)}`,
  contentMd: "",
  version: 0,
});

function logStore(
  dateKey: string,
  spaceId: string | undefined,
  queryClient: QueryClient,
): TextStore {
  const queryKey = queryKeys.dailyLog(dateKey);
  return {
    load: async () => (await loadLog(dateKey, spaceId)).pages[0] ?? emptyLog(dateKey),
    saveText: async (contentMd, { batchId, ...options }) => {
      const { page } = await api.upsertDailyLog(
        { dateKey, ...(spaceId ? { spaceId } : {}), contentMd, ...options },
        { batchId },
      );
      // An answer that is still on its way can be older than this
      void queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, { pages: [page] });
      return page;
    },
  };
}

/** Notes about a day, which are also a page. They save by themselves. */
export default function TodayDailyLogSection(props: TodaySectionProps) {
  const { dateKey, bootstrap } = props;
  const defaultSpaceId = resolveDefaultDailyLogSpaceId(bootstrap);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.dailyLog(dateKey),
    queryFn: () => loadLog(dateKey, defaultSpaceId),
  });
  if (data) {
    return (
      <DailyLog key={dateKey} {...props} defaultSpaceId={defaultSpaceId} log={data.pages[0]} />
    );
  }
  if (!isError) return <p className="text-sm text-ink-secondary">Loading...</p>;
  return <LoadError message="Could not load the daily log." onRetry={() => void refetch()} />;
}

function DailyLog(
  props: TodaySectionProps & { defaultSpaceId: string | undefined; log: Page | undefined },
) {
  const { dateKey, todayKey, bootstrap, defaultSpaceId, log, onOpenItem } = props;
  const effectiveSpaceId = log?.spaceId ?? defaultSpaceId;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const offerUndo = useOfferUndo();
  const { draft, state } = useTextDraft(
    `daily-log ${dateKey}`,
    useMemo(() => log ?? emptyLog(dateKey), [log, dateKey]),
    {
      store: () => logStore(dateKey, effectiveSpaceId, queryClient),
      reopen: () => void navigate({ to: "/today", search: { date: dateKey } }),
    },
  );
  const { contentMd, status } = state;
  const lastEdit = useQuery({ ...lastEditQuery(log?.id ?? ""), enabled: false });
  const isAhead = dateKey > todayKey;
  const placeholder = isAhead
    ? "Notes for this day"
    : dateKey < todayKey
      ? "How was the day?"
      : "How is the day going? What is on your mind?";

  const addRecap = useMutation({
    mutationFn: async () => {
      await draft.save(); // First, so that undoing the recap leaves the text alone
      const { draft: recap } = await api.getEveningDraft(dateKey);
      const batchId = createClientBatchId();
      const before = draft.getState().contentMd.trim();
      draft.writeText(before ? `${before}\n\n---\n\n${recap.draftMd}` : recap.draftMd);
      await draft.save({ batchId });
      offerUndo("Added a recap of the day", batchId);
    },
  });

  const openInPages = useMutation({
    mutationFn: async () => {
      await draft.save();
      const { page } = await api.upsertDailyLog({
        dateKey,
        ...(effectiveSpaceId ? { spaceId: effectiveSpaceId } : {}),
      });
      await navigate({ to: "/pages", search: { page: page.id } });
    },
  });

  const isPagesOn = isModuleOn(bootstrap, "pages");
  const actions = useItemActions();
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const {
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
    spaceId: effectiveSpaceId ?? null,
    onOpenItem,
    onReplaceWikiLink: (targetTitle, item) => {
      const { content, replacements } = replaceWikiLinkWithItemMention(
        draftRef.current.getState().contentMd,
        targetTitle,
        item,
      );
      if (replacements > 0) {
        draftRef.current.writeText(content);
        void draftRef.current.save().catch(() => {});
      }
    },
  });
  const openPage = isPagesOn ? openPageByTitle.mutate : undefined;

  const { text, tools } = useEditableText({
    label: "Daily log",
    value: contentMd,
    onChange: draft.writeText,
    placeholder,
    startLabel: "Write in the daily log",
    editLabel: "Edit the daily log",
    todayKey,
    pageId: log?.id,
    spaceId: effectiveSpaceId ?? null,
    spaces: bootstrap.spaces,
    onSave: () => draft.save(),
    onOpenPage: openPage,
    onOpenItem,
    onToggleItem: actions.toggleDone,
  });

  return (
    <div className="space-y-2">
      {text}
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
      <DraftProblem
        draft={draft}
        state={state}
        lastEdit={lastEdit}
        history="the versions of this page"
      />
      <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-ink-secondary">
        <output className="mr-auto">
          {status === "waiting" || status === "saving"
            ? "Saving..."
            : status === "saved" && log && "Saved"}
        </output>
        {tools}
        {isPagesOn && (
          <button
            type="button"
            disabled={openInPages.isPending}
            onClick={() => openInPages.mutate()}
            className={QUIET_BUTTON}
          >
            Open in Pages
          </button>
        )}
        {!isAhead && (
          <button
            type="button"
            title="Adds what you got done, and what is still open"
            disabled={addRecap.isPending}
            onClick={() => addRecap.mutate()}
            className={SECONDARY_BUTTON}
          >
            Draft a recap
          </button>
        )}
      </div>
    </div>
  );
}

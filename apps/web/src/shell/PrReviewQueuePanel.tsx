import type {
  BootstrapPayload,
  PrQueueEntry,
  PrQueueReason,
  PrQueueScope,
  PrQueueSettings,
  UpdatePrQueueSettingsInput,
} from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlarmClockOff,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitPullRequest,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  Timer,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment, formatSinceDate, getLocalDateKey } from "../lib/date.ts";
import { isItemPanelOpen } from "../lib/itemPanel.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  acquireShortcutFieldGuard,
  isChordEventConsumed,
  isEditableElement,
  isFieldGoneSuppressed,
  isGChordActive,
  isModalOrDialogOpen,
} from "../lib/shortcutState.ts";
import { matchesShortcut } from "../lib/shortcuts.ts";
import { useToast } from "../lib/toast.tsx";
import { useStoredState } from "../lib/useStoredState.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { LoadError } from "../ui/LoadError.tsx";
import { SearchField } from "../ui/SearchField.tsx";
import { Switch } from "../ui/Switch.tsx";

const SCOPE_LABELS: Record<PrQueueScope, string> = {
  both: "Review requests & my PRs",
  review_requested: "Review requests only",
  authored: "My open PRs only",
};

const REASON_TONE_CLASS: Record<PrQueueReason["tone"], string> = {
  urgent: "border-warning/40 bg-warning/15 text-warning",
  positive: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
  warning: "border-danger/35 bg-danger/15 text-danger",
  neutral: "border-accent/35 bg-accent/10 text-ink-primary",
  muted: "border-border-subtle bg-surface-card text-ink-secondary",
};

function formatPrAge(iso: string, todayKey: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const dateKey = getLocalDateKey(parsed);
  if (dateKey === todayKey) return "opened today";
  return `opened ${formatSinceDate(dateKey, todayKey)}`;
}

function readGroupByRepo(raw: unknown): boolean {
  return raw === true;
}

/**
 * Live read-only pull request review queue: filters out not-ready PRs, detects stacked PRs,
 * ranks unblockers -> quick wins -> deep reviews, and overlays live T3 Code thread state
 * without creating any duplicate items in SQLite.
 */
export function PrReviewQueuePanel(props: { bootstrap: BootstrapPayload; todayKey: string }) {
  const { bootstrap, todayKey } = props;
  const queryClient = useQueryClient();
  const toast = useToast();

  const [searchText, setSearchText] = useState("");
  const [repoFilter, setRepoFilter] = useState<string>("all");
  const [groupByRepo, setGroupByRepo] = useStoredState(
    "b4work-pr-queue-group-by-repo",
    readGroupByRepo,
  );
  const [showNotReady, setShowNotReady] = useState(false);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [showPrefs, setShowPrefs] = useState(false);
  const [focusedUrl, setFocusedUrl] = useState<string | null>(null);

  const todayEnabled = bootstrap.modules.some(
    (m) => m.manifest.id === "today" && m.effectiveEnabled,
  );
  const canFocus = todayEnabled && !bootstrap.activeFocusSession;

  const queueQuery = useQuery({
    queryKey: queryKeys.prQueue(todayKey),
    queryFn: () => api.getPrQueue({ dateKey: todayKey }),
    staleTime: 60_000,
  });

  const refreshMutation = useMutation({
    mutationFn: () => api.getPrQueue({ refresh: true, dateKey: todayKey }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.prQueue(todayKey), data);
    },
    meta: { showsOwnError: true },
  });

  const settingsMutation = useMutation({
    mutationFn: (patch: UpdatePrQueueSettingsInput) => api.updatePrQueueSettings(patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prQueuePrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    meta: { showsOwnError: true },
  });

  const snoozeMutation = useMutation({
    mutationFn: ({ url, until }: { url: string; until: string | null }) =>
      api.snoozePrInQueue({ url, until }),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.prQueuePrefix });
      toast.push({
        tone: "info",
        message: vars.until
          ? `Snoozed until ${vars.until}.`
          : "Brought pull request back into the queue.",
      });
    },
  });

  const openT3Mutation = useMutation({
    mutationFn: ({ threadId, environmentId }: { threadId: string; environmentId: string | null }) =>
      api.openPrQueueT3({ threadId, environmentId }),
    onError: (err) => {
      toast.push({
        tone: "error",
        message: err instanceof Error ? err.message : "Could not open T3 Code.",
      });
    },
  });

  const focusMutation = useMutation({
    mutationFn: (pr: PrQueueEntry) =>
      api.startFocus({
        spaceId: pr.space?.spaceId ?? null,
        label: `Review #${pr.number}: ${pr.title}`.slice(0, 200),
        plannedMinutes: 25,
      }),
    onSuccess: (_res, pr) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.focusPrefix });
      toast.push({
        tone: "success",
        message: `Started a 25m focus session on #${pr.number}.`,
      });
    },
  });

  const data = queueQuery.data;
  const settings = data?.settings;
  const queue = data?.queue ?? null;
  const entries = queue?.entries ?? [];

  const repoOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const pr of entries) {
      counts.set(pr.repo, (counts.get(pr.repo) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [entries]);

  const effectiveRepo =
    repoFilter === "all" || repoOptions.some(([repo]) => repo === repoFilter) ? repoFilter : "all";

  const needle = searchText.trim().toLowerCase();
  const filteredEntries = useMemo(
    () =>
      entries.filter((pr) => {
        if (effectiveRepo !== "all" && pr.repo !== effectiveRepo) return false;
        if (!needle) return true;
        return (
          pr.title.toLowerCase().includes(needle) ||
          pr.repo.toLowerCase().includes(needle) ||
          `#${pr.number}`.includes(needle) ||
          pr.author.toLowerCase().includes(needle) ||
          pr.headRefName.toLowerCase().includes(needle) ||
          pr.labels.some((l) => l.name.toLowerCase().includes(needle)) ||
          (pr.space?.spaceName.toLowerCase().includes(needle) ?? false)
        );
      }),
    [entries, effectiveRepo, needle],
  );

  const buckets = useMemo(() => {
    const unblock: PrQueueEntry[] = [];
    const quickWin: PrQueueEntry[] = [];
    const deepReview: PrQueueEntry[] = [];
    const needsWork: PrQueueEntry[] = [];
    const snoozed: PrQueueEntry[] = [];
    for (const pr of filteredEntries) {
      if (pr.bucket === "unblock") unblock.push(pr);
      else if (pr.bucket === "quick_win") quickWin.push(pr);
      else if (pr.bucket === "deep_review") deepReview.push(pr);
      else if (pr.bucket === "needs_work") needsWork.push(pr);
      else snoozed.push(pr);
    }
    return { unblock, quickWin, deepReview, needsWork, snoozed };
  }, [filteredEntries]);

  const readyByRepo = useMemo(() => {
    const ready = [...buckets.unblock, ...buckets.quickWin, ...buckets.deepReview];
    const groups = new Map<string, PrQueueEntry[]>();
    for (const pr of ready) {
      const list = groups.get(pr.repo) ?? [];
      list.push(pr);
      groups.set(pr.repo, list);
    }
    return [...groups.entries()].sort((a, b) => {
      const aTop = a[1][0]?.score ?? 0;
      const bTop = b[1][0]?.score ?? 0;
      if (aTop !== bTop) return bTop - aTop;
      return a[0].localeCompare(b[0]);
    });
  }, [buckets]);

  const visibleEntries = useMemo(() => {
    const out: PrQueueEntry[] = groupByRepo
      ? readyByRepo.flatMap(([, list]) => list)
      : [...buckets.unblock, ...buckets.quickWin, ...buckets.deepReview];
    if (showNotReady) out.push(...buckets.needsWork);
    if (showSnoozed) out.push(...buckets.snoozed);
    return out;
  }, [groupByRepo, readyByRepo, buckets, showNotReady, showSnoozed]);

  const keyboardStateRef = useRef({
    enabled: Boolean(settings?.enabled),
    visibleEntries,
    focusedUrl,
    tomorrowKey: shiftDateKey(todayKey, 1),
    onRefresh: () => refreshMutation.mutate(),
    onSnooze: (url: string, until: string) => snoozeMutation.mutate({ url, until }),
    onOpenT3: (threadId: string, environmentId: string | null) =>
      openT3Mutation.mutate({ threadId, environmentId }),
  });
  keyboardStateRef.current = {
    enabled: Boolean(settings?.enabled),
    visibleEntries,
    focusedUrl,
    tomorrowKey: shiftDateKey(todayKey, 1),
    onRefresh: () => refreshMutation.mutate(),
    onSnooze: (url: string, until: string) => snoozeMutation.mutate({ url, until }),
    onOpenT3: (threadId: string, environmentId: string | null) =>
      openT3Mutation.mutate({ threadId, environmentId }),
  };

  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    function onKeyDown(e: KeyboardEvent) {
      const state = keyboardStateRef.current;
      if (!state.enabled || e.defaultPrevented || e.isComposing) return;
      if (isGChordActive() || isChordEventConsumed(e) || isFieldGoneSuppressed(e)) return;
      if (isEditableElement(e.target) || isModalOrDialogOpen() || isItemPanelOpen()) return;

      if (matchesShortcut(e, "r")) {
        e.preventDefault();
        state.onRefresh();
        return;
      }
      if (state.visibleEntries.length === 0) return;

      const idx = state.visibleEntries.findIndex((pr) => pr.canonicalUrl === state.focusedUrl);
      if (matchesShortcut(e, "j") || matchesShortcut(e, "ArrowDown")) {
        e.preventDefault();
        const next = state.visibleEntries[Math.min(state.visibleEntries.length - 1, idx + 1)];
        if (next) setFocusedUrl(next.canonicalUrl);
        return;
      }
      if (matchesShortcut(e, "k") || matchesShortcut(e, "ArrowUp")) {
        e.preventDefault();
        const prev = state.visibleEntries[Math.max(0, idx <= 0 ? 0 : idx - 1)];
        if (prev) setFocusedUrl(prev.canonicalUrl);
        return;
      }
      const current = idx >= 0 ? state.visibleEntries[idx] : null;
      if (!current) return;
      if (matchesShortcut(e, "o")) {
        e.preventDefault();
        window.open(current.url, "_blank", "noopener,noreferrer");
      } else if (matchesShortcut(e, "t") && current.t3Thread) {
        e.preventDefault();
        state.onOpenT3(current.t3Thread.threadId, current.t3Thread.environmentId);
      } else if (matchesShortcut(e, "s") && current.bucket !== "snoozed") {
        e.preventDefault();
        state.onSnooze(current.canonicalUrl, state.tomorrowKey);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, []);

  if (queueQuery.isLoading && !data) {
    return (
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-6">
        <p className="text-sm text-ink-secondary">Checking open pull requests on GitHub…</p>
      </section>
    );
  }

  if (queueQuery.isError && !data) {
    return (
      <section className="rounded-lg border border-border-subtle bg-surface-elevated p-6 space-y-3">
        <LoadError
          message={
            queueQuery.error instanceof Error
              ? queueQuery.error.message
              : "Could not load pull requests from GitHub."
          }
          onRetry={() => void queueQuery.refetch()}
        />
        <p className="text-xs text-ink-secondary">
          Check your GitHub command line sign-in under{" "}
          <Link to="/settings/$section" params={{ section: "connections" }} className="underline">
            Settings → Connections
          </Link>
          .
        </p>
      </section>
    );
  }

  if (!settings?.enabled) {
    return (
      <section
        aria-label="PR review queue"
        className="space-y-4 rounded-lg border border-border-subtle bg-surface-elevated p-6"
      >
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold text-ink-primary">PR review queue</h2>
          <p className="max-w-2xl text-sm text-ink-secondary">
            Reads open pull requests live from GitHub and orders them for review—stack blockers and
            urgent PRs first, then quick wins, then larger reviews, with drafts and failing checks
            tucked away—without copying them into your B4Work items.
          </p>
        </div>
        {settingsMutation.error && (
          <p role="alert" className="text-xs text-danger">
            {settingsMutation.error.message}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={settingsMutation.isPending}
            onClick={() => settingsMutation.mutate({ enabled: true })}
            className={PRIMARY_BUTTON}
          >
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
            {settingsMutation.isPending ? "Turning on…" : "Turn on PR review queue"}
          </button>
          <Link
            to="/settings/$section"
            params={{ section: "connections" }}
            className={SECONDARY_BUTTON}
          >
            Open Connections
          </Link>
        </div>
      </section>
    );
  }

  const counts = queue?.counts;
  const notReadySummaryParts: string[] = [];
  if (counts) {
    if (counts.ciFailing > 0) notReadySummaryParts.push(`${counts.ciFailing} CI failing`);
    if (counts.conflicting > 0) notReadySummaryParts.push(`${counts.conflicting} conflicting`);
    if (counts.agentWorking > 0) notReadySummaryParts.push(`${counts.agentWorking} agent working`);
    if (counts.ciPending > 0) notReadySummaryParts.push(`${counts.ciPending} CI running`);
    if (counts.drafts > 0) notReadySummaryParts.push(`${counts.drafts} drafts`);
    if (counts.stacked > 0) notReadySummaryParts.push(`${counts.stacked} stacked`);
  }

  const isRefreshing = refreshMutation.isPending || queueQuery.isFetching;
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const nextWeekKey = shiftDateKey(todayKey, 7);

  const renderRow = (pr: PrQueueEntry) => (
    <PrQueueRow
      key={pr.canonicalUrl}
      pr={pr}
      todayKey={todayKey}
      focused={focusedUrl === pr.canonicalUrl}
      canFocus={canFocus}
      focusPending={focusMutation.isPending}
      snoozePending={snoozeMutation.isPending}
      t3Pending={openT3Mutation.isPending}
      onFocusRow={() => setFocusedUrl(pr.canonicalUrl)}
      onOpenT3={(threadId, environmentId) => openT3Mutation.mutate({ threadId, environmentId })}
      onStartFocus={() => focusMutation.mutate(pr)}
      onSnooze={(until) => snoozeMutation.mutate({ url: pr.canonicalUrl, until })}
      tomorrowKey={tomorrowKey}
      nextWeekKey={nextWeekKey}
    />
  );

  return (
    <section
      aria-label="PR review queue"
      className="rounded-lg border border-border-subtle bg-surface-elevated"
    >
      <header className="space-y-3 border-b border-border-subtle p-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-sm font-semibold text-ink-primary">PR review queue</h2>
            <p className="text-xs text-ink-secondary">
              Live read-only list from GitHub (nothing copied into your items)
              {queue?.t3Connected ? " · T3 Code overlay active" : ""}
              {queue?.fetchedAt ? ` · Updated ${formatMoment(queue.fetchedAt)}` : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => refreshMutation.mutate()}
              className={SECONDARY_BUTTON}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {isRefreshing ? "Refreshing…" : "Refresh"}
            </button>
            <button
              type="button"
              aria-expanded={showPrefs}
              onClick={() => setShowPrefs((prev) => !prev)}
              className={QUIET_BUTTON}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              Rules
            </button>
          </div>
        </div>

        {refreshMutation.error && (
          <p role="alert" className="text-xs text-danger">
            {refreshMutation.error.message}
          </p>
        )}

        {counts && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-secondary">
            <span className="font-medium text-ink-primary">
              {countOf(counts.ready, "PR")} ready
            </span>
            {counts.unblock > 0 && (
              <span>
                <strong className="font-medium text-warning">{counts.unblock}</strong> unblock &
                urgent
              </span>
            )}
            {counts.quickWin > 0 && (
              <span>
                <strong className="font-medium text-emerald-300">{counts.quickWin}</strong> quick{" "}
                {counts.quickWin === 1 ? "win" : "wins"}
              </span>
            )}
            {counts.deepReview > 0 && <span>{counts.deepReview} deeper review</span>}
            {counts.needsWork > 0 && (
              <span className="text-ink-muted">{counts.needsWork} not ready</span>
            )}
            {counts.snoozed > 0 && <span className="text-ink-muted">{counts.snoozed} snoozed</span>}
            {queue?.truncated && (
              <span className="text-ink-muted">
                · Showing first {entries.length} of {queue.totalAvailable}
              </span>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <SearchField
            label="Filter pull requests"
            clearLabel="Clear pull request filter"
            value={searchText}
            onChange={setSearchText}
          />
          <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
            Show
            <select
              aria-label="Pull request scope"
              value={settings.scope}
              disabled={settingsMutation.isPending}
              onChange={(e) => settingsMutation.mutate({ scope: e.target.value as PrQueueScope })}
              className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
            >
              {(Object.entries(SCOPE_LABELS) as Array<[PrQueueScope, string]>).map(
                ([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ),
              )}
            </select>
          </label>
          {repoOptions.length > 1 && (
            <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
              Repo
              <select
                aria-label="Filter by repository"
                value={effectiveRepo}
                onChange={(e) => setRepoFilter(e.target.value)}
                className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
              >
                <option value="all">All repositories ({entries.length})</option>
                {repoOptions.map(([repo, count]) => (
                  <option key={repo} value={repo}>
                    {repo} ({count})
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-ink-secondary">
            <input
              type="checkbox"
              checked={groupByRepo}
              onChange={(e) => setGroupByRepo(e.target.checked)}
              className="rounded border-border-subtle accent-accent"
            />
            Group ready by repo
          </label>
        </div>

        {showPrefs && (
          <QueuePreferencesPanel
            settings={settings}
            saving={settingsMutation.isPending}
            onSave={(patch) => settingsMutation.mutate(patch)}
          />
        )}
      </header>

      {entries.length === 0 ? (
        <p className="p-6 text-sm text-ink-secondary">
          No open pull requests match your current GitHub filter.
        </p>
      ) : filteredEntries.length === 0 ? (
        <p className="p-6 text-sm text-ink-secondary">
          No pull requests match “<Bidi>{searchText.trim()}</Bidi>”.{" "}
          <button
            type="button"
            onClick={() => {
              setSearchText("");
              setRepoFilter("all");
            }}
            className="text-link underline"
          >
            Clear filter
          </button>
        </p>
      ) : (
        <div>
          {buckets.unblock.length + buckets.quickWin.length + buckets.deepReview.length === 0 ? (
            <p className="border-b border-border-subtle p-6 text-sm text-ink-secondary">
              Nothing needs your review right now.
              {buckets.needsWork.length > 0 &&
                ` ${countOf(buckets.needsWork.length, "PR")} ${buckets.needsWork.length === 1 ? "is" : "are"} waiting on CI, conflicts, drafts, or stack bases below.`}
            </p>
          ) : groupByRepo ? (
            readyByRepo.map(([repo, repoPrs]) => (
              <div key={repo}>
                <BucketHeading
                  label={repo}
                  count={repoPrs.length}
                  dotColor={repoPrs[0]?.space?.spaceColor}
                />
                <div className="divide-y divide-border-subtle">{repoPrs.map(renderRow)}</div>
              </div>
            ))
          ) : (
            <>
              {buckets.unblock.length > 0 && (
                <div>
                  <BucketHeading
                    label="Unblock & urgent"
                    hint="Stack bases, ready to merge, priority labels, and waiting T3 chats"
                    count={buckets.unblock.length}
                    toneClass="bg-warning"
                  />
                  <div className="divide-y divide-border-subtle">
                    {buckets.unblock.map(renderRow)}
                  </div>
                </div>
              )}
              {buckets.quickWin.length > 0 && (
                <div>
                  <BucketHeading
                    label="Quick wins"
                    hint={`Green and small (≤ ${settings.quickWinMaxLines} lines, ≤ ${settings.quickWinMaxFiles} files)`}
                    count={buckets.quickWin.length}
                    toneClass="bg-emerald-400"
                  />
                  <div className="divide-y divide-border-subtle">
                    {buckets.quickWin.map(renderRow)}
                  </div>
                </div>
              )}
              {buckets.deepReview.length > 0 && (
                <div>
                  <BucketHeading
                    label="Ready for review"
                    hint="Passing checks and ready for a closer look"
                    count={buckets.deepReview.length}
                    toneClass="bg-accent"
                  />
                  <div className="divide-y divide-border-subtle">
                    {buckets.deepReview.map(renderRow)}
                  </div>
                </div>
              )}
            </>
          )}

          {buckets.needsWork.length > 0 && (
            <div className="border-t border-border-subtle">
              <button
                type="button"
                aria-expanded={showNotReady}
                onClick={() => setShowNotReady((prev) => !prev)}
                className="flex w-full flex-wrap items-center gap-2 bg-surface-card/40 px-3 py-2 text-left text-xs font-semibold text-ink-secondary hover:bg-surface-hover/50 hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
              >
                {showNotReady ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>Not ready yet</span>
                <span className="font-normal text-ink-muted">{buckets.needsWork.length}</span>
                {notReadySummaryParts.length > 0 && (
                  <span className="font-normal text-ink-muted">
                    · {notReadySummaryParts.join(" · ")}
                  </span>
                )}
              </button>
              {showNotReady && (
                <div className="divide-y divide-border-subtle">
                  {buckets.needsWork.map(renderRow)}
                </div>
              )}
            </div>
          )}

          {buckets.snoozed.length > 0 && (
            <div className="border-t border-border-subtle">
              <button
                type="button"
                aria-expanded={showSnoozed}
                onClick={() => setShowSnoozed((prev) => !prev)}
                className="flex w-full items-center gap-2 bg-surface-card/40 px-3 py-2 text-left text-xs font-semibold text-ink-secondary hover:bg-surface-hover/50 hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
              >
                {showSnoozed ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>Snoozed</span>
                <span className="font-normal text-ink-muted">{buckets.snoozed.length}</span>
              </button>
              {showSnoozed && (
                <div className="divide-y divide-border-subtle">
                  {buckets.snoozed.map(renderRow)}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function BucketHeading(props: {
  label: string;
  hint?: string;
  count: number;
  toneClass?: string;
  dotColor?: string;
}) {
  return (
    <h3 className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border-subtle bg-surface-card/40 px-3 py-1.5 text-xs font-semibold text-ink-primary">
      {props.dotColor ? (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: props.dotColor }}
        />
      ) : props.toneClass ? (
        <span className={`h-2 w-2 shrink-0 rounded-full ${props.toneClass}`} />
      ) : null}
      <span className="b4-bidi">{props.label}</span>
      <span className="font-normal text-ink-muted">{props.count}</span>
      {props.hint && <span className="font-normal text-ink-muted">· {props.hint}</span>}
    </h3>
  );
}

function PrQueueRow(props: {
  pr: PrQueueEntry;
  todayKey: string;
  focused: boolean;
  canFocus: boolean;
  focusPending: boolean;
  snoozePending: boolean;
  t3Pending: boolean;
  tomorrowKey: string;
  nextWeekKey: string;
  onFocusRow: () => void;
  onOpenT3: (threadId: string, environmentId: string | null) => void;
  onStartFocus: () => void;
  onSnooze: (until: string | null) => void;
}) {
  const { pr, todayKey } = props;
  const ageText = formatPrAge(pr.createdAt, todayKey);
  const diffText = `+${pr.additions}/-${pr.deletions}`;

  return (
    <div
      onFocusCapture={props.onFocusRow}
      className={`flex flex-wrap items-start justify-between gap-3 px-3 py-2.5 transition-colors ${
        props.focused ? "bg-surface-hover/60" : "hover:bg-surface-hover/40"
      }`}
    >
      <div className="min-w-0 flex-1 basis-72 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-ink-secondary">
            {pr.space && (
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: pr.space.spaceColor }}
                title={`Space: ${pr.space.spaceName}`}
              />
            )}
            <span className="font-mono text-2xs">{pr.repo}</span>
            <span className="font-mono text-2xs text-ink-muted">#{pr.number}</span>
          </span>
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="b4-bidi min-w-0 break-words text-sm font-medium text-ink-primary hover:text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            {pr.title}
          </a>
        </div>

        {pr.reasons.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {pr.reasons.map((reason) => (
              <span
                key={`${reason.code}:${reason.label}`}
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${REASON_TONE_CLASS[reason.tone]}`}
              >
                {reason.label}
              </span>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-secondary">
          <span className="font-mono text-2xs tabular-nums">{diffText}</span>
          <span aria-hidden="true">·</span>
          <span>{countOf(pr.changedFiles, "file")}</span>
          <span aria-hidden="true">·</span>
          <span>@{pr.author}</span>
          {ageText && (
            <>
              <span aria-hidden="true">·</span>
              <span>{ageText}</span>
            </>
          )}
          {pr.stackParent && (
            <>
              <span aria-hidden="true">·</span>
              <a
                href={pr.stackParent.url}
                target="_blank"
                rel="noreferrer"
                className="text-link hover:underline"
              >
                base #{pr.stackParent.number}
              </a>
            </>
          )}
          {pr.milestoneTitle && (
            <>
              <span aria-hidden="true">·</span>
              <span>Milestone: {pr.milestoneTitle}</span>
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {pr.t3Thread && (
          <button
            type="button"
            disabled={props.t3Pending}
            onClick={() => {
              if (pr.t3Thread) {
                props.onOpenT3(pr.t3Thread.threadId, pr.t3Thread.environmentId);
              }
            }}
            className={pr.t3Thread.waitingForInput ? PRIMARY_BUTTON : SECONDARY_BUTTON}
          >
            <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
            Open in T3
          </button>
        )}
        <a href={pr.url} target="_blank" rel="noreferrer" className={SECONDARY_BUTTON}>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          GitHub
        </a>
        {props.canFocus && pr.bucket !== "snoozed" && (
          <button
            type="button"
            disabled={props.focusPending}
            onClick={props.onStartFocus}
            title="Start a 25-minute focus session on this pull request"
            className={QUIET_BUTTON}
          >
            <Timer className="h-3.5 w-3.5" aria-hidden="true" />
            Focus
          </button>
        )}
        {pr.bucket === "snoozed" ? (
          <button
            type="button"
            disabled={props.snoozePending}
            onClick={() => props.onSnooze(null)}
            className={QUIET_BUTTON}
          >
            <AlarmClockOff className="h-3.5 w-3.5" aria-hidden="true" />
            Unsnooze
          </button>
        ) : (
          <button
            type="button"
            disabled={props.snoozePending}
            onClick={() => props.onSnooze(props.tomorrowKey)}
            onContextMenu={(e) => {
              e.preventDefault();
              props.onSnooze(props.nextWeekKey);
            }}
            title={`Snooze until ${props.tomorrowKey} (right-click for next week)`}
            className={QUIET_BUTTON}
          >
            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
            Snooze
          </button>
        )}
      </div>
    </div>
  );
}

function QueuePreferencesPanel(props: {
  settings: PrQueueSettings;
  saving: boolean;
  onSave: (patch: UpdatePrQueueSettingsInput) => void;
}) {
  const [labelsInput, setLabelsInput] = useState(props.settings.priorityLabels.join(", "));
  const [maxLines, setMaxLines] = useState(String(props.settings.quickWinMaxLines));
  const [maxFiles, setMaxFiles] = useState(String(props.settings.quickWinMaxFiles));

  useEffect(() => {
    setLabelsInput(props.settings.priorityLabels.join(", "));
    setMaxLines(String(props.settings.quickWinMaxLines));
    setMaxFiles(String(props.settings.quickWinMaxFiles));
  }, [
    props.settings.priorityLabels,
    props.settings.quickWinMaxLines,
    props.settings.quickWinMaxFiles,
  ]);

  function handleSaveThresholds(e: React.FormEvent) {
    e.preventDefault();
    const parsedLines = Math.max(10, Math.min(2000, Number.parseInt(maxLines, 10) || 100));
    const parsedFiles = Math.max(1, Math.min(50, Number.parseInt(maxFiles, 10) || 4));
    const parsedLabels = labelsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);
    props.onSave({
      priorityLabels: parsedLabels,
      quickWinMaxLines: parsedLines,
      quickWinMaxFiles: parsedFiles,
    });
  }

  return (
    <form
      onSubmit={handleSaveThresholds}
      className="space-y-3 rounded-md border border-border-subtle bg-surface-card p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink-primary">Ranking rules</span>
        <button
          type="button"
          disabled={props.saving}
          onClick={() => props.onSave({ enabled: false })}
          className={QUIET_BUTTON}
        >
          Turn off queue
        </button>
      </div>
      <div className="space-y-1">
        <label htmlFor="pr-queue-priority-labels" className="block text-ink-secondary">
          Priority labels (boosted into Unblock & urgent, comma-separated)
        </label>
        <input
          id="pr-queue-priority-labels"
          type="text"
          value={labelsInput}
          onChange={(e) => setLabelsInput(e.target.value)}
          className="w-full rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1.5 text-xs text-ink-primary"
        />
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-ink-secondary">
          <span className="block">Quick win max lines</span>
          <input
            type="number"
            min={10}
            max={2000}
            value={maxLines}
            onChange={(e) => setMaxLines(e.target.value)}
            className="w-24 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1.5 text-xs text-ink-primary"
          />
        </label>
        <label className="space-y-1 text-ink-secondary">
          <span className="block">Quick win max files</span>
          <input
            type="number"
            min={1}
            max={50}
            value={maxFiles}
            onChange={(e) => setMaxFiles(e.target.value)}
            className="w-20 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1.5 text-xs text-ink-primary"
          />
        </label>
        <div className="flex items-center gap-2 pb-1">
          <Switch
            label="Keep drafts in Not ready yet"
            checked={props.settings.excludeDraftsFromReady}
            disabled={props.saving}
            onChange={(next) => props.onSave({ excludeDraftsFromReady: next })}
          />
          <span className="text-ink-secondary">Keep drafts out of Ready</span>
        </div>
        <button type="submit" disabled={props.saving} className={`${SECONDARY_BUTTON} ml-auto`}>
          {props.saving ? "Saving…" : "Save rules"}
        </button>
      </div>
    </form>
  );
}

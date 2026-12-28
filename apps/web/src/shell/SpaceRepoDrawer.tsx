import type {
  Item,
  SpaceGitDiffBucket,
  SpaceGitDiffStatFile,
  SpaceGitStatus,
  SpaceGitWorktree,
} from "@b4work/contracts";
import { formatLastSignLabel } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useCopyText } from "../lib/useCopyText.ts";
import { invalidateWorkspaceItemQueries } from "../lib/useItemMutations.ts";

export function matchesWorktreeBranch(agentRef: string | null, branch: string | null): boolean {
  if (!agentRef || !branch) return false;
  const trimmedRef = agentRef.trim();
  const trimmedBranch = branch.trim();
  if (!trimmedRef || !trimmedBranch) return false;
  const withoutPrefix = trimmedRef.replace(/^(?:branch|worktree)(?:\s*:\s*|\s+)/i, "").trim();
  if (!withoutPrefix) return false;
  const normalizedRef = withoutPrefix
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
  return normalizedRef === trimmedBranch;
}

/** Shortens a long file path in the middle so the filename at the end stays readable. */
export function truncateMiddlePath(filePath: string, maxLength = 42): string {
  if (filePath.length <= maxLength) return filePath;
  const slash = filePath.includes("/") ? "/" : filePath.includes("\\") ? "\\" : null;
  if (!slash) {
    const keepEnd = Math.max(1, Math.ceil((maxLength - 1) * 0.6));
    const keepStart = Math.max(0, maxLength - 1 - keepEnd);
    return `${filePath.slice(0, keepStart)}…${filePath.slice(filePath.length - keepEnd)}`;
  }

  const parts = filePath.split(slash);
  const fileName = parts[parts.length - 1] ?? "";
  const first = parts[0] ?? "";
  const ellipsis = `${slash}…${slash}`;

  if (parts.length >= 3 && first.length + ellipsis.length + fileName.length <= maxLength) {
    let tail = fileName;
    for (let i = parts.length - 2; i >= 1; i -= 1) {
      const candidate = `${parts[i]}${slash}${tail}`;
      if (first.length + ellipsis.length + candidate.length <= maxLength) {
        tail = candidate;
      } else {
        break;
      }
    }
    return `${first}${ellipsis}${tail}`;
  }

  const suffix = `…${slash}${fileName}`;
  if (suffix.length <= maxLength) {
    const prefixRoom = maxLength - suffix.length;
    if (prefixRoom >= 4) {
      return `${filePath.slice(0, prefixRoom)}${suffix}`;
    }
    return suffix;
  }

  const available = Math.max(3, maxLength - 2);
  const keepEnd = Math.max(1, Math.ceil((available - 1) * 0.65));
  const keepStart = Math.max(0, available - 1 - keepEnd);
  return `…${slash}${fileName.slice(0, keepStart)}…${fileName.slice(fileName.length - keepEnd)}`;
}

function formatCheckedAt(iso: string | undefined, now: Date): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const relative = formatLastSignLabel(iso, now);
  if (relative === "just now" || relative === "yesterday" || relative.endsWith(" ago")) {
    return `Checked ${relative}`;
  }
  return `Checked on ${relative}`;
}

function formatCommitDate(iso: string | undefined, now: Date): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  return formatLastSignLabel(iso, now);
}

function formatDiffBucketCounts(bucket: SpaceGitDiffBucket | undefined): string {
  if (!bucket || bucket.filesChanged === 0) return "";
  if (bucket.insertions > 0 || bucket.deletions > 0) {
    return ` (+${bucket.insertions}/-${bucket.deletions})`;
  }
  if (bucket.files.length > 0 && bucket.files.every((f) => f.binary)) {
    return " (binary)";
  }
  return "";
}

const FILE_STATUS_STYLE: Record<SpaceGitStatus["changedFiles"][number]["status"], string> = {
  staged: "bg-emerald-500/15 text-emerald-300",
  modified: "bg-amber-500/15 text-amber-200",
  untracked: "bg-sky-500/15 text-sky-300",
  renamed: "bg-indigo-500/15 text-indigo-200",
  conflicted: "bg-red-500/20 text-red-300",
};

const FILE_STATUS_LABEL: Record<SpaceGitStatus["changedFiles"][number]["status"], string> = {
  staged: "Staged",
  modified: "Modified",
  untracked: "Untracked",
  renamed: "Renamed",
  conflicted: "Conflicted",
};

export function SpaceRepoBar(props: {
  spaceId: string;
  repoPath: string;
  agentsEnabled?: boolean;
  /** Where the folder can be changed. */
  settingsPath: string;
  onOpenItem: (itemId: string) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const copyText = useCopyText();
  const [expanded, setExpanded] = useState(false);

  const repoQuery = useQuery({
    queryKey: queryKeys.spaceRepo(props.spaceId, props.repoPath),
    queryFn: () => api.getSpaceRepo(props.spaceId),
    staleTime: 10_000,
    refetchOnWindowFocus: "always",
  });

  const refetchRepoRef = useRef(repoQuery.refetch);
  refetchRepoRef.current = repoQuery.refetch;

  // Also refresh on window focus (not only tab visibilitychange) so side-by-side terminal work shows up right away.
  useEffect(() => {
    const onWindowFocus = () => {
      void refetchRepoRef.current({ cancelRefetch: false });
    };
    window.addEventListener("focus", onWindowFocus);
    return () => window.removeEventListener("focus", onWindowFocus);
  }, []);

  const linkedItemsKey = useMemo(
    () => [...queryKeys.spaceItems(props.spaceId), "branch-links"] as const,
    [props.spaceId],
  );

  const createBranchTask = useMutation({
    mutationFn: (wt: SpaceGitWorktree) => {
      if (!wt.branch) {
        throw new Error("Cannot track a worktree without a branch.");
      }
      return api.createItem({
        spaceId: props.spaceId,
        type: "task",
        title: `Work on ${wt.branch}`,
        agentRef: wt.branch,
      });
    },
    onSuccess: ({ item }) => {
      queryClient.setQueryData<Awaited<ReturnType<typeof api.listItems>>>(
        linkedItemsKey,
        (prev) => {
          if (!prev) {
            return { items: [item], total: 1, hasMore: false, subtaskCounts: {} };
          }
          if (prev.items.some((existing) => existing.id === item.id)) return prev;
          return { ...prev, items: [item, ...prev.items], total: prev.total + 1 };
        },
      );
      invalidateWorkspaceItemQueries(queryClient);
      toast.push({
        tone: "success",
        message: `Created "${item.title}"`,
        actionLabel: "Open",
        onAction: () => props.onOpenItem(item.id),
      });
    },
  });

  const repo = repoQuery.data?.repo;

  // Lightweight branch-linked items query ONLY when drawer is expanded & repo available.
  // Separate key from `spaceRepo` so task edits never re-spawn git subprocesses!
  const linkedItemsQuery = useQuery({
    queryKey: linkedItemsKey,
    queryFn: () =>
      api.listItems({
        spaceId: props.spaceId,
        hasAgentRef: true,
        includeCompleted: false,
        limit: 200,
      }),
    enabled: expanded && Boolean(repo?.available),
    staleTime: 15_000,
  });

  const branchLinkedItems = linkedItemsQuery.data?.items ?? [];

  const [nowMs, setNowMs] = useState(() => Date.now());
  const checkedAt = repo?.checkedAt;
  useEffect(() => {
    if (!checkedAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [checkedAt]);

  const fileDiffMap = useMemo(() => {
    const map = new Map<string, SpaceGitDiffStatFile>();
    const ds = repo?.diffSummary;
    if (!ds) return map;
    for (const f of [...ds.staged.files, ...ds.unstaged.files]) {
      const prev = map.get(f.path);
      if (prev) {
        map.set(f.path, {
          path: f.path,
          insertions: prev.insertions + f.insertions,
          deletions: prev.deletions + f.deletions,
          binary: prev.binary || f.binary,
        });
      } else {
        map.set(f.path, f);
      }
    }
    return map;
  }, [repo?.diffSummary]);

  function toggleExpanded() {
    const next = !expanded;
    setExpanded(next);
    if (next) {
      void repoQuery.refetch({ cancelRefetch: false });
      if (linkedItemsQuery.isFetched) {
        void linkedItemsQuery.refetch({ cancelRefetch: false });
      }
    }
  }

  if (repoQuery.isLoading) {
    return (
      <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface-card px-2.5 py-0.5 text-xs text-ink-secondary">
        <GitBranch className="h-3.5 w-3.5 animate-pulse text-ink-muted" />
        <span>Looking at the project folder…</span>
      </div>
    );
  }

  if (repoQuery.isError || !repo || !repo.available) {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-xs text-amber-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{repo?.error ?? "Could not look at the project folder."}</span>
        </span>
        {repoQuery.isError && (
          <button
            type="button"
            onClick={() => void repoQuery.refetch()}
            className="text-xs font-medium text-ink-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            Try again
          </button>
        )}
        <Link
          to={props.settingsPath}
          className="text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          Change the folder
        </Link>
      </div>
    );
  }

  const now = new Date(nowMs);
  const checkedLabel = formatCheckedAt(repo.checkedAt, now);
  const branchLabel = repo.unborn
    ? repo.branch
      ? `${repo.branch} · No commits yet`
      : "No commits yet"
    : repo.detached
      ? `At commit ${repo.headShort ?? "HEAD"}`
      : (repo.branch ?? "HEAD");

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={toggleExpanded}
          className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-full border border-border-subtle bg-surface-elevated px-2.5 py-1 text-xs text-ink-primary transition hover:border-border-strong hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-ink-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-ink-muted" />
          )}
          <GitBranch className="h-3.5 w-3.5 text-indigo-300" />
          <span
            className="max-w-48 truncate font-mono text-xs font-medium"
            title={repo.unborn ? "There are no commits in it yet." : branchLabel}
          >
            {branchLabel}
          </span>
          {repo.dirty ? (
            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[0.6875rem] font-medium text-amber-200">
              {repo.totalChangedFiles} changed
            </span>
          ) : (
            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[0.6875rem] font-medium text-emerald-300">
              clean
            </span>
          )}
          {repo.ahead > 0 && (
            <span
              className="font-mono text-xs text-emerald-300"
              title={`${countOf(repo.ahead, "commit")} ahead`}
            >
              <span aria-hidden="true">↑{repo.ahead}</span>
              <span className="sr-only">{countOf(repo.ahead, "commit")} ahead</span>
            </span>
          )}
          {repo.behind > 0 && (
            <span
              className="font-mono text-xs text-amber-200"
              title={`${countOf(repo.behind, "commit")} behind`}
            >
              <span aria-hidden="true">↓{repo.behind}</span>
              <span className="sr-only">{countOf(repo.behind, "commit")} behind</span>
            </span>
          )}
          {repo.worktrees.length > 1 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-card px-1.5 py-0.5 text-[0.6875rem] text-ink-secondary">
              <FolderGit2 className="h-3 w-3" />
              {repo.worktrees.length} worktrees
            </span>
          )}
        </button>

        <button
          type="button"
          aria-label="Check folder again"
          title="Check folder again"
          disabled={repoQuery.isFetching}
          onClick={() => void repoQuery.refetch()}
          className="rounded-full border border-border-subtle bg-surface-elevated p-1.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${repoQuery.isFetching ? "animate-spin" : ""}`} />
        </button>

        {checkedLabel && (
          <span className="text-xs text-ink-muted" title={formatMoment(repo.checkedAt)}>
            {checkedLabel}
          </span>
        )}
      </div>

      {expanded && (
        <div className="grid grid-cols-1 gap-3.5 rounded-lg border border-border-subtle bg-surface-elevated p-3.5 text-xs md:grid-cols-2">
          {/* Worktrees & Changed files */}
          <div className="min-w-0 space-y-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-xs font-semibold text-ink-secondary">
                  <FolderGit2 className="h-3.5 w-3.5" />
                  Worktrees ({repo.worktrees.length})
                </h2>
                {repo.repoName && (
                  <span className="truncate font-mono text-xs text-ink-muted" title={repo.repoName}>
                    {repo.repoName}
                  </span>
                )}
              </div>
              {repo.worktrees.length === 0 ? (
                <p className="text-xs text-ink-secondary">No worktrees found.</p>
              ) : (
                <ul
                  aria-label="Worktrees"
                  className="divide-y divide-border-subtle/70 rounded-md border border-border-subtle bg-surface-base/50"
                >
                  {repo.worktrees.map((wt) => {
                    const matchedItems: Item[] = wt.branch
                      ? branchLinkedItems.filter((it) =>
                          matchesWorktreeBranch(it.agentRef, wt.branch),
                        )
                      : [];
                    const wtLabel =
                      wt.branch ??
                      (wt.isDetached ? `At commit ${wt.headShort ?? "HEAD"}` : wt.name);
                    const canTrack =
                      Boolean(wt.branch) &&
                      !wt.isBare &&
                      !wt.isDetached &&
                      !linkedItemsQuery.isPending &&
                      matchedItems.length === 0;
                    const copyValue = wt.branch ?? wt.headShort;
                    const copyIsBranch = Boolean(wt.branch);

                    return (
                      <li
                        key={`${wt.displayPath}-${wt.branch ?? wt.headShort ?? wt.name}`}
                        className="space-y-1.5 px-2.5 py-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="truncate font-mono text-xs font-medium text-ink-primary"
                                title={wtLabel}
                              >
                                {wtLabel}
                              </span>
                              {wt.isCurrent && (
                                <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[0.6875rem] font-medium text-indigo-200">
                                  Current
                                </span>
                              )}
                              {wt.isMain && !wt.isCurrent && (
                                <span className="rounded bg-surface-card px-1.5 py-0.5 text-[0.6875rem] text-ink-secondary">
                                  Main
                                </span>
                              )}
                              {wt.isLocked && (
                                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.6875rem] text-amber-200">
                                  Locked
                                </span>
                              )}
                              {wt.isPrunable && (
                                <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[0.6875rem] text-red-300">
                                  Prunable
                                </span>
                              )}
                            </div>
                            <div
                              className="truncate font-mono text-xs text-ink-muted"
                              title={wt.displayPath}
                            >
                              {truncateMiddlePath(wt.displayPath)}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {copyValue && (
                              <button
                                type="button"
                                onClick={() =>
                                  void copyText(
                                    copyValue,
                                    copyIsBranch
                                      ? `the branch "${copyValue}"`
                                      : `the commit ${copyValue}`,
                                    `It is ${copyValue}.`,
                                  )
                                }
                                aria-label={
                                  copyIsBranch
                                    ? `Copy branch ${copyValue}`
                                    : `Copy commit ${copyValue}`
                                }
                                title={
                                  copyIsBranch
                                    ? `Copy branch “${copyValue}”`
                                    : `Copy commit ${copyValue}`
                                }
                                className="inline-flex shrink-0 items-center justify-center rounded border border-border-subtle bg-surface-card p-1 text-ink-secondary hover:border-accent hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                <Copy className="h-3 w-3" />
                              </button>
                            )}
                            {canTrack && wt.branch && (
                              <button
                                type="button"
                                disabled={createBranchTask.isPending}
                                onClick={() => createBranchTask.mutate(wt)}
                                aria-label={`Track ${wt.branch}`}
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-border-subtle bg-surface-card px-2 py-0.5 text-xs font-medium text-ink-secondary hover:border-accent hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                              >
                                <Plus className="h-3 w-3" />
                                Track
                              </button>
                            )}
                          </div>
                        </div>
                        {matchedItems.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {matchedItems.slice(0, 4).map((it) => (
                              <button
                                key={it.id}
                                type="button"
                                title={it.title}
                                onClick={() => props.onOpenItem(it.id)}
                                className="inline-flex max-w-56 items-center gap-1.5 rounded-full border border-border-subtle bg-surface-card px-2 py-0.5 text-xs text-ink-primary hover:border-accent hover:text-indigo-200 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                {it.waitingOn === "me" && (
                                  <span
                                    role="img"
                                    aria-label="Needs me"
                                    title="Needs me"
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                                  />
                                )}
                                {it.waitingOn === "agent" && props.agentsEnabled !== false && (
                                  <span
                                    role="img"
                                    aria-label="With an agent"
                                    title="With an agent"
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-400"
                                  />
                                )}
                                <span className="truncate">{it.title}</span>
                              </button>
                            ))}
                            {matchedItems.length > 4 && (
                              <span className="text-xs text-ink-muted">
                                +{matchedItems.length - 4} more
                              </span>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Changed files */}
            {repo.totalChangedFiles > 0 && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <h3 className="text-xs font-semibold text-ink-secondary">
                    Changed files ({repo.totalChangedFiles})
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[0.6875rem]">
                    {repo.stagedCount > 0 && (
                      <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300">
                        Staged: {repo.stagedCount}
                        {formatDiffBucketCounts(repo.diffSummary?.staged)}
                      </span>
                    )}
                    {repo.unstagedCount > 0 && (
                      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-200">
                        Unstaged: {repo.unstagedCount}
                        {formatDiffBucketCounts(repo.diffSummary?.unstaged)}
                      </span>
                    )}
                    {repo.untrackedCount > 0 && (
                      <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-sky-300">
                        Untracked: {repo.untrackedCount}
                      </span>
                    )}
                  </div>
                </div>
                <ul
                  aria-label="Changed files"
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region with no focusable children must be keyboard-focusable (axe scrollable-region-focusable)
                  tabIndex={0}
                  className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border border-border-subtle bg-surface-base/50 p-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {repo.changedFiles.map((f) => {
                    const diffStat = fileDiffMap.get(f.path);
                    return (
                      <li
                        key={`${f.status}:${f.path}`}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-ink-primary"
                          title={f.path}
                        >
                          {truncateMiddlePath(f.path)}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {diffStat &&
                            (diffStat.binary ? (
                              <span className="font-mono text-[0.6875rem] text-ink-muted">
                                binary
                              </span>
                            ) : (
                              <span className="font-mono text-[0.6875rem] tabular-nums">
                                <span className="text-emerald-300">+{diffStat.insertions}</span>{" "}
                                <span className="text-red-300">-{diffStat.deletions}</span>
                              </span>
                            ))}
                          <span
                            className={`rounded px-1.5 py-0.5 text-[0.6875rem] font-medium ${FILE_STATUS_STYLE[f.status]}`}
                          >
                            {FILE_STATUS_LABEL[f.status]}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {repo.totalChangedFiles > repo.changedFiles.length && (
                  <p className="text-xs text-ink-muted">
                    +{repo.totalChangedFiles - repo.changedFiles.length} more files
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Recent commits */}
          <div className="min-w-0 space-y-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold text-ink-secondary">
              <GitCommitHorizontal className="h-3.5 w-3.5" />
              Recent commits ({repo.recentCommits.length})
            </h2>
            {repo.recentCommits.length === 0 ? (
              <p className="text-xs text-ink-secondary">There are no commits in it yet.</p>
            ) : (
              <ul
                aria-label="Recent commits"
                className="divide-y divide-border-subtle/70 rounded-md border border-border-subtle bg-surface-base/50"
              >
                {repo.recentCommits.map((c) => {
                  const commitDate = formatCommitDate(c.authoredAt, now);
                  return (
                    <li key={c.hash} className="flex items-start gap-2 px-2.5 py-2">
                      <span className="mt-0.5 shrink-0 rounded bg-surface-card px-1.5 py-0.5 font-mono text-[0.6875rem] text-indigo-300">
                        {c.shortHash}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p
                          className="truncate text-xs font-medium text-ink-primary"
                          title={c.subject}
                        >
                          {c.subject}
                        </p>
                        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-ink-muted">
                          <span className="truncate">{c.authorName}</span>
                          {commitDate && (
                            <>
                              <span aria-hidden="true">·</span>
                              <time dateTime={c.authoredAt} title={formatMoment(c.authoredAt)}>
                                {commitDate}
                              </time>
                            </>
                          )}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

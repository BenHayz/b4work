import type {
  Item,
  SpaceGitDiffStatFile,
  SpaceGitStatus,
  SpaceGitWorktree,
} from "@b4work/contracts";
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
import { useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { invalidateWorkspaceItemQueries } from "../lib/useItemMutations.ts";

export function matchesWorktreeBranch(agentRef: string | null, branch: string | null): boolean {
  if (!agentRef || !branch) return false;
  const trimmedRef = agentRef.trim();
  const trimmedBranch = branch.trim();
  if (!trimmedRef || !trimmedBranch) return false;
  const normalizedRef = trimmedRef
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
  return normalizedRef === trimmedBranch;
}

const FILE_STATUS_STYLE: Record<SpaceGitStatus["changedFiles"][number]["status"], string> = {
  staged: "bg-emerald-500/15 text-emerald-300",
  modified: "bg-amber-500/15 text-amber-200",
  untracked: "bg-sky-500/15 text-sky-300",
  renamed: "bg-indigo-500/15 text-indigo-200",
  conflicted: "bg-red-500/20 text-red-300",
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
  const [expanded, setExpanded] = useState(false);

  function handleCopyBranch(branchName: string) {
    if (!navigator.clipboard?.writeText) {
      toast.push({ tone: "info", message: "Clipboard unavailable in this browser" });
      return;
    }
    void navigator.clipboard.writeText(branchName).then(
      () => {
        toast.push({ tone: "success", message: `Copied branch "${branchName}"` });
      },
      () => {
        toast.push({ tone: "error", message: "Could not copy branch to clipboard" });
      },
    );
  }

  const repoQuery = useQuery({
    queryKey: queryKeys.spaceRepo(props.spaceId, props.repoPath),
    queryFn: () => api.getSpaceRepo(props.spaceId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const createBranchTask = useMutation({
    mutationFn: (wt: SpaceGitWorktree) => {
      const refLabel = wt.branch ?? wt.headShort ?? wt.name;
      return api.createItem({
        spaceId: props.spaceId,
        type: "task",
        title: `Work on ${refLabel}`,
        agentRef: refLabel,
      });
    },
    onSuccess: ({ item }) => {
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
    queryKey: [...queryKeys.spaceItems(props.spaceId), "branch-links"],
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

  if (repoQuery.isLoading) {
    return (
      <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface-card px-2.5 py-0.5 text-[11px] text-ink-secondary">
        <GitBranch className="h-3 w-3 animate-pulse text-ink-muted" />
        <span>Looking at the project folder…</span>
      </div>
    );
  }

  if (repoQuery.isError || !repo || !repo.available) {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] text-amber-200">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span>{repo?.error ?? "Could not look at the project folder."}</span>
        </span>
        {repoQuery.isError && (
          <button
            type="button"
            onClick={() => void repoQuery.refetch()}
            className="text-[11px] font-medium text-ink-primary hover:underline"
          >
            Try again
          </button>
        )}
        <Link to={props.settingsPath} className="text-[11px] text-link hover:underline">
          Change the folder
        </Link>
      </div>
    );
  }

  const branchLabel = repo.unborn
    ? `${repo.branch ?? "main"} (unborn)`
    : repo.detached
      ? `detached @${repo.headShort ?? "HEAD"}`
      : (repo.branch ?? "HEAD");

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-full border border-border-subtle bg-surface-elevated px-2.5 py-1 text-xs text-ink-primary transition hover:border-border-strong hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          {expanded ? (
            <ChevronDown className="h-3 w-3 text-ink-muted" />
          ) : (
            <ChevronRight className="h-3 w-3 text-ink-muted" />
          )}
          <GitBranch className="h-3.5 w-3.5 text-indigo-300" />
          <span className="max-w-44 truncate font-mono text-[11px] font-medium">{branchLabel}</span>
          {repo.dirty ? (
            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
              {repo.totalChangedFiles} changed
            </span>
          ) : (
            <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
              clean
            </span>
          )}
          {repo.ahead > 0 && (
            <span className="font-mono text-[10px] text-emerald-300" title="Commits ahead">
              ↑{repo.ahead}
            </span>
          )}
          {repo.behind > 0 && (
            <span className="font-mono text-[10px] text-amber-200" title="Commits behind">
              ↓{repo.behind}
            </span>
          )}
          {repo.worktrees.length > 1 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-card px-1.5 py-0.5 text-[10px] text-ink-secondary">
              <FolderGit2 className="h-2.5 w-2.5" />
              {repo.worktrees.length} worktrees
            </span>
          )}
        </button>

        <button
          type="button"
          aria-label="Refresh git status"
          disabled={repoQuery.isFetching}
          onClick={() => void repoQuery.refetch()}
          className="rounded-full border border-border-subtle bg-surface-elevated p-1 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${repoQuery.isFetching ? "animate-spin" : ""}`} />
        </button>
      </div>

      {expanded && (
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-border-subtle bg-surface-elevated p-3.5 text-xs md:grid-cols-2">
          {/* Worktrees */}
          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                <FolderGit2 className="h-3.5 w-3.5" />
                Worktrees ({repo.worktrees.length})
              </h2>
              {repo.repoName && (
                <span className="font-mono text-[10px] text-ink-muted">{repo.repoName}</span>
              )}
            </div>
            {repo.worktrees.length === 0 ? (
              <p className="text-ink-secondary">No worktrees reported.</p>
            ) : (
              <div className="divide-y divide-border-subtle/70 rounded-md border border-border-subtle bg-surface-base/50">
                {repo.worktrees.map((wt) => {
                  const matchedItems: Item[] = wt.branch
                    ? branchLinkedItems.filter((it) =>
                        matchesWorktreeBranch(it.agentRef, wt.branch),
                      )
                    : [];
                  return (
                    <div
                      key={`${wt.displayPath}-${wt.branch ?? wt.headShort ?? wt.name}`}
                      className="space-y-1.5 px-2.5 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-mono text-[11px] font-medium text-ink-primary">
                              {wt.branch ??
                                (wt.isDetached ? `detached @${wt.headShort ?? ""}` : wt.name)}
                            </span>
                            {wt.isCurrent && (
                              <span className="rounded bg-accent/20 px-1 py-0.5 text-[9px] font-medium uppercase text-indigo-200">
                                current
                              </span>
                            )}
                            {wt.isMain && !wt.isCurrent && (
                              <span className="rounded bg-surface-card px-1 py-0.5 text-[9px] uppercase text-ink-secondary">
                                main
                              </span>
                            )}
                            {wt.isLocked && (
                              <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[9px] uppercase text-amber-200">
                                locked
                              </span>
                            )}
                            {wt.isPrunable && (
                              <span className="rounded bg-red-500/15 px-1 py-0.5 text-[9px] uppercase text-red-300">
                                prunable
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10px] text-ink-muted">
                            {wt.displayPath}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {(wt.branch ?? wt.headShort) && (
                            <button
                              type="button"
                              onClick={() => handleCopyBranch(wt.branch ?? wt.headShort ?? wt.name)}
                              aria-label={`Copy branch ${wt.branch ?? wt.headShort ?? wt.name}`}
                              title={`Copy branch "${wt.branch ?? wt.headShort ?? wt.name}"`}
                              className="inline-flex shrink-0 items-center justify-center rounded border border-border-subtle bg-surface-card p-1 text-ink-secondary hover:border-accent hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              <Copy className="h-2.5 w-2.5" />
                            </button>
                          )}
                          {!wt.isBare && (
                            <button
                              type="button"
                              disabled={createBranchTask.isPending}
                              onClick={() => createBranchTask.mutate(wt)}
                              aria-label={`Create task for branch ${wt.branch ?? wt.name}`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-border-subtle bg-surface-card px-2 py-0.5 text-[10px] font-medium text-ink-secondary hover:border-accent hover:text-ink-primary disabled:opacity-50"
                            >
                              <Plus className="h-2.5 w-2.5" />
                              Track
                            </button>
                          )}
                        </div>
                      </div>
                      {matchedItems.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                          {matchedItems.slice(0, 4).map((it) => (
                            <button
                              key={it.id}
                              type="button"
                              onClick={() => props.onOpenItem(it.id)}
                              className="inline-flex max-w-48 items-center gap-1 rounded-full border border-border-subtle bg-surface-card px-2 py-0.5 text-[10px] text-ink-primary hover:border-accent hover:text-indigo-200"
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
                            <span className="text-[10px] text-ink-muted">
                              +{matchedItems.length - 4} more
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Working Tree Changes */}
            {repo.totalChangedFiles > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
                    Working Tree ({repo.totalChangedFiles})
                  </h3>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                    {repo.stagedCount > 0 && (
                      <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300">
                        Staged: {repo.stagedCount}
                        {repo.diffSummary && repo.diffSummary.staged.filesChanged > 0
                          ? ` (+${repo.diffSummary.staged.insertions}/-${repo.diffSummary.staged.deletions})`
                          : ""}
                      </span>
                    )}
                    {repo.unstagedCount > 0 && (
                      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-200">
                        Unstaged: {repo.unstagedCount}
                        {repo.diffSummary && repo.diffSummary.unstaged.filesChanged > 0
                          ? ` (+${repo.diffSummary.unstaged.insertions}/-${repo.diffSummary.unstaged.deletions})`
                          : ""}
                      </span>
                    )}
                    {repo.untrackedCount > 0 && (
                      <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-sky-300">
                        Untracked: {repo.untrackedCount}
                      </span>
                    )}
                  </div>
                </div>
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-border-subtle bg-surface-base/50 p-2">
                  {repo.changedFiles.map((f) => {
                    const diffStat = fileDiffMap.get(f.path);
                    return (
                      <div
                        key={`${f.status}:${f.path}`}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-ink-primary">
                          {f.path}
                        </span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {diffStat &&
                            (diffStat.binary ? (
                              <span className="font-mono text-[10px] text-ink-muted">bin</span>
                            ) : (
                              <span className="font-mono text-[10px] tabular-nums">
                                <span className="text-emerald-300">+{diffStat.insertions}</span>{" "}
                                <span className="text-red-300">-{diffStat.deletions}</span>
                              </span>
                            ))}
                          <span
                            className={`rounded px-1 py-0.5 text-[9px] font-medium uppercase ${FILE_STATUS_STYLE[f.status]}`}
                          >
                            {f.status}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                  {repo.totalChangedFiles > repo.changedFiles.length && (
                    <p className="pt-0.5 text-[10px] text-ink-muted">
                      +{repo.totalChangedFiles - repo.changedFiles.length} more files
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Recent Commits */}
          <div className="min-w-0 space-y-2">
            <h2 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
              <GitCommitHorizontal className="h-3.5 w-3.5" />
              Recent Commits ({repo.recentCommits.length})
            </h2>
            {repo.recentCommits.length === 0 ? (
              <p className="text-ink-secondary">No commits yet in this repository.</p>
            ) : (
              <div className="divide-y divide-border-subtle/70 rounded-md border border-border-subtle bg-surface-base/50">
                {repo.recentCommits.slice(0, 6).map((c) => (
                  <div key={c.hash} className="flex items-start gap-2 px-2.5 py-1.5">
                    <span className="mt-0.5 shrink-0 rounded bg-surface-card px-1 py-0.5 font-mono text-[10px] text-indigo-300">
                      {c.shortHash}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[11px] font-medium text-ink-primary">
                        {c.subject}
                      </p>
                      <p className="text-[10px] text-ink-muted">{c.authorName}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

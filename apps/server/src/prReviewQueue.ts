import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  cleanLine,
  extractGithubRepoFromRemote,
  normalizePrQueueUrl,
  type PrQueueCiState,
  type PrQueueInvolvement,
  type PrQueueMergeable,
  type PrQueueRawPullRequest,
  type PrQueueReviewDecision,
  type PrQueueScope,
  type PrQueueSettings,
  type PrQueueSnapshot,
  type PrQueueSnoozeInput,
  type PrQueueSpaceMatch,
  type PrQueueT3Overlay,
  rankPrReviewQueue,
  type UpdatePrQueueSettingsInput,
} from "@b4work/contracts";
import {
  type B4WorkCore,
  B4WorkError,
  defaultGitRunner,
  formatGithubSyncError,
  type GitCommandRunner,
  type GithubQueryRunner,
  getPrQueueSettings,
  getPrQueueSnoozes,
  type MutationOptions,
  prunePrQueueSnoozes,
  resolveSafeRepoPath,
  setPrQueueSnooze,
  updatePrQueueSettings,
} from "@b4work/core";
import { z } from "zod";
import type { T3Work } from "./t3Work.ts";

const execFileAsync = promisify(execFile);

const GH_GRAPHQL_LIMIT = 100;
const QUEUE_CACHE_TTL_MS = 90_000;
const REMOTE_CACHE_TTL_MS = 5 * 60_000;

const PR_REVIEW_QUEUE_GRAPHQL = `
query($reviewQuery: String!, $authoredQuery: String!, $includeReview: Boolean!, $includeAuthored: Boolean!) {
  viewer { login }
  reviewRequested: search(query: $reviewQuery, type: ISSUE, first: ${GH_GRAPHQL_LIMIT}) @include(if: $includeReview) {
    issueCount
    nodes { ...PrFields }
  }
  authored: search(query: $authoredQuery, type: ISSUE, first: ${GH_GRAPHQL_LIMIT}) @include(if: $includeAuthored) {
    issueCount
    nodes { ...PrFields }
  }
}

fragment PrFields on PullRequest {
  url
  number
  title
  isDraft
  createdAt
  updatedAt
  additions
  deletions
  changedFiles
  baseRefName
  headRefName
  mergeable
  mergeStateStatus
  reviewDecision
  author { login }
  repository { nameWithOwner }
  labels(first: 15) { nodes { name color } }
  milestone { title dueOn }
  reviewThreads(first: 50) { totalCount nodes { isResolved isOutdated } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}
`.trim();

const GraphqlPrNodeSchema = z
  .object({
    url: z.string().min(1),
    number: z.number().int().positive(),
    title: z.string().default(""),
    isDraft: z.boolean().optional().default(false),
    createdAt: z.string().default(""),
    updatedAt: z.string().default(""),
    additions: z.number().int().min(0).optional().default(0),
    deletions: z.number().int().min(0).optional().default(0),
    changedFiles: z.number().int().min(0).optional().default(0),
    baseRefName: z.string().optional().default(""),
    headRefName: z.string().optional().default(""),
    mergeable: z.string().nullable().optional(),
    mergeStateStatus: z.string().nullable().optional(),
    reviewDecision: z.string().nullable().optional(),
    author: z
      .object({
        login: z.string().optional(),
      })
      .nullable()
      .optional(),
    repository: z
      .object({
        nameWithOwner: z.string().optional(),
      })
      .nullable()
      .optional(),
    labels: z
      .object({
        nodes: z
          .array(
            z
              .object({
                name: z.string(),
                color: z.string().nullable().optional(),
              })
              .nullable(),
          )
          .optional(),
      })
      .nullable()
      .optional(),
    milestone: z
      .object({
        title: z.string().optional(),
        dueOn: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    reviewThreads: z
      .object({
        totalCount: z.number().int().min(0).optional(),
        nodes: z
          .array(
            z
              .object({
                isResolved: z.boolean().optional(),
                isOutdated: z.boolean().optional(),
              })
              .nullable(),
          )
          .optional(),
      })
      .nullable()
      .optional(),
    commits: z
      .object({
        nodes: z
          .array(
            z
              .object({
                commit: z
                  .object({
                    statusCheckRollup: z
                      .object({
                        state: z.string().nullable().optional(),
                      })
                      .nullable()
                      .optional(),
                  })
                  .nullable()
                  .optional(),
              })
              .nullable(),
          )
          .optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();

const GraphqlSearchSchema = z.object({
  issueCount: z.number().int().min(0).optional().default(0),
  nodes: z.array(z.unknown()).optional().default([]),
});

const GraphqlResponseSchema = z.object({
  data: z
    .object({
      viewer: z
        .object({
          login: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
      reviewRequested: GraphqlSearchSchema.nullable().optional(),
      authored: GraphqlSearchSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string().optional(),
      }),
    )
    .optional(),
});

async function defaultGhGraphqlRunner(args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
    signal,
  });
  return stdout;
}

function mapCiState(raw: string | null | undefined): PrQueueCiState {
  switch ((raw ?? "").toUpperCase()) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

function mapMergeable(raw: string | null | undefined): PrQueueMergeable {
  switch ((raw ?? "").toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    default:
      return "unknown";
  }
}

function mapReviewDecision(raw: string | null | undefined): PrQueueReviewDecision {
  switch ((raw ?? "").toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "REVIEW_REQUIRED":
      return "review_required";
    default:
      return "none";
  }
}

function parseMilestoneDateKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? null;
}

function parseGraphqlPrNode(
  rawNode: unknown,
  involvement: PrQueueInvolvement,
): PrQueueRawPullRequest | null {
  const parsed = GraphqlPrNodeSchema.safeParse(rawNode);
  if (!parsed.success) return null;
  const node = parsed.data;
  const repo = cleanLine(node.repository?.nameWithOwner ?? "") || "github";
  const author = cleanLine(node.author?.login ?? "") || "unknown";
  const rollupState = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  const threadNodes = node.reviewThreads?.nodes ?? [];
  const unresolvedThreads = threadNodes.filter(
    (thread) => thread && !thread.isResolved && !thread.isOutdated,
  ).length;
  const labels = (node.labels?.nodes ?? [])
    .filter((label): label is { name: string; color?: string | null } => Boolean(label?.name))
    .map((label) => ({
      name: cleanLine(label.name),
      color: label.color ? `#${label.color.replace(/^#/, "")}` : null,
    }));

  return {
    url: cleanLine(node.url),
    repo,
    number: node.number,
    title: cleanLine(node.title) || `PR #${node.number}`,
    author,
    involvement,
    isDraft: Boolean(node.isDraft),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt || node.createdAt,
    additions: node.additions,
    deletions: node.deletions,
    changedFiles: node.changedFiles,
    baseRefName: cleanLine(node.baseRefName),
    headRefName: cleanLine(node.headRefName),
    ciState: mapCiState(rollupState),
    mergeable: mapMergeable(node.mergeable),
    mergeStateStatus: node.mergeStateStatus ? cleanLine(node.mergeStateStatus) : null,
    reviewDecision: mapReviewDecision(node.reviewDecision),
    unresolvedThreads,
    labels,
    milestoneTitle: node.milestone?.title ? cleanLine(node.milestone.title) : null,
    milestoneDueOn: parseMilestoneDateKey(node.milestone?.dueOn),
  };
}

interface UpstreamFetchCache {
  scope: PrQueueScope;
  fetchedAtMs: number;
  fetchedAtIso: string;
  viewerLogin: string | null;
  truncated: boolean;
  totalAvailable: number;
  rawPrs: PrQueueRawPullRequest[];
  t3Connected: boolean;
  t3ByPrUrl: Map<string, PrQueueT3Overlay>;
}

export type PrQueueT3OverlayProvider = (options?: {
  refresh?: boolean;
}) => Promise<{ connected: boolean; byPrUrl: Map<string, PrQueueT3Overlay> }>;

export interface PrReviewQueueService {
  getSettings(): PrQueueSettings;
  updateSettings(patch: UpdatePrQueueSettingsInput, options?: MutationOptions): PrQueueSettings;
  setSnooze(
    input: PrQueueSnoozeInput,
    options?: MutationOptions,
  ): { canonicalUrl: string; until: string | null };
  getQueue(options?: {
    refresh?: boolean;
    dateKey?: string;
    signal?: AbortSignal;
  }): Promise<{ settings: PrQueueSettings; queue: PrQueueSnapshot | null }>;
}

export function createPrReviewQueueService(
  core: B4WorkCore,
  options: {
    runner?: GithubQueryRunner;
    gitRunner?: GitCommandRunner;
    t3Work?: T3Work;
    t3OverlayProvider?: PrQueueT3OverlayProvider;
    nowMs?: () => number;
  } = {},
): PrReviewQueueService {
  const runGh = options.runner ?? defaultGhGraphqlRunner;
  const runGit = options.gitRunner ?? defaultGitRunner;
  const nowMs = options.nowMs ?? (() => Date.now());

  let upstreamCache: UpstreamFetchCache | null = null;
  let inFlight: { scope: PrQueueScope; promise: Promise<UpstreamFetchCache> } | null = null;
  const remoteCache = new Map<string, { repo: string | null; checkedAtMs: number }>();

  async function resolveSpaceByRepo(): Promise<Map<string, PrQueueSpaceMatch>> {
    const map = new Map<string, PrQueueSpaceMatch>();
    const spaces = core.listSpaces();
    const now = nowMs();

    await Promise.all(
      spaces.map(async (space) => {
        if (!space.repoPath?.trim()) return;
        const resolved = resolveSafeRepoPath(space.repoPath);
        if (!resolved.ok) return;
        const cacheKey = resolved.realPath;
        const cached = remoteCache.get(cacheKey);
        let repo: string | null;
        if (cached && now - cached.checkedAtMs < REMOTE_CACHE_TTL_MS) {
          repo = cached.repo;
        } else {
          const res = await runGit(resolved.realPath, ["remote", "get-url", "origin"]).catch(
            () => ({ stdout: "", stderr: "", exitCode: 1 }),
          );
          repo = res.exitCode === 0 ? extractGithubRepoFromRemote(res.stdout) : null;
          remoteCache.set(cacheKey, { repo, checkedAtMs: now });
        }
        if (!repo || map.has(repo)) return;
        const rawTarget =
          typeof space.settings?.targetDate === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(space.settings.targetDate)
            ? space.settings.targetDate
            : null;
        map.set(repo, {
          spaceId: space.id,
          spaceName: space.name,
          spaceSlug: space.slug,
          spaceColor: space.color,
          targetDate: rawTarget,
        });
      }),
    );

    return map;
  }

  async function fetchUpstream(
    scope: PrQueueScope,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<UpstreamFetchCache> {
    const now = nowMs();
    if (
      !refresh &&
      upstreamCache &&
      upstreamCache.scope === scope &&
      now - upstreamCache.fetchedAtMs < QUEUE_CACHE_TTL_MS
    ) {
      return upstreamCache;
    }
    if (!refresh && inFlight && inFlight.scope === scope) {
      return inFlight.promise;
    }

    const promise = (async (): Promise<UpstreamFetchCache> => {
      const includeReview = scope === "both" || scope === "review_requested";
      const includeAuthored = scope === "both" || scope === "authored";
      const ghArgs = [
        "api",
        "graphql",
        "-f",
        `query=${PR_REVIEW_QUEUE_GRAPHQL}`,
        "-f",
        "reviewQuery=is:pr is:open archived:false review-requested:@me",
        "-f",
        "authoredQuery=is:pr is:open archived:false author:@me",
        "-F",
        `includeReview=${includeReview ? "true" : "false"}`,
        "-F",
        `includeAuthored=${includeAuthored ? "true" : "false"}`,
      ];

      const overlayPromise: Promise<{
        connected: boolean;
        byPrUrl: Map<string, PrQueueT3Overlay>;
      }> = options.t3OverlayProvider
        ? options.t3OverlayProvider({ refresh }).catch(() => ({
            connected: false,
            byPrUrl: new Map<string, PrQueueT3Overlay>(),
          }))
        : options.t3Work
          ? options.t3Work.getPrThreadOverlay({ refresh })
          : Promise.resolve({ connected: false, byPrUrl: new Map<string, PrQueueT3Overlay>() });

      let rawStdout: string;
      try {
        rawStdout = await runGh(ghArgs, signal);
      } catch (err) {
        if (signal?.aborted) {
          throw new B4WorkError("CONFLICT", "Pull request refresh stopped during shutdown.");
        }
        throw new B4WorkError("VALIDATION", formatGithubSyncError(err));
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawStdout);
      } catch (err) {
        throw new B4WorkError("VALIDATION", formatGithubSyncError(err));
      }

      const envelope = GraphqlResponseSchema.safeParse(parsedJson);
      if (!envelope.success) {
        throw new B4WorkError("VALIDATION", "B4Work couldn't read GitHub's pull request response.");
      }
      if (!envelope.data.data) {
        const msg = envelope.data.errors?.[0]?.message ?? "GitHub returned an empty response.";
        throw new B4WorkError("VALIDATION", formatGithubSyncError(new Error(msg)));
      }

      const data = envelope.data.data;
      const viewerLogin = data.viewer?.login ? cleanLine(data.viewer.login) : null;
      const byCanonical = new Map<string, PrQueueRawPullRequest>();

      const addNodes = (nodes: readonly unknown[] | undefined, involvement: PrQueueInvolvement) => {
        for (const rawNode of nodes ?? []) {
          const parsed = parseGraphqlPrNode(rawNode, involvement);
          if (!parsed) continue;
          const key = normalizePrQueueUrl(parsed.url) ?? parsed.url.toLowerCase();
          const existing = byCanonical.get(key);
          if (!existing) {
            byCanonical.set(key, parsed);
          } else if (existing.involvement !== parsed.involvement) {
            byCanonical.set(key, { ...existing, involvement: "both" });
          }
        }
      };

      addNodes(data.reviewRequested?.nodes, "review_requested");
      addNodes(data.authored?.nodes, "authored");

      const reviewCount = data.reviewRequested?.issueCount ?? 0;
      const authoredCount = data.authored?.issueCount ?? 0;
      const truncated =
        (includeReview && reviewCount > GH_GRAPHQL_LIMIT) ||
        (includeAuthored && authoredCount > GH_GRAPHQL_LIMIT);
      const totalAvailable = Math.max(byCanonical.size, reviewCount, authoredCount);

      const overlay = await overlayPromise;
      const fetchedAtMs = nowMs();
      const snapshot: UpstreamFetchCache = {
        scope,
        fetchedAtMs,
        fetchedAtIso: new Date(fetchedAtMs).toISOString(),
        viewerLogin,
        truncated,
        totalAvailable,
        rawPrs: [...byCanonical.values()],
        t3Connected: overlay.connected,
        t3ByPrUrl: overlay.byPrUrl,
      };
      upstreamCache = snapshot;
      return snapshot;
    })();

    inFlight = { scope, promise };
    try {
      return await promise;
    } finally {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    }
  }

  return {
    getSettings: () => getPrQueueSettings(core),

    updateSettings(patch, mutationOptions) {
      const prev = getPrQueueSettings(core);
      const next = updatePrQueueSettings(core, patch, mutationOptions);
      if (!next.enabled || prev.scope !== next.scope) {
        upstreamCache = null;
      }
      return next;
    },

    setSnooze(input, mutationOptions) {
      return setPrQueueSnooze(core, input, mutationOptions);
    },

    async getQueue(reqOptions = {}) {
      const settings = getPrQueueSettings(core);
      if (!settings.enabled) {
        return { settings, queue: null };
      }

      const todayKey = reqOptions.dateKey ?? core.todayDateKey();
      const [upstream, spaceByRepo] = await Promise.all([
        fetchUpstream(settings.scope, Boolean(reqOptions.refresh), reqOptions.signal),
        resolveSpaceByRepo(),
      ]);

      const openUrls = new Set(
        upstream.rawPrs.map((pr) => normalizePrQueueUrl(pr.url) ?? pr.url.toLowerCase()),
      );
      const snoozes = upstream.truncated
        ? getPrQueueSnoozes(core, todayKey)
        : prunePrQueueSnoozes(core, { todayKey, openCanonicalUrls: openUrls });

      const { entries, counts } = rankPrReviewQueue(upstream.rawPrs, {
        settings,
        todayKey,
        nowIso: core.nowIso(),
        snoozes,
        t3ByPrUrl: upstream.t3ByPrUrl,
        spaceByRepo,
      });

      return {
        settings,
        queue: {
          fetchedAt: upstream.fetchedAtIso,
          viewerLogin: upstream.viewerLogin,
          t3Connected: upstream.t3Connected,
          truncated: upstream.truncated,
          totalAvailable: upstream.totalAvailable,
          counts,
          entries,
        },
      };
    },
  };
}

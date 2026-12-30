import { z } from "zod";
import { validateItemLinkUrl } from "./itemLinks.ts";

const DateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");

// ---------------------------------------------------------------------------
// Live Read-Only PR Review Queue (Zero-Duplication Ranking & Contracts)
// ---------------------------------------------------------------------------

export const PR_QUEUE_SCOPES = ["both", "review_requested", "authored"] as const;
export const PrQueueScopeSchema = z.enum(PR_QUEUE_SCOPES);
export type PrQueueScope = z.infer<typeof PrQueueScopeSchema>;

export const PrQueueCiStateSchema = z.enum(["success", "pending", "failure", "none"]);
export type PrQueueCiState = z.infer<typeof PrQueueCiStateSchema>;

export const PrQueueReviewDecisionSchema = z.enum([
  "approved",
  "changes_requested",
  "review_required",
  "none",
]);
export type PrQueueReviewDecision = z.infer<typeof PrQueueReviewDecisionSchema>;

export const PrQueueMergeableSchema = z.enum(["mergeable", "conflicting", "unknown"]);
export type PrQueueMergeable = z.infer<typeof PrQueueMergeableSchema>;

export const PrQueueInvolvementSchema = z.enum(["review_requested", "authored", "both"]);
export type PrQueueInvolvement = z.infer<typeof PrQueueInvolvementSchema>;

export const PrQueueBucketSchema = z.enum([
  "unblock",
  "quick_win",
  "deep_review",
  "needs_work",
  "snoozed",
]);
export type PrQueueBucket = z.infer<typeof PrQueueBucketSchema>;

export const DEFAULT_PR_QUEUE_PRIORITY_LABELS = [
  "before release",
  "data loss",
  "security",
  "urgent",
  "hotfix",
  "p0",
  "blocker",
] as const;

export const PrQueueSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  scope: PrQueueScopeSchema.default("both"),
  priorityLabels: z
    .array(z.string().trim().min(1).max(60))
    .max(30)
    .default([...DEFAULT_PR_QUEUE_PRIORITY_LABELS]),
  quickWinMaxLines: z.number().int().min(10).max(2000).default(100),
  quickWinMaxFiles: z.number().int().min(1).max(50).default(4),
  excludeDraftsFromReady: z.boolean().default(true),
});
export type PrQueueSettings = z.infer<typeof PrQueueSettingsSchema>;

export const DEFAULT_PR_QUEUE_SETTINGS: PrQueueSettings = {
  enabled: false,
  scope: "both",
  priorityLabels: [...DEFAULT_PR_QUEUE_PRIORITY_LABELS],
  quickWinMaxLines: 100,
  quickWinMaxFiles: 4,
  excludeDraftsFromReady: true,
};

export const UpdatePrQueueSettingsInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    scope: PrQueueScopeSchema.optional(),
    priorityLabels: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    quickWinMaxLines: z.number().int().min(10).max(2000).optional(),
    quickWinMaxFiles: z.number().int().min(1).max(50).optional(),
    excludeDraftsFromReady: z.boolean().optional(),
  })
  .strict();
export type UpdatePrQueueSettingsInput = z.infer<typeof UpdatePrQueueSettingsInputSchema>;

export const PrQueueSnoozeEntrySchema = z.object({
  until: DateKeySchema,
  snoozedAt: z.string(),
});
export type PrQueueSnoozeEntry = z.infer<typeof PrQueueSnoozeEntrySchema>;

export const PrQueueSnoozeInputSchema = z
  .object({
    url: z.string().trim().min(1).max(500),
    /** Date key (`YYYY-MM-DD`) to wake the PR on, or `null` to unsnooze immediately. */
    until: DateKeySchema.nullable(),
  })
  .strict();
export type PrQueueSnoozeInput = z.infer<typeof PrQueueSnoozeInputSchema>;

export const PrQueueOpenT3InputSchema = z
  .object({
    threadId: z.string().trim().min(1).max(200),
    environmentId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();
export type PrQueueOpenT3Input = z.infer<typeof PrQueueOpenT3InputSchema>;

export const PrQueueLabelSchema = z.object({
  name: z.string(),
  color: z.string().nullable().optional(),
});
export type PrQueueLabel = z.infer<typeof PrQueueLabelSchema>;

export const PrQueueT3OverlaySchema = z.object({
  threadId: z.string(),
  environmentId: z.string().nullable(),
  title: z.string(),
  link: z.string(),
  status: z.string(),
  isWorking: z.boolean(),
  waitingForInput: z.boolean(),
});
export type PrQueueT3Overlay = z.infer<typeof PrQueueT3OverlaySchema>;

export const PrQueueSpaceMatchSchema = z.object({
  spaceId: z.string(),
  spaceName: z.string(),
  spaceSlug: z.string(),
  spaceColor: z.string(),
  targetDate: DateKeySchema.nullable(),
});
export type PrQueueSpaceMatch = z.infer<typeof PrQueueSpaceMatchSchema>;

export const PrQueueReasonToneSchema = z.enum([
  "urgent",
  "positive",
  "neutral",
  "warning",
  "muted",
]);
export type PrQueueReasonTone = z.infer<typeof PrQueueReasonToneSchema>;

export const PrQueueReasonSchema = z.object({
  code: z.string(),
  label: z.string(),
  tone: PrQueueReasonToneSchema,
});
export type PrQueueReason = z.infer<typeof PrQueueReasonSchema>;

export const PrQueueStackParentSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
});
export type PrQueueStackParent = z.infer<typeof PrQueueStackParentSchema>;

export const PrQueueEntrySchema = z.object({
  canonicalUrl: z.string(),
  url: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  author: z.string(),
  involvement: PrQueueInvolvementSchema,
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  changedFiles: z.number().int().min(0),
  baseRefName: z.string(),
  headRefName: z.string(),
  ciState: PrQueueCiStateSchema,
  mergeable: PrQueueMergeableSchema,
  mergeStateStatus: z.string().nullable(),
  reviewDecision: PrQueueReviewDecisionSchema,
  unresolvedThreads: z.number().int().min(0),
  labels: z.array(PrQueueLabelSchema),
  milestoneTitle: z.string().nullable(),
  milestoneDueOn: DateKeySchema.nullable(),
  bucket: PrQueueBucketSchema,
  score: z.number(),
  readyToMerge: z.boolean(),
  blocksCount: z.number().int().min(0),
  stackedChildNumbers: z.array(z.number().int().positive()),
  stackParent: PrQueueStackParentSchema.nullable(),
  reasons: z.array(PrQueueReasonSchema),
  notReadyReasons: z.array(z.string()),
  snoozedUntil: DateKeySchema.nullable(),
  t3Thread: PrQueueT3OverlaySchema.nullable(),
  space: PrQueueSpaceMatchSchema.nullable(),
});
export type PrQueueEntry = z.infer<typeof PrQueueEntrySchema>;

export const PrQueueSummaryCountsSchema = z.object({
  total: z.number().int().min(0),
  ready: z.number().int().min(0),
  unblock: z.number().int().min(0),
  quickWin: z.number().int().min(0),
  deepReview: z.number().int().min(0),
  needsWork: z.number().int().min(0),
  snoozed: z.number().int().min(0),
  ciFailing: z.number().int().min(0),
  ciPending: z.number().int().min(0),
  conflicting: z.number().int().min(0),
  agentWorking: z.number().int().min(0),
  drafts: z.number().int().min(0),
  stacked: z.number().int().min(0),
});
export type PrQueueSummaryCounts = z.infer<typeof PrQueueSummaryCountsSchema>;

export const PrQueueSnapshotSchema = z.object({
  fetchedAt: z.string(),
  viewerLogin: z.string().nullable(),
  t3Connected: z.boolean(),
  truncated: z.boolean(),
  totalAvailable: z.number().int().min(0),
  counts: PrQueueSummaryCountsSchema,
  entries: z.array(PrQueueEntrySchema),
});
export type PrQueueSnapshot = z.infer<typeof PrQueueSnapshotSchema>;

export interface PrQueueRawPullRequest {
  url: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  involvement: PrQueueInvolvement;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  baseRefName: string;
  headRefName: string;
  ciState: PrQueueCiState;
  mergeable: PrQueueMergeable;
  mergeStateStatus: string | null;
  reviewDecision: PrQueueReviewDecision;
  unresolvedThreads: number;
  labels: PrQueueLabel[];
  milestoneTitle: string | null;
  milestoneDueOn: string | null;
}

/**
 * Canonicalizes a pull-request / merge-request URL (stripping `/files`, `/commits`, query, hash)
 * and returns `null` for non-PR URLs.
 */
export function normalizePrQueueUrl(rawUrl: string): string | null {
  const checked = validateItemLinkUrl(rawUrl);
  if (!checked.ok) return null;
  try {
    const parsed = new URL(checked.url);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;

    const ghOrForgejo = cleanPath.match(/^\/([^/]+)\/([^/]+)\/(pulls?)\/(\d+)(?:\/.*)?$/i);
    if (ghOrForgejo) {
      const [, owner, repo, seg, num] = ghOrForgejo;
      return `${origin}/${owner?.toLowerCase()}/${repo?.toLowerCase()}/${seg?.toLowerCase()}/${num}`;
    }

    const gitlab = cleanPath.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/i);
    if (gitlab) {
      const [, projectPath, num] = gitlab;
      return `${origin}/${projectPath?.toLowerCase()}/-/merge_requests/${num}`;
    }

    const bitbucket = cleanPath.match(/^\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:\/.*)?$/i);
    if (bitbucket) {
      const [, owner, repo, num] = bitbucket;
      return `${origin}/${owner?.toLowerCase()}/${repo?.toLowerCase()}/pull-requests/${num}`;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts a lowercase `owner/repo` pair from a GitHub Git remote URL (`git@github.com:owner/repo.git`,
 * `https://github.com/owner/repo.git`, `ssh://git@github.com/owner/repo`, etc.), or `null` otherwise.
 */
export function extractGithubRepoFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  const scpMatch = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (scpMatch?.[1] && scpMatch[2]) {
    return `${scpMatch[1].toLowerCase()}/${scpMatch[2].toLowerCase()}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== "github.com") return null;
    const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    const parts = cleanPath.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
  } catch {
    return null;
  }
}

function diffDays(fromDateKey: string, toDateKey: string): number {
  const [y1, m1, d1] = fromDateKey.split("-").map(Number);
  const [y2, m2, d2] = toDateKey.split("-").map(Number);
  const t1 = Date.UTC(y1 ?? 2026, (m1 ?? 1) - 1, d1 ?? 1);
  const t2 = Date.UTC(y2 ?? 2026, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((t2 - t1) / 86_400_000);
}

function ageDays(iso: string, nowMs: number): number {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, (nowMs - parsed) / 86_400_000);
}

function isConflicting(pr: Pick<PrQueueRawPullRequest, "mergeable" | "mergeStateStatus">): boolean {
  return pr.mergeable === "conflicting" || pr.mergeStateStatus === "DIRTY";
}

function isReadyToMerge(pr: PrQueueRawPullRequest): boolean {
  if (pr.isDraft) return false;
  if (isConflicting(pr)) return false;
  if (pr.ciState === "failure" || pr.ciState === "pending") return false;
  if (pr.unresolvedThreads > 0) return false;
  if (pr.reviewDecision === "approved") return true;
  // Solo repos without required-review branch protection report `CLEAN` with `reviewDecision: "none"`
  // once CI passes, but we only treat approved PRs (or authored CLEAN PRs when review isn't required)
  // as ready-to-merge when explicitly approved.
  return false;
}

export interface RankPrReviewQueueOptions {
  settings: PrQueueSettings;
  todayKey: string;
  nowIso: string;
  snoozes?: Readonly<Record<string, PrQueueSnoozeEntry>>;
  t3ByPrUrl?: ReadonlyMap<string, PrQueueT3Overlay>;
  spaceByRepo?: ReadonlyMap<string, PrQueueSpaceMatch>;
}

const BUCKET_ORDER: Record<PrQueueBucket, number> = {
  unblock: 0,
  quick_win: 1,
  deep_review: 2,
  needs_work: 3,
  snoozed: 4,
};

/**
 * Deterministically filters and ranks open PRs into actionable review tiers:
 * 1. Readiness Gate (stack child, draft, red/pending CI, conflicts, active T3 agent, changes requested, unresolved threads)
 * 2. Tier 1 (`unblock`): T3 waiting for input, ready-to-merge, stack unblockers, priority labels, near deadlines
 * 3. Tier 2 (`quick_win`): small green PRs under configured line/file thresholds
 * 4. Tier 3 (`deep_review`): remaining ready PRs ordered by review urgency & age
 * 5. Tier 4 (`needs_work`): not-ready PRs (stack roots & broken CI first so blockers stand out)
 * 6. Tier 5 (`snoozed`): explicitly snoozed PRs until their wake date
 */
export function rankPrReviewQueue(
  rawPrs: readonly PrQueueRawPullRequest[],
  options: RankPrReviewQueueOptions,
): { entries: PrQueueEntry[]; counts: PrQueueSummaryCounts } {
  const { settings, todayKey, nowIso } = options;
  const nowMs = Date.parse(nowIso) || Date.now();
  const priorityLabelSet = new Set(
    settings.priorityLabels.map((label) => label.trim().toLowerCase()).filter(Boolean),
  );

  // Deduplicate input PRs by canonical URL (merging involvement if seen twice)
  const dedupedByCanonical = new Map<string, { canonicalUrl: string; pr: PrQueueRawPullRequest }>();
  for (const pr of rawPrs) {
    const canonicalUrl = normalizePrQueueUrl(pr.url) ?? pr.url.trim().toLowerCase();
    const existing = dedupedByCanonical.get(canonicalUrl);
    if (!existing) {
      dedupedByCanonical.set(canonicalUrl, { canonicalUrl, pr });
    } else if (existing.pr.involvement !== pr.involvement) {
      dedupedByCanonical.set(canonicalUrl, {
        canonicalUrl,
        pr: { ...existing.pr, involvement: "both" },
      });
    }
  }

  const items = [...dedupedByCanonical.values()];

  // Build per-repo headRef index for stack detection (`child.baseRefName === parent.headRefName`).
  // Ignore ambiguous duplicate headRefs within the same repo.
  const uniqueHeadByRepo = new Map<
    string,
    Map<string, { canonicalUrl: string; pr: PrQueueRawPullRequest } | null>
  >();
  for (const entry of items) {
    const repoKey = entry.pr.repo.toLowerCase();
    const head = entry.pr.headRefName.trim();
    if (!head) continue;
    let byHead = uniqueHeadByRepo.get(repoKey);
    if (!byHead) {
      byHead = new Map();
      uniqueHeadByRepo.set(repoKey, byHead);
    }
    if (byHead.has(head)) {
      byHead.set(head, null);
    } else {
      byHead.set(head, entry);
    }
  }

  const parentByCanonical = new Map<string, { canonicalUrl: string; pr: PrQueueRawPullRequest }>();
  const directChildrenByCanonical = new Map<string, string[]>();
  for (const entry of items) {
    const repoKey = entry.pr.repo.toLowerCase();
    const base = entry.pr.baseRefName.trim();
    if (!base) continue;
    const candidate = uniqueHeadByRepo.get(repoKey)?.get(base) ?? null;
    if (!candidate || candidate.canonicalUrl === entry.canonicalUrl) continue;
    parentByCanonical.set(entry.canonicalUrl, candidate);
    const list = directChildrenByCanonical.get(candidate.canonicalUrl) ?? [];
    list.push(entry.canonicalUrl);
    directChildrenByCanonical.set(candidate.canonicalUrl, list);
  }

  // Guard against branch cycles (e.g. A -> B -> A)
  const isInCycle = new Set<string>();
  for (const entry of items) {
    const seen = new Set<string>([entry.canonicalUrl]);
    let cursor = parentByCanonical.get(entry.canonicalUrl);
    while (cursor) {
      if (seen.has(cursor.canonicalUrl)) {
        for (const id of seen) isInCycle.add(id);
        break;
      }
      seen.add(cursor.canonicalUrl);
      cursor = parentByCanonical.get(cursor.canonicalUrl);
    }
  }
  for (const id of isInCycle) {
    parentByCanonical.delete(id);
  }

  // Count all transitive downstream stacked PRs for each PR
  const entryByCanonical = new Map(items.map((e) => [e.canonicalUrl, e]));
  const collectDescendants = (canonicalUrl: string): number[] => {
    const nums: number[] = [];
    const visited = new Set<string>([canonicalUrl]);
    const queue = [...(directChildrenByCanonical.get(canonicalUrl) ?? [])];
    while (queue.length > 0) {
      const childUrl = queue.shift();
      if (!childUrl || visited.has(childUrl)) continue;
      if (!parentByCanonical.has(childUrl)) continue;
      visited.add(childUrl);
      const child = entryByCanonical.get(childUrl);
      if (child) nums.push(child.pr.number);
      for (const grand of directChildrenByCanonical.get(childUrl) ?? []) {
        if (!visited.has(grand)) queue.push(grand);
      }
    }
    return nums.sort((a, b) => a - b);
  };

  const counts: PrQueueSummaryCounts = {
    total: items.length,
    ready: 0,
    unblock: 0,
    quickWin: 0,
    deepReview: 0,
    needsWork: 0,
    snoozed: 0,
    ciFailing: 0,
    ciPending: 0,
    conflicting: 0,
    agentWorking: 0,
    drafts: 0,
    stacked: 0,
  };

  const ranked: PrQueueEntry[] = [];

  for (const { canonicalUrl, pr } of items) {
    const t3Thread = options.t3ByPrUrl?.get(canonicalUrl) ?? null;
    const space = options.spaceByRepo?.get(pr.repo.toLowerCase()) ?? null;
    const parent = parentByCanonical.get(canonicalUrl) ?? null;
    const stackedChildNumbers = collectDescendants(canonicalUrl);
    const blocksCount = stackedChildNumbers.length;
    const snooze = options.snoozes?.[canonicalUrl];
    const isSnoozed = Boolean(snooze && snooze.until > todayKey);
    const totalLines = pr.additions + pr.deletions;
    const conflicting = isConflicting(pr);
    const readyToMerge = isReadyToMerge(pr);
    const agentWorking = Boolean(t3Thread?.isWorking && !t3Thread.waitingForInput);
    const agentWaiting = Boolean(t3Thread?.waitingForInput);

    const matchedPriorityLabels = pr.labels.filter((label) =>
      priorityLabelSet.has(label.name.trim().toLowerCase()),
    );
    const milestoneDaysLeft = pr.milestoneDueOn ? diffDays(todayKey, pr.milestoneDueOn) : null;
    const spaceDaysLeft = space?.targetDate ? diffDays(todayKey, space.targetDate) : null;
    const urgentMilestone = milestoneDaysLeft !== null && milestoneDaysLeft <= 3;
    const urgentSpaceTarget = spaceDaysLeft !== null && spaceDaysLeft <= 7;

    // Evaluate Readiness Gate
    const notReadyReasons: string[] = [];
    if (parent) {
      notReadyReasons.push(`Stacked on #${parent.pr.number}`);
    }
    if (pr.isDraft && settings.excludeDraftsFromReady) {
      notReadyReasons.push("Draft");
    }
    if (agentWorking) {
      notReadyReasons.push("Agent working in T3");
    }
    if (pr.ciState === "failure") {
      notReadyReasons.push("CI failing");
    } else if (pr.ciState === "pending") {
      notReadyReasons.push("CI running");
    }
    if (conflicting) {
      notReadyReasons.push("Merge conflict");
    }
    if (pr.reviewDecision === "changes_requested") {
      notReadyReasons.push("Changes requested");
    }
    if (pr.unresolvedThreads > 0) {
      notReadyReasons.push(
        pr.unresolvedThreads === 1
          ? "1 unresolved comment"
          : `${pr.unresolvedThreads} unresolved comments`,
      );
    }

    const reasons: PrQueueReason[] = [];
    let bucket: PrQueueBucket;
    let score = 0;

    if (isSnoozed && snooze) {
      bucket = "snoozed";
      score = 0;
      counts.snoozed += 1;
      reasons.push({ code: "snoozed", label: `Snoozed until ${snooze.until}`, tone: "muted" });
    } else if (notReadyReasons.length > 0 && !agentWaiting) {
      bucket = "needs_work";
      counts.needsWork += 1;
      if (pr.ciState === "failure") counts.ciFailing += 1;
      if (pr.ciState === "pending") counts.ciPending += 1;
      if (conflicting) counts.conflicting += 1;
      if (agentWorking) counts.agentWorking += 1;
      if (pr.isDraft) counts.drafts += 1;
      if (parent) counts.stacked += 1;

      // Inside Not ready yet: surface broken stack roots and failing/conflicting PRs first
      score =
        blocksCount * 150 +
        (pr.ciState === "failure" ? 60 : 0) +
        (conflicting ? 55 : 0) +
        (pr.reviewDecision === "changes_requested" ? 40 : 0) +
        (pr.unresolvedThreads > 0 ? 30 : 0) +
        (pr.ciState === "pending" ? 20 : 0) +
        (agentWorking ? 15 : 0) +
        (parent ? 10 : 0) +
        Math.min(20, ageDays(pr.createdAt, nowMs));

      if (blocksCount > 0) {
        reasons.push({
          code: "blocks_stack",
          label: blocksCount === 1 ? "Blocks 1 PR" : `Blocks ${blocksCount} PRs`,
          tone: "warning",
        });
      }
      for (const reason of notReadyReasons) {
        const tone =
          reason === "CI failing" || reason === "Merge conflict"
            ? "warning"
            : reason === "Agent working in T3" || reason === "CI running"
              ? "neutral"
              : "muted";
        reasons.push({ code: "not_ready", label: reason, tone });
      }
    } else {
      // Passes Readiness Gate (or agent explicitly paused waiting for user input!)
      counts.ready += 1;

      const isUnblock =
        agentWaiting ||
        readyToMerge ||
        blocksCount > 0 ||
        matchedPriorityLabels.length > 0 ||
        urgentMilestone ||
        urgentSpaceTarget;

      const isQuickWin =
        !isUnblock &&
        totalLines <= settings.quickWinMaxLines &&
        pr.changedFiles <= settings.quickWinMaxFiles &&
        pr.ciState !== "failure" &&
        pr.ciState !== "pending" &&
        pr.unresolvedThreads === 0;

      if (agentWaiting) {
        reasons.push({ code: "t3_waiting", label: "Waiting for you in T3", tone: "urgent" });
      }
      if (readyToMerge) {
        reasons.push({
          code: "ready_to_merge",
          label: "Approved · ready to merge",
          tone: "positive",
        });
      }
      if (blocksCount > 0) {
        const childHint =
          stackedChildNumbers.length <= 2
            ? ` (${stackedChildNumbers.map((n) => `#${n}`).join(", ")})`
            : "";
        reasons.push({
          code: "blocks_stack",
          label:
            blocksCount === 1 ? `Blocks 1 PR${childHint}` : `Blocks ${blocksCount} PRs${childHint}`,
          tone: "urgent",
        });
      }
      if (matchedPriorityLabels.length > 0) {
        reasons.push({
          code: "priority_label",
          label: matchedPriorityLabels
            .map((l) => l.name)
            .slice(0, 2)
            .join(", "),
          tone: "urgent",
        });
      }
      if (urgentMilestone && pr.milestoneTitle) {
        reasons.push({
          code: "milestone_due",
          label:
            milestoneDaysLeft !== null && milestoneDaysLeft < 0
              ? `Milestone overdue (${pr.milestoneTitle})`
              : `Milestone due soon (${pr.milestoneTitle})`,
          tone: "urgent",
        });
      } else if (urgentSpaceTarget && space) {
        reasons.push({
          code: "space_target",
          label:
            spaceDaysLeft !== null && spaceDaysLeft < 0
              ? `${space.spaceName} target passed`
              : `${space.spaceName} target soon`,
          tone: "urgent",
        });
      }

      if (isUnblock) {
        bucket = "unblock";
        counts.unblock += 1;
        score =
          (agentWaiting ? 1000 : 0) +
          (readyToMerge ? 700 : 0) +
          blocksCount * 220 +
          (matchedPriorityLabels.length > 0 ? 350 : 0) +
          (urgentMilestone ? 260 : 0) +
          (urgentSpaceTarget ? 180 : 0) +
          (pr.involvement === "review_requested" || pr.involvement === "both" ? 40 : 0) +
          Math.min(50, ageDays(pr.createdAt, nowMs) * 3);
      } else if (isQuickWin) {
        bucket = "quick_win";
        counts.quickWin += 1;
        reasons.push({
          code: "quick_win",
          label: `Quick win · +${pr.additions}/-${pr.deletions}`,
          tone: "positive",
        });
        // Smaller PRs first, older PRs break ties
        score =
          500 -
          Math.min(400, totalLines * 2 + pr.changedFiles * 15) +
          (pr.involvement === "review_requested" || pr.involvement === "both" ? 25 : 0) +
          Math.min(40, ageDays(pr.createdAt, nowMs) * 2);
      } else {
        bucket = "deep_review";
        counts.deepReview += 1;
        const age = ageDays(pr.createdAt, nowMs);
        if (pr.involvement === "review_requested" || pr.involvement === "both") {
          reasons.push({ code: "review_requested", label: "Review requested", tone: "neutral" });
        }
        if (pr.ciState === "success") {
          reasons.push({ code: "ci_green", label: "Checks passed", tone: "positive" });
        }
        if (age >= 5) {
          reasons.push({
            code: "aging",
            label: `Open ${Math.floor(age)}d`,
            tone: "neutral",
          });
        }
        score =
          (pr.involvement === "review_requested" || pr.involvement === "both" ? 60 : 0) +
          (pr.ciState === "success" ? 20 : 0) +
          Math.min(120, age * 8) -
          Math.min(40, totalLines / 50);
      }
    }

    ranked.push({
      canonicalUrl,
      url: pr.url,
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      involvement: pr.involvement,
      isDraft: pr.isDraft,
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changedFiles,
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      ciState: pr.ciState,
      mergeable: pr.mergeable,
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
      unresolvedThreads: pr.unresolvedThreads,
      labels: pr.labels,
      milestoneTitle: pr.milestoneTitle,
      milestoneDueOn: pr.milestoneDueOn,
      bucket,
      score: Math.round(score * 10) / 10,
      readyToMerge,
      blocksCount,
      stackedChildNumbers,
      stackParent: parent
        ? { number: parent.pr.number, title: parent.pr.title, url: parent.pr.url }
        : null,
      reasons,
      notReadyReasons,
      snoozedUntil: isSnoozed && snooze ? snooze.until : null,
      t3Thread,
      space,
    });
  }

  ranked.sort((a, b) => {
    const bucketDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
    if (bucketDiff !== 0) return bucketDiff;
    if (a.score !== b.score) return b.score - a.score;
    const createdDiff = a.createdAt.localeCompare(b.createdAt);
    if (createdDiff !== 0) return createdDiff;
    const repoDiff = a.repo.localeCompare(b.repo);
    if (repoDiff !== 0) return repoDiff;
    return a.number - b.number;
  });

  return { entries: ranked, counts };
}

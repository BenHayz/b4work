import { describe, expect, it } from "vitest";
import {
  DEFAULT_PR_QUEUE_SETTINGS,
  extractGithubRepoFromRemote,
  normalizePrQueueUrl,
  type PrQueueRawPullRequest,
  rankPrReviewQueue,
} from "../prReviewQueue.ts";

function makePr(overrides: Partial<PrQueueRawPullRequest> = {}): PrQueueRawPullRequest {
  const num = overrides.number ?? 10;
  const repo = overrides.repo ?? "acme/app";
  return {
    url: `https://github.com/${repo}/pull/${num}`,
    repo,
    number: num,
    title: `PR #${num}`,
    author: "alex",
    involvement: "review_requested",
    isDraft: false,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-21T10:00:00.000Z",
    additions: 150,
    deletions: 40,
    changedFiles: 6,
    baseRefName: "main",
    headRefName: `feat/pr-${num}`,
    ciState: "success",
    mergeable: "mergeable",
    mergeStateStatus: "CLEAN",
    reviewDecision: "review_required",
    unresolvedThreads: 0,
    labels: [],
    milestoneTitle: null,
    milestoneDueOn: null,
    ...overrides,
  };
}

describe("PR review queue contracts & ranking", () => {
  it("normalizes PR URLs across GitHub, Forgejo, GitLab, and Bitbucket and rejects non-PR URLs", () => {
    expect(normalizePrQueueUrl("https://github.com/Acme/App/pull/42/files?w=1#diff")).toBe(
      "https://github.com/acme/app/pull/42",
    );
    expect(normalizePrQueueUrl("https://code.example.org/org/repo/pulls/7")).toBe(
      "https://code.example.org/org/repo/pulls/7",
    );
    expect(normalizePrQueueUrl("https://gitlab.com/group/sub/repo/-/merge_requests/19/diffs")).toBe(
      "https://gitlab.com/group/sub/repo/-/merge_requests/19",
    );
    expect(normalizePrQueueUrl("https://bitbucket.org/team/repo/pull-requests/5/diff")).toBe(
      "https://bitbucket.org/team/repo/pull-requests/5",
    );
    expect(normalizePrQueueUrl("https://github.com/acme/app/issues/42")).toBeNull();
    expect(normalizePrQueueUrl("https://example.com/docs")).toBeNull();
  });

  it("extracts lowercase owner/repo from GitHub HTTPS and SSH remote URLs", () => {
    expect(extractGithubRepoFromRemote("git@github.com:Acme/Shop.git\n")).toBe("acme/shop");
    expect(extractGithubRepoFromRemote("https://github.com/Acme/Shop.git")).toBe("acme/shop");
    expect(extractGithubRepoFromRemote("ssh://git@github.com/Acme/Shop")).toBe("acme/shop");
    expect(extractGithubRepoFromRemote("https://gitlab.com/acme/shop.git")).toBeNull();
  });

  it("gates drafts, failing/running CI, merge conflicts, changes requested, unresolved comments, and active T3 agents into needs_work", () => {
    const prs = [
      makePr({ number: 1, isDraft: true, title: "Draft PR" }),
      makePr({ number: 2, ciState: "failure", title: "Red CI" }),
      makePr({ number: 3, ciState: "pending", title: "Running CI" }),
      makePr({ number: 4, mergeable: "conflicting", title: "Conflicting" }),
      makePr({ number: 5, reviewDecision: "changes_requested", title: "Changes requested" }),
      makePr({ number: 6, unresolvedThreads: 2, title: "Unresolved comments" }),
      makePr({ number: 7, title: "Active T3 agent" }),
      makePr({ number: 8, title: "Ready PR" }),
    ];

    const t3ByPrUrl = new Map([
      [
        "https://github.com/acme/app/pull/7",
        {
          threadId: "t-7",
          environmentId: "env-1",
          title: "Working on #7",
          link: "t3code://threads/env-1/t-7",
          status: "running",
          isWorking: true,
          waitingForInput: false,
        },
      ],
    ]);

    const { entries, counts } = rankPrReviewQueue(prs, {
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
      todayKey: "2026-12-22",
      nowIso: "2026-12-22T12:00:00.000Z",
      t3ByPrUrl,
    });

    expect(counts.ready).toBe(1);
    expect(counts.needsWork).toBe(7);
    expect(counts.drafts).toBe(1);
    expect(counts.ciFailing).toBe(1);
    expect(counts.ciPending).toBe(1);
    expect(counts.conflicting).toBe(1);
    expect(counts.agentWorking).toBe(1);

    const readyEntry = entries.find((e) => e.number === 8);
    expect(readyEntry?.bucket).toBe("deep_review");
    for (const num of [1, 2, 3, 4, 5, 6, 7]) {
      expect(entries.find((e) => e.number === num)?.bucket).toBe("needs_work");
    }
  });

  it("detects PR stacks, boosts base PRs into unblock, holds stacked children in needs_work, and survives branch cycles", () => {
    const prs = [
      makePr({ number: 10, baseRefName: "main", headRefName: "feat/base", title: "Base" }),
      makePr({ number: 11, baseRefName: "feat/base", headRefName: "feat/mid", title: "Mid" }),
      makePr({ number: 12, baseRefName: "feat/mid", headRefName: "feat/top", title: "Top" }),
      // Pathological cycle: 20 <-> 21
      makePr({ number: 20, baseRefName: "cyc/b", headRefName: "cyc/a", title: "Cycle A" }),
      makePr({ number: 21, baseRefName: "cyc/a", headRefName: "cyc/b", title: "Cycle B" }),
    ];

    const { entries, counts } = rankPrReviewQueue(prs, {
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
      todayKey: "2026-12-22",
      nowIso: "2026-12-22T12:00:00.000Z",
    });

    const base = entries.find((e) => e.number === 10);
    const mid = entries.find((e) => e.number === 11);
    const top = entries.find((e) => e.number === 12);

    expect(base?.bucket).toBe("unblock");
    expect(base?.blocksCount).toBe(2);
    expect(base?.stackedChildNumbers).toEqual([11, 12]);
    expect(base?.reasons.some((r) => r.label.includes("Blocks 2 PRs"))).toBe(true);

    expect(mid?.bucket).toBe("needs_work");
    expect(mid?.stackParent?.number).toBe(10);
    expect(top?.bucket).toBe("needs_work");
    expect(top?.stackParent?.number).toBe(11);
    expect(counts.stacked).toBe(2);

    // Cycle PRs should not infinite-loop or get stuck referencing each other
    expect(entries.find((e) => e.number === 20)?.stackParent).toBeNull();
    expect(entries.find((e) => e.number === 21)?.stackParent).toBeNull();
  });

  it("orders unblock -> quick_win -> deep_review -> needs_work -> snoozed accurately", () => {
    const prs = [
      makePr({
        number: 101,
        title: "Waiting in T3 even with pending checks",
        ciState: "pending",
      }),
      makePr({
        number: 102,
        title: "Already approved",
        reviewDecision: "approved",
      }),
      makePr({
        number: 103,
        title: "Security patch",
        labels: [{ name: "Security", color: "#ff0000" }],
      }),
      makePr({
        number: 104,
        title: "Tiny copy fix",
        additions: 12,
        deletions: 5,
        changedFiles: 1,
      }),
      makePr({
        number: 105,
        title: "Small util cleanup",
        additions: 60,
        deletions: 20,
        changedFiles: 3,
      }),
      makePr({
        number: 106,
        title: "Older feature PR",
        createdAt: "2026-12-10T10:00:00.000Z",
      }),
      makePr({
        number: 107,
        title: "Newer feature PR",
        createdAt: "2026-12-21T10:00:00.000Z",
      }),
      makePr({
        number: 108,
        title: "Snoozed PR",
      }),
      makePr({
        number: 109,
        title: "Expired snooze PR",
        additions: 20,
        deletions: 10,
        changedFiles: 2,
      }),
    ];

    const { entries, counts } = rankPrReviewQueue(prs, {
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
      todayKey: "2026-12-22",
      nowIso: "2026-12-22T12:00:00.000Z",
      t3ByPrUrl: new Map([
        [
          "https://github.com/acme/app/pull/101",
          {
            threadId: "t-101",
            environmentId: "env-1",
            title: "Question on #101",
            link: "t3code://threads/env-1/t-101",
            status: "waiting",
            isWorking: false,
            waitingForInput: true,
          },
        ],
      ]),
      snoozes: {
        "https://github.com/acme/app/pull/108": {
          until: "2026-12-25",
          snoozedAt: "2026-12-22T09:00:00.000Z",
        },
        "https://github.com/acme/app/pull/109": {
          until: "2026-12-22", // Due today -> awake again!
          snoozedAt: "2026-12-20T09:00:00.000Z",
        },
      },
    });

    expect(entries.map((e) => [e.number, e.bucket])).toEqual([
      [101, "unblock"],
      [102, "unblock"],
      [103, "unblock"],
      [104, "quick_win"],
      [109, "quick_win"],
      [105, "quick_win"],
      [106, "deep_review"],
      [107, "deep_review"],
      [108, "snoozed"],
    ]);
    expect(counts.unblock).toBe(3);
    expect(counts.quickWin).toBe(3);
    expect(counts.deepReview).toBe(2);
    expect(counts.snoozed).toBe(1);
    expect(counts.ready).toBe(8);
  });

  it("boosts PRs belonging to a Space with an approaching target date and merges duplicate PR inputs", () => {
    const prs = [
      makePr({ number: 50, repo: "acme/launch", involvement: "authored" }),
      makePr({ number: 50, repo: "acme/launch", involvement: "review_requested" }),
    ];

    const { entries } = rankPrReviewQueue(prs, {
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
      todayKey: "2026-12-22",
      nowIso: "2026-12-22T12:00:00.000Z",
      spaceByRepo: new Map([
        [
          "acme/launch",
          {
            spaceId: "sp-1",
            spaceName: "Launch",
            spaceSlug: "launch",
            spaceColor: "#346bf1",
            targetDate: "2026-12-25",
          },
        ],
      ]),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.involvement).toBe("both");
    expect(entries[0]?.bucket).toBe("unblock");
    expect(entries[0]?.space?.spaceName).toBe("Launch");
    expect(entries[0]?.reasons.some((r) => r.code === "space_target")).toBe(true);
  });
});

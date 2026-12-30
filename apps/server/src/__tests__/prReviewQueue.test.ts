import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BootstrapPayload, PrQueueSettings, PrQueueSnapshot } from "@b4work/contracts";
import { B4WorkCore, type GitCommandRunner, type GithubQueryRunner } from "@b4work/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import type { T3Work } from "../t3Work.ts";

const TOKEN = "test-human-token-pr-queue";
const AGENT_TOKEN = "test-agent-token-pr-queue";

const humanHeaders = () => ({
  Authorization: `Bearer ${TOKEN}`,
  "Content-Type": "application/json",
});

const agentHeaders = () => ({
  Authorization: `Bearer ${AGENT_TOKEN}`,
  "Content-Type": "application/json",
});

function sampleGraphqlResponse() {
  return JSON.stringify({
    data: {
      viewer: { login: "alex" },
      reviewRequested: {
        issueCount: 2,
        nodes: [
          {
            url: "https://github.com/acme/shop/pull/40",
            number: 40,
            title: "Base refactor",
            isDraft: false,
            createdAt: "2026-12-20T09:00:00.000Z",
            updatedAt: "2026-12-22T09:00:00.000Z",
            additions: 120,
            deletions: 30,
            changedFiles: 5,
            baseRefName: "main",
            headRefName: "feat/base",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "REVIEW_REQUIRED",
            author: { login: "sam" },
            repository: { nameWithOwner: "acme/shop" },
            labels: { nodes: [] },
            milestone: null,
            reviewThreads: { totalCount: 0, nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          },
          {
            url: "https://github.com/acme/shop/pull/41",
            number: 41,
            title: "Child PR on base",
            isDraft: false,
            createdAt: "2026-12-21T09:00:00.000Z",
            updatedAt: "2026-12-22T09:00:00.000Z",
            additions: 40,
            deletions: 10,
            changedFiles: 2,
            baseRefName: "feat/base",
            headRefName: "feat/child",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: "REVIEW_REQUIRED",
            author: { login: "sam" },
            repository: { nameWithOwner: "acme/shop" },
            labels: { nodes: [] },
            milestone: null,
            reviewThreads: { totalCount: 0, nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          },
        ],
      },
      authored: {
        issueCount: 1,
        nodes: [
          {
            url: "https://github.com/acme/docs/pull/9",
            number: 9,
            title: "Fix typo in README",
            isDraft: false,
            createdAt: "2026-12-22T08:00:00.000Z",
            updatedAt: "2026-12-22T08:30:00.000Z",
            additions: 3,
            deletions: 2,
            changedFiles: 1,
            baseRefName: "main",
            headRefName: "docs/typo",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            author: { login: "alex" },
            repository: { nameWithOwner: "acme/docs" },
            labels: { nodes: [] },
            milestone: null,
            reviewThreads: { totalCount: 0, nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          },
        ],
      },
    },
  });
}

describe("Live PR review queue HTTP API", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays off by default with zero gh calls and blocks scoped agent tokens on all routes", async () => {
    const core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-22T12:00:00.000Z") });
    const runner = vi.fn<GithubQueryRunner>(async () => sampleGraphqlResponse());
    const app = createApp(core, {
      authToken: TOKEN,
      agentToken: AGENT_TOKEN,
      prQueueRunner: runner,
    });

    const initialRes = await app.request("/api/pr-queue", { headers: humanHeaders() });
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as {
      settings: PrQueueSettings;
      queue: PrQueueSnapshot | null;
    };
    expect(initialBody.settings.enabled).toBe(false);
    expect(initialBody.queue).toBeNull();
    expect(runner).not.toHaveBeenCalled();

    const bootHuman = await app.request("/api/bootstrap", { headers: humanHeaders() });
    expect(((await bootHuman.json()) as BootstrapPayload).prReviewQueueEnabled).toBe(false);

    // Scoped agent token is refused on every PR review queue route
    for (const [method, path, body] of [
      ["GET", "/api/pr-queue", undefined],
      ["PUT", "/api/pr-queue/settings", JSON.stringify({ enabled: true })],
      [
        "POST",
        "/api/pr-queue/snooze",
        JSON.stringify({ url: "https://github.com/acme/shop/pull/40", until: "2026-12-24" }),
      ],
      ["POST", "/api/pr-queue/open-t3", JSON.stringify({ threadId: "t-1" })],
    ] as const) {
      const res = await app.request(path, { method, headers: agentHeaders(), body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }

    core.close();
  });

  it("ranks PRs live without creating items, matches Space remotes, overlays T3 threads, caches, and supports snooze + open-t3", async () => {
    const core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-22T12:00:00.000Z") });
    const repoDir = mkdtempSync(join(tmpdir(), "b4work-pr-queue-repo-"));
    tempDirs.push(repoDir);

    const shopSpace = core.createSpace({
      name: "Shop",
      template: "project",
      repoPath: repoDir,
    });

    const runner = vi.fn<GithubQueryRunner>(async () => sampleGraphqlResponse());
    const gitRunner = vi.fn<GitCommandRunner>(async (_path, args) => {
      if (args[0] === "remote" && args[1] === "get-url") {
        return { stdout: "git@github.com:acme/shop.git\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 1 };
    });
    const openThread = vi.fn(async () => {});
    const fakeT3Work = {
      openThread,
      getPrThreadOverlay: vi.fn(async () => ({
        connected: true,
        byPrUrl: new Map([
          [
            "https://github.com/acme/docs/pull/9",
            {
              threadId: "thread-9",
              environmentId: "env-local",
              title: "Docs typo fix",
              link: "t3code://threads/env-local/thread-9",
              status: "waiting",
              isWorking: false,
              waitingForInput: true,
            },
          ],
        ]),
      })),
    } as unknown as T3Work;

    let clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const app = createApp(core, {
      authToken: TOKEN,
      agentToken: AGENT_TOKEN,
      prQueueRunner: runner,
      gitRunner,
      t3Work: fakeT3Work,
      nowMs: () => clockMs,
    });

    // Enable queue
    const enableRes = await app.request("/api/pr-queue/settings", {
      method: "PUT",
      headers: humanHeaders(),
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);

    // Bootstrap exposes flag to human, strips it from scoped agent
    const humanBoot = (await (
      await app.request("/api/bootstrap", { headers: humanHeaders() })
    ).json()) as BootstrapPayload;
    expect(humanBoot.prReviewQueueEnabled).toBe(true);
    const agentBoot = (await (
      await app.request("/api/bootstrap", { headers: agentHeaders() })
    ).json()) as BootstrapPayload;
    expect(agentBoot.prReviewQueueEnabled).toBeUndefined();

    // First fetch hits gh once
    const q1Res = await app.request("/api/pr-queue?date=2026-12-22", { headers: humanHeaders() });
    expect(q1Res.status).toBe(200);
    const q1 = (await q1Res.json()) as { settings: PrQueueSettings; queue: PrQueueSnapshot };
    expect(runner).toHaveBeenCalledTimes(1);
    expect(q1.queue.t3Connected).toBe(true);
    expect(q1.queue.viewerLogin).toBe("alex");

    // #9 is boosted first (waiting for input in T3), #40 is second (blocks #41 + matched to Shop Space), #41 is stacked in needs_work
    expect(q1.queue.entries.map((e) => [e.number, e.bucket])).toEqual([
      [9, "unblock"],
      [40, "unblock"],
      [41, "needs_work"],
    ]);
    expect(q1.queue.entries[1]?.space?.spaceId).toBe(shopSpace.space.id);
    expect(q1.queue.entries[0]?.t3Thread?.threadId).toBe("thread-9");

    // ZERO duplicate rows created in B4Work items!
    expect(core.listItems({ includeCompleted: true })).toHaveLength(0);

    // Snoozing #40 re-ranks immediately using the warm cache (no extra gh call!)
    const snoozeRes = await app.request("/api/pr-queue/snooze", {
      method: "POST",
      headers: humanHeaders(),
      body: JSON.stringify({
        url: "https://github.com/acme/shop/pull/40/files",
        until: "2026-12-24",
      }),
    });
    expect(snoozeRes.status).toBe(200);

    const q2 = (await (
      await app.request("/api/pr-queue?date=2026-12-22", { headers: humanHeaders() })
    ).json()) as { queue: PrQueueSnapshot };
    expect(runner).toHaveBeenCalledTimes(1);
    expect(q2.queue.entries.find((e) => e.number === 40)?.bucket).toBe("snoozed");

    // Explicit ?refresh=1 forces a fresh gh call
    clockMs += 5_000;
    await app.request("/api/pr-queue?date=2026-12-22&refresh=1", { headers: humanHeaders() });
    expect(runner).toHaveBeenCalledTimes(2);

    // Open in T3 invokes t3Work.openThread
    const openRes = await app.request("/api/pr-queue/open-t3", {
      method: "POST",
      headers: humanHeaders(),
      body: JSON.stringify({ threadId: "thread-9", environmentId: "env-local" }),
    });
    expect(openRes.status).toBe(200);
    expect(openThread).toHaveBeenCalledWith("thread-9", "env-local");

    core.close();
  });
});

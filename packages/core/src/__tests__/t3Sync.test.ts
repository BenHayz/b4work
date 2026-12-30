import { readItemLinks, type T3Model } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { syncGithubToCore } from "../connectors.ts";
import { getItemChats } from "../itemChats.ts";
import { T3_ACTOR } from "../itemEvents.ts";
import { recordT3Start } from "../t3.ts";
import { updateT3Settings } from "../t3Settings.ts";
import {
  hasOpenT3SyncCandidates,
  normalizePrUrl,
  syncT3SnapshotToCore,
  type T3SnapshotProject,
  type T3SnapshotThread,
} from "../t3Sync.ts";

const MODEL: T3Model = { provider: "claudeAgent", model: "claude-opus-5-5", options: [] };
const SHOP_PROJECT: T3SnapshotProject = {
  id: "shop",
  title: "Shop",
  folder: "/Users/alex/code/shop",
  isArchived: false,
};
const BLOG_PROJECT: T3SnapshotProject = {
  id: "blog",
  title: "Blog",
  folder: "/Users/alex/code/blog",
  isArchived: false,
};

function makeThread(overrides: Partial<T3SnapshotThread> = {}): T3SnapshotThread {
  const id = overrides.id ?? "chat-1";
  return {
    id,
    projectId: "shop",
    title: "Fix checkout button",
    link: `https://app.t3.codes/threads/here/${encodeURIComponent(id)}`,
    status: "idle",
    willGoOn: false,
    waitingForInput: false,
    settled: false,
    settledAt: null,
    snoozed: false,
    isSubagent: false,
    pullRequests: [],
    ...overrides,
  };
}

describe("data-driven T3 Code sync", () => {
  let now: string;
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    now = "2026-12-22T10:00:00.000Z";
    core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    core.completeOnboarding({ presetId: "builder_pm" });
    spaceId = core.createSpace({ name: "Shop", repoPath: SHOP_PROJECT.folder }).space.id;
    updateT3Settings(core, { enabled: true, model: MODEL });
  });

  afterEach(() => core.close());

  const tick = (minutes = 1) => {
    now = new Date(Date.parse(now) + minutes * 60_000).toISOString();
  };

  describe("reconciling existing open items (even when syncThreads is off)", () => {
    it("auto-completes an item when its linked Forgejo or GitHub PR is merged, and respects Undo", () => {
      const prUrl = "https://git.example.com/alex/shop/pulls/42";
      const item = core.askHuman(
        {
          spaceId,
          title: "Merge PR 42",
          priority: "high",
          question: "Ready to merge?",
          addLinks: [{ url: prUrl, title: "PR #42" }],
        },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-42" },
      );
      expect(hasOpenT3SyncCandidates(core)).toBe(true);

      // Still open -> nothing changes
      const openRun = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "chat-42",
            pullRequests: [{ url: prUrl, number: 42, state: "open" }],
          }),
        ],
        syncThreads: false,
      });
      expect(openRun).toMatchObject({ created: 0, updated: 0, completed: 0, batchId: null });
      expect(core.getItem(item.id)?.completedAt).toBeNull();

      // Merged in T3 -> auto-completes cleanly in one undoable batch
      tick();
      const mergedRun = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "chat-42",
            pullRequests: [{ url: `${prUrl}/`, number: 42, state: "merged" }],
          }),
        ],
        syncThreads: false,
      });
      expect(mergedRun.completed).toBe(1);
      expect(mergedRun.batchId).toBeTruthy();
      expect(core.getItem(item.id)).toMatchObject({
        completedAt: now,
        waitingOn: null,
        waitingNote: null,
      });

      // Human undoes auto-complete -> sync must NOT fight the user and re-complete the same PR
      core.undoBatch(mergedRun.batchId as string);
      expect(core.getItem(item.id)?.completedAt).toBeNull();
      const retryRun = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "chat-42",
            pullRequests: [{ url: prUrl, number: 42, state: "merged" }],
          }),
        ],
        syncThreads: false,
      });
      expect(retryRun.completed).toBe(0);
      expect(core.getItem(item.id)?.completedAt).toBeNull();
    });

    it("waits until all linked PRs are merged and skips running threads or queued replies", () => {
      const pr1 = "https://git.example.com/alex/shop/pulls/1";
      const pr2 = "https://git.example.com/alex/shop/pulls/2";
      const multi = core.createItem({
        spaceId,
        title: "Stacked PRs",
        waitingOn: "me",
        meta: {
          links: [
            { id: "l1", url: pr1, kind: "pr" },
            { id: "l2", url: pr2, kind: "pr" },
          ],
        },
      });
      const queued = core.createItem({ spaceId, title: "Has queued reply" });
      recordT3Start(core, { itemId: queued.id, chatId: "chat-q", project: SHOP_PROJECT });
      core.askHuman(
        { itemId: queued.id, question: "Color?" },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-q" },
      );
      core.replyToItem({ itemId: queued.id, body: "Blue", handback: "agent" });

      const working = core.createItem({ spaceId, title: "Still running" });
      recordT3Start(core, { itemId: working.id, chatId: "chat-run", project: SHOP_PROJECT });

      const res = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "chat-stack",
            pullRequests: [
              { url: pr1, number: 1, state: "merged" },
              { url: pr2, number: 2, state: "open" },
            ],
          }),
          makeThread({
            id: "chat-q",
            settled: true,
            settledAt: now,
          }),
          makeThread({
            id: "chat-run",
            status: "running",
            pullRequests: [{ url: "https://git.example.com/alex/shop/pulls/3", state: "merged" }],
          }),
        ],
        syncThreads: false,
      });
      expect(res.completed).toBe(0);
      expect(core.getItem(multi.id)?.completedAt).toBeNull();
      expect(core.getItem(queued.id)?.completedAt).toBeNull();
      expect(core.getItem(working.id)?.completedAt).toBeNull();
    });

    it("does NOT auto-complete started-only items; returns settled agent work to Needs me and only auto-completes sole-item hand-ins", () => {
      // Started-only items (agent never handed in): settled chat moves back to Needs me, merged chat PR leaves untouched
      const settledItem = core.createItem({ spaceId, title: "Settle me" });
      recordT3Start(core, { itemId: settledItem.id, chatId: "chat-settle", project: SHOP_PROJECT });

      const mergedByChat = core.createItem({ spaceId, title: "Merged on chat" });
      recordT3Start(core, { itemId: mergedByChat.id, chatId: "chat-merge", project: SHOP_PROJECT });

      // Sole-item hand-in without a PR link: CAN auto-complete on merged chat PR or clean settled chat
      const handedInSettle = core.createItem({ spaceId, title: "Handed in then settled" });
      recordT3Start(core, {
        itemId: handedInSettle.id,
        chatId: "chat-hi-settle",
        project: SHOP_PROJECT,
      });
      core.finishAgentWork(
        { itemId: handedInSettle.id, summary: "Done" },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-hi-settle" },
      );

      const handedInMerge = core.createItem({ spaceId, title: "Handed in then PR merged" });
      recordT3Start(core, {
        itemId: handedInMerge.id,
        chatId: "chat-hi-merge",
        project: SHOP_PROJECT,
      });
      core.finishAgentWork(
        { itemId: handedInMerge.id, summary: "Ready to check" },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-hi-merge" },
      );

      const res = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({ id: "chat-settle", settled: true, settledAt: now }),
          makeThread({
            id: "chat-merge",
            pullRequests: [
              { url: "https://github.com/acme/shop/pull/9", number: 9, state: "merged" },
            ],
          }),
          makeThread({ id: "chat-hi-settle", settled: true, settledAt: now }),
          makeThread({
            id: "chat-hi-merge",
            pullRequests: [
              { url: "https://github.com/acme/shop/pull/10", number: 10, state: "merged" },
            ],
          }),
        ],
        syncThreads: false,
      });
      expect(res.completed).toBe(2);
      expect(core.getItem(settledItem.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "The chat was settled in T3 Code.",
      });
      expect(core.getItem(mergedByChat.id)).toMatchObject({
        completedAt: null,
        waitingOn: "agent",
      });
      expect(core.getItem(handedInSettle.id)?.completedAt).toBe(now);
      expect(core.getItem(handedInMerge.id)?.completedAt).toBe(now);
    });

    it("covers every #272 safeguard: mentions surface on observed merge/close, unknown PRs, repeating items, open subtasks, multi-item chats, and History actor/reason", () => {
      const pr12 = "https://github.com/acme/shop/pull/12";
      const pr13 = "https://github.com/acme/shop/pull/13";
      const pr30 = "https://github.com/acme/shop/pull/30";
      const prOld = "https://github.com/acme/shop/pull/4";

      // 1. Follow-up step that only mentions PR 12 (user-created or agent-created via create_item)
      const tellCustomers = core.createItem({
        spaceId,
        title: "Tell the customers about dark mode",
        meta: { links: [{ id: "l1", url: pr12, kind: "pr" }] },
      });
      // Item already in Needs me with its own waitingNote appends the merge notice
      const alreadyNeedsMe = core.createItem({
        spaceId,
        title: "Send release note",
        waitingOn: "me",
        waitingNote: "Mrs. Reed has the list",
        meta: { links: [{ id: "l2", url: pr12, kind: "pr" }] },
      });
      // 2. Hand-in with links to PR 12 and PR 13 (PR 13 unknown to T3 Code -> NOT done!)
      const putLive = core.createItem({ spaceId, title: "Put dark mode live" });
      core.finishAgentWork(
        {
          itemId: putLive.id,
          summary: "Ready",
          addLinks: [
            { url: `${pr12}/files`, title: "PR #12" },
            { url: pr13, title: "PR #13" },
          ],
        },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-12" },
      );
      // 3. Item waiting on someone else, put off, or with an agent -> stays untouched
      const askSam = core.createItem({
        spaceId,
        title: "Ask Sam to try dark mode",
        waitingOn: "other",
        waitingNote: "Waiting for Sam",
        meta: { links: [{ id: "l3", url: pr12, kind: "pr" }] },
      });
      const putOffItem = core.createItem({
        spaceId,
        title: "Later review",
        waitingOn: "date",
        meta: { links: [{ id: "l4", url: pr12, kind: "pr" }] },
      });
      // 4. Parent with open subtask -> NEVER auto-completed even when handed in with PR 12
      const parentItem = core.createItem({ spaceId, title: "Dark mode everywhere" });
      core.createItem({ spaceId, title: "Fix mobile header", parentId: parentItem.id });
      core.finishAgentWork(
        { itemId: parentItem.id, summary: "Done", addLinks: [{ url: pr12 }] },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-parent" },
      );
      // 5. Repeating item handed in with PR 12 -> NEVER auto-completed (and next round strips sync meta)
      const repeating = core.createItem({
        spaceId,
        title: "Look at dark mode with fresh eyes",
        scheduledFor: "2026-12-22",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
        meta: { links: [{ id: "l-user", url: "https://example.com/checklist", kind: "url" }] },
      });
      core.finishAgentWork(
        { itemId: repeating.id, summary: "Checked", addLinks: [{ url: pr12 }] },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-rep" },
      );
      // 6. Second item in a multi-item chat with an open question (no PR link) -> stays open on merge & settle!
      const chatItem1 = core.createItem({ spaceId, title: "First chat task" });
      const chatQuestion = core.createItem({ spaceId, title: "Raise prices?" });
      recordT3Start(core, { itemId: chatItem1.id, chatId: "chat-multi", project: SHOP_PROJECT });
      core.finishAgentWork(
        { itemId: chatItem1.id, summary: "First ready" },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-multi" },
      );
      core.askHuman(
        { itemId: chatQuestion.id, question: "Raise all prices by 10%?" },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-multi" },
      );
      // 7. Hand-in with PR 30 that gets CLOSED without merging -> stays open with closed notice
      const closedPrItem = core.createItem({ spaceId, title: "Try approach B" });
      core.finishAgentWork(
        { itemId: closedPrItem.id, summary: "PR ready", addLinks: [{ url: pr30 }] },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-30" },
      );
      // 8. Genuine hand-in on PR 12 using `/files` URL (and already linked before hand-in) -> auto-completes!
      const buildDarkMode = core.createItem({
        spaceId,
        title: "Build dark mode",
        meta: { links: [{ id: "pre-existing", url: pr12, kind: "pr" }] },
      });
      core.finishAgentWork(
        {
          itemId: buildDarkMode.id,
          summary: "Implemented",
          addLinks: [{ url: `${pr12}/files`, title: "PR #12" }],
        },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-build" },
      );
      // 9. Hand-in that the user replied to (so agent has it again) -> old hand-in no longer counts
      const repliedBack = core.createItem({ spaceId, title: "Fix button" });
      recordT3Start(core, { itemId: repliedBack.id, chatId: "chat-reply", project: SHOP_PROJECT });
      core.finishAgentWork(
        { itemId: repliedBack.id, summary: "Ready", addLinks: [{ url: pr12 }] },
        { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-reply" },
      );
      core.replyToItem({ itemId: repliedBack.id, body: "Make it darker", handback: "agent" });

      // First look: PR 12 & PR 30 are OPEN; PR 4 was ALREADY merged before B4Work ever saw it
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "chat-12",
            pullRequests: [
              { url: pr12, number: 12, state: "open" },
              { url: prOld, number: 4, state: "merged" },
            ],
          }),
          makeThread({
            id: "chat-30",
            pullRequests: [{ url: pr30, number: 30, state: "open" }],
          }),
          makeThread({
            id: "chat-multi",
            pullRequests: [{ url: pr12, number: 12, state: "open" }],
          }),
        ],
        syncThreads: false,
      });

      // Add a follow-up item referencing the already-merged PR 4
      const followUpOld = core.createItem({
        spaceId,
        title: "Follow-up: contrast is too low",
        meta: { links: [{ id: "l-old", url: prOld, kind: "pr" }] },
      });

      // Second look: PR 12 merges, PR 30 closes without merging, chat-multi settles.
      // Pass user actor to confirm History STILL attributes automated sync changes to B4Work (T3_ACTOR)!
      tick();
      const res = syncT3SnapshotToCore(
        core,
        {
          projects: [SHOP_PROJECT],
          threads: [
            makeThread({
              id: "chat-12",
              pullRequests: [
                { url: pr12, number: 12, state: "merged" },
                { url: prOld, number: 4, state: "merged" },
              ],
            }),
            makeThread({
              id: "chat-30",
              pullRequests: [{ url: pr30, number: 30, state: "closed" }],
            }),
            makeThread({
              id: "chat-multi",
              settled: true,
              settledAt: now,
              pullRequests: [{ url: pr12, number: 12, state: "merged" }],
            }),
          ],
          syncThreads: false,
        },
        { actor: { type: "user", id: "local" } },
      );

      // ONLY `buildDarkMode` was auto-completed!
      expect(res.completed).toBe(1);
      expect(core.getItem(buildDarkMode.id)?.completedAt).toBe(now);
      const buildComments = core.listItemComments(buildDarkMode.id);
      expect(buildComments.at(-1)?.body).toBe(
        "“Build dark mode” is done, because pull request 12 was merged.",
      );
      const buildEvent = core
        .listEvents({ limit: 50 })
        .find((e) => e.entityId === buildDarkMode.id && e.action === "item.updated");
      expect(buildEvent).toMatchObject({
        actorType: T3_ACTOR.type,
        actorId: T3_ACTOR.id,
        summary: "“Build dark mode” is done, because pull request 12 was merged",
      });

      // Mentions came to Needs me (with existing note preserved)
      expect(core.getItem(tellCustomers.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Pull request 12 is merged",
      });
      expect(core.getItem(alreadyNeedsMe.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Mrs. Reed has the list · Pull request 12 is merged",
      });

      // Multi-PR with unknown PR 13, waiting-on-other, put-off, parent with open subtask, repeating,
      // multi-item chat, replied-back, closed PR 30, and ancient PR 4 follow-up all stayed OPEN!
      expect(core.getItem(putLive.id)?.completedAt).toBeNull();
      expect(core.getItem(askSam.id)).toMatchObject({
        completedAt: null,
        waitingOn: "other",
        waitingNote: "Waiting for Sam",
      });
      expect(core.getItem(putOffItem.id)).toMatchObject({
        completedAt: null,
        waitingOn: "date",
      });
      expect(core.getItem(parentItem.id)?.completedAt).toBeNull();
      expect(core.getItem(repeating.id)?.completedAt).toBeNull();
      expect(core.getItem(chatItem1.id)?.completedAt).toBeNull();
      expect(core.getItem(chatQuestion.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Raise all prices by 10%?",
      });
      expect(core.getItem(repliedBack.id)).toMatchObject({
        completedAt: null,
        waitingOn: "agent",
      });
      expect(core.getItem(closedPrItem.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Ready to check: PR ready · Pull request 30 was closed without merging",
      });
      expect(core.getItem(followUpOld.id)).toMatchObject({
        completedAt: null,
        waitingOn: null,
      });

      // Completing the repeating item spawns the next round WITHOUT askedAbout, _t3* sync markers,
      // or round-specific links (links stay with the completed round, like comments).
      core.updateItem(repeating.id, { completedAt: now });
      const nextRound = core
        .listItems({ spaceId, includeCompleted: false })
        .find((i) => i.title === "Look at dark mode with fresh eyes");
      expect(nextRound).toBeDefined();
      expect(nextRound?.meta.askedAbout).toBeUndefined();
      expect(nextRound?.meta._t3WaitingKind).toBeUndefined();
      expect(readItemLinks(nextRound?.meta)).toEqual([]);
      expect(readItemLinks(core.getItem(repeating.id)?.meta).map((l) => l.url)).toContain(
        "https://example.com/checklist",
      );
    });

    it("ignores non-PR links in hasOpenT3SyncCandidates", () => {
      core.createItem({
        spaceId,
        title: "Read the article",
        meta: { links: [{ id: "art", url: "https://example.com/post", kind: "url" }] },
      });
      expect(hasOpenT3SyncCandidates(core)).toBe(false);
    });
  });

  describe("syncing T3 open PRs and waiting chats into Needs me (syncThreads: true)", () => {
    it("imports open PRs and waiting chats, maps Spaces by folder, and skips noise", () => {
      const prUrl = "https://git.example.com/alex/shop/pulls/7";
      const archivedProject: T3SnapshotProject = {
        id: "old",
        title: "Old",
        folder: "/Users/alex/code/old",
        isArchived: true,
      };

      const res = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT, BLOG_PROJECT, archivedProject],
        threads: [
          makeThread({
            id: "t-pr",
            projectId: "shop",
            title: "Add dark mode",
            pullRequests: [{ url: prUrl, number: 7, state: "open" }],
          }),
          makeThread({
            id: "t-wait",
            projectId: "blog",
            title: "Pick font size",
            status: "running",
            waitingForInput: true,
          }),
          // Noise that must NOT clutter Needs me
          makeThread({
            id: "t-running",
            projectId: "shop",
            title: "Agent still coding",
            status: "running",
            pullRequests: [{ url: "https://git.example.com/alex/shop/pulls/8", state: "open" }],
          }),
          makeThread({
            id: "t-watching",
            projectId: "shop",
            title: "Agent watching CI",
            willGoOn: true,
            pullRequests: [
              { url: "https://git.example.com/alex/shop/pulls/9", state: "open", watching: true },
            ],
          }),
          makeThread({
            id: "t-sub",
            projectId: "shop",
            title: "Subagent worker",
            isSubagent: true,
            waitingForInput: true,
          }),
          makeThread({
            id: "t-settled",
            projectId: "shop",
            title: "Already done",
            settled: true,
            waitingForInput: true,
          }),
          makeThread({
            id: "t-snoozed",
            projectId: "shop",
            title: "Snoozed thread",
            snoozed: true,
            waitingForInput: true,
          }),
          makeThread({
            id: "t-archived-proj",
            projectId: "old",
            title: "Archived project",
            waitingForInput: true,
          }),
        ],
        syncThreads: true,
      });

      expect(res).toMatchObject({ created: 2, updated: 0, completed: 0 });
      const needsMe = core.listItems({ waitingOn: "me", includeCompleted: false });
      expect(needsMe.map(({ title }) => title).sort()).toEqual(["Add dark mode", "Pick font size"]);

      const prItem = needsMe.find(({ title }) => title === "Add dark mode");
      expect(prItem).toMatchObject({
        spaceId,
        waitingOn: "me",
        waitingNote: "Open pull request in T3 Code (PR #7)",
        agentRef: "https://app.t3.codes/threads/here/t-pr",
      });
      expect(prItem && getItemChats(core, [prItem]).get(prItem.id)).toBe("t-pr");
      expect(readItemLinks(prItem?.meta)).toMatchObject([
        { url: prUrl, title: "PR #7", kind: "pr" },
      ]);

      const waitItem = needsMe.find(({ title }) => title === "Pick font size");
      expect(waitItem).toMatchObject({
        spaceId: core.peekDefaultSpaceId(),
        waitingOn: "me",
        waitingNote: "Waiting for your input in T3 Code",
      });
    });

    it("never duplicates items already covered by a B4Work item or GitHub sense", () => {
      const ghPr = "https://github.com/acme/shop/pull/15";
      core.upsertExternalItem({
        source: "sense",
        externalRef: "gh:pr:acme/shop#15",
        spaceId,
        type: "task",
        title: "Review PR #15",
        waitingOn: "me",
        agentRef: ghPr,
      });
      const existing = core.createItem({ spaceId, title: "Existing item" });
      recordT3Start(core, { itemId: existing.id, chatId: "t-existing", project: SHOP_PROJECT });

      const res = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "t-gh-dup",
            title: "Same PR as GH",
            pullRequests: [{ url: ghPr, number: 15, state: "open" }],
          }),
          makeThread({
            id: "t-existing",
            title: "Already started from B4Work",
            waitingForInput: true,
          }),
        ],
        syncThreads: true,
      });

      expect(res.created).toBe(0);
      expect(core.listActiveExternalItemsByPrefix("sense", "t3:thread:")).toEqual([]);
    });

    it("handles working -> needs me -> snoozed -> unsnoozed -> merged -> reopened lifecycle and preserves manual edits", () => {
      const prUrl = "https://git.example.com/alex/shop/pulls/21";
      const sync = (thread: T3SnapshotThread) =>
        syncT3SnapshotToCore(core, {
          projects: [SHOP_PROJECT],
          threads: [thread],
          syncThreads: true,
        });

      // 1. Open PR arrives -> Needs me
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          pullRequests: [{ url: prUrl, number: 21, state: "open" }],
        }),
      );
      const item = core.findExternalItemByRef("sense", "t3:thread:t-life");
      if (!item) throw new Error("Expected synced item");

      // User sets priority + adds their own reference link
      core.updateItem(item.id, {
        priority: "urgent",
        meta: {
          ...item.meta,
          links: [
            ...readItemLinks(item.meta),
            { id: "user-doc", url: "https://example.com/spec", title: "Spec", kind: "url" },
          ],
        },
      });

      // 2. Agent resumes working -> calmly leaves Needs me into With agents, preserving priority & custom link
      tick();
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          status: "running",
          pullRequests: [{ url: prUrl, number: 21, state: "open" }],
        }),
      );
      const workingItem = core.getItem(item.id);
      expect(workingItem).toMatchObject({
        priority: "urgent",
        waitingOn: "agent",
        waitingNote: "Working in T3 Code",
      });
      expect(readItemLinks(workingItem?.meta).map(({ url }) => url)).toEqual([
        prUrl,
        "https://example.com/spec",
      ]);

      // 3. Agent stops -> back into Needs me
      tick();
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          status: "idle",
          pullRequests: [{ url: prUrl, number: 21, state: "open" }],
        }),
      );
      expect(core.getItem(item.id)?.waitingOn).toBe("me");

      // 4. Snoozed in T3 -> paused out of Needs me (not completed), unsnoozed -> back in Needs me
      tick();
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          snoozed: true,
          pullRequests: [{ url: prUrl, number: 21, state: "open" }],
        }),
      );
      expect(core.getItem(item.id)).toMatchObject({ completedAt: null, waitingOn: "date" });

      tick();
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          snoozed: false,
          pullRequests: [{ url: prUrl, number: 21, state: "open" }],
        }),
      );
      expect(core.getItem(item.id)?.waitingOn).toBe("me");

      // 5. Merged in T3 -> auto-completed!
      tick();
      const merged = sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          pullRequests: [{ url: prUrl, number: 21, state: "merged" }],
        }),
      );
      expect(merged.completed).toBe(1);
      expect(core.getItem(item.id)).toMatchObject({ completedAt: now, waitingOn: null });

      // 6. Follow-up PR opened on same thread later -> reopens cleanly with both PR links
      const pr22 = "https://git.example.com/alex/shop/pulls/22";
      tick();
      sync(
        makeThread({
          id: "t-life",
          title: "Refactor billing",
          pullRequests: [
            { url: prUrl, number: 21, state: "merged" },
            { url: pr22, number: 22, state: "open" },
          ],
        }),
      );
      const reopened = core.getItem(item.id);
      expect(reopened).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Open pull request in T3 Code (PR #22)",
      });
      expect(readItemLinks(reopened?.meta).map(({ url }) => url)).toContain(pr22);
    });

    it("never resurrects trashed, archived, or canceled synced items", () => {
      const threads = ["t-del", "t-arch", "t-canc"].map((id) =>
        makeThread({ id, title: `Item ${id}`, waitingForInput: true }),
      );
      syncT3SnapshotToCore(core, { projects: [SHOP_PROJECT], threads, syncThreads: true });

      const del = core.findExternalItemByRef("sense", "t3:thread:t-del");
      const arch = core.findExternalItemByRef("sense", "t3:thread:t-arch");
      const canc = core.findExternalItemByRef("sense", "t3:thread:t-canc");
      const canceledStatus = core.listStatuses(spaceId).find(({ group }) => group === "canceled");
      if (!del || !arch || !canc || !canceledStatus) {
        throw new Error("Expected synced items and canceled status");
      }

      core.deleteItem(del.id);
      core.updateItem(arch.id, { archivedAt: now });
      core.updateItem(canc.id, { statusId: canceledStatus.id });

      // Disappear then return -> still never resurrected
      syncT3SnapshotToCore(core, { projects: [SHOP_PROJECT], threads: [], syncThreads: true });
      const res = syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads,
        syncThreads: true,
      });
      expect(res.created).toBe(0);
      expect(core.getItem(del.id)).toBeNull();
      expect(core.getItem(arch.id)?.archivedAt).toBe(now);
      expect(core.getItem(canc.id)?.statusId).toBe(canceledStatus.id);
    });

    it("covers every #273 safeguard: single item per PR across chats, upgrade dedup, new-question reopen, closed/vanished -> canceled, lastMessage, and GitHub dedup", async () => {
      const pr12 = "https://github.com/acme/shop/pull/12";
      const pr30 = "https://github.com/acme/shop/pull/30";

      // 1. Two chats reference the same open PR -> ONE item (oldest chat), and secondary chat's question surfaces on it
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "t-newer",
            title: "Review PR 12",
            createdAt: "2026-12-21T12:00:00.000Z",
            waitingForInput: true,
            lastMessage: "Should we rename the header?",
            pullRequests: [{ url: pr12, number: 12, state: "open" }],
          }),
          makeThread({
            id: "t-older",
            title: "Build PR 12",
            createdAt: "2026-12-20T12:00:00.000Z",
            pullRequests: [{ url: pr12, number: 12, state: "open" }],
          }),
        ],
        syncThreads: true,
      });
      const syncedPr12 = core.listActiveExternalItemsByPrefix("sense", "t3:thread:");
      expect(syncedPr12).toHaveLength(1);
      expect(syncedPr12[0]).toMatchObject({
        externalRef: "t3:thread:t-older",
        waitingOn: "me",
        waitingNote: "Another chat asks: Should we rename the header? · PR #12",
      });

      // 2. Upgrade cleanup: two pre-existing duplicate t3:thread:* items for the same PR -> newer one is canceled with comment naming older
      const olderDup = core.upsertExternalItem({
        source: "sense",
        externalRef: "t3:thread:t-dup-1",
        spaceId,
        type: "task",
        title: "Old PR 30 item",
        waitingOn: "me",
        meta: { links: [{ id: "d1", url: pr30, kind: "pr" }] },
      }).item;
      tick();
      const newerDup = core.upsertExternalItem({
        source: "sense",
        externalRef: "t3:thread:t-dup-2",
        spaceId,
        type: "task",
        title: "New PR 30 item",
        waitingOn: "me",
        meta: { links: [{ id: "d2", url: pr30, kind: "pr" }] },
      }).item;
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "t-dup-1",
            title: "Old PR 30 item",
            pullRequests: [{ url: pr30, number: 30, state: "open" }],
          }),
          makeThread({
            id: "t-dup-2",
            title: "New PR 30 item",
            pullRequests: [{ url: pr30, number: 30, state: "open" }],
          }),
        ],
        syncThreads: true,
      });
      const canceledStatusId = core.listStatuses(spaceId).find((s) => s.group === "canceled")?.id;
      expect(core.getItem(olderDup.id)?.statusId).not.toBe(canceledStatusId);
      expect(core.getItem(newerDup.id)?.statusId).toBe(canceledStatusId);
      expect(core.listItemComments(newerDup.id).at(-1)?.body).toContain("Old PR 30 item");

      // 3. Closed PR without merging -> canceled (NOT done!) with reason; vanished chat without Space -> archived;
      //    then a new question brings B4Work-canceled item back to open!
      const noSpaceThread = makeThread({
        id: "t-nospace",
        projectId: "blog",
        title: "Blog tweak",
        waitingForInput: true,
        lastMessage: "Use serif font?",
      });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT, BLOG_PROJECT],
        threads: [
          makeThread({
            id: "t-dup-1",
            title: "Old PR 30 item",
            pullRequests: [{ url: pr30, number: 30, state: "closed" }],
          }),
          noSpaceThread,
        ],
        syncThreads: true,
      });
      expect(core.getItem(olderDup.id)).toMatchObject({
        completedAt: null,
        statusId: canceledStatusId,
        waitingOn: null,
      });
      expect(core.listItemComments(olderDup.id).at(-1)?.body).toBe(
        "Pull request 30 was closed without merging.",
      );
      const blogItem = core.findExternalItemByRef("sense", "t3:thread:t-nospace");
      expect(blogItem?.waitingNote).toBe("Use serif font?");

      // Vanish blog chat -> canceled in Personal Space (which has a Dropped/canceled status)
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT, BLOG_PROJECT],
        threads: [],
        syncThreads: true,
      });
      const personalCanceledId = core
        .listStatuses(blogItem?.spaceId ?? "")
        .find((s) => s.group === "canceled")?.id;
      expect(personalCanceledId).toBeTruthy();
      expect(core.getItem(blogItem?.id ?? "")).toMatchObject({
        completedAt: null,
        statusId: personalCanceledId,
        waitingOn: null,
      });
      expect(core.listItemComments(blogItem?.id ?? "").at(-1)?.body).toBe(
        "The chat isn't in T3 Code any more.",
      );

      // New question on B4Work-canceled `t-dup-1` brings it back to an open status!
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "t-dup-1",
            title: "Old PR 30 item",
            waitingForInput: true,
            lastMessage: "Open a new PR instead?",
          }),
        ],
        syncThreads: true,
      });
      expect(core.getItem(olderDup.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Open a new PR instead?",
      });
      expect(core.getItem(olderDup.id)?.statusId).not.toBe(canceledStatusId);

      // 4. New question reopens/recalls even when user ticked off, put off, or chose Nobody / Someone else;
      //    meanwhile same ongoing question clears stale T3 note on Put off / Nobody.
      const qChat = makeThread({
        id: "t-q",
        title: "Deploy check",
        waitingForInput: true,
        lastMessage: "Question 1?",
      });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [qChat],
        syncThreads: true,
      });
      const qItem = core.findExternalItemByRef("sense", "t3:thread:t-q");
      if (!qItem) throw new Error("Expected qItem");

      // User puts it off (same ongoing question -> clears stale T3 waitingNote, stays put off)
      core.updateItem(qItem.id, { waitingOn: "date" });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [qChat],
        syncThreads: true,
      });
      expect(core.getItem(qItem.id)).toMatchObject({
        waitingOn: "date",
        scheduledFor: null,
        waitingNote: null,
      });

      // Chat stops waiting, then asks Question 2 -> brings back from Put off!
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: false, status: "running" }],
        syncThreads: true,
      });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: true, lastMessage: "Question 2?" }],
        syncThreads: true,
      });
      expect(core.getItem(qItem.id)).toMatchObject({
        waitingOn: "me",
        waitingNote: "Question 2?",
      });

      // User chooses "Nobody", chat stops waiting, then asks Question 3 -> brings back!
      core.updateItem(qItem.id, { waitingOn: null });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: false }],
        syncThreads: true,
      });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: true, lastMessage: "Question 3?" }],
        syncThreads: true,
      });
      expect(core.getItem(qItem.id)).toMatchObject({
        waitingOn: "me",
        waitingNote: "Question 3?",
      });

      // User ticks it off, chat stops waiting, then asks Question 4 -> reopens!
      core.updateItem(qItem.id, { completedAt: now });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: false }],
        syncThreads: true,
      });
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [{ ...qChat, waitingForInput: true, lastMessage: "Question 4?" }],
        syncThreads: true,
      });
      expect(core.getItem(qItem.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Question 4?",
      });

      // 5. GitHub sync skips PRs already covered by an open OR completed T3 item
      const pr44 = "https://github.com/acme/shop/pull/44";
      tick();
      syncT3SnapshotToCore(core, {
        projects: [SHOP_PROJECT],
        threads: [
          makeThread({
            id: "t-gh44",
            title: "PR 44 in T3",
            pullRequests: [{ url: pr44, number: 44, state: "open" }],
          }),
        ],
        syncThreads: true,
      });
      const gh44Item = core.findExternalItemByRef("sense", "t3:thread:t-gh44");
      if (!gh44Item) throw new Error("Expected gh44Item");
      const mockGh = async (args: string[]) => {
        if (args.includes("prs")) {
          return JSON.stringify([
            {
              number: 44,
              title: "PR 44 in T3",
              url: pr44,
              repository: { nameWithOwner: "acme/shop" },
            },
          ]);
        }
        return "[]";
      };
      const ghOpenRes = await syncGithubToCore(core, { spaceId, runner: mockGh });
      expect(ghOpenRes.created).toBe(0);
      expect(core.findExternalItemByRef("sense", "gh:pr:acme/shop#44")).toBeNull();

      // Even after the user ticks off the T3 item, GitHub sync STILL doesn't create a duplicate!
      core.updateItem(gh44Item.id, { completedAt: now });
      const ghDoneRes = await syncGithubToCore(core, { spaceId, runner: mockGh });
      expect(ghDoneRes.created).toBe(0);
      expect(core.findExternalItemByRef("sense", "gh:pr:acme/shop#44")).toBeNull();
    });

    it("keeps unsettled running chats (without PRs) and null-state PRs open instead of falsely completing them", () => {
      const pr55 = "https://github.com/acme/shop/pull/55";
      const pr56 = "https://github.com/acme/shop/pull/56";
      const sync = (threads: T3SnapshotThread[]) =>
        syncT3SnapshotToCore(core, {
          projects: [SHOP_PROJECT],
          threads,
          syncThreads: true,
        });

      // 1. Waiting chat without any PR yet -> imported into Needs me
      sync([
        makeThread({
          id: "t-no-pr",
          title: "Investigate flaky build",
          waitingForInput: true,
          lastMessage: "Should I upgrade Node?",
        }),
      ]);
      const noPrItem = core.findExternalItemByRef("sense", "t3:thread:t-no-pr");
      if (!noPrItem) throw new Error("Expected noPrItem");
      expect(noPrItem.waitingOn).toBe("me");

      // User answers in T3 Code -> chat is now running with no open PRs and unsettled -> stays open as Working!
      tick();
      const runningRes = sync([
        makeThread({
          id: "t-no-pr",
          title: "Investigate flaky build",
          status: "running",
          waitingForInput: false,
          settled: false,
          pullRequests: [],
        }),
      ]);
      expect(runningRes.completed).toBe(0);
      expect(core.getItem(noPrItem.id)).toMatchObject({
        completedAt: null,
        waitingOn: "agent",
        waitingNote: "Working in T3 Code",
      });

      // Chat pauses idle without being settled -> STILL stays open (never falsely marked done!)
      tick();
      const idleRes = sync([
        makeThread({
          id: "t-no-pr",
          title: "Investigate flaky build",
          status: "idle",
          waitingForInput: false,
          settled: false,
          pullRequests: [],
        }),
      ]);
      expect(idleRes.completed).toBe(0);
      expect(core.getItem(noPrItem.id)?.completedAt).toBeNull();

      // Explicit settle -> now auto-completes cleanly
      tick();
      const settledRes = sync([
        makeThread({
          id: "t-no-pr",
          title: "Investigate flaky build",
          status: "idle",
          settled: true,
          settledAt: now,
        }),
      ]);
      expect(settledRes.completed).toBe(1);
      expect(core.getItem(noPrItem.id)?.completedAt).toBe(now);

      // 2. Synced PR chat whose PR state temporarily returns null -> stays open (neither completed nor canceled)
      tick();
      sync([
        makeThread({
          id: "t-null-pr",
          title: "Ship PR 55 & 56",
          pullRequests: [
            { url: pr55, number: 55, state: "open" },
            { url: pr56, number: 56, state: "open" },
          ],
        }),
      ]);
      const nullPrItem = core.findExternalItemByRef("sense", "t3:thread:t-null-pr");
      if (!nullPrItem) throw new Error("Expected nullPrItem");

      // PR state lookup transiently returns null for both, or merged + null -> stays open!
      tick();
      expect(
        sync([
          makeThread({
            id: "t-null-pr",
            title: "Ship PR 55 & 56",
            pullRequests: [
              { url: pr55, number: 55, state: null },
              { url: pr56, number: 56, state: null },
            ],
          }),
        ]).completed,
      ).toBe(0);
      expect(core.getItem(nullPrItem.id)?.completedAt).toBeNull();

      tick();
      expect(
        sync([
          makeThread({
            id: "t-null-pr",
            title: "Ship PR 55 & 56",
            pullRequests: [
              { url: pr55, number: 55, state: "merged" },
              { url: pr56, number: 56, state: null },
            ],
          }),
        ]).completed,
      ).toBe(0);
      expect(core.getItem(nullPrItem.id)?.completedAt).toBeNull();

      // Once both PR states resolve to merged -> auto-completes!
      tick();
      expect(
        sync([
          makeThread({
            id: "t-null-pr",
            title: "Ship PR 55 & 56",
            pullRequests: [
              { url: pr55, number: 55, state: "merged" },
              { url: pr56, number: 56, state: "merged" },
            ],
          }),
        ]).completed,
      ).toBe(1);
      expect(core.getItem(nullPrItem.id)?.completedAt).toBe(now);
    });

    it("never auto-completes Phase 2 repeating items or parents with open subtasks, and pins undone t3:thread:* keys past 500 entries", () => {
      const prRep = "https://github.com/acme/shop/pull/61";
      const prParent = "https://github.com/acme/shop/pull/62";
      const prPinned = "https://github.com/acme/shop/pull/63";
      const prTrigger = "https://github.com/acme/shop/pull/64";
      const sync = (threads: T3SnapshotThread[]) =>
        syncT3SnapshotToCore(core, {
          projects: [SHOP_PROJECT],
          threads,
          syncThreads: true,
        });

      sync([
        makeThread({
          id: "t-rep",
          title: "Weekly release check",
          pullRequests: [{ url: prRep, number: 61, state: "open" }],
        }),
        makeThread({
          id: "t-parent",
          title: "Launch feature",
          pullRequests: [{ url: prParent, number: 62, state: "open" }],
        }),
        makeThread({
          id: "t-pinned",
          title: "Keep open after undo",
          pullRequests: [{ url: prPinned, number: 63, state: "open" }],
        }),
        makeThread({
          id: "t-trigger",
          title: "Trigger trim",
          pullRequests: [{ url: prTrigger, number: 64, state: "open" }],
        }),
      ]);

      const repItem = core.findExternalItemByRef("sense", "t3:thread:t-rep");
      const parentItem = core.findExternalItemByRef("sense", "t3:thread:t-parent");
      const pinnedItem = core.findExternalItemByRef("sense", "t3:thread:t-pinned");
      const triggerItem = core.findExternalItemByRef("sense", "t3:thread:t-trigger");
      if (!repItem || !parentItem || !pinnedItem || !triggerItem) {
        throw new Error("Expected synced items");
      }

      // 1. Add repeatRule to repItem and a nested open subtask under parentItem
      core.updateItem(repItem.id, {
        scheduledFor: "2026-12-22",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const sub = core.createItem({ spaceId, parentId: parentItem.id, title: "QA pass" });
      const nestedSub = core.createItem({ spaceId, parentId: sub.id, title: "Verify billing" });
      core.updateItem(sub.id, { completedAt: now });

      // All PRs merge & threads settle -> repItem and parentItem stay OPEN, pinnedItem completes
      tick();
      const firstMerge = sync([
        makeThread({
          id: "t-rep",
          title: "Weekly release check",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prRep, number: 61, state: "merged" }],
        }),
        makeThread({
          id: "t-parent",
          title: "Launch feature",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prParent, number: 62, state: "merged" }],
        }),
        makeThread({
          id: "t-pinned",
          title: "Keep open after undo",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prPinned, number: 63, state: "merged" }],
        }),
        makeThread({
          id: "t-trigger",
          title: "Trigger trim",
          pullRequests: [{ url: prTrigger, number: 64, state: "open" }],
        }),
      ]);
      expect(firstMerge.completed).toBe(1);
      expect(core.getItem(repItem.id)?.completedAt).toBeNull();
      expect(core.getItem(parentItem.id)?.completedAt).toBeNull();
      expect(core.getItem(pinnedItem.id)?.completedAt).toBe(now);

      // Completing the nested subtask lets parentItem auto-complete on the next sync
      core.updateItem(nestedSub.id, { completedAt: now });
      // Human undoes auto-completion of pinnedItem
      if (!firstMerge.batchId) throw new Error("Expected batchId");
      core.undoBatch(firstMerge.batchId);
      expect(core.getItem(pinnedItem.id)?.completedAt).toBeNull();

      // 2. Seed >500 newer auto-completed entries so trimAutoCompletedMap must evict old keys
      const existingMap = core.getAppStateJson<Record<string, string>>(
        "t3_auto_completed_keys",
        {},
      );
      const flooded: Record<string, string> = { ...existingMap };
      for (let i = 0; i < 520; i += 1) {
        flooded[`t3:thread:older-done-${i}`] = new Date(
          Date.parse(now) + (i + 10) * 1000,
        ).toISOString();
      }
      core.setAppStateJson("t3_auto_completed_keys", flooded);

      // Merge t-trigger (plus t-parent now that nestedSub is done) to trigger trimAutoCompletedMap
      tick(20);
      const afterFlood = sync([
        makeThread({
          id: "t-rep",
          title: "Weekly release check",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prRep, number: 61, state: "merged" }],
        }),
        makeThread({
          id: "t-parent",
          title: "Launch feature",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prParent, number: 62, state: "merged" }],
        }),
        makeThread({
          id: "t-pinned",
          title: "Keep open after undo",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prPinned, number: 63, state: "merged" }],
        }),
        makeThread({
          id: "t-trigger",
          title: "Trigger trim",
          settled: true,
          settledAt: now,
          pullRequests: [{ url: prTrigger, number: 64, state: "merged" }],
        }),
      ]);
      expect(afterFlood.completed).toBe(2); // parentItem + triggerItem only
      expect(core.getItem(parentItem.id)?.completedAt).toBe(now);
      expect(core.getItem(triggerItem.id)?.completedAt).toBe(now);
      expect(core.getItem(repItem.id)?.completedAt).toBeNull();
      expect(core.getItem(pinnedItem.id)?.completedAt).toBeNull();

      // Verify t3:thread:t-pinned survived >500-key trim and still won't re-complete
      const trimmedMap = core.getAppStateJson<Record<string, string>>("t3_auto_completed_keys", {});
      expect(trimmedMap["t3:thread:t-pinned"]).toBeDefined();
      tick();
      expect(
        sync([
          makeThread({
            id: "t-pinned",
            title: "Keep open after undo",
            settled: true,
            settledAt: now,
            pullRequests: [{ url: prPinned, number: 63, state: "merged" }],
          }),
        ]).completed,
      ).toBe(0);
      expect(core.getItem(pinnedItem.id)?.completedAt).toBeNull();
    });
  });

  it("normalizes PR URLs safely including subpaths like /files and rejects non-PR URLs", () => {
    expect(normalizePrUrl("https://Git.Example.com/Alex/App/pulls/7/")).toBe(
      "https://git.example.com/alex/app/pulls/7",
    );
    expect(normalizePrUrl("https://github.com/acme/shop/pull/12/files")).toBe(
      "https://github.com/acme/shop/pull/12",
    );
    expect(normalizePrUrl("https://example.com/article")).toBeNull();
    expect(normalizePrUrl("javascript:alert(1)")).toBeNull();
  });
});

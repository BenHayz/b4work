import { basename, resolve, sep } from "node:path";
import type {
  Item,
  PrQueueT3Overlay,
  T3Delivery,
  T3Model,
  T3Project,
  T3ProjectChoice,
  T3Status,
  T3SyncResult,
  UpdateT3SettingsInput,
  WorkOnItemInput,
  WorkOnItemResult,
} from "@b4work/contracts";
import { normalizePrQueueUrl } from "@b4work/contracts";
import {
  type B4WorkCore,
  B4WorkError,
  countRecentAgentStarts,
  getItemChats,
  getReplyState,
  getT3Memory,
  getT3Settings,
  getT3SyncPollingHints,
  getT3WaitingThreadState,
  hasAgent,
  listItemsInChats,
  listWaitingReplies,
  type MutationOptions,
  pauseReply,
  putReplyBack,
  recordT3Start,
  refuseReply,
  rememberT3,
  resolveSafeRepoPath,
  resumeAllSoonReplies,
  resumeChatReplies,
  resumeInChat,
  returnFromChat,
  syncT3SnapshotToCore,
  takeReply,
  updateT3Settings,
  type WaitingReply,
} from "@b4work/core";
import { workOnItem } from "./mcp/prompts.ts";
import {
  createT3Code,
  type T3Chat,
  type T3Code,
  T3Error,
  type T3ProjectDetails,
} from "./t3Code.ts";

/** Starts agents in T3 Code on the user's items, and stays in touch with them. */
export interface T3Work {
  getStatus(): T3Status;
  /** What the user ran their last chats with, the newest first. */
  listModels(): Promise<T3Model[]>;
  update(input: UpdateT3SettingsInput, options?: MutationOptions): Promise<T3Status>;
  /** Where an agent can work on the item. */
  getProjectChoice(itemId: string): Promise<T3ProjectChoice>;
  /** Starts an agent on the item, or says that the user has to choose a project. */
  workOn(
    itemId: string,
    input: WorkOnItemInput,
    options?: MutationOptions,
  ): Promise<WorkOnItemResult>;
  /** Sends a reply to its agent. Null when that isn't one in T3 Code. */
  deliver(
    commentId: string,
    options?: {
      /** Whether the user gets a few seconds to take it back first. */
      letsUndo?: boolean;
    },
  ): Promise<T3Delivery | null>;
  /** Shows the item's chat to the user. */
  open(itemId: string): Promise<void>;
  /** Shows a specific T3 Code chat to the user by thread ID (used by the live PR review queue). */
  openThread(threadId: string, environmentId?: string | null): Promise<void>;
  /**
   * Returns a best-effort live map of canonical PR URL -> active T3 Code thread overlay.
   * Never mutates items and degrades cleanly to `{ connected: false, byPrUrl: new Map() }`
   * when T3 Code is off or closed.
   */
  getPrThreadOverlay(options?: {
    refresh?: boolean;
  }): Promise<{ connected: boolean; byPrUrl: Map<string, PrQueueT3Overlay> }>;
  /** Syncs open pull requests, waiting chats, and merged/settled completions with T3 Code now. */
  syncNow(options?: MutationOptions): Promise<T3SyncResult>;
  /** Wakes polling immediately (e.g. when a browser/app page opens `/api/stream`). */
  wake(): void;
  /** Checks now and periodically from here on, while T3 Code is switched on. */
  start(): void;
  /** Sends what is left to send, and gives items back whose agent has stopped. */
  check(): Promise<void>;
  stop(): void;
}

const CHECK_INTERVAL_MS = 60_000;
const IDLE_MEDIUM_AFTER_MS = 60 * 60_000;
const IDLE_MEDIUM_INTERVAL_MS = 6 * 60_000;
const IDLE_LONG_AFTER_MS = 2 * 60 * 60_000;
const IDLE_LONG_INTERVAL_MS = 10 * 60_000;
const FULL_PROJECT_SWEEP_MS = 30 * 60_000;
/** Longer than people see the message with the button to undo it. */
const UNDO_MS = 10_000;
/** A chat takes a moment to get going with what it was sent. */
const SETTLE_MS = 60_000;
const MAX_LOOK_PAUSE_MS = 10 * 60_000;
const MAX_MODELS = 6;
/** Each question to T3 Code starts a program. */
const MAX_QUESTIONS_AT_ONCE = 4;
const PR_OVERLAY_CACHE_MS = 30_000;
const WORKING_CHAT_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const THREAD_ID_RE = /^[A-Za-z0-9][\w:.-]*$/;

export function createT3Work(
  core: B4WorkCore,
  options: { t3?: T3Code; undoMs?: number; shutdownSignal?: AbortSignal } = {},
): T3Work {
  const t3 = options.t3 ?? createT3Code();
  /** The items that an agent is being started on. */
  const starting = new Set<string>();
  /** When to look after each chat again. */
  const lookAgainAt = new Map<string, number>();
  /** Why replies didn't reach their agent, by the ids of their comments. */
  const problems = new Map<string, string>();
  /** The chats that get nothing for now, because the user can still take something back. */
  const paused = new Map<string, NodeJS.Timeout>();
  let lastDelivery: Promise<unknown> = Promise.resolve();
  let onItsWay: WaitingReply | null = null;
  /** Whether T3 Code wasn't open when B4Work last sent something there. */
  let isAway = false;
  let timer: NodeJS.Timeout | undefined;
  let isChecking = false;
  let syncInFlight: Promise<T3SyncResult | null> | null = null;
  let stopped = false;
  let cachedProjects: T3ProjectDetails[] = [];
  let lastFullSweepAt = 0;
  let lastCandidateFingerprint = "";
  let lastSnapshotDigest: string | null = null;
  let lastNewsAt: number | null = null;
  let nextSyncAt = 0;
  let prOverlayCache: {
    at: number;
    connected: boolean;
    byPrUrl: Map<string, PrQueueT3Overlay>;
  } | null = null;

  const nowMs = () => Date.parse(core.nowIso());
  /** The user or an agent may have done something with it while T3 Code took its time to answer. */
  const isUnchanged = ({ id, version }: Item) => !stopped && core.getItem(id)?.version === version;

  function rememberEnvironment(environmentId: string | null | undefined): void {
    if (stopped || !environmentId || environmentId === getT3Memory(core).environmentId) return;
    rememberT3(core, { environmentId });
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  const getStatus = (): T3Status => ({
    settings: getT3Settings(core),
    isInstalled: t3.isInstalled(),
  });

  async function listModels(): Promise<T3Model[]> {
    const projects = getInUse(await t3.listProjects());
    const chats = (await inTurn(projects, ({ id }) => t3.listChats(id)))
      .flat()
      .filter(({ isByUser }) => isByUser)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    rememberEnvironment(chats[0]?.environmentId);
    const models = new Set<string>();
    const newest = chats.filter(({ model }) => !models.has(model) && models.add(model));
    return inTurn(newest.slice(0, MAX_MODELS), ({ id }) => t3.getModel(id));
  }

  async function update(
    input: UpdateT3SettingsInput,
    mutationOptions?: MutationOptions,
  ): Promise<T3Status> {
    const current = getT3Settings(core);
    let { model } = input;
    if (input.enabled && !model && !current.model) {
      [model] = await listModels();
      if (!model) {
        throw new B4WorkError(
          "VALIDATION",
          "Start a chat in T3 Code first. B4Work then uses the same model.",
        );
      }
    }
    let disabledNotice: T3Status["disabledNotice"];
    const isDisabling = current.enabled && input.enabled === false;
    if (isDisabling) {
      const waitingReplies = listWaitingReplies(core);
      const waitingItemIds = new Set(waitingReplies.map((reply) => reply.itemId));
      const activeAgents = [...listItemsInChats(core).values()]
        .flat()
        .filter(({ item, isReturned }) => !isReturned && !waitingItemIds.has(item.id)).length;
      const cancelledReplies = waitingReplies.length;
      if (activeAgents > 0 || cancelledReplies > 0) {
        disabledNotice = { activeAgents, cancelledReplies };
      }
    }
    updateT3Settings(core, { ...input, ...(model && { model }) }, mutationOptions);
    // Clear undo timers only after updateT3Settings authorizes and persists the switch-off
    if (isDisabling) {
      for (const timer of paused.values()) clearTimeout(timer);
      paused.clear();
    }
    if (!current.syncThreads && input.syncThreads === true && getT3Settings(core).enabled) {
      lastFullSweepAt = 0;
      nextSyncAt = 0;
      lastNewsAt = nowMs();
      void check().catch((err) => console.warn("[b4work-t3] couldn't sync with T3 Code:", err));
    }
    return { ...getStatus(), ...(disabledNotice ? { disabledNotice } : {}) };
  }

  // -------------------------------------------------------------------------
  // Starting an agent
  // -------------------------------------------------------------------------

  async function getProjectChoice(itemId: string): Promise<T3ProjectChoice> {
    const item = core.getItem(itemId);
    if (!item) throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
    return describeChoice(core, item, await listProjects());
  }

  async function listProjects(): Promise<T3ProjectDetails[]> {
    const projects = await t3.listProjects();
    if (projects.length > 0) return projects;
    throw new B4WorkError("VALIDATION", "Add a project in T3 Code first.");
  }

  async function workOn(
    itemId: string,
    input: WorkOnItemInput,
    mutationOptions: MutationOptions = {},
  ): Promise<WorkOnItemResult> {
    if (mutationOptions.actor && mutationOptions.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user can start an agent on an item");
    }
    const { enabled, maxPerHour } = getT3Settings(core);
    if (!enabled) {
      throw new B4WorkError("VALIDATION", "Switch on T3 Code in Settings > Connections first.");
    }
    const item = core.getItemForAgent(itemId);
    if (starting.has(item.id)) {
      throw new B4WorkError("CONFLICT", "An agent is starting on this already.");
    }
    if (countRecentAgentStarts(core) + starting.size >= maxPerHour) {
      throw new B4WorkError(
        "CONFLICT",
        `B4Work has started ${maxPerHour} agents within an hour, which is your limit. You can change it in Settings > Connections.`,
      );
    }
    starting.add(item.id);
    try {
      return await startOn(item, input, mutationOptions);
    } finally {
      starting.delete(item.id);
    }
  }

  async function startOn(
    item: Item,
    { projectId, isForSpace }: WorkOnItemInput,
    mutationOptions: MutationOptions,
  ): Promise<WorkOnItemResult> {
    const projects = await listProjects();
    // The user should hear of the agent that has it, or of a chat that could go on with it
    const project = projectId
      ? projects.find(({ id }) => id === projectId)
      : hasAgent(core, item)
        ? undefined
        : findSpaceProject(core, item, getInUse(projects));
    if (!project) {
      if (!projectId) return { status: "needs_project" };
      throw new B4WorkError("NOT_FOUND", "This project isn't in T3 Code anymore.");
    }
    const chatId = await t3.start({
      project,
      title: item.title,
      model: getT3Settings(core).model,
      message: (hasOwnCopy) => buildWorkPrompt(item.id, hasOwnCopy ? project.folder : null),
    });
    recordT3Start(core, { itemId: item.id, chatId, project, isForSpace }, mutationOptions);
    return { status: "started", projectTitle: project.title };
  }

  // -------------------------------------------------------------------------
  // Replies
  // -------------------------------------------------------------------------

  async function deliver(commentId: string, { letsUndo = false } = {}): Promise<T3Delivery | null> {
    if (stopped) return null;
    const reply = listWaitingReplies(core).find((waiting) => waiting.commentId === commentId);
    if (!reply) return null;
    clearTimeout(paused.get(reply.chatId));
    if (letsUndo) {
      pauseReply(core, reply);
      pause(reply.chatId);
      return { status: "soon" };
    }
    // An earlier answer goes out before it, although the user could still take that one back
    paused.delete(reply.chatId);
    resumeChatReplies(core, reply.chatId);
    await sendReplies();
    if (stopped) return null;
    const problem = problems.get(commentId);
    if (problem) return { status: "refused", problem };
    const status = getReplyState(core, commentId);
    return status && { status };
  }

  function pause(chatId: string): void {
    const goOn = () => {
      paused.delete(chatId);
      if (stopped) return;
      resumeChatReplies(core, chatId);
      sendReplies().catch((err) => console.warn("[b4work-t3] couldn't send a reply:", err));
    };
    paused.set(chatId, setTimeout(goOn, options.undoMs ?? UNDO_MS).unref());
  }

  /** One after the other, so that an agent gets them in the right order. */
  function sendReplies(): Promise<void> {
    const delivery = lastDelivery.then(async () => {
      while (!stopped) {
        const reply = takeReply(core, (chatId) => paused.has(chatId));
        if (!reply) return;
        onItsWay = reply;
        await sendReply(reply);
        onItsWay = null;
        if (isAway) return;
      }
    });
    lastDelivery = delivery.catch(() => {});
    return delivery;
  }

  async function sendReply(reply: WaitingReply): Promise<void> {
    try {
      await t3.send(reply.chatId, buildReplyMessage(reply));
      isAway = false;
      lookAgainAt.set(reply.chatId, nowMs() + SETTLE_MS);
    } catch (err) {
      if (stopped) return;
      const reason = err instanceof T3Error ? err.reason : null;
      isAway = reason === "away";
      if (isAway) {
        if (getT3Settings(core).enabled) return putReplyBack(core, reply);
        const problem = "Your reply wasn't sent because T3 Code was switched off.";
        const refused = refuseReply(core, reply, problem, { isWaiting: false });
        for (const commentId of refused) problems.set(commentId, problem);
        return;
      }

      const said = err instanceof Error ? err.message : String(err);
      const problem =
        reason === "unclear"
          ? `B4Work can't tell if your reply has reached the agent. ${said}`
          : `Your reply didn't reach the agent. ${said}`;
      const { state } = await t3.look(reply.chatId).catch(() => ({ state: null }));
      if (stopped) return;
      const refused = refuseReply(core, reply, problem, { isWaiting: state === "needs_user" });
      for (const commentId of refused) problems.set(commentId, problem);
    }
  }

  // -------------------------------------------------------------------------
  // Chats
  // -------------------------------------------------------------------------

  async function open(itemId: string): Promise<void> {
    const item = core.getItem(itemId);
    const chatId = item && getItemChats(core, [item]).get(item.id);
    if (!chatId) throw new B4WorkError("NOT_FOUND", "This item has no chat in T3 Code.");
    await openThread(chatId);
  }

  async function openThread(threadId: string, environmentId?: string | null): Promise<void> {
    if (!THREAD_ID_RE.test(threadId)) {
      throw new B4WorkError("VALIDATION", "This does not look like a T3 Code chat.");
    }
    let resolvedEnv = environmentId?.trim() || getT3Memory(core).environmentId;
    if (!resolvedEnv) {
      ({ environmentId: resolvedEnv } = await t3.look(threadId));
      rememberEnvironment(resolvedEnv);
    }
    if (!resolvedEnv) throw new T3Error("away", "Open T3 Code to see this chat.");
    await t3.open(threadId, resolvedEnv);
  }

  async function getPrThreadOverlay(opts?: {
    refresh?: boolean;
  }): Promise<{ connected: boolean; byPrUrl: Map<string, PrQueueT3Overlay> }> {
    if (stopped || !getT3Settings(core).enabled) {
      return { connected: false, byPrUrl: new Map() };
    }
    const now = nowMs();
    if (!opts?.refresh && prOverlayCache && now - prOverlayCache.at < PR_OVERLAY_CACHE_MS) {
      return {
        connected: prOverlayCache.connected,
        byPrUrl: new Map(prOverlayCache.byPrUrl),
      };
    }
    try {
      const projects = getInUse(await t3.listProjects());
      if (stopped) return { connected: false, byPrUrl: new Map() };
      const chats = (await inTurn(projects, ({ id }) => t3.listChats(id))).flat();
      if (stopped) return { connected: false, byPrUrl: new Map() };
      rememberEnvironment(chats.find(({ environmentId }) => environmentId)?.environmentId);

      const byPrUrl = new Map<
        string,
        { overlay: PrQueueT3Overlay; rank: number; sortKey: string }
      >();
      for (const chat of chats) {
        if (chat.isSubagent || chat.settled || chat.snoozed) continue;
        const waitingForInput = chat.waitingForInput || chat.status === "waiting";
        const isWorking = WORKING_CHAT_STATUSES.has(chat.status) || chat.willGoOn;
        const rank = waitingForInput ? 3 : isWorking ? 2 : 1;
        const sortKey = chat.updatedAt ?? chat.createdAt;
        for (const pr of chat.pullRequests) {
          if (pr.state && pr.state !== "open") continue;
          const canonical = normalizePrQueueUrl(pr.url);
          if (!canonical) continue;
          const existing = byPrUrl.get(canonical);
          if (
            !existing ||
            rank > existing.rank ||
            (rank === existing.rank && sortKey > existing.sortKey)
          ) {
            byPrUrl.set(canonical, {
              rank,
              sortKey,
              overlay: {
                threadId: chat.id,
                environmentId: chat.environmentId,
                title: chat.title.trim() || "T3 Code chat",
                link: chat.link,
                status: chat.status,
                isWorking,
                waitingForInput,
              },
            });
          }
        }
      }
      const flat = new Map<string, PrQueueT3Overlay>();
      for (const [url, entry] of byPrUrl) flat.set(url, entry.overlay);
      prOverlayCache = { at: nowMs(), connected: true, byPrUrl: flat };
      return { connected: true, byPrUrl: new Map(flat) };
    } catch (err) {
      if (err instanceof T3Error && (err.reason === "away" || err.reason === "unclear")) {
        return { connected: false, byPrUrl: new Map() };
      }
      return { connected: false, byPrUrl: new Map() };
    }
  }

  /** Nobody else would tell the user that an agent has stopped without a word in B4Work. */
  async function lookAfterChats(): Promise<void> {
    for (const [chatId, items] of listItemsInChats(core)) {
      const now = nowMs();
      const age = now - Math.max(...items.map(({ item }) => Date.parse(item.updatedAt)));
      if (age < SETTLE_MS || now < (lookAgainAt.get(chatId) ?? 0)) continue;
      // Each look takes half a second, and what has worked for hours won't stop any minute now
      lookAgainAt.set(chatId, now + Math.min(age / 10, MAX_LOOK_PAUSE_MS));

      let problem: string | null;
      try {
        problem = await findProblem(
          chatId,
          items.some(({ isReturned }) => !isReturned),
        );
      } catch (err) {
        if (!(err instanceof T3Error)) throw err;
        if (err.reason === "away") return;
        if (err.reason !== "gone") continue;
        problem = err.message;
      }
      if (stopped) return;
      for (const [index, { item, isReturned }] of items.entries()) {
        if (!isUnchanged(item)) continue;
        if (problem !== null && !isReturned) returnFromChat(core, item.id, problem, chatId);
        // Nobody knows which of its items the agent goes on with, but most likely with the last one
        if (problem === null && isReturned && index === 0) resumeInChat(core, item.id);
      }
    }
  }

  /** Why the agent in a chat doesn't go on, or null when it does. */
  async function findProblem(chatId: string, hasItems: boolean): Promise<string | null> {
    const chat = await t3.look(chatId);
    rememberEnvironment(chat.environmentId);
    if (chat.state === "working") return null;
    if (chat.state === "stopped" && hasItems) {
      const listed = (await t3.listChats(chat.projectId)).find(({ id }) => id === chatId);
      if (listed?.willGoOn) return null;
    }
    return describeProblem(chat);
  }

  async function syncWithT3(options: {
    manual: boolean;
    mutationOptions?: MutationOptions;
  }): Promise<T3SyncResult | null> {
    if (stopped) return null;
    const { enabled, syncThreads } = getT3Settings(core);
    if (!enabled) {
      if (options.manual) {
        throw new B4WorkError("VALIDATION", "Switch on T3 Code in Settings > Connections first.");
      }
      return null;
    }
    const now = nowMs();
    if (!options.manual && now < nextSyncAt) {
      return null;
    }
    const hints = syncThreads ? null : getT3SyncPollingHints(core);
    if (!options.manual && !syncThreads && !hints?.hasCandidates) {
      return null;
    }
    if (syncInFlight) return syncInFlight;
    const run = (async (): Promise<T3SyncResult | null> => {
      try {
        const needsFullSweep =
          options.manual ||
          syncThreads ||
          lastFullSweepAt === 0 ||
          cachedProjects.length === 0 ||
          (hints !== null &&
            (hints.knownProjectIds.length === 0 ||
              hints.candidateFingerprint !== lastCandidateFingerprint)) ||
          now - lastFullSweepAt >= FULL_PROJECT_SWEEP_MS;

        let projects: T3ProjectDetails[];
        let projectIdsToPoll: string[];
        let partialProjects: string[] | undefined;

        if (needsFullSweep) {
          projects = getInUse(await t3.listProjects());
          if (stopped) return null;
          cachedProjects = projects;
          lastFullSweepAt = now;
          if (hints) lastCandidateFingerprint = hints.candidateFingerprint;
          projectIdsToPoll = projects.map(({ id }) => id);
        } else {
          projects = cachedProjects;
          const knownSet = new Set(hints?.knownProjectIds ?? []);
          projectIdsToPoll = projects.filter(({ id }) => knownSet.has(id)).map(({ id }) => id);
          if (projectIdsToPoll.length === 0) {
            projects = getInUse(await t3.listProjects());
            if (stopped) return null;
            cachedProjects = projects;
            lastFullSweepAt = now;
            projectIdsToPoll = projects.map(({ id }) => id);
          } else {
            partialProjects = projectIdsToPoll;
          }
        }

        const chats = (await inTurn(projectIdsToPoll, (id) => t3.listChats(id))).flat();
        if (stopped) return null;
        rememberEnvironment(chats.find(({ environmentId }) => environmentId)?.environmentId);

        // Re-read settings in case the user switched T3 Code off while we waited
        const latest = getT3Settings(core);
        if (!latest.enabled) return null;

        // Fetch one-line agent message via `thread show` ONCE per newly-waiting chat
        const lastMessages = new Map<string, string>();
        if (latest.syncThreads) {
          const prevWaiting = getT3WaitingThreadState(core);
          const newlyWaiting = chats.filter(
            (chat) =>
              !chat.isSubagent &&
              !chat.settled &&
              !chat.snoozed &&
              (chat.waitingForInput || chat.status === "waiting") &&
              !prevWaiting[chat.id],
          );
          if (newlyWaiting.length > 0) {
            await inTurn(newlyWaiting, async (chat) => {
              try {
                const detail = await t3.look(chat.id);
                if (detail.lastMessage) {
                  lastMessages.set(chat.id, oneLine(detail.lastMessage));
                }
              } catch {
                // Best-effort: fallback to generic waiting note if look fails
              }
            });
            if (stopped) return null;
          }
        }

        const snapshotThreads = chats.map((chat) => {
          const lastMessage = lastMessages.get(chat.id);
          return lastMessage !== undefined ? { ...chat, lastMessage } : chat;
        });

        const result = syncT3SnapshotToCore(
          core,
          {
            projects,
            threads: snapshotThreads,
            syncThreads: latest.syncThreads,
            ...(partialProjects ? { partialProjects } : {}),
          },
          options.mutationOptions,
        );

        const digest = buildChatsDigest(chats);
        const hadNews =
          options.manual ||
          digest !== lastSnapshotDigest ||
          result.created + result.updated + result.completed > 0;
        lastSnapshotDigest = digest;
        const finishNow = nowMs();
        if (hadNews || lastNewsAt === null) {
          lastNewsAt = finishNow;
        }
        const idleMs = finishNow - lastNewsAt;
        const pauseMs =
          idleMs >= IDLE_LONG_AFTER_MS
            ? IDLE_LONG_INTERVAL_MS
            : idleMs >= IDLE_MEDIUM_AFTER_MS
              ? IDLE_MEDIUM_INTERVAL_MS
              : CHECK_INTERVAL_MS;
        nextSyncAt = finishNow + pauseMs;

        return result;
      } catch (err) {
        if (options.manual) throw err;
        if (err instanceof T3Error && (err.reason === "away" || err.reason === "unclear")) {
          return null;
        }
        throw err;
      }
    })();
    syncInFlight = run;
    try {
      return await run;
    } finally {
      if (syncInFlight === run) syncInFlight = null;
    }
  }

  async function syncNow(mutationOptions: MutationOptions = {}): Promise<T3SyncResult> {
    if (mutationOptions.actor && mutationOptions.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user can sync with T3 Code");
    }
    lastNewsAt = nowMs();
    nextSyncAt = 0;
    const result = await syncWithT3({ manual: true, mutationOptions });
    return (
      result ?? {
        created: 0,
        updated: 0,
        completed: 0,
        skipped: 0,
        totalProcessed: 0,
        batchId: null,
      }
    );
  }

  function wake(): void {
    if (stopped || !getT3Settings(core).enabled) return;
    lastNewsAt = nowMs();
    nextSyncAt = 0;
    void check().catch((err) => console.warn("[b4work-t3] couldn't wake T3 Code sync:", err));
  }

  async function check(): Promise<void> {
    if (stopped || isChecking) return;
    isChecking = true;
    try {
      await sendReplies();
      if (!stopped) await lookAfterChats();
      if (!stopped) await syncWithT3({ manual: false });
    } finally {
      isChecking = false;
    }
  }

  const start = () => {
    if (stopped || timer) return;
    resumeAllSoonReplies(core);
    const run = () => {
      check().catch((err) => console.warn("[b4work-t3] couldn't look after the chats:", err));
    };
    timer = setInterval(run, CHECK_INTERVAL_MS);
    timer.unref();
    run();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const pausedTimer of paused.values()) clearTimeout(pausedTimer);
    paused.clear();
    // T3 Code most likely still isn't open, so the reply waits on (unless T3 Code was switched off)
    if (onItsWay && isAway && getT3Settings(core).enabled) putReplyBack(core, onItsWay);
  };
  options.shutdownSignal?.addEventListener("abort", stop, { once: true });

  return {
    getStatus,
    listModels,
    update,
    getProjectChoice,
    workOn,
    deliver,
    open,
    openThread,
    getPrThreadOverlay,
    syncNow,
    wake,
    start,
    check,
    stop,
  };
}

function buildChatsDigest(
  chats: ReadonlyArray<{
    id: string;
    status: string;
    waitingForInput: boolean;
    settled: boolean;
    snoozed: boolean;
    pullRequests: ReadonlyArray<{ url: string; state: string | null }>;
  }>,
): string {
  return [...chats]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(
      (chat) =>
        `${chat.id}:${chat.status}:${+chat.waitingForInput}:${+chat.settled}:${+chat.snoozed}:${chat.pullRequests.map((pr) => `${pr.url}=${pr.state ?? ""}`).join(",")}`,
    )
    .join("|");
}

function describeProblem(chat: T3Chat): string {
  if (chat.state === "needs_user") return "The agent waits for your answer in T3 Code.";
  if (chat.wasStopped) return "The agent was stopped in T3 Code.";
  if (chat.error) return `The agent stopped, because something went wrong: ${oneLine(chat.error)}`;
  if (chat.lastMessage) return `The agent stopped, and said last: ${oneLine(chat.lastMessage)}`;
  return "The agent stopped without a word.";
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Asks about each, a few at a time. */
async function inTurn<T, R>(list: readonly T[], ask: (one: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  for (let at = 0; at < list.length; at += MAX_QUESTIONS_AT_ONCE) {
    const some = list.slice(at, at + MAX_QUESTIONS_AT_ONCE);
    answers.push(...(await Promise.all(some.map(ask))));
  }
  return answers;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/** People can still choose an archived one, but B4Work doesn't. */
const getInUse = (projects: readonly T3ProjectDetails[]) =>
  projects.filter(({ isArchived }) => !isArchived);

/** The project for everything in the item's Space: the user's choice, or where its folder is. */
function findSpaceProject(
  core: B4WorkCore,
  item: Item,
  projects: readonly T3ProjectDetails[],
): T3ProjectDetails | undefined {
  const space = item.spaceId ? core.getSpace(item.spaceId) : null;
  if (!space) return undefined;
  const known = getT3Memory(core).spaceProjects[space.id];
  const chosen = known?.isForAll ? projects.find(({ id }) => id === known.id) : undefined;
  if (chosen || !space.repoPath) return chosen;
  const spaceFolder = `${comparablePath(space.repoPath)}${sep}`;
  // A project can be inside of another one
  return projects
    .filter(({ folder }) => spaceFolder.startsWith(`${comparablePath(folder)}${sep}`))
    .sort((a, b) => b.folder.length - a.folder.length)[0];
}

/** People can write the path of a folder in several ways. */
function comparablePath(path: string): string {
  const found = resolveSafeRepoPath(path);
  return (found.ok ? found.realPath : resolve(path)).toLowerCase();
}

function describeChoice(
  core: B4WorkCore,
  item: Item,
  projects: readonly T3ProjectDetails[],
): T3ProjectChoice {
  const inUse = getInUse(projects);
  const forSpace = findSpaceProject(core, item, inUse);
  const suggested = forSpace ?? guessProject(core, item, inUse);
  return {
    projects: projects
      .map(({ id, title, folder, isArchived }): T3Project => ({ id, title, folder, isArchived }))
      .sort((a, b) => +a.isArchived - +b.isArchived || a.title.localeCompare(b.title)),
    suggestedId: suggested?.id ?? null,
    spaceProjectId: forSpace?.id ?? null,
    hasAgent: hasAgent(core, item),
  };
}

/** The project that the item is named after, or the last one in its Space. */
function guessProject(
  core: B4WorkCore,
  item: Item,
  projects: readonly T3ProjectDetails[],
): T3ProjectDetails | undefined {
  const parent = item.parentId ? core.getItem(item.parentId) : null;
  const named = projects
    .flatMap((project) =>
      [project.title, basename(project.folder)].map((name) => ({ project, words: toWords(name) })),
    )
    .filter(({ words }) => words !== "")
    .sort((a, b) => b.words.length - a.words.length);
  for (const { title } of parent ? [item, parent] : [item]) {
    const match = named.find(({ words }) => toWords(title).includes(words));
    if (match) return match.project;
  }
  const last = item.spaceId ? getT3Memory(core).spaceProjects[item.spaceId] : undefined;
  return projects.find(({ id }) => id === last?.id);
}

/** " fix the shop " for "Fix the shop!", which has the words " the shop " in it, but not " hop ". */
function toWords(text: string): string {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return words ? ` ${words.join(" ")} ` : "";
}

// ---------------------------------------------------------------------------
// What agents are told. They read the item themselves, marked as what it is.
// ---------------------------------------------------------------------------

function buildWorkPrompt(itemId: string, originalFolder: string | null): string {
  const lines = [...workOnItem(itemId), "- What I reply in B4Work comes into this chat."];
  if (originalFolder) {
    lines.push(`- You work in a copy of the project. The project itself is in ${originalFolder}`);
  }
  return lines.join("\n");
}

function buildReplyMessage({ itemId, body }: WaitingReply): string {
  return [
    `My reply on the B4Work item ${itemId}:`,
    "",
    body,
    "",
    "Go on with it. Then hand it in with b4work_finish_work, or call b4work_ask_human if you need something else from me.",
  ].join("\n");
}

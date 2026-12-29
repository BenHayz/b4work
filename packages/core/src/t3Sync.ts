import { randomUUID } from "node:crypto";
import { resolve, sep } from "node:path";
import {
  type Item,
  type ItemLink,
  inferItemLinkKind,
  MAX_ITEM_LINKS,
  readHandedIn,
  readItemLinks,
  type Space,
  type T3SyncResult,
  validateItemLinkUrl,
} from "@b4work/contracts";
import type { B4WorkCore } from "./b4work.ts";
import type { MutationOptions } from "./context.ts";
import { resolveSafeRepoPath } from "./gitRepo.ts";
import { getItemChats, listChatItemIds, listWaitingReplyItemIds } from "./itemChats.ts";
import { T3_ACTOR } from "./itemEvents.ts";
import { IS_OPEN_SQL } from "./itemSql.ts";
import { getT3Memory } from "./t3Settings.ts";

// Data-driven sync between T3 Code chats/PRs and B4Work items:
// 1. Reconciles existing open items: auto-completes only explicit hand-ins or merge-questions
//    whose PRs all merged, and surfaces observed merge/close/settle transitions on mentions.
// 2. When `syncThreads` is on, keeps Needs me in sync with open PRs and waiting chats in T3 Code
//    (one item per PR, reopening on new questions, canceling closed/vanished items).

export interface T3SnapshotPullRequest {
  url: string;
  number?: number | null;
  repository?: string | null;
  state: "open" | "merged" | "closed" | null;
  watching?: boolean;
}

export interface T3SnapshotThread {
  id: string;
  projectId: string;
  title: string;
  link: string;
  status: string;
  createdAt?: string | null;
  willGoOn: boolean;
  waitingForInput: boolean;
  settled: boolean;
  settledAt: string | null;
  snoozed: boolean;
  isSubagent: boolean;
  /** One-line excerpt of the agent's latest message, fetched once per new waiting question. */
  lastMessage?: string | null;
  pullRequests: readonly T3SnapshotPullRequest[];
}

export interface T3SnapshotProject {
  id: string;
  title: string;
  folder: string;
  isArchived: boolean;
}

export interface T3SyncSnapshot {
  projects: readonly T3SnapshotProject[];
  threads: readonly T3SnapshotThread[];
  /** When true, also imports open PRs and waiting chats as Needs me items. */
  syncThreads: boolean;
  /** When true, `threads` covers only a subset of projects (skip vanished-chat cleanup for other projects). */
  partialProjects?: readonly string[];
}

export interface T3SyncPollingHints {
  hasCandidates: boolean;
  candidateFingerprint: string;
  knownProjectIds: string[];
}

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const T3_AUTO_COMPLETED_STATE_KEY = "t3_auto_completed_keys";
const T3_ABSENT_COMPLETED_STATE_KEY = "t3_absent_completed_refs";
const T3_SEEN_PR_STATES_KEY = "t3_seen_pr_states";
const T3_WAITING_THREADS_KEY = "t3_thread_waiting_state";
const T3_KNOWN_PROJECTS_KEY = "t3_known_project_map";
const T3_THREAD_REF_PREFIX = "t3:thread:";
const MAX_PERSISTED_KEYS = 500;
const MAX_WAITING_NOTE_LEN = 500;

/**
 * Canonicalizes a pull-request / merge-request URL (stripping `/files`, `/commits`, query, hash)
 * and returns `null` for non-PR URLs (such as `https://example.com` or issue URLs).
 */
export function normalizePrUrl(rawUrl: string): string | null {
  const checked = validateItemLinkUrl(rawUrl);
  if (!checked.ok) return null;
  try {
    const parsed = new URL(checked.url);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;

    // GitHub / Forgejo / Gitea: /<owner>/<repo>/(pull|pulls)/<num>[/files|...]
    const ghOrForgejo = cleanPath.match(/^\/([^/]+)\/([^/]+)\/(pulls?)\/(\d+)(?:\/.*)?$/i);
    if (ghOrForgejo) {
      const [, owner, repo, seg, num] = ghOrForgejo;
      return `${origin}/${owner?.toLowerCase()}/${repo?.toLowerCase()}/${seg?.toLowerCase()}/${num}`;
    }

    // GitLab: /<group...>/<repo>/-/merge_requests/<num>[/diffs|...]
    const gitlab = cleanPath.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/i);
    if (gitlab) {
      const [, projectPath, num] = gitlab;
      return `${origin}/${projectPath?.toLowerCase()}/-/merge_requests/${num}`;
    }

    // Bitbucket: /<owner>/<repo>/pull-requests/<num>[/diff|...]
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

export function prNumberFromUrl(rawUrl: string): number | null {
  const norm = normalizePrUrl(rawUrl);
  if (!norm) return null;
  const match = norm.match(/\/(\d+)$/);
  if (!match?.[1]) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function clip(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractItemPrUrls(item: Item): string[] {
  const urls = new Set<string>();
  for (const link of readItemLinks(item.meta)) {
    const normalized = normalizePrUrl(link.url);
    if (normalized) urls.add(normalized);
  }
  if (item.agentRef) {
    const normalized = normalizePrUrl(item.agentRef);
    if (normalized) urls.add(normalized);
  }
  if (typeof item.meta.url === "string") {
    const normalized = normalizePrUrl(item.meta.url);
    if (normalized) urls.add(normalized);
  }
  return [...urls];
}

function readAskedAboutPrUrls(item: Item): string[] {
  const raw = item.meta.askedAbout;
  if (!Array.isArray(raw)) return [];
  const urls = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const normalized = normalizePrUrl(entry);
    if (normalized) urls.add(normalized);
  }
  return [...urls];
}

function readStringArrayMeta(meta: Record<string, unknown>, key: string): string[] {
  const raw = meta[key];
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Returns whether any non-deleted item (open or completed) already covers `normalizedPrUrl`,
 * excluding `excludeExternalRef` (used by GitHub sync to avoid duplicating T3 or manual items).
 */
export function hasItemCoveringPrUrl(
  core: B4WorkCore,
  normalizedPrUrl: string,
  excludeExternalRef?: string,
): boolean {
  const rows = core.conn.db
    .prepare(
      `SELECT i.id, i.agent_ref AS agentRef, i.meta_json AS metaJson, i.external_ref AS externalRef
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       WHERE i.deleted_at IS NULL
         AND (i.space_id IS NULL OR s.deleted_at IS NULL)
         AND (
           i.agent_ref LIKE '%/pull/%' OR i.agent_ref LIKE '%/pulls/%'
           OR i.agent_ref LIKE '%/merge_requests/%' OR i.agent_ref LIKE '%/pull-requests/%'
           OR i.meta_json LIKE '%/pull/%' OR i.meta_json LIKE '%/pulls/%'
           OR i.meta_json LIKE '%/merge_requests/%' OR i.meta_json LIKE '%/pull-requests/%'
         )`,
    )
    .all() as Array<{
    id: string;
    agentRef: string | null;
    metaJson: string;
    externalRef: string | null;
  }>;

  for (const row of rows) {
    if (excludeExternalRef && row.externalRef === excludeExternalRef) continue;
    if (row.agentRef && normalizePrUrl(row.agentRef) === normalizedPrUrl) return true;
    try {
      const meta = JSON.parse(row.metaJson) as Record<string, unknown>;
      if (typeof meta.url === "string" && normalizePrUrl(meta.url) === normalizedPrUrl) {
        return true;
      }
      for (const link of readItemLinks(meta)) {
        if (normalizePrUrl(link.url) === normalizedPrUrl) return true;
      }
    } catch {
      // Ignore malformed meta_json
    }
  }
  return false;
}

/** Whether there is any open item that actually links to a PR or a T3 Code chat. */
export function hasOpenT3SyncCandidates(core: B4WorkCore): boolean {
  return getT3SyncPollingHints(core).hasCandidates;
}

/**
 * Computes whether background T3 sync needs to poll when `syncThreads` is off, a stable
 * candidate fingerprint (to trigger a full sweep when a new PR link or chat appears),
 * and which project IDs are already known to hold those candidates.
 */
export function getT3SyncPollingHints(core: B4WorkCore): T3SyncPollingHints {
  const openItems = listAllOpenNonCanceledItems(core);
  const chatByItemId = getItemChats(core, openItems);
  const chatIds = new Set<string>(listChatItemIds(core));
  const prUrls = new Set<string>();
  const syncedThreadIds = new Set<string>();

  for (const item of openItems) {
    const chatId = chatByItemId.get(item.id);
    if (chatId) chatIds.add(chatId);
    if (item.source === "sense" && item.externalRef?.startsWith(T3_THREAD_REF_PREFIX)) {
      syncedThreadIds.add(item.externalRef.slice(T3_THREAD_REF_PREFIX.length));
    }
    for (const url of extractItemPrUrls(item)) {
      prUrls.add(url);
    }
  }

  const hasCandidates = chatIds.size > 0 || prUrls.size > 0 || syncedThreadIds.size > 0;
  if (!hasCandidates) {
    return { hasCandidates: false, candidateFingerprint: "", knownProjectIds: [] };
  }

  const knownMap = core.getAppStateJson<Record<string, string>>(T3_KNOWN_PROJECTS_KEY, {});
  const knownProjectIds = new Set<string>();
  for (const chatId of chatIds) {
    const pid = knownMap[`chat:${chatId}`];
    if (pid) knownProjectIds.add(pid);
  }
  for (const threadId of syncedThreadIds) {
    const pid = knownMap[`chat:${threadId}`];
    if (pid) knownProjectIds.add(pid);
  }
  for (const url of prUrls) {
    const pid = knownMap[`pr:${url}`];
    if (pid) knownProjectIds.add(pid);
  }

  const fingerprintParts = [
    ...[...chatIds].sort().map((c) => `c:${c}`),
    ...[...syncedThreadIds].sort().map((t) => `t:${t}`),
    ...[...prUrls].sort().map((u) => `p:${u}`),
  ];

  return {
    hasCandidates: true,
    candidateFingerprint: fingerprintParts.join("|"),
    knownProjectIds: [...knownProjectIds].sort(),
  };
}

/** Returns the persisted map of T3 thread IDs that were waiting for user input at the last sync. */
export function getT3WaitingThreadState(core: B4WorkCore): Record<string, boolean> {
  return core.getAppStateJson<Record<string, boolean>>(T3_WAITING_THREADS_KEY, {});
}

function isThreadWorking(thread: T3SnapshotThread): boolean {
  return WORKING_STATUSES.has(thread.status) || thread.willGoOn;
}

function isThreadWaitingForInput(thread: T3SnapshotThread): boolean {
  return thread.waitingForInput || thread.status === "waiting";
}

function openPullRequestsOf(thread: T3SnapshotThread): T3SnapshotPullRequest[] {
  return thread.pullRequests.filter((pr) => pr.state === "open");
}

function formatPrSummary(prs: readonly T3SnapshotPullRequest[]): string {
  const numbers = prs
    .map((pr) => pr.number ?? prNumberFromUrl(pr.url))
    .filter((n): n is number => typeof n === "number" && n > 0);
  if (prs.length === 1) {
    return numbers[0] ? `PR #${numbers[0]}` : "1 open pull request";
  }
  if (numbers.length === prs.length && numbers.length <= 3) {
    return numbers.map((n) => `PR #${n}`).join(", ");
  }
  return `${prs.length} open pull requests`;
}

function describePrListForSentence(
  urls: readonly string[],
  prNumberByUrl: ReadonlyMap<string, number>,
): string {
  const nums = urls
    .map((url) => prNumberByUrl.get(url) ?? prNumberFromUrl(url))
    .filter((n): n is number => typeof n === "number" && n > 0);
  if (nums.length === 1) return `pull request ${nums[0]}`;
  if (nums.length === 2) return `pull requests ${nums[0]} and ${nums[1]}`;
  if (nums.length > 2) return `pull requests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`;
  return urls.length === 1 ? "its pull request" : "its pull requests";
}

function formatPrTransitionNotice(
  url: string,
  state: "merged" | "closed",
  prNumberByUrl: ReadonlyMap<string, number>,
): string {
  const num = prNumberByUrl.get(url) ?? prNumberFromUrl(url);
  const label = num ? `Pull request ${num}` : "A linked pull request";
  return state === "merged" ? `${label} is merged` : `${label} was closed without merging`;
}

function formatWaitingNote(
  needsInput: boolean,
  openPrs: readonly T3SnapshotPullRequest[],
  lastMessage?: string | null,
  extraChatWaiting?: { lastMessage?: string | null } | null,
): string {
  const cleanedMessage = lastMessage ? oneLine(lastMessage) : "";
  const extraMessage = extraChatWaiting?.lastMessage ? oneLine(extraChatWaiting.lastMessage) : "";
  const prSuffix = openPrs.length > 0 ? ` · ${formatPrSummary(openPrs)}` : "";

  if (needsInput && cleanedMessage) {
    return clip(`${cleanedMessage}${prSuffix}`, MAX_WAITING_NOTE_LEN);
  }
  if (needsInput) {
    return openPrs.length > 0
      ? `Waiting for your input in T3 Code · ${formatPrSummary(openPrs)}`
      : "Waiting for your input in T3 Code";
  }
  if (extraChatWaiting) {
    const base = extraMessage
      ? `Another chat asks: ${extraMessage}`
      : "Another chat in T3 Code is waiting for your input";
    return clip(`${base}${prSuffix}`, MAX_WAITING_NOTE_LEN);
  }
  return openPrs.length === 1
    ? `Open pull request in T3 Code (${formatPrSummary(openPrs)})`
    : `${formatPrSummary(openPrs)} in T3 Code`;
}

function mergeLinksWithPrs(
  existingMeta: Record<string, unknown> | undefined,
  prs: readonly T3SnapshotPullRequest[],
): ItemLink[] {
  const merged = readItemLinks(existingMeta);
  const seen = new Set(
    merged.map((link) => normalizePrUrl(link.url) ?? link.url.trim().toLowerCase()),
  );
  for (const pr of prs) {
    if (merged.length >= MAX_ITEM_LINKS) break;
    const checked = validateItemLinkUrl(pr.url);
    if (!checked.ok) continue;
    const key = normalizePrUrl(checked.url) ?? checked.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const kind = inferItemLinkKind(checked.url);
    const num = pr.number ?? prNumberFromUrl(checked.url);
    merged.push({
      id: `t3pr-${randomUUID().slice(0, 8)}`,
      url: checked.url,
      ...(num ? { title: `PR #${num}` } : {}),
      kind: kind === "url" ? "pr" : kind,
    });
  }
  return merged;
}

function comparablePath(path: string): string {
  const found = resolveSafeRepoPath(path);
  return (found.ok ? found.realPath : resolve(path)).toLowerCase();
}

function buildProjectSpaceResolver(
  core: B4WorkCore,
  projects: readonly T3SnapshotProject[],
): (projectId: string) => string | null {
  const spaces = core.listSpaces();
  const spaceById = new Map(spaces.map((s) => [s.id, s]));
  const { spaceProjects } = getT3Memory(core);
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const repoSpaces: Array<{ space: Space; path: string }> = spaces
    .filter((s): s is Space & { repoPath: string } => Boolean(s.repoPath))
    .map((space) => ({ space, path: `${comparablePath(space.repoPath)}${sep}` }));

  return (projectId: string): string | null => {
    for (const [spaceId, pref] of Object.entries(spaceProjects)) {
      if (pref.id === projectId && pref.isForAll && spaceById.has(spaceId)) {
        return spaceId;
      }
    }
    const project = projectById.get(projectId);
    if (project?.folder) {
      const projectPath = `${comparablePath(project.folder)}${sep}`;
      const match = repoSpaces
        .filter(({ path }) => path === projectPath || path.startsWith(projectPath))
        .sort((a, b) => a.path.length - b.path.length)[0];
      if (match) return match.space.id;
    }
    for (const [spaceId, pref] of Object.entries(spaceProjects)) {
      if (pref.id === projectId && spaceById.has(spaceId)) {
        return spaceId;
      }
    }
    return null;
  };
}

function listAllOpenNonCanceledItems(core: B4WorkCore): Item[] {
  const spaceCanceledStatusIds = new Map<string, Set<string>>();
  const getCanceledIds = (spaceId: string): Set<string> => {
    let set = spaceCanceledStatusIds.get(spaceId);
    if (!set) {
      const statuses = core.listStatuses(spaceId);
      set = new Set(statuses.filter((s) => s.group === "canceled").map((s) => s.id));
      spaceCanceledStatusIds.set(spaceId, set);
    }
    return set;
  };

  const out: Item[] = [];
  let offset = 0;
  const pageSize = 500;
  for (;;) {
    const batch = core.listItems({
      includeCompleted: false,
      includeDisabledAgents: true,
      limit: pageSize,
      offset,
    });
    for (const item of batch) {
      if (item.spaceId && item.statusId && getCanceledIds(item.spaceId).has(item.statusId)) {
        continue;
      }
      out.push(item);
    }
    if (batch.length < pageSize) break;
    offset += batch.length;
  }
  return out;
}

export function hasOpenDescendantSubtasks(core: B4WorkCore, parentId: string): boolean {
  const row = core.conn.db
    .prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NULL
         UNION ALL
         SELECT i.id FROM items i JOIN sub s ON i.parent_id = s.id WHERE i.deleted_at IS NULL
       )
       SELECT 1 AS found
       FROM sub
       JOIN items i ON i.id = sub.id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
       LIMIT 1`,
    )
    .get(parentId) as { found: number } | undefined;
  return Boolean(row?.found);
}

/**
 * Trims persisted auto-completion keys while NEVER evicting keys belonging to currently open
 * items (so an item whose auto-completion was undone long ago is never re-completed).
 */
function trimAutoCompletedMap(
  map: Record<string, string>,
  openItemIds: ReadonlySet<string>,
  openExternalRefs: ReadonlySet<string>,
): Record<string, string> {
  const pinned: Array<[string, string]> = [];
  const evictable: Array<[string, string]> = [];
  for (const entry of Object.entries(map)) {
    const [key] = entry;
    const match = key.match(/^item:([^:]+):/);
    if ((match?.[1] && openItemIds.has(match[1])) || openExternalRefs.has(key)) {
      pinned.push(entry);
    } else {
      evictable.push(entry);
    }
  }
  evictable.sort((a, b) => (a[1] > b[1] ? -1 : 1));
  return Object.fromEntries([...pinned, ...evictable.slice(0, MAX_PERSISTED_KEYS)]);
}

function trimPersistedMap(map: Record<string, string>): Record<string, string> {
  const entries = Object.entries(map)
    .sort((a, b) => (a[1] > b[1] ? -1 : 1))
    .slice(0, MAX_PERSISTED_KEYS);
  return Object.fromEntries(entries);
}

function findLegacyHandinPrUrls(core: B4WorkCore, item: Item): string[] {
  // Backwards compatibility for pre-fix items handed in before `meta.askedAbout` existed:
  // check the latest handoff update event's added links if any.
  const rows = core.conn.db
    .prepare(
      `SELECT patch_before_json AS beforeJson, patch_after_json AS afterJson
       FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND undoes_seq IS NULL
         AND action = 'item.updated'
         AND json_extract(patch_after_json, '$.waitingOn') = 'me'
       ORDER BY seq DESC
       LIMIT 1`,
    )
    .all(item.id) as Array<{ beforeJson: string | null; afterJson: string | null }>;
  const row = rows[0];
  if (!row?.afterJson) return [];
  try {
    const after = JSON.parse(row.afterJson) as { meta?: Record<string, unknown> };
    const before = row.beforeJson
      ? (JSON.parse(row.beforeJson) as { meta?: Record<string, unknown> })
      : {};
    if (!after.meta) return [];
    const beforeLinks = new Set(
      readItemLinks(before.meta)
        .map((l) => normalizePrUrl(l.url))
        .filter((u): u is string => u !== null),
    );
    const addedPrs: string[] = [];
    for (const link of readItemLinks(after.meta)) {
      const norm = normalizePrUrl(link.url);
      if (norm && !beforeLinks.has(norm)) addedPrs.push(norm);
    }
    return addedPrs;
  } catch {
    return [];
  }
}

/**
 * Reconciles B4Work against a snapshot of T3 Code projects and threads.
 * Safe to run repeatedly: always attributed to B4Work (`T3_ACTOR`), preserves human edits,
 * never completes mere PR mentions / repeating items / open-subtask parents, deduplicates shared
 * PRs across chats, reopens on new questions, and cancels closed/vanished synced items.
 */
export function syncT3SnapshotToCore(
  core: B4WorkCore,
  snapshot: T3SyncSnapshot,
  options: MutationOptions = {},
): T3SyncResult {
  const activeProjects = snapshot.projects.filter((project) => !project.isArchived);
  const projectById = new Map(activeProjects.map((project) => [project.id, project]));
  const topLevelThreads = snapshot.threads.filter(
    (thread) => !thread.isSubagent && projectById.has(thread.projectId),
  );
  const threadById = new Map(topLevelThreads.map((thread) => [thread.id, thread]));
  const partialProjectSet = snapshot.partialProjects ? new Set(snapshot.partialProjects) : null;

  // Aggregate PR states across all top-level threads: "open" > "merged" > "closed"
  const prStateByUrl = new Map<string, "open" | "merged" | "closed">();
  const prNumberByUrl = new Map<string, number>();
  const prProjectByUrl = new Map<string, string>();
  for (const thread of topLevelThreads) {
    for (const pr of thread.pullRequests) {
      const key = normalizePrUrl(pr.url);
      if (!key) continue;
      const num = pr.number ?? prNumberFromUrl(key);
      if (num) prNumberByUrl.set(key, num);
      prProjectByUrl.set(key, thread.projectId);
      if (!pr.state) continue;
      const current = prStateByUrl.get(key);
      if (current === "open") continue;
      if (pr.state === "open" || pr.state === "merged" || !current) {
        prStateByUrl.set(key, pr.state);
      }
    }
  }

  let created = 0;
  let updated = 0;
  let completed = 0;
  let skipped = 0;

  const batchId = options.batchId ?? randomUUID();
  // Always attribute automated T3 sync mutations to B4Work, even when triggered via Sync now.
  const baseSyncOptions: MutationOptions = {
    ...options,
    batchId,
    actor: T3_ACTOR,
  };
  const withSummary = (eventSummary: string): MutationOptions => ({
    ...baseSyncOptions,
    eventSummary,
  });

  core.runInTransaction(() => {
    const nowIso = core.nowIso();
    const autoCompletedMap = {
      ...core.getAppStateJson<Record<string, string>>(T3_AUTO_COMPLETED_STATE_KEY, {}),
    };
    const absentCompletedMap = {
      ...core.getAppStateJson<Record<string, string>>(T3_ABSENT_COMPLETED_STATE_KEY, {}),
    };
    const prevPrStates = core.getAppStateJson<Record<string, "open" | "merged" | "closed">>(
      T3_SEEN_PR_STATES_KEY,
      {},
    );
    const nextPrStates: Record<string, "open" | "merged" | "closed"> = { ...prevPrStates };
    const prevWaitingMap = core.getAppStateJson<Record<string, boolean>>(
      T3_WAITING_THREADS_KEY,
      {},
    );
    const nextWaitingMap: Record<string, boolean> = partialProjectSet ? { ...prevWaitingMap } : {};
    const knownProjectsMap = {
      ...core.getAppStateJson<Record<string, string>>(T3_KNOWN_PROJECTS_KEY, {}),
    };

    let autoCompletedDirty = false;
    let absentCompletedDirty = false;
    let prStatesDirty = false;
    let knownProjectsDirty = false;

    // Detect observed transitions: PR was previously seen as "open", and is now "merged" or "closed"
    const observedTransitions = new Map<string, "merged" | "closed">();
    for (const [url, state] of prStateByUrl) {
      const prev = prevPrStates[url];
      if (prev === "open" && (state === "merged" || state === "closed")) {
        observedTransitions.set(url, state);
      }
      if (nextPrStates[url] !== state) {
        nextPrStates[url] = state;
        prStatesDirty = true;
      }
    }

    for (const thread of topLevelThreads) {
      const waiting = !thread.settled && !thread.snoozed && isThreadWaitingForInput(thread);
      nextWaitingMap[thread.id] = waiting;
      if (knownProjectsMap[`chat:${thread.id}`] !== thread.projectId) {
        knownProjectsMap[`chat:${thread.id}`] = thread.projectId;
        knownProjectsDirty = true;
      }
    }
    for (const [url, pid] of prProjectByUrl) {
      if (knownProjectsMap[`pr:${url}`] !== pid) {
        knownProjectsMap[`pr:${url}`] = pid;
        knownProjectsDirty = true;
      }
    }

    const spaceCanceledStatusIds = new Map<string, Set<string>>();
    const spaceDefaultCanceledStatusId = new Map<string, string | null>();
    const spaceDefaultOpenStatusId = new Map<string, string | null>();
    const loadSpaceStatuses = (spaceId: string) => {
      if (spaceCanceledStatusIds.has(spaceId)) return;
      const statuses = core.listStatuses(spaceId);
      const canceled = statuses.filter((s) => s.group === "canceled");
      spaceCanceledStatusIds.set(spaceId, new Set(canceled.map((s) => s.id)));
      spaceDefaultCanceledStatusId.set(spaceId, canceled[0]?.id ?? null);
      const open = statuses.filter((s) => s.group !== "done" && s.group !== "canceled");
      const defaultOpen = open.find((s) => s.isDefault) ?? open[0] ?? null;
      spaceDefaultOpenStatusId.set(spaceId, defaultOpen?.id ?? null);
    };
    const isCanceledItem = (item: Item): boolean => {
      if (!item.spaceId || !item.statusId) return false;
      loadSpaceStatuses(item.spaceId);
      return spaceCanceledStatusIds.get(item.spaceId)?.has(item.statusId) ?? false;
    };
    const cancelOrArchiveSyncedItem = (item: Item, reason: string, eventSummary: string) => {
      if (item.spaceId) {
        loadSpaceStatuses(item.spaceId);
      }
      const canceledStatusId = item.spaceId
        ? (spaceDefaultCanceledStatusId.get(item.spaceId) ?? null)
        : null;
      const nextMeta: Record<string, unknown> = {
        ...item.meta,
        _t3AutoCanceledAt: nowIso,
      };
      if (canceledStatusId) {
        core.updateItem(
          item.id,
          {
            statusId: canceledStatusId,
            waitingOn: null,
            waitingNote: null,
            meta: nextMeta,
          },
          withSummary(eventSummary),
        );
      } else {
        core.updateItem(
          item.id,
          {
            archivedAt: nowIso,
            waitingOn: null,
            waitingNote: null,
            meta: nextMeta,
          },
          withSummary(eventSummary),
        );
      }
      core.createItemComment({ itemId: item.id, kind: "note", body: reason }, baseSyncOptions);
    };

    const openItems = listAllOpenNonCanceledItems(core);
    const openItemIds = new Set(openItems.map((i) => i.id));
    const chatByItemId = getItemChats(core, openItems);
    const waitingReplyIds = new Set(listWaitingReplyItemIds(core));
    const completedItemIds = new Set<string>();

    // Count non-synced open items per chat so a hand-in without a PR link only uses chat PRs
    // when it is the sole item of that chat.
    const nonSyncedItemsPerChat = new Map<string, number>();
    for (const item of openItems) {
      if (item.source === "sense" && item.externalRef?.startsWith(T3_THREAD_REF_PREFIX)) continue;
      const chatId = chatByItemId.get(item.id);
      if (chatId) {
        nonSyncedItemsPerChat.set(chatId, (nonSyncedItemsPerChat.get(chatId) ?? 0) + 1);
      }
    }

    // -----------------------------------------------------------------------
    // Phase 1: Reconcile non-synced open items (#272)
    // -----------------------------------------------------------------------
    for (const item of openItems) {
      if (item.source === "sense" && item.externalRef?.startsWith(T3_THREAD_REF_PREFIX)) {
        continue;
      }
      if (waitingReplyIds.has(item.id)) continue;

      const chatId = chatByItemId.get(item.id) ?? null;
      const thread = chatId ? (threadById.get(chatId) ?? null) : null;
      if (thread && isThreadWorking(thread)) continue;

      const isHandIn =
        item.waitingOn === "me" &&
        (item.meta._t3WaitingKind === "handoff" || readHandedIn(item) !== null);
      const isQuestion =
        item.waitingOn === "me" &&
        !isHandIn &&
        (item.meta._t3WaitingKind === "question" || readAskedAboutPrUrls(item).length > 0);
      const explicitAskedAbout = readAskedAboutPrUrls(item);
      const effectiveAskedAbout =
        explicitAskedAbout.length > 0
          ? explicitAskedAbout
          : isHandIn && item.meta._t3WaitingKind === undefined && item.meta.askedAbout === undefined
            ? findLegacyHandinPrUrls(core, item)
            : [];

      const canAutoComplete = item.repeatRule === null && !hasOpenDescendantSubtasks(core, item.id);

      let completionKey: string | null = null;
      let completionReason: string | null = null;

      if (canAutoComplete && (isHandIn || isQuestion)) {
        if (effectiveAskedAbout.length > 0) {
          // ALL asked/handed-in PRs must be known to T3 Code AND merged.
          if (effectiveAskedAbout.every((url) => prStateByUrl.get(url) === "merged")) {
            const urlsKey = [...effectiveAskedAbout].sort().join(",");
            completionKey = `item:${item.id}:prs:${urlsKey}`;
            const prDesc = describePrListForSentence(effectiveAskedAbout, prNumberByUrl);
            completionReason =
              effectiveAskedAbout.length === 1 ? `${prDesc} was merged` : `${prDesc} were merged`;
          }
        } else if (isHandIn && thread && chatId && nonSyncedItemsPerChat.get(chatId) === 1) {
          // Hand-in without a link: only when sole item of its chat AND any PR links already on
          // the item are also known to T3 Code and merged.
          const existingItemPrs = extractItemPrUrls(item);
          const itemPrsAllMerged = existingItemPrs.every(
            (url) => prStateByUrl.get(url) === "merged",
          );
          const chatPrs = thread.pullRequests;
          const chatPrUrls = chatPrs
            .map((pr) => normalizePrUrl(pr.url))
            .filter((u): u is string => u !== null);
          if (
            itemPrsAllMerged &&
            chatPrs.length > 0 &&
            chatPrUrls.length === chatPrs.length &&
            !isThreadWaitingForInput(thread) &&
            chatPrs.every((pr) => pr.state === "merged")
          ) {
            const urlsKey = [...chatPrUrls].sort().join(",");
            completionKey = `item:${item.id}:chat-prs:${thread.id}:${urlsKey}`;
            const prDesc = describePrListForSentence(chatPrUrls, prNumberByUrl);
            completionReason =
              chatPrUrls.length === 1 ? `${prDesc} was merged` : `${prDesc} were merged`;
          } else if (
            itemPrsAllMerged &&
            thread.settled &&
            !chatPrs.some((pr) => pr.state === "open" || pr.state === "closed")
          ) {
            completionKey = `item:${item.id}:settled:${thread.id}:${thread.settledAt ?? "settled"}`;
            completionReason = "its chat was settled in T3 Code";
          }
        }
      }

      if (completionKey && completionReason) {
        if (
          !(completionKey in autoCompletedMap) &&
          item.meta._t3AutoCompletedKey !== completionKey
        ) {
          const summary = `“${item.title}” is done, because ${completionReason}`;
          core.updateItem(
            item.id,
            {
              completedAt: nowIso,
              waitingOn: null,
              waitingNote: null,
              meta: {
                ...item.meta,
                _t3AutoCompletedAt: nowIso,
                _t3AutoCompletedKey: completionKey,
              },
            },
            withSummary(summary),
          );
          core.createItemComment(
            { itemId: item.id, kind: "note", body: `${summary}.` },
            baseSyncOptions,
          );
          autoCompletedMap[completionKey] = nowIso;
          autoCompletedDirty = true;
          completedItemIds.add(item.id);
          openItemIds.delete(item.id);
          completed += 1;
          continue;
        }
      }

      // Settled chat on an item still with its agent -> return to Needs me (never auto-complete!)
      if (thread?.settled && item.waitingOn === "agent") {
        const settledKey = `${thread.id}:${thread.settledAt ?? "settled"}`;
        if (item.meta._t3SettledNotified !== settledKey) {
          const summary = `“${item.title}” needs you, because its chat was settled in T3 Code`;
          core.updateItem(
            item.id,
            {
              waitingOn: "me",
              waitingNote: "The chat was settled in T3 Code.",
              meta: { ...item.meta, _t3SettledNotified: settledKey },
            },
            withSummary(summary),
          );
          updated += 1;
        }
        continue;
      }

      // Mentions & closed-without-merging notices: only when B4Work observed open -> merged/closed.
      // Leave items alone that are put off, with an agent, or waiting for someone else.
      if (item.waitingOn === "date" || item.waitingOn === "agent" || item.waitingOn === "other") {
        continue;
      }

      const itemPrUrls = extractItemPrUrls(item);
      if (itemPrUrls.length === 0) continue;

      const alreadyNotified = new Set(readStringArrayMeta(item.meta, "_t3NotifiedPrs"));
      const freshNotices: string[] = [];
      const freshKeys: string[] = [];
      for (const url of itemPrUrls) {
        const transition = observedTransitions.get(url);
        if (!transition) continue;
        const notifyKey = `${url}:${transition}`;
        if (alreadyNotified.has(notifyKey)) continue;
        freshKeys.push(notifyKey);
        freshNotices.push(formatPrTransitionNotice(url, transition, prNumberByUrl));
      }

      if (freshNotices.length > 0) {
        const joinedNotice = freshNotices.join(" · ");
        const existingNote =
          item.waitingOn === "me" && item.waitingNote ? item.waitingNote.trim() : "";
        const nextNote =
          existingNote && !existingNote.includes(joinedNotice)
            ? clip(`${existingNote} · ${joinedNotice}`, MAX_WAITING_NOTE_LEN)
            : clip(joinedNotice, MAX_WAITING_NOTE_LEN);
        const summary = `“${item.title}”: ${joinedNotice}`;
        core.updateItem(
          item.id,
          {
            waitingOn: "me",
            waitingNote: nextNote,
            meta: {
              ...item.meta,
              _t3NotifiedPrs: [...alreadyNotified, ...freshKeys],
            },
          },
          withSummary(summary),
        );
        updated += 1;
      }
    }

    // -----------------------------------------------------------------------
    // Phase 2: Sync T3 threads with open PRs or waiting input into Needs me (#273)
    // -----------------------------------------------------------------------
    if (snapshot.syncThreads) {
      const resolveSpaceId = buildProjectSpaceResolver(core, activeProjects);

      // Step 2a: Deduplicate any existing active t3:thread:* items that share an open PR URL
      const preExistingActiveSynced = core
        .listActiveExternalItemsByPrefix("sense", T3_THREAD_REF_PREFIX)
        .filter((item) => !isCanceledItem(item))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const canonicalSyncedByOpenPr = new Map<string, Item>();
      const dedupCanceledIds = new Set<string>();
      for (const item of preExistingActiveSynced) {
        const itemOpenPrs = extractItemPrUrls(item).filter(
          (url) => prStateByUrl.get(url) === "open",
        );
        let duplicateOf: Item | null = null;
        for (const url of itemOpenPrs) {
          const owner = canonicalSyncedByOpenPr.get(url);
          if (owner && owner.id !== item.id) {
            duplicateOf = owner;
            break;
          }
        }
        if (duplicateOf) {
          const shortCanonicalId = duplicateOf.id.slice(0, 6);
          const reason = `Duplicate of “${duplicateOf.title}” (${shortCanonicalId}).`;
          cancelOrArchiveSyncedItem(
            item,
            reason,
            `Canceled duplicate “${item.title}” (covered by “${duplicateOf.title}”)`,
          );
          dedupCanceledIds.add(item.id);
          updated += 1;
          continue;
        }
        for (const url of itemOpenPrs) {
          canonicalSyncedByOpenPr.set(url, item);
        }
      }

      // Existing non-t3-sense open items already cover their chat IDs and PR URLs
      const coveredChatIds = new Set<string>();
      const coveredPrUrls = new Set<string>();
      for (const item of openItems) {
        if (completedItemIds.has(item.id)) continue;
        if (item.source === "sense" && item.externalRef?.startsWith(T3_THREAD_REF_PREFIX)) {
          continue;
        }
        const chatId = chatByItemId.get(item.id);
        if (chatId) coveredChatIds.add(chatId);
        for (const url of extractItemPrUrls(item)) coveredPrUrls.add(url);
      }

      // Sort threads so canonical PR ownership prefers a thread that already has a synced item,
      // then the oldest thread (`createdAt ASC`, tie-break `id ASC`).
      const activeSyncedThreadIds = new Set(
        preExistingActiveSynced
          .filter((item) => !dedupCanceledIds.has(item.id))
          .map((item) => item.externalRef?.slice(T3_THREAD_REF_PREFIX.length) ?? ""),
      );
      const sortedThreads = [...topLevelThreads].sort((a, b) => {
        const aHas = activeSyncedThreadIds.has(a.id) ? 0 : 1;
        const bHas = activeSyncedThreadIds.has(b.id) ? 0 : 1;
        if (aHas !== bHas) return aHas - bHas;
        const aCreated = a.createdAt ?? "";
        const bCreated = b.createdAt ?? "";
        if (aCreated !== bCreated) return aCreated.localeCompare(bCreated);
        return a.id.localeCompare(b.id);
      });

      // Deduplicate PRs across multiple chats: map each open PR URL to one canonical thread
      const canonicalThreadByPrUrl = new Map<string, T3SnapshotThread>();
      const secondaryWaitingByCanonicalId = new Map<
        string,
        { thread: T3SnapshotThread; isNewQuestion: boolean }
      >();
      const absorbedThreadIds = new Set<string>();

      for (const thread of sortedThreads) {
        const openPrs = openPullRequestsOf(thread);
        if (openPrs.length === 0) continue;
        if (thread.settled || thread.snoozed) continue;

        const openUrls = openPrs
          .map((pr) => normalizePrUrl(pr.url))
          .filter((u): u is string => u !== null);
        const existingOwner = openUrls
          .map((url) => canonicalThreadByPrUrl.get(url))
          .find((owner): owner is T3SnapshotThread => Boolean(owner));

        if (existingOwner && existingOwner.id !== thread.id) {
          // If this thread only refers to PR(s) already owned by another thread, fold it in.
          const hasUnownedPr = openUrls.some((url) => !canonicalThreadByPrUrl.has(url));
          if (!hasUnownedPr) {
            absorbedThreadIds.add(thread.id);
            const needsInput = isThreadWaitingForInput(thread);
            if (needsInput) {
              const isNewQuestion = !prevWaitingMap[thread.id];
              const prevSecondary = secondaryWaitingByCanonicalId.get(existingOwner.id);
              if (!prevSecondary || isNewQuestion) {
                secondaryWaitingByCanonicalId.set(existingOwner.id, { thread, isNewQuestion });
              }
            }
            continue;
          }
        }

        for (const url of openUrls) {
          if (!canonicalThreadByPrUrl.has(url)) {
            canonicalThreadByPrUrl.set(url, thread);
          }
        }
      }

      const maybeReopenSyncedItem = (
        extRef: string,
        reopenPatch: {
          waitingOn: "me" | "agent";
          waitingNote: string;
          agentRef: string;
          openPrs: readonly T3SnapshotPullRequest[];
          effectiveLastMessage: string | null;
          effectiveSecondaryMessage: string | null;
        },
        opts: { isNewQuestion: boolean },
      ): boolean => {
        if (extRef in autoCompletedMap) {
          delete autoCompletedMap[extRef];
          autoCompletedDirty = true;
        }
        const wasAbsentWhileCompleted = extRef in absentCompletedMap;
        if (wasAbsentWhileCompleted) {
          delete absentCompletedMap[extRef];
          absentCompletedDirty = true;
        }
        const existing = core.findExternalItemByRef("sense", extRef);
        if (!existing || existing.deletedAt !== null) return false;
        if (existing.spaceId !== null && core.getSpace(existing.spaceId) === null) return false;

        const canceledByUser = isCanceledItem(existing) && !existing.meta._t3AutoCanceledAt;
        const archivedByUser = existing.archivedAt !== null && !existing.meta._t3AutoCanceledAt;
        if (canceledByUser || archivedByUser) return false;

        const prevSnap =
          existing.meta._syncedSnapshot && typeof existing.meta._syncedSnapshot === "object"
            ? (existing.meta._syncedSnapshot as Record<string, unknown>)
            : {};
        const mergedLinks = mergeLinksWithPrs(existing.meta, reopenPatch.openPrs);

        // Reopen a B4Work-canceled/archived item if a new question or active PR returns
        if (existing.meta._t3AutoCanceledAt) {
          if (!opts.isNewQuestion && reopenPatch.waitingOn !== "me") return false;
          if (existing.spaceId) loadSpaceStatuses(existing.spaceId);
          const openStatusId = existing.spaceId
            ? (spaceDefaultOpenStatusId.get(existing.spaceId) ?? null)
            : null;
          const {
            _t3AutoCanceledAt: _clearedCanceled,
            _t3AutoCompletedAt: _clearedCompleted,
            _t3AutoCompletedKey: _clearedKey,
            ...baseMeta
          } = existing.meta;
          core.updateItem(
            existing.id,
            {
              completedAt: null,
              archivedAt: null,
              ...(openStatusId && isCanceledItem(existing) ? { statusId: openStatusId } : {}),
              waitingOn: reopenPatch.waitingOn,
              waitingNote: reopenPatch.waitingNote,
              agentRef: reopenPatch.agentRef,
              meta: {
                ...baseMeta,
                ...(reopenPatch.effectiveLastMessage
                  ? { _t3LastQuestion: reopenPatch.effectiveLastMessage }
                  : {}),
                ...(reopenPatch.effectiveSecondaryMessage
                  ? { _t3SecondaryQuestion: reopenPatch.effectiveSecondaryMessage }
                  : {}),
                ...(mergedLinks.length > 0 ? { links: mergedLinks } : {}),
                _syncedSnapshot: {
                  ...prevSnap,
                  waitingOn: reopenPatch.waitingOn,
                  waitingNote: reopenPatch.waitingNote,
                  agentRef: reopenPatch.agentRef,
                },
              },
            },
            withSummary(`Reopened “${existing.title}” from T3 Code`),
          );
          return true;
        }

        // Reopen completed item if B4Work auto-completed it, it disappeared while completed,
        // OR a brand-new question arrived (even after the user ticked it off!).
        if (
          existing.completedAt !== null &&
          (existing.meta._t3AutoCompletedAt || wasAbsentWhileCompleted || opts.isNewQuestion)
        ) {
          const {
            _t3AutoCompletedAt: _clearedAt,
            _t3AutoCompletedKey: _clearedKey,
            ...baseMeta
          } = existing.meta;
          core.updateItem(
            existing.id,
            {
              completedAt: null,
              waitingOn: reopenPatch.waitingOn,
              waitingNote: reopenPatch.waitingNote,
              agentRef: reopenPatch.agentRef,
              meta: {
                ...baseMeta,
                ...(reopenPatch.effectiveLastMessage
                  ? { _t3LastQuestion: reopenPatch.effectiveLastMessage }
                  : {}),
                ...(reopenPatch.effectiveSecondaryMessage
                  ? { _t3SecondaryQuestion: reopenPatch.effectiveSecondaryMessage }
                  : {}),
                ...(mergedLinks.length > 0 ? { links: mergedLinks } : {}),
                _syncedSnapshot: {
                  ...prevSnap,
                  waitingOn: reopenPatch.waitingOn,
                  waitingNote: reopenPatch.waitingNote,
                  agentRef: reopenPatch.agentRef,
                },
              },
            },
            withSummary(`Reopened “${existing.title}” from T3 Code`),
          );
          return true;
        }

        return false;
      };

      const seenActiveRefs = new Set<string>();

      for (const thread of sortedThreads) {
        if (absorbedThreadIds.has(thread.id)) continue;

        const extRef = `${T3_THREAD_REF_PREFIX}${thread.id}`.slice(0, 250);
        const openPrs = openPullRequestsOf(thread);
        const working = isThreadWorking(thread);
        const needsInput = isThreadWaitingForInput(thread);
        const secondaryWaiting = secondaryWaitingByCanonicalId.get(thread.id) ?? null;
        const isNewQuestion =
          (needsInput && !prevWaitingMap[thread.id]) || Boolean(secondaryWaiting?.isNewQuestion);
        const needsUser =
          !thread.settled &&
          !thread.snoozed &&
          (needsInput || Boolean(secondaryWaiting) || (openPrs.length > 0 && !working));
        const workingActive =
          !thread.settled && !thread.snoozed && !needsInput && !secondaryWaiting && working;

        if (!needsUser && !workingActive) continue;

        const existingSynced = core.findExternalItemByRef("sense", extRef);
        if (workingActive) {
          if (
            !existingSynced ||
            existingSynced.deletedAt !== null ||
            existingSynced.completedAt !== null ||
            existingSynced.archivedAt !== null ||
            isCanceledItem(existingSynced)
          ) {
            continue;
          }
          seenActiveRefs.add(extRef);
          if (waitingReplyIds.has(existingSynced.id)) {
            skipped += 1;
            continue;
          }
          const prevSnap =
            existingSynced.meta._syncedSnapshot &&
            typeof existingSynced.meta._syncedSnapshot === "object"
              ? (existingSynced.meta._syncedSnapshot as Record<string, unknown>)
              : null;
          const userOverrodeWaitingOn =
            existingSynced.waitingOn !== "me" &&
            existingSynced.waitingOn !== "agent" &&
            (!prevSnap || prevSnap.waitingOn !== existingSynced.waitingOn);
          if (userOverrodeWaitingOn) {
            skipped += 1;
            continue;
          }
          const mergedLinks = mergeLinksWithPrs(existingSynced.meta, openPrs);
          const outcome = core.upsertExternalItem(
            {
              source: "sense",
              externalRef: extRef,
              spaceId: existingSynced.spaceId,
              type: "task",
              title: existingSynced.title,
              waitingOn: "agent",
              waitingNote: "Working in T3 Code",
              agentRef: thread.link,
              meta: {
                connector: "t3",
                threadId: thread.id,
                projectId: thread.projectId,
                projectTitle: projectById.get(thread.projectId)?.title ?? null,
                ...(mergedLinks.length > 0 ? { links: mergedLinks } : {}),
              },
            },
            baseSyncOptions,
          );
          if (outcome.action === "updated") updated += 1;
          else skipped += 1;
          continue;
        }

        // Skip creating a duplicate when another open B4Work item already covers this chat or PR
        if (
          !existingSynced &&
          (coveredChatIds.has(thread.id) ||
            openPrs.some((pr) => {
              const norm = normalizePrUrl(pr.url);
              return norm !== null && coveredPrUrls.has(norm);
            }))
        ) {
          skipped += 1;
          continue;
        }

        seenActiveRefs.add(extRef);
        // Preserve previously fetched lastMessage on ongoing questions so we don't drop it between polls
        const effectiveLastMessage =
          thread.lastMessage ??
          (needsInput && !isNewQuestion && typeof existingSynced?.meta._t3LastQuestion === "string"
            ? existingSynced.meta._t3LastQuestion
            : null);
        const effectiveSecondaryMessage =
          secondaryWaiting?.thread.lastMessage ??
          (secondaryWaiting &&
          !secondaryWaiting.isNewQuestion &&
          typeof existingSynced?.meta._t3SecondaryQuestion === "string"
            ? existingSynced.meta._t3SecondaryQuestion
            : null);
        const waitingNote = formatWaitingNote(
          needsInput,
          openPrs,
          effectiveLastMessage,
          secondaryWaiting ? { lastMessage: effectiveSecondaryMessage } : null,
        );

        const reopened = maybeReopenSyncedItem(
          extRef,
          {
            waitingOn: "me",
            waitingNote,
            agentRef: thread.link,
            openPrs,
            effectiveLastMessage,
            effectiveSecondaryMessage,
          },
          { isNewQuestion },
        );
        if (reopened) {
          updated += 1;
          continue;
        }
        const latestExisting = existingSynced;

        // If an existing open synced item was put off / set to Nobody / Someone else BY THE USER
        // (i.e. waitingOn differs from B4Work's last synced snapshot, unlike T3 Working / Snoozed):
        // - On a BRAND-NEW question, bring it right back into Needs me!
        // - On the SAME ongoing question, clear stale T3 waitingNote so "Put off" / "Nobody" isn't
        //   left with a misleading "Waiting for your input in T3 Code" note.
        if (
          latestExisting &&
          latestExisting.deletedAt === null &&
          latestExisting.completedAt === null &&
          latestExisting.archivedAt === null &&
          !isCanceledItem(latestExisting) &&
          latestExisting.waitingOn !== "me"
        ) {
          const prevSnap =
            latestExisting.meta._syncedSnapshot &&
            typeof latestExisting.meta._syncedSnapshot === "object"
              ? (latestExisting.meta._syncedSnapshot as Record<string, unknown>)
              : null;
          const userOverrodeWaitingOn =
            !prevSnap || prevSnap.waitingOn !== latestExisting.waitingOn;
          if (userOverrodeWaitingOn) {
            if (isNewQuestion) {
              const mergedLinks = mergeLinksWithPrs(latestExisting.meta, openPrs);
              core.updateItem(
                latestExisting.id,
                {
                  waitingOn: "me",
                  waitingNote,
                  agentRef: thread.link,
                  meta: {
                    ...latestExisting.meta,
                    ...(effectiveLastMessage ? { _t3LastQuestion: effectiveLastMessage } : {}),
                    ...(effectiveSecondaryMessage
                      ? { _t3SecondaryQuestion: effectiveSecondaryMessage }
                      : {}),
                    ...(mergedLinks.length > 0 ? { links: mergedLinks } : {}),
                    _syncedSnapshot: {
                      ...(prevSnap ?? {}),
                      waitingOn: "me",
                      waitingNote,
                      agentRef: thread.link,
                    },
                  },
                },
                withSummary(`“${latestExisting.title}” has a new question in T3 Code`),
              );
              updated += 1;
              continue;
            }
            // Same ongoing question while user put it off or chose Nobody/Someone else:
            // clear leftover T3-written waitingNote if it still equals the last synced note.
            if (
              latestExisting.waitingNote &&
              (latestExisting.waitingNote === prevSnap?.waitingNote ||
                latestExisting.waitingNote.startsWith("Waiting for your input in T3 Code"))
            ) {
              core.updateItem(
                latestExisting.id,
                {
                  waitingNote: null,
                  meta: {
                    ...latestExisting.meta,
                    _syncedSnapshot: { ...(prevSnap ?? {}), waitingNote },
                  },
                },
                baseSyncOptions,
              );
              updated += 1;
            } else {
              skipped += 1;
            }
            continue;
          }
        }

        const mergedLinks = mergeLinksWithPrs(latestExisting?.meta, openPrs);
        const project = projectById.get(thread.projectId);
        const title = (
          thread.title.trim() ||
          (openPrs[0]?.number
            ? `PR #${openPrs[0].number}`
            : project
              ? `Chat in ${project.title}`
              : "T3 Code chat")
        ).slice(0, 240);

        const outcome = core.upsertExternalItem(
          {
            source: "sense",
            externalRef: extRef,
            spaceId: latestExisting ? latestExisting.spaceId : resolveSpaceId(thread.projectId),
            type: "task",
            title,
            waitingOn: "me",
            waitingNote,
            agentRef: thread.link,
            meta: {
              connector: "t3",
              threadId: thread.id,
              projectId: thread.projectId,
              projectTitle: project?.title ?? null,
              ...(effectiveLastMessage ? { _t3LastQuestion: effectiveLastMessage } : {}),
              ...(effectiveSecondaryMessage
                ? { _t3SecondaryQuestion: effectiveSecondaryMessage }
                : {}),
              ...(mergedLinks.length > 0 ? { links: mergedLinks } : {}),
            },
          },
          baseSyncOptions,
        );
        if (outcome.action === "created") created += 1;
        else if (outcome.action === "updated") updated += 1;
        else skipped += 1;
      }

      // Reconcile synced T3 items whose thread settled, snoozed, merged/closed its PRs, or disappeared
      const activeSynced = core.listActiveExternalItemsByPrefix("sense", T3_THREAD_REF_PREFIX);
      for (const item of activeSynced) {
        if (!item.externalRef || seenActiveRefs.has(item.externalRef)) continue;
        if (dedupCanceledIds.has(item.id)) continue;
        if (waitingReplyIds.has(item.id)) continue;
        if (isCanceledItem(item)) continue;
        if (item.meta._t3AutoCompletedAt || item.externalRef in autoCompletedMap) continue;

        const threadId = item.externalRef.slice(T3_THREAD_REF_PREFIX.length);
        // If this was a partial project sweep, don't touch items belonging to un-polled projects
        const itemProjectId = typeof item.meta.projectId === "string" ? item.meta.projectId : null;
        if (partialProjectSet && itemProjectId && !partialProjectSet.has(itemProjectId)) {
          continue;
        }

        const thread = threadById.get(threadId);
        // Snoozed in T3 (not settled): pause out of Needs me, don't mark done
        if (thread?.snoozed && !thread.settled) {
          if (item.waitingOn === "me") {
            const prevSnap =
              item.meta._syncedSnapshot && typeof item.meta._syncedSnapshot === "object"
                ? (item.meta._syncedSnapshot as Record<string, unknown>)
                : {};
            core.updateItem(
              item.id,
              {
                waitingOn: "date",
                waitingNote: "Snoozed in T3 Code",
                meta: {
                  ...item.meta,
                  _syncedSnapshot: {
                    ...prevSnap,
                    waitingOn: "date",
                    waitingNote: "Snoozed in T3 Code",
                  },
                },
              },
              baseSyncOptions,
            );
            updated += 1;
          }
          continue;
        }

        // Absorbed into another canonical thread that already owns the same PR -> cancel duplicate
        if (absorbedThreadIds.has(threadId)) {
          const itemPrs = extractItemPrUrls(item);
          const ownerThread = itemPrs
            .map((url) => canonicalThreadByPrUrl.get(url))
            .find((t): t is T3SnapshotThread => Boolean(t));
          const reason = ownerThread
            ? `Merged into “${ownerThread.title}” in T3 Code.`
            : "Duplicate pull request item in T3 Code.";
          cancelOrArchiveSyncedItem(item, reason, `Canceled duplicate “${item.title}”`);
          updated += 1;
          continue;
        }

        // Chat disappeared (removed, or its project was archived) -> cancel/archive, NOT done!
        if (!thread) {
          const reason = "The chat isn't in T3 Code any more.";
          cancelOrArchiveSyncedItem(
            item,
            reason,
            `“${item.title}” was canceled, because the chat isn't in T3 Code any more`,
          );
          updated += 1;
          continue;
        }

        // PR closed without merging -> cancel/archive, NOT done!
        const closedPrUrls = thread.pullRequests
          .filter((pr) => pr.state === "closed")
          .map((pr) => normalizePrUrl(pr.url))
          .filter((u): u is string => u !== null);
        const mergedPrUrls = thread.pullRequests
          .filter((pr) => pr.state === "merged")
          .map((pr) => normalizePrUrl(pr.url))
          .filter((u): u is string => u !== null);
        const unknownPrCount = thread.pullRequests.filter((pr) => pr.state === null).length;

        if (closedPrUrls.length > 0 && mergedPrUrls.length === 0 && unknownPrCount === 0) {
          const firstNum =
            prNumberByUrl.get(closedPrUrls[0] ?? "") ?? prNumberFromUrl(closedPrUrls[0] ?? "");
          const reason = firstNum
            ? `Pull request ${firstNum} was closed without merging.`
            : "The pull request was closed without merging.";
          cancelOrArchiveSyncedItem(
            item,
            reason,
            `“${item.title}” was canceled, because ${reason.charAt(0).toLowerCase()}${reason.slice(1, -1)}`,
          );
          updated += 1;
          continue;
        }

        // Only auto-complete when PRs actually merged (with none still unknown) or the chat was settled.
        // Never falsely auto-complete an unsettled chat or one whose PR state temporarily returned null.
        const allPrsKnownAndMerged = mergedPrUrls.length > 0 && unknownPrCount === 0;
        if (!allPrsKnownAndMerged && !thread.settled) {
          continue;
        }

        // Never auto-complete repeating items or parents with open descendant subtasks (matching Phase 1).
        if (item.repeatRule !== null || hasOpenDescendantSubtasks(core, item.id)) {
          continue;
        }

        // Merged PRs or settled chat -> mark Done with clear reason!
        const reasonPhrase =
          mergedPrUrls.length > 0
            ? `${describePrListForSentence(mergedPrUrls, prNumberByUrl)} ${mergedPrUrls.length === 1 ? "was" : "were"} merged`
            : "its chat was settled in T3 Code";
        const summary = `“${item.title}” is done, because ${reasonPhrase}`;
        core.updateItem(
          item.id,
          {
            completedAt: nowIso,
            waitingOn: null,
            waitingNote: null,
            meta: { ...item.meta, _t3AutoCompletedAt: nowIso },
          },
          withSummary(summary),
        );
        core.createItemComment(
          { itemId: item.id, kind: "note", body: `${summary}.` },
          baseSyncOptions,
        );
        autoCompletedMap[item.externalRef] = nowIso;
        autoCompletedDirty = true;
        openItemIds.delete(item.id);
        completed += 1;
      }

      // Track manually completed synced items that are now absent so they reopen if active again later
      const completedSynced = core.listCompletedExternalItemsByPrefix(
        "sense",
        T3_THREAD_REF_PREFIX,
      );
      for (const item of completedSynced) {
        if (!item.externalRef || seenActiveRefs.has(item.externalRef)) continue;
        if (item.externalRef in absentCompletedMap) continue;
        if (isCanceledItem(item)) continue;
        absentCompletedMap[item.externalRef] = nowIso;
        absentCompletedDirty = true;
      }
    }

    if (autoCompletedDirty) {
      const openExternalRefs = new Set(
        core
          .listActiveExternalItemsByPrefix("sense", T3_THREAD_REF_PREFIX)
          .filter((item) => !isCanceledItem(item) && Boolean(item.externalRef))
          .map((item) => item.externalRef as string),
      );
      core.setAppStateJson(
        T3_AUTO_COMPLETED_STATE_KEY,
        trimAutoCompletedMap(autoCompletedMap, openItemIds, openExternalRefs),
      );
    }
    if (absentCompletedDirty) {
      core.setAppStateJson(T3_ABSENT_COMPLETED_STATE_KEY, trimPersistedMap(absentCompletedMap));
    }
    if (prStatesDirty) {
      core.setAppStateJson(T3_SEEN_PR_STATES_KEY, nextPrStates);
    }
    if (JSON.stringify(prevWaitingMap) !== JSON.stringify(nextWaitingMap)) {
      core.setAppStateJson(T3_WAITING_THREADS_KEY, nextWaitingMap);
    }
    if (knownProjectsDirty) {
      core.setAppStateJson(T3_KNOWN_PROJECTS_KEY, knownProjectsMap);
    }
  });

  const changed = created + updated + completed;
  return {
    created,
    updated,
    completed,
    skipped,
    totalProcessed: topLevelThreads.length,
    batchId: changed > 0 ? batchId : null,
  };
}

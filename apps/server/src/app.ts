import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  type Actor,
  ActorTypeSchema,
  ApproveProposalInputSchema,
  ApproveSafeProposalsInputSchema,
  B4WORK_VERSION,
  type BackupOffsiteSyncResult,
  BackupSourceSchema,
  BootstrapQuerySchema,
  BrowseBackupsInputSchema,
  type BuildInfo,
  BulkItemsRequestSchema,
  CalendarIcsQuerySchema,
  CreateProposalInputSchema,
  CreateSmartViewInputSchema,
  countOf,
  DateKeySchema,
  DeleteOlderBackupsInputSchema,
  describeValidationError,
  EmailSetupInputSchema,
  EnableBackupEncryptionInputSchema,
  HabitHistoryQuerySchema,
  InspectUnencryptedOffsiteInputSchema,
  ListEventsQuerySchema,
  ListHabitsQuerySchema,
  ListHistoryQuerySchema,
  ListItemsQuerySchema,
  ListPagesQuerySchema,
  ListTrashQuerySchema,
  MAX_DIRECT_AGENT_PLAN_ITEMS,
  MAX_FILE_BYTES,
  MergeLabelsInputSchema,
  ModuleIdSchema,
  PresetIdSchema,
  PromoteLabelInputSchema,
  type ProposalDiffSummary,
  ProposalStatusSchema,
  PurgeTrashInputSchema,
  ReorderPinsInputSchema,
  type ReplyToItemResult,
  RestoreBackupInputSchema,
  RunSmartViewQuerySchema,
  SearchQuerySchema,
  SearchResultsQuerySchema,
  type SlimEventNotification,
  shownType,
  TogglePinInputSchema,
  type UndoBatchResult,
  UpdateBackupOffsiteConfigInputSchema,
  UpdateBrowserAccessSettingsInputSchema,
  UpdateDailyCapacityInputSchema,
  UpdateInboxSettingsInputSchema,
  UpdatePageInputSchema,
  UpdateReminderSettingsInputSchema,
  UpdateRoutineInputSchema,
  UpdateSmartViewInputSchema,
  UpdateT3SettingsInputSchema,
  VerifyBackupInputSchema,
  WeeklyReviewQuerySchema,
  WorkOnItemInputSchema,
  WorkspaceImportInputSchema,
  WriteWeeklyPageInputSchema,
} from "@b4work/contracts";
import { MAX_METRICS_DAYS } from "@b4work/contracts/metrics";
import {
  addFile,
  type B4WorkCore,
  B4WorkError,
  BACKUP_DEDUP_WINDOW_MS,
  type BackupsDoneEvent,
  browseBackupsInFolderAsync,
  buildWorkspaceJsonExport,
  buildWorkspaceMarkdownExport,
  CommandRegistry,
  checkGithubCliStatus,
  classifyStorageError,
  commitWorkspaceImport,
  createItemUpdateEffects,
  createSqliteBackup,
  DEFAULT_ACTOR,
  deleteOlderLocalBackups,
  deleteSqliteBackup,
  disableOffsiteBackupEncryption,
  enableOffsiteBackupEncryption,
  exportVaultMirror,
  type FindBackupOptions,
  findBackup,
  findFile,
  formatModuleDisabledMessage,
  type GitCommandRunner,
  type GithubQueryRunner,
  getBackupOffsiteStatusAsync,
  getBackupsDir,
  getDatabaseSizeBytes,
  getItemChats,
  getLatestValidBackup,
  getStoredFilesTotals,
  importVaultMirror,
  inspectSpaceGitRepo,
  inspectUnencryptedOffsiteCopiesAsync,
  isB4WorkError,
  isFileReadableByAgent,
  isOffsiteFolderHanging,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  listBackups,
  type MutationOptions,
  OFFSITE_NOT_ANSWERING_MESSAGE,
  type OffsiteBackupSyncSession,
  type PageUpdateEffects,
  previewWorkspaceImport,
  readBackupStatus,
  recordBackupFailure,
  resolveSafeBackupBrowseDir,
  resolveSafeBackupCopyDir,
  runOffsiteStageBackupInWorker,
  startOffsiteBackupSync,
  syncIcsToCore,
  tooLarge,
  validateBackupOffsiteSetupDirAsync,
  verifySqliteBackup,
} from "@b4work/core";
import { Hono, type MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { ZodError, ZodRealError, z } from "zod";
import type { AgentConnector } from "./agentConnections.ts";
import { AGENT_COMMAND_IDS, AGENT_ROUTES, isAgentAskFreeCommand } from "./agentPolicy.ts";
import {
  canAgentSeeProposal,
  canAgentSeeSmartView,
  filterBootstrapForAgent,
  filterItemBacklinksForAgent,
  filterPageBacklinksForAgent,
  filterTodaySummaryForAgent,
  redactDeepRepoPath,
  sanitizeAgentCommandResult,
  sanitizeItemForAgent,
  sanitizeItemsForAgent,
  sanitizeSpaceOverviewForAgent,
} from "./agentScope.ts";
import { readBuildInfo } from "./buildInfo.ts";
import type { EmailWatcher } from "./emailWatcher.ts";
import { isId } from "./mcp/ids.ts";
import { isNamed } from "./mcp/names.ts";
import {
  assertDistinctTokens,
  buildAppContentSecurityPolicy,
  constantTimeTokenEquals,
  extractHostnameFromHostHeader,
  isAllowedOrigin,
  isCrossOriginFetchSite,
  isLoopbackHost,
  loadOrCreateCalendarToken,
  parseCookieValue,
  rotateCalendarToken,
} from "./security.ts";
import type { T3Work } from "./t3Work.ts";
import { getDefaultTimezoneSync, type TimezoneSync } from "./timezone.ts";
import { createUpdateChecker, type UpdateChecker } from "./updates.ts";

export interface CreateAppOptions {
  /** Required per-install local bearer token guarding /api/* (human principal) */
  authToken: string;
  /** Path to the private `daemon.token` file shown in Settings (never its contents). */
  daemonTokenPath?: string | null;
  /** True when `B4WORK_TOKEN` env var supplies the daemon token instead of `daemon.token`. */
  daemonTokenPinnedByEnv?: boolean;
  /** Lifetime of single-use browser handoff codes in ms (defaults to 30 seconds). */
  handoffTtlMs?: number;
  /** Optional clock override for deterministic handoff expiry tests. */
  nowMs?: () => number;
  /**
   * Optional dedicated scoped agent bearer token (agent.token / B4WORK_AGENT_TOKEN).
   * Requests authenticated with agentToken are server-forced to actor.type="agent" even if headers
   * are spoofed, and may only call what `agentPolicy.ts` lists.
   */
  agentToken?: string;
  /**
   * Optional dedicated read-only calendar subscription token (calendar.token / B4WORK_CALENDAR_TOKEN)
   * accepted strictly on `GET /api/calendar.ics?token=...` and never valid on any other route.
   */
  calendarToken?: string;
  /** True when `B4WORK_CALENDAR_TOKEN` env var pins the token (rotation via API returns 409). */
  calendarTokenPinnedByEnv?: boolean;
  /** Optional test hook overriding calendar token rotation persistence. */
  rotateCalendarToken?: () => string;
  /** Additional allowed Host header hostnames (loopback is always allowed) */
  allowedHosts?: readonly string[];
  /** Additional allowed browser Origins (the daemon's own origin is always allowed) */
  allowedOrigins?: readonly string[];
  /**
   * Accept the local Vite dev server origin (`http://localhost:5173`), whose proxy authenticates with a
   * Bearer token. Defaults to loopback-only daemons (`allowAutoCookie`); never for network binds.
   */
  allowDevViteOrigin?: boolean;
  /** Local Vite dev server port to trust when `allowDevViteOrigin` is true (default 5173). */
  devVitePort?: number | string;
  /** Aborted on daemon shutdown so open SSE connections close cleanly */
  shutdownSignal?: AbortSignal;
  /** Reads the user's mailbox, once they connect one */
  emailWatcher?: EmailWatcher;
  /** Starts agents in T3 Code, once the user switches that on */
  t3Work?: T3Work;
  /** Checks for newer B4Work releases and reads CHANGELOG.md */
  updateChecker?: UpdateChecker;
  /** Optional dev-build commit/date metadata override (defaults to reading packaged manifest). */
  buildInfo?: BuildInfo | null;
  /** Runtime host/browser time zone synchronizer (defaults to process-wide singleton) */
  timezoneSync?: TimezoneSync;
  /** Optional path to built web dist directory for standalone serving */
  webDistDir?: string;
  /**
   * Whether GET / may auto-issue the HttpOnly session cookie for loopback requests.
   * Must be false when bound to a non-loopback network interface!
   */
  allowAutoCookie?: boolean;
  /** Connects the agents on this computer. Left out in tests, which must not touch real ones. */
  agentConnector?: AgentConnector;
  /** Optional injectable GitHub CLI query runner for testing connectors offline */
  githubRunner?: GithubQueryRunner;
  /** Optional injectable local Git runner for testing Space repo status offline */
  gitRunner?: GitCommandRunner;
  /** Optional injectable native folder picker for testing off-site backup selection */
  pickBackupFolder?: () => Promise<string | null>;
  /** Disables server-side OS dialogs (such as macOS `osascript` folder pickers). */
  noDialogs?: boolean;
  /** Optional home directory override for testing off-site cloud folder detection */
  backupHomeDir?: string;
  /** Optional platform override for testing off-site cloud folder detection */
  backupPlatform?: NodeJS.Platform;
  /** How long HTTP sync waits for attached files before returning live background progress (default 1500ms). */
  offsiteFilesWaitMs?: number;
  /** Max time to wait for a single SSE frame write before treating the socket as stalled (default 5000ms). */
  sseWriteTimeoutMs?: number;
}

/** How many come with an item. The newest say most. */
const MAX_COMMENTS = 50;

const execFileAsync = promisify(execFile);

async function defaultMacOsPickBackupFolder(
  mode: "copy" | "browse" = "copy",
): Promise<string | null> {
  if (process.env.B4WORK_NO_DIALOGS === "1" || process.env.VITEST === "true") {
    throw new B4WorkError(
      "VALIDATION",
      "Folder picker is turned off in this copy. Enter the path directly.",
    );
  }
  if (process.platform !== "darwin") {
    throw new B4WorkError("VALIDATION", "Native folder picker is only available on macOS");
  }
  const prompt =
    mode === "browse"
      ? "Choose folder to look for B4Work backups"
      : "Choose folder for B4Work backup copies";
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", `POSIX path of (choose folder with prompt "${prompt}")`],
      { timeout: 120_000 },
    );
    const trimmed = stdout.trim().replace(/\/+$/, "");
    return trimmed || null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // AppleScript error -128 indicates user pressed Cancel
    if (msg.includes("-128") || msg.toLowerCase().includes("user canceled")) {
      return null;
    }
    throw new B4WorkError("VALIDATION", "Could not open folder picker; enter the path directly");
  }
}

const TOKEN_COOKIE_NAME = "b4work_token";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

const FILES_PATH = "/api/files";

const AGENT_MAX_BULK_UPDATE_ITEMS = 25;

type RequestPrincipal = "human" | "agent" | "calendar_feed";

function agentForbidden(attempt: string): B4WorkError {
  return new B4WorkError(
    "FORBIDDEN",
    `Agents cannot ${attempt}. To ask a human to approve a change, use POST /api/proposals (MCP: b4work_propose_action).`,
  );
}

function enforceAgentBulkLimits(
  principal: RequestPrincipal | undefined,
  ids: readonly string[],
  core?: B4WorkCore,
  batchId?: string | null,
): void {
  if (principal !== "agent") return;
  const incomingIds = new Set(ids);
  if (ids.length > AGENT_MAX_BULK_UPDATE_ITEMS || incomingIds.size > AGENT_MAX_BULK_UPDATE_ITEMS) {
    throw new B4WorkError(
      "FORBIDDEN",
      `Scoped agent token is limited to ${AGENT_MAX_BULK_UPDATE_ITEMS} items per direct bulk update; submit a proposal for larger batches`,
    );
  }
  if (core && batchId) {
    const priorRows = core.conn.db
      .prepare(
        `SELECT DISTINCT entity_id FROM event_log
         WHERE batch_id = ? AND actor_type = 'agent'
           AND entity_type = 'item' AND action = 'item.updated'`,
      )
      .all(batchId) as Array<{ entity_id: string }>;
    if (priorRows.length > 0) {
      const combined = new Set(priorRows.map((r) => r.entity_id));
      for (const id of incomingIds) combined.add(id);
      if (combined.size > AGENT_MAX_BULK_UPDATE_ITEMS) {
        throw new B4WorkError(
          "FORBIDDEN",
          `Agents can change at most ${AGENT_MAX_BULK_UPDATE_ITEMS} items directly in one batch (already changed ${priorRows.length}, this would bring it to ${combined.size}); submit a proposal with b4work_propose_action for larger batches`,
        );
      }
    }
  }
}

/** Concise plain-language title for a command transparently turned into a proposal in ask-first mode. */
function describeAgentCommandProposalTitle(
  core: B4WorkCore,
  commandId: string,
  payload: Record<string, unknown>,
): string {
  const clipTitle = (raw: string) => (raw.length <= 180 ? raw : `${raw.slice(0, 179)}…`);
  switch (commandId) {
    case "items.create": {
      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      return clipTitle(title ? `Add "${title}"` : "Add item");
    }
    case "items.create_plan": {
      const items = Array.isArray(payload.items) ? payload.items : [];
      return clipTitle(`Add ${countOf(items.length, "item")}`);
    }
    case "items.duplicate": {
      const title =
        typeof payload.title === "string" && payload.title.trim()
          ? payload.title.trim()
          : typeof payload.id === "string"
            ? (core.getItem(payload.id)?.title ?? "")
            : "";
      return clipTitle(title ? `Copy "${title}"` : "Copy item");
    }
    case "items.instantiate_template": {
      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      return clipTitle(title ? `Add "${title}"` : "Add item from template");
    }
    case "items.update": {
      const item = typeof payload.id === "string" ? core.getItem(payload.id) : null;
      const label = item ? `"${item.title}"` : "item";
      if (typeof payload.archivedAt === "string" && payload.archivedAt) {
        return clipTitle(`Archive ${label}`);
      }
      if (payload.archivedAt === null && item?.archivedAt) {
        return clipTitle(`Bring ${label} back from archive`);
      }
      if (typeof payload.completedAt === "string" && payload.completedAt) {
        return clipTitle(`Finish ${label}`);
      }
      if (payload.completedAt === null && item?.completedAt) {
        return clipTitle(`Reopen ${label}`);
      }
      if (typeof payload.statusId === "string") {
        const group = core.getStatus(payload.statusId)?.group;
        if (group === "done") return clipTitle(`Finish ${label}`);
        if (group === "canceled") return clipTitle(`Cancel ${label}`);
      }
      return clipTitle(`Update ${label}`);
    }
    case "items.bulk_update": {
      const count = Array.isArray(payload.ids) ? new Set(payload.ids).size : 0;
      const items = countOf(count, "item");
      const patch =
        payload.patch && typeof payload.patch === "object"
          ? (payload.patch as Record<string, unknown>)
          : {};
      if (typeof patch.archivedAt === "string" && patch.archivedAt) return `Archive ${items}`;
      if (patch.archivedAt === null) return `Bring ${items} back from archive`;
      if (typeof patch.completedAt === "string" && patch.completedAt) return `Finish ${items}`;
      if (patch.completedAt === null) return `Reopen ${items}`;
      if (typeof patch.statusId === "string") {
        const group = core.getStatus(patch.statusId)?.group;
        if (group === "done") return `Finish ${items}`;
        if (group === "canceled") return `Cancel ${items}`;
      }
      return `Update ${items}`;
    }
    case "items.skip_occurrence": {
      const item = typeof payload.id === "string" ? core.getItem(payload.id) : null;
      return clipTitle(item ? `Skip "${item.title}"` : "Skip recurring item");
    }
    case "pages.create": {
      const title = typeof payload.title === "string" ? payload.title.trim() : "";
      return clipTitle(title ? `Add page "${title}"` : "Add page");
    }
    case "pages.update": {
      const page = typeof payload.id === "string" ? core.getPage(payload.id) : null;
      return clipTitle(page ? `Update page "${page.title}"` : "Update page");
    }
    case "pages.upsert_daily_log": {
      const dateKey = typeof payload.dateKey === "string" ? payload.dateKey : "";
      return clipTitle(dateKey ? `Update daily log for ${dateKey}` : "Update daily log");
    }
    case "habits.log": {
      const habit = typeof payload.habitId === "string" ? core.getHabit(payload.habitId) : null;
      const verb = payload.completed === false ? "Uncheck" : "Check off";
      const days = Array.isArray(payload.dateKeys) ? new Set(payload.dateKeys).size : 1;
      const suffix = days > 1 ? ` for ${countOf(days, "day")}` : "";
      return clipTitle(habit ? `${verb} "${habit.title}"${suffix}` : `${verb} habit${suffix}`);
    }
    case "agents.ask_human": {
      if (typeof payload.itemId === "string" && payload.itemId.length > 0) {
        const item = core.getItem(payload.itemId);
        return clipTitle(item ? `Ask about "${item.title}"` : "Ask about item");
      }
      const title =
        typeof payload.title === "string" && payload.title.trim().length > 0
          ? payload.title.trim()
          : typeof payload.question === "string"
            ? payload.question.trim()
            : "";
      return clipTitle(title ? `Ask: "${title}"` : "Ask a question");
    }
    case "agents.finish_work": {
      const item = typeof payload.itemId === "string" ? core.getItem(payload.itemId) : null;
      return clipTitle(item ? `Finish "${item.title}"` : "Finish item");
    }
    case "lists.create": {
      const name = typeof payload.name === "string" ? payload.name.trim() : "";
      return clipTitle(name ? `Add list "${name}"` : "Add list");
    }
    case "lists.update": {
      const list = typeof payload.id === "string" ? core.getList(payload.id) : null;
      const label = list ? `"${list.name}"` : "list";
      if (typeof payload.archivedAt === "string" && payload.archivedAt) {
        return clipTitle(`Archive list ${label}`);
      }
      if (payload.archivedAt === null && list?.archivedAt) {
        return clipTitle(`Unarchive list ${label}`);
      }
      return clipTitle(`Update list ${label}`);
    }
    default:
      return clipTitle(`Run ${commandId}`);
  }
}

function enforceAgentPlanLimits(principal: RequestPrincipal | undefined, body: unknown): void {
  if (principal !== "agent") return;
  if (!body || typeof body !== "object" || !Array.isArray((body as { items?: unknown }).items)) {
    return;
  }
  let total = 0;
  for (const item of (body as { items: unknown[] }).items) {
    total += 1;
    if (
      item &&
      typeof item === "object" &&
      Array.isArray((item as { subtasks?: unknown }).subtasks)
    ) {
      total += (item as { subtasks: unknown[] }).subtasks.length;
    }
  }
  if (total > MAX_DIRECT_AGENT_PLAN_ITEMS) {
    throw new B4WorkError(
      "FORBIDDEN",
      `Scoped agent token is limited to ${MAX_DIRECT_AGENT_PLAN_ITEMS} items (including subtasks) per direct plan; use b4work_propose_action for larger plans`,
    );
  }
}

function assertAgentCannotPostHumanCommentKind(
  principal: RequestPrincipal | undefined,
  body: unknown,
): void {
  if (principal !== "agent") return;
  const kind = body && typeof body === "object" ? (body as { kind?: unknown }).kind : undefined;
  if (kind === "answer" || kind === "approved") {
    throw new B4WorkError(
      "FORBIDDEN",
      `Scoped agent token cannot post comments with kind "${kind}"`,
    );
  }
}

function redactPatchRepoPath(
  patch: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!patch || !Object.hasOwn(patch, "repoPath")) return patch;
  return { ...patch, repoPath: null };
}

function redactProposalForAgent<
  T extends { commandId: string; payload: Record<string, unknown>; result: unknown },
>(core: B4WorkCore, proposal: T, access: ReturnType<B4WorkCore["getAgentAccess"]>): T {
  return {
    ...proposal,
    payload: redactDeepRepoPath(proposal.payload),
    result: sanitizeAgentCommandResult(core, proposal.commandId, proposal.result, access),
  };
}

function redactProposalDiffsForAgent(
  diffs: Record<string, ProposalDiffSummary>,
): Record<string, ProposalDiffSummary> {
  const out: Record<string, ProposalDiffSummary> = {};
  for (const [id, summary] of Object.entries(diffs)) {
    const {
      textDiffs: _omitTextDiffs,
      fullTexts: _omitFullTexts,
      basedOn: _omitBasedOn,
      ...rest
    } = summary;
    out[id] = {
      ...rest,
      fields: rest.fields.map((f) =>
        f.field.toLowerCase().includes("repopath") ? { ...f, before: null, after: null } : f,
      ),
    };
  }
  return redactDeepRepoPath(out);
}

function redactEventsForAgent<
  T extends {
    entityType: string;
    patchBefore: Record<string, unknown> | null;
    patchAfter: Record<string, unknown> | null;
  },
>(events: readonly T[]): T[] {
  return events.map((ev) =>
    ev.entityType === "space"
      ? {
          ...ev,
          patchBefore: redactPatchRepoPath(ev.patchBefore),
          patchAfter: redactPatchRepoPath(ev.patchAfter),
        }
      : ev,
  );
}

export function createApp(core: B4WorkCore, options: CreateAppOptions): Hono {
  const app = new Hono();
  const commands = new CommandRegistry(core);
  const timezoneSync = options.timezoneSync ?? getDefaultTimezoneSync();
  const extraHosts = new Set((options.allowedHosts ?? []).map((h) => h.toLowerCase()));
  const allowAutoCookie = options.allowAutoCookie ?? true;
  const allowDevViteOrigin = options.allowDevViteOrigin ?? allowAutoCookie;
  const daemonTokenPinnedByEnv = Boolean(options.daemonTokenPinnedByEnv);
  const daemonTokenPath =
    options.daemonTokenPath !== undefined
      ? options.daemonTokenPath
      : daemonTokenPinnedByEnv || core.dbPath === ":memory:"
        ? null
        : join(dirname(resolve(core.dbPath)), "daemon.token");
  const handoffTtlMs = options.handoffTtlMs ?? 30_000;
  const nowMs = options.nowMs ?? (() => Date.now());
  const MAX_PENDING_HANDOFF_CODES = 32;
  const handoffCodes = new Map<string, number>();

  function pruneExpiredHandoffCodes(now: number): void {
    for (const [code, expiresAt] of handoffCodes) {
      if (expiresAt <= now) handoffCodes.delete(code);
    }
  }

  function issueHandoffCode(): { code: string; expiresAt: string } {
    const now = nowMs();
    pruneExpiredHandoffCodes(now);
    while (handoffCodes.size >= MAX_PENDING_HANDOFF_CODES) {
      const oldest = handoffCodes.keys().next().value;
      if (oldest === undefined) break;
      handoffCodes.delete(oldest);
    }
    const code = randomBytes(32).toString("base64url");
    const expiresAtMs = now + handoffTtlMs;
    handoffCodes.set(code, expiresAtMs);
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  function consumeHandoffCode(presented: string): boolean {
    const trimmed = presented.trim();
    if (!trimmed) return false;
    const now = nowMs();
    let matchedKey: string | null = null;
    for (const [code, expiresAt] of handoffCodes) {
      if (expiresAt <= now) {
        handoffCodes.delete(code);
        continue;
      }
      if (constantTimeTokenEquals(code, trimmed)) {
        matchedKey = code;
      }
    }
    if (!matchedKey) return false;
    handoffCodes.delete(matchedKey);
    return true;
  }

  function readRequireBrowserTokenSafe(): boolean {
    try {
      return core.getRequireBrowserToken();
    } catch {
      // Fail closed if the database cannot be read (e.g. corruption)
      return true;
    }
  }

  function getBrowserAccessSettings() {
    return {
      requireBrowserToken: core.getRequireBrowserToken(),
      tokenPath: daemonTokenPath,
      tokenFromEnv: daemonTokenPinnedByEnv,
      autoCookieAllowed: allowAutoCookie,
    };
  }
  // Progressive backoff on failed POST /api/auth/session attempts
  const SESSION_AUTH_MAX_FAILURES_BEFORE_BACKOFF = 5;
  const SESSION_AUTH_BASE_BACKOFF_MS = 1_000;
  const SESSION_AUTH_MAX_BACKOFF_MS = 60_000;
  let sessionAuthFailures = 0;
  let sessionAuthLockedUntilMs = 0;

  // Browsers only ever receive this opaque per-process session token (human principal), never the
  // long-lived daemon token: cookies ignore ports, so any other localhost server can read them.
  // It is valid solely as a cookie and is revoked by restarting the daemon.
  const sessionToken = randomBytes(32).toString("hex");
  const sessionCookie = `${TOKEN_COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`;
  const requestPrincipal = new WeakMap<Request, RequestPrincipal>();
  let currentCalendarToken: string | null = options.calendarToken ?? null;
  if (currentCalendarToken !== null) {
    assertDistinctTokens({
      daemonToken: options.authToken,
      agentToken: options.agentToken,
      calendarToken: currentCalendarToken,
    });
  }
  const getOrInitCalendarToken = (): string => {
    if (currentCalendarToken === null) {
      currentCalendarToken = loadOrCreateCalendarToken(core.dbPath).token;
      assertDistinctTokens({
        daemonToken: options.authToken,
        agentToken: options.agentToken,
        calendarToken: currentCalendarToken,
      });
    }
    return currentCalendarToken;
  };

  // -------------------------------------------------------------------------
  // Global Security Middleware: DNS Rebinding Host Allowlist on ALL routes!
  // -------------------------------------------------------------------------

  app.use("*", async (c, next) => {
    const hostHeader = c.req.header("host");
    if (hostHeader) {
      const hostname = extractHostnameFromHostHeader(hostHeader);
      if (!hostname || (!isLoopbackHost(hostname) && !extraHosts.has(hostname))) {
        return c.json({ error: "Forbidden host", code: "FORBIDDEN" }, 403);
      }
    }
    await next();
  });

  // -------------------------------------------------------------------------
  // API Security Middleware: Origin check, Content-Type, Auth Token
  // -------------------------------------------------------------------------

  const guard: MiddlewareHandler = async (c, next) => {
    // 1. Origin protection (no wildcard CORS!)
    const origin = c.req.header("origin");
    const hostHeader = c.req.header("host");
    if (origin) {
      if (
        !isAllowedOrigin(origin, {
          hostHeader,
          allowedOrigins: options.allowedOrigins,
          allowDevViteOrigin,
          devVitePort: options.devVitePort,
        })
      ) {
        return c.json({ error: "Forbidden origin", code: "FORBIDDEN" }, 403);
      }
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Credentials", "true");
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-B4Work-Actor-Type, X-B4Work-Actor-Id, X-B4Work-Batch-Id, X-B4Work-Thread-Id, Last-Event-ID",
      );
    }

    if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }

    // 2. Require a type on POST/PATCH/PUT that browsers don't let other sites send (CSRF)
    if (c.req.method === "POST" || c.req.method === "PATCH" || c.req.method === "PUT") {
      const required = c.req.path === FILES_PATH ? "application/octet-stream" : "application/json";
      const contentType = c.req.header("content-type")?.toLowerCase() ?? "";
      if (!contentType.startsWith(required)) {
        return c.json(
          { error: `Content-Type must be ${required}`, code: "UNSUPPORTED_MEDIA_TYPE" },
          415,
        );
      }
    }

    // Allow explicit token-to-cookie login on /api/auth/session without prior cookie
    if (c.req.path === "/api/auth/session" && c.req.method === "POST") {
      await next();
      return;
    }

    // 2b. Dedicated isolated query-token auth strictly for GET/HEAD /api/calendar.ics.
    // Whenever `?token` is present, validate strictly against calendar.token ONLY (never falling
    // back to ambient browser cookies or Vite dev proxy Bearer headers!).
    const isCalendarIcsRead =
      (c.req.method === "GET" || c.req.method === "HEAD") && c.req.path === "/api/calendar.ics";
    const queryCalTokens = isCalendarIcsRead ? c.req.queries("token") : undefined;
    if (isCalendarIcsRead && queryCalTokens && queryCalTokens.length > 0) {
      if (queryCalTokens.length !== 1) {
        return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
      }
      const queryCalToken = queryCalTokens[0] ?? "";
      const expected = getOrInitCalendarToken();
      if (!queryCalToken || !constantTimeTokenEquals(expected, queryCalToken)) {
        return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
      }
      requestPrincipal.set(c.req.raw, "calendar_feed");
      timezoneSync.syncIfDue();
      c.header("X-B4Work-Time-Zone", timezoneSync.getCurrentTimeZone());
      await next();
      return;
    }

    // 3. Bearer / HttpOnly cookie authentication
    const authHeader = c.req.header("authorization");
    let presented: string | null = null;
    let viaCookie = false;
    if (authHeader?.startsWith("Bearer ")) {
      presented = authHeader.slice("Bearer ".length).trim();
    } else {
      presented = parseCookieValue(c.req.header("cookie"), TOKEN_COOKIE_NAME);
      viaCookie = Boolean(presented);
    }

    if (!presented) {
      return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
    }

    // Ambient cookie credentials are only honored for requests the daemon's own pages made.
    if (viaCookie) {
      const fetchSite = c.req.header("sec-fetch-site");
      const foreignOriginWithoutFetchMetadata =
        !fetchSite &&
        Boolean(origin) &&
        !isAllowedOrigin(origin as string, { hostHeader, allowedOrigins: options.allowedOrigins });
      if (isCrossOriginFetchSite(fetchSite) || foreignOriginWithoutFetchMetadata) {
        return c.json(
          { error: "Session cookie is not accepted on cross-origin requests", code: "FORBIDDEN" },
          403,
        );
      }
    }

    const isHumanToken =
      constantTimeTokenEquals(options.authToken, presented) ||
      (viaCookie && constantTimeTokenEquals(sessionToken, presented));
    const isAgentToken =
      !isHumanToken &&
      Boolean(options.agentToken) &&
      constantTimeTokenEquals(options.agentToken as string, presented);

    if (!isHumanToken && !isAgentToken) {
      return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
    }

    const principal: "human" | "agent" = isAgentToken ? "agent" : "human";
    requestPrincipal.set(c.req.raw, principal);

    if (principal === "agent") {
      // Check the route Hono matched, not the raw path, so the policy and the router always agree.
      const route = matchedRoutes(c).find((r) => r.method !== "ALL");
      const routeKey = route ? `${route.method} ${route.path}` : "";
      if (!route || !AGENT_ROUTES.has(routeKey)) {
        throw agentForbidden(`call ${c.req.method} ${c.req.path}`);
      }
      // Keep /api/health open so MCP clients can see that Agents is switched off.
      if (routeKey !== "GET /api/health") {
        core.assertAgentsNotDisabled();
      }
    }

    timezoneSync.syncIfDue();
    c.header("X-B4Work-Time-Zone", timezoneSync.getCurrentTimeZone());

    await next();
  };
  app.use("/api/*", guard);
  app.use("/files/*", guard);

  // -------------------------------------------------------------------------
  // Typed Error Handler (Never leak raw internal errors as 400!)
  // -------------------------------------------------------------------------

  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json(
        {
          error: describeValidationError("Some details aren't valid.", err.issues),
          code: "VALIDATION",
          issues: err.issues,
        },
        400,
      );
    }
    if (isB4WorkError(err)) {
      if (err.httpStatus === 413) {
        c.header("Connection", "close");
      }
      return c.json(
        { error: err.message, code: err.code, details: err.details },
        err.httpStatus as 403 | 404 | 409 | 413 | 422 | 500 | 507,
      );
    }
    const principal = requestPrincipal.get(c.req.raw);
    const storage = classifyStorageError(err, {
      dbPath: core.dbPath,
      targetPath: c.req.path === FILES_PATH ? (core.filesDir ?? undefined) : undefined,
      redactPaths: principal === "agent",
    });
    if (storage) {
      if (storage.corrupt) {
        recordBackupFailure(core.dbPath, {
          reason: "the database is damaged",
          message: "Your B4Work database is damaged.",
          corrupt: true,
          at: core.nowIso(),
        });
        const lastGood = getLatestValidBackup(core.dbPath);
        console.error("[b4work-daemon] database corruption error:", err);
        return c.json(
          {
            error: "Your B4Work database is damaged.",
            code: "DATABASE_CORRUPT",
            details: {
              corrupt: true,
              lastGoodBackup: lastGood
                ? { filename: lastGood.filename, createdAt: lastGood.createdAt }
                : null,
            },
          },
          500,
        );
      }
      console.error(`[b4work-daemon] storage error (${storage.kind}):`, err);
      return c.json(
        {
          error: storage.message,
          code: storage.code,
          details: {
            kind: storage.kind,
            ...(storage.path ? { path: storage.path } : {}),
            ...(storage.ownedByOtherAccount ? { ownedByOtherAccount: true } : {}),
          },
        },
        storage.httpStatus,
      );
    }
    console.error("[b4work-daemon] unhandled error:", err);
    return c.json({ error: "Internal server error", code: "INTERNAL" }, 500);
  });

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    }
    return c.text("Not found", 404);
  });

  function resolveActor(req: Request): Actor {
    const headers = req.headers;
    const rawId = headers.get("x-b4work-actor-id");
    // Requests authenticated via scoped agentToken are ALWAYS server-forced to actor.type = "agent"!
    if (requestPrincipal.get(req) === "agent") {
      return {
        type: "agent",
        id: rawId?.trim().slice(0, 64) || "mcp-agent",
      };
    }
    const rawType = headers.get("x-b4work-actor-type");
    if (!rawType) return DEFAULT_ACTOR;
    const parsedType = ActorTypeSchema.safeParse(rawType);
    if (!parsedType.success) return DEFAULT_ACTOR;
    return {
      type: parsedType.data,
      id: rawId?.trim().slice(0, 64) || "external",
    };
  }

  function resolveMutationOptions(req: Request): MutationOptions {
    const headers = req.headers;
    const isAgent = requestPrincipal.get(req) === "agent";
    let batchId = headers.get("x-b4work-batch-id")?.trim().slice(0, 100) || null;
    const threadId = headers.get("x-b4work-thread-id")?.trim().slice(0, 120) || null;
    // Joining a human's batch would smuggle agent edits into the human's own 1-click Undo/Redo unit.
    if (batchId && isAgent && core.hasHumanEventsInBatch(batchId)) {
      throw new B4WorkError(
        "FORBIDDEN",
        "Scoped agent token cannot add changes to a human-authored batch; use a new batchId",
      );
    }
    // The Agents page lists what agents did by batch, so nothing they do may go without one
    if (isAgent) batchId ??= randomUUID();
    return { actor: resolveActor(req), batchId, threadId };
  }

  // Explicit token-to-cookie login (human daemon token or single-use handoff code)
  app.post("/api/auth/session", async (c) => {
    const now = nowMs();
    if (now < sessionAuthLockedUntilMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((sessionAuthLockedUntilMs - now) / 1000));
      c.header("Retry-After", String(retryAfterSeconds));
      c.header("Cache-Control", "no-store, private");
      return c.json(
        {
          error: `Too many failed sign-in attempts. Try again in ${retryAfterSeconds}s.`,
          code: "TOO_MANY_REQUESTS",
        },
        429,
      );
    }
    const body = z
      .union([
        z.object({ token: z.string().min(1) }).strict(),
        z.object({ code: z.string().min(1) }).strict(),
      ])
      .parse(await readJsonBody(c.req.raw, 4096, "Session login body"));
    const ok =
      "token" in body
        ? constantTimeTokenEquals(options.authToken, body.token.trim())
        : consumeHandoffCode(body.code);
    if (!ok) {
      sessionAuthFailures += 1;
      if (sessionAuthFailures >= SESSION_AUTH_MAX_FAILURES_BEFORE_BACKOFF) {
        const exponent = Math.min(
          sessionAuthFailures - SESSION_AUTH_MAX_FAILURES_BEFORE_BACKOFF,
          6,
        );
        const backoffMs = Math.min(
          SESSION_AUTH_BASE_BACKOFF_MS * 2 ** exponent,
          SESSION_AUTH_MAX_BACKOFF_MS,
        );
        sessionAuthLockedUntilMs = now + backoffMs;
      }
      c.header("Cache-Control", "no-store, private");
      return c.json(
        {
          error:
            "That isn't the right token. Check ~/.b4work/daemon.token (or B4WORK_TOKEN) and try again.",
          code: "UNAUTHORIZED",
        },
        401,
      );
    }
    sessionAuthFailures = 0;
    sessionAuthLockedUntilMs = 0;
    c.header("Set-Cookie", sessionCookie);
    c.header("Cache-Control", "no-store, private");
    return c.json({ ok: true });
  });

  // Human-only short-lived single-use browser sign-in handoff code (`b4work open`)
  app.post("/api/auth/handoff", (c) => {
    const handoff = issueHandoffCode();
    c.header("Cache-Control", "no-store, private");
    return c.json(handoff, 201);
  });

  // Human-only computer-local browser access settings ("Ask for the key in a new browser")
  app.get("/api/auth/settings", (c) => {
    c.header("Cache-Control", "no-store, private");
    return c.json(getBrowserAccessSettings());
  });

  app.put("/api/auth/settings", async (c) => {
    const input = UpdateBrowserAccessSettingsInputSchema.parse(
      await readJsonBody(c.req.raw, 4096, "Browser access settings"),
    );
    core.setRequireBrowserToken(input.requireBrowserToken, resolveMutationOptions(c.req.raw));
    c.header("Cache-Control", "no-store, private");
    return c.json(getBrowserAccessSettings());
  });

  // Human-only opt-in due-date reminder settings (morning summary + calendar feed deadline alarms)
  app.get("/api/reminders/settings", (c) => {
    c.header("Cache-Control", "no-store, private");
    return c.json(core.getReminderSettings());
  });

  app.put("/api/reminders/settings", async (c) => {
    const input = UpdateReminderSettingsInputSchema.parse(
      await readJsonBody(c.req.raw, 4096, "Reminder settings"),
    );
    const saved = core.updateReminderSettings(input, resolveMutationOptions(c.req.raw));
    c.header("Cache-Control", "no-store, private");
    return c.json(saved);
  });

  // Human-only workspace setting: optional "Hours for a day" capacity target (stored in minutes)
  app.get("/api/settings/daily-capacity", (c) => {
    return c.json({ dailyCapacityMinutes: core.getDailyCapacityMinutes() });
  });

  app.put("/api/settings/daily-capacity", async (c) => {
    const input = UpdateDailyCapacityInputSchema.parse(
      await readJsonBody(c.req.raw, 4096, "Daily capacity settings"),
    );
    const dailyCapacityMinutes = core.setDailyCapacityMinutes(
      input.dailyCapacityMinutes,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ dailyCapacityMinutes });
  });

  // Human-only workspace setting: which active Space -> List backs Intake capture and triage
  app.get("/api/settings/inbox-list", (c) => {
    return c.json(core.getInboxSettings());
  });

  app.put("/api/settings/inbox-list", async (c) => {
    const input = UpdateInboxSettingsInputSchema.parse(
      await readJsonBody(c.req.raw, 4096, "Inbox list settings"),
    );
    const saved = core.setInboxListId(input.inboxListId, resolveMutationOptions(c.req.raw));
    return c.json(saved);
  });

  const MAX_JSON_HTTP_BYTES = 2 * 1024 * 1024;
  // Dedicated higher body cap ONLY on `/api/import/*` so B4Work JSON exports up to 100 MiB
  // (after JSON-string escaping inside `{ format, content }`) can be previewed and imported.
  // Third-party formats (CSV, Trello JSON) are still capped at 2 MiB inside the importer.
  const MAX_IMPORT_HTTP_BYTES = 128 * 1024 * 1024;
  const MAX_ICS_TEXT_BYTES = 1 * 1024 * 1024;

  function formatByteLimit(maxBytes: number): string {
    return maxBytes >= 1024 * 1024
      ? `${Math.round(maxBytes / (1024 * 1024))} MiB`
      : `${Math.round(maxBytes / 1024)} KiB`;
  }

  async function readCappedText(req: Request, maxBytes: number, label: string): Promise<string> {
    const problem = `${label} exceeds ${formatByteLimit(maxBytes)} size limit`;
    const content = await readCapped(
      req,
      maxBytes,
      () => new B4WorkError("PAYLOAD_TOO_LARGE", problem),
    );
    return new TextDecoder("utf-8").decode(content);
  }

  async function readCapped(
    req: Request,
    maxBytes: number,
    tooLarge: () => B4WorkError,
  ): Promise<Uint8Array> {
    const contentLength = req.headers.get("content-length");
    if (contentLength && /^\d+$/.test(contentLength.trim()) && Number(contentLength) > maxBytes) {
      throw tooLarge();
    }
    if (!req.body) {
      const content = new Uint8Array(await req.arrayBuffer());
      if (content.byteLength > maxBytes) throw tooLarge();
      return content;
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  async function readJsonBody(
    req: Request,
    maxBytes = MAX_JSON_HTTP_BYTES,
    label = "JSON request body",
  ): Promise<unknown> {
    const text = await readCappedText(req, maxBytes, label);
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new ZodRealError([
        {
          code: "custom",
          path: [],
          message: "The request data wasn't valid JSON.",
        },
      ]);
    }
  }

  async function readJsonObjectBody(
    req: Request,
    maxBytes = MAX_JSON_HTTP_BYTES,
    label = "JSON request body",
  ): Promise<Record<string, unknown>> {
    const parsed = await readJsonBody(req, maxBytes, label);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ZodRealError([
        {
          code: "custom",
          path: [],
          message: "The request data must be a JSON object.",
        },
      ]);
    }
    return parsed as Record<string, unknown>;
  }

  // -------------------------------------------------------------------------
  // Health & Bootstrap
  // -------------------------------------------------------------------------

  app.get("/api/health", (c) => {
    const backupStatus = readBackupStatus(core.dbPath);
    if (backupStatus?.corrupt) {
      const lastGood = getLatestValidBackup(core.dbPath);
      throw new B4WorkError("DATABASE_CORRUPT", "Your B4Work database is damaged.", {
        corrupt: true,
        lastGoodBackup: lastGood
          ? { filename: lastGood.filename, createdAt: lastGood.createdAt }
          : null,
      });
    }
    const principal = requestPrincipal.get(c.req.raw);
    if (principal === "human" && c.req.query("check") === "db") {
      core.conn.db.exec("PRAGMA shrink_memory;");
      const rows = core.conn.db.prepare("PRAGMA quick_check(1);").all() as Array<{
        quick_check: string;
      }>;
      if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
        recordBackupFailure(core.dbPath, {
          reason: "the database is damaged",
          message: "Your B4Work database is damaged.",
          corrupt: true,
          at: core.nowIso(),
        });
        const lastGood = getLatestValidBackup(core.dbPath);
        throw new B4WorkError("DATABASE_CORRUPT", "Your B4Work database is damaged.", {
          corrupt: true,
          lastGoodBackup: lastGood
            ? { filename: lastGood.filename, createdAt: lastGood.createdAt }
            : null,
        });
      }
    }
    const modules = core.listEffectiveModules();
    const agentAccess = core.getAgentAccess();
    const buildInfo = options.buildInfo !== undefined ? options.buildInfo : readBuildInfo();
    return c.json({
      ok: true,
      service: "b4work-daemon",
      version: B4WORK_VERSION,
      ...(buildInfo ? { build: buildInfo } : {}),
      enabledModules: modules.filter((m) => m.effectiveEnabled).map((m) => m.manifest.id),
      nonDisabledModules: modules
        .filter((m) => m.globalMode !== "disabled")
        .map((m) => m.manifest.id),
      agentsScope: {
        mode: agentAccess.globalMode,
        allowsGlobal: agentAccess.allowsGlobal,
        partial: !agentAccess.allowsGlobal || agentAccess.closedSpaceCount > 0,
        closedSpaceCount: agentAccess.closedSpaceCount,
        globalLevel: agentAccess.globalLevel,
      },
      activeCommands: commands.listActiveCommands().map((cmd) => cmd.id),
    });
  });

  app.get("/api/bootstrap", (c) => {
    const query = BootstrapQuerySchema.parse({
      date: c.req.query("date") || undefined,
      tz: c.req.query("tz"),
    });
    const principal = requestPrincipal.get(c.req.raw);
    if (query.tz && principal === "human" && allowAutoCookie) {
      if (timezoneSync.applyBrowserHint(query.tz)) {
        c.header("X-B4Work-Time-Zone", timezoneSync.getCurrentTimeZone());
      }
    }
    try {
      core.checkFocusSession();
    } catch {
      // Read-only or unavailable DB should still allow bootstrap error handling below
    }
    const agentAccess = principal === "agent" ? core.getAgentAccess() : null;
    const payload = core.getBootstrap({
      dateKey: query.date,
      activeCommands: commands.listActiveCommands(),
      backupHomeDir: options.backupHomeDir,
      checkOffsiteFilesystem: false,
      ...(agentAccess ? { agentSpaceScope: agentAccess.scope } : {}),
    });
    if (agentAccess) {
      return c.json(
        filterBootstrapForAgent(core, payload, agentAccess, resolveActor(c.req.raw).id, {
          preScoped: true,
        }),
      );
    }
    return c.json(payload);
  });

  // -------------------------------------------------------------------------
  // Live Event Stream (SSE with Cap, Error Eviction, Burst Coalescing & Replay)
  // -------------------------------------------------------------------------

  const MAX_CONCURRENT_SSE_STREAMS = 32;
  const SSE_BURST_COALESCE_THRESHOLD = 64;
  const sseWriteTimeoutMs = options.sseWriteTimeoutMs ?? 5_000;
  const sseEncoder = new TextEncoder();
  const activeSseCleanups = new Set<() => void>();
  const activeReadNotifiers = new Set<(itemId: string) => void>();
  const activeOutOfBandNotifiers = new Set<(notification: SlimEventNotification) => void>();

  function formatSseFrame(payload: { event: string; id?: string; data: string }): Uint8Array {
    const dataLines = payload.data
      .split(/\r\n|\r|\n/)
      .map((line) => `data: ${line}`)
      .join("\n");
    const lines = [
      `event: ${payload.event}`,
      dataLines,
      payload.id !== undefined ? `id: ${payload.id}` : "",
    ].filter(Boolean);
    return sseEncoder.encode(`${lines.join("\n")}\n\n`);
  }

  function deliverRemindersIfListening(): void {
    if (!core.hasAlertListeners()) return;
    void core.deliverMorningReminder().catch((err) => {
      console.error("[b4work-daemon] morning reminder check failed:", err);
    });
    void core.deliverTimedItemReminders().catch((err) => {
      console.error("[b4work-daemon] timed reminder check failed:", err);
    });
  }

  function notifyAgentRead(itemId: string): void {
    for (const notify of activeReadNotifiers) {
      notify(itemId);
    }
  }

  function notifyOutOfBandChange(notification: SlimEventNotification): void {
    for (const notify of activeOutOfBandNotifiers) {
      notify(notification);
    }
  }

  // The CLI and direct-SQLite MCP servers write without telling this process, so check for new
  // events every second while at least one stream is open.
  const EXTERNAL_EVENT_CHECK_MS = 1_000;
  const MORNING_REMINDER_CHECK_EVERY_TICKS = 30;
  let externalEventCheck: ReturnType<typeof setInterval> | null = null;
  let externalEventTicks = 0;

  function startExternalEventCheck(): void {
    externalEventCheck ??= setInterval(() => {
      try {
        timezoneSync.syncIfDue();
        core.notifyNewEvents();
        externalEventTicks += 1;
        if (externalEventTicks % MORNING_REMINDER_CHECK_EVERY_TICKS === 0) {
          deliverRemindersIfListening();
          core.checkFocusSession();
        }
      } catch (err) {
        console.error("[b4work-daemon] could not check for outside changes:", err);
      }
    }, EXTERNAL_EVENT_CHECK_MS);
  }

  function stopExternalEventCheckWhenIdle(): void {
    if (activeSseCleanups.size > 0 || !externalEventCheck) return;
    clearInterval(externalEventCheck);
    externalEventCheck = null;
    externalEventTicks = 0;
  }

  app.get("/api/stream", (c) => {
    if (activeSseCleanups.size >= MAX_CONCURRENT_SSE_STREAMS) {
      c.header("Retry-After", "5");
      if (c.req.method === "HEAD") {
        return c.body(null, 429);
      }
      return c.json({ error: "Too many concurrent event streams", code: "TOO_MANY_STREAMS" }, 429);
    }
    if (c.req.method === "HEAD") {
      return c.body(null, 200, { "content-type": "text/event-stream" });
    }

    const rawLastId = c.req.header("last-event-id") ?? c.req.query("afterSeq");
    const lastSeq = rawLastId && /^\d+$/.test(rawLastId) ? Number(rawLastId) : null;
    const wantsAlerts = c.req.query("alerts") === "1";
    const reqSignal = c.req.raw.signal;

    let finished = false;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => void) | null = null;
    let unsubscribeTimezone: (() => void) | null = null;
    let notifyRead: ((itemId: string) => void) | null = null;
    let notifyOutOfBand: ((notification: SlimEventNotification) => void) | null = null;
    let unsubscribeAlert: (() => void) | null = null;
    let pendingWrites = 0;
    let coalescedBurst: {
      seq: number;
      id: string;
      actorType: string;
      createdAt: string;
    } | null = null;
    let writeChain: Promise<void> = Promise.resolve();
    const abortWaiters = new Set<() => void>();

    let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;

    const cleanup = (mode: "client" | "shutdown" | "error" = "error") => {
      if (finished) return;
      finished = true;
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (unsubscribeTimezone) {
        unsubscribeTimezone();
        unsubscribeTimezone = null;
      }
      if (unsubscribeAlert) {
        unsubscribeAlert();
        unsubscribeAlert = null;
      }
      activeSseCleanups.delete(endStream);
      if (notifyRead) {
        activeReadNotifiers.delete(notifyRead);
        notifyRead = null;
      }
      if (notifyOutOfBand) {
        activeOutOfBandNotifiers.delete(notifyOutOfBand);
        notifyOutOfBand = null;
      }
      stopExternalEventCheckWhenIdle();
      reqSignal.removeEventListener("abort", onRequestAbort);
      options.shutdownSignal?.removeEventListener("abort", onShutdownAbort);
      for (const wake of [...abortWaiters]) {
        wake();
      }
      abortWaiters.clear();
      const activeWriter = writer;
      writer = null;
      if (activeWriter && mode !== "client") {
        if (mode === "shutdown" && pendingWrites === 0) {
          void activeWriter.close().catch(() => activeWriter.abort().catch(() => {}));
        } else {
          void activeWriter.abort().catch(() => {});
        }
      }
    };

    const endStream = () => cleanup("shutdown");
    const onRequestAbort = () => cleanup("error");
    const onShutdownAbort = () => cleanup("shutdown");

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
      cancel() {
        cleanup("client");
      },
    });
    writer = writable.getWriter();
    void writer.closed.catch(() => {
      cleanup("client");
    });

    activeSseCleanups.add(endStream);
    startExternalEventCheck();
    options.t3Work?.wake();
    reqSignal.addEventListener("abort", onRequestAbort, { once: true });
    options.shutdownSignal?.addEventListener("abort", onShutdownAbort, { once: true });

    const writeFrame = (payload: {
      event: string;
      id?: string;
      data: string;
    }): Promise<boolean> => {
      const activeWriter = writer;
      if (finished || reqSignal.aborted || !activeWriter) {
        cleanup("error");
        return Promise.resolve(false);
      }
      const chunk = formatSseFrame(payload);
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const onAbort = () => settle(false, "client");
        const settle = (ok: boolean, mode: "client" | "error" = "error") => {
          if (settled) return;
          settled = true;
          abortWaiters.delete(onAbort);
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (!ok) cleanup(mode);
          resolve(ok);
        };
        abortWaiters.add(onAbort);
        timer = setTimeout(() => settle(false, "error"), sseWriteTimeoutMs);
        timer.unref?.();
        void activeWriter.write(chunk).then(
          () => settle(true),
          () => settle(false, "error"),
        );
      });
    };

    const enqueueWrite = (payload: {
      event: string;
      id?: string;
      data: string;
    }): Promise<boolean> => {
      if (finished || reqSignal.aborted) {
        cleanup("error");
        return Promise.resolve(false);
      }
      pendingWrites += 1;
      const done = writeChain
        .then(() => {
          if (finished || reqSignal.aborted) return false;
          return writeFrame(payload);
        })
        .catch(() => {
          cleanup("error");
          return false;
        })
        .finally(() => {
          pendingWrites = Math.max(0, pendingWrites - 1);
          if (!finished && coalescedBurst && pendingWrites === 0) {
            const burst = coalescedBurst;
            coalescedBurst = null;
            void enqueueWrite({
              event: "change",
              id: String(burst.seq),
              data: JSON.stringify({
                seq: burst.seq,
                id: burst.id,
                action: "workspace.burst",
                entityType: "*",
                entityId: "*",
                summary: "Bulk workspace update",
                actorType: burst.actorType,
                createdAt: burst.createdAt,
              }),
            });
          }
        });
      writeChain = done.then(() => undefined);
      return done;
    };

    // Subscribe BEFORE async replay so live mutations occurring during replay are buffered cleanly!
    let replaying = true;
    let maxReplayedSeq = lastSeq ?? -1;
    const bufferedDuringReplay: SlimEventNotification[] = [];
    const bufferedOutOfBandDuringReplay: SlimEventNotification[] = [];

    const dispatchLiveNotification = (notification: SlimEventNotification) => {
      if (finished) return;
      if (pendingWrites >= SSE_BURST_COALESCE_THRESHOLD) {
        coalescedBurst = {
          seq: notification.seq,
          id: notification.id,
          actorType: notification.actorType,
          createdAt: notification.createdAt,
        };
      } else {
        void enqueueWrite({
          event: "change",
          id: String(notification.seq),
          data: JSON.stringify(notification),
        });
      }
      if (wantsAlerts) {
        // Only right away. A page that comes back later finds what it missed in its lists
        const alert = core.describeAlert(notification);
        if (alert) void enqueueWrite({ event: "alert", data: JSON.stringify(alert) });
      }
    };

    unsubscribe = core.onEvent((notification) => {
      if (finished) return;
      if (replaying) {
        if (bufferedDuringReplay.length < 256) {
          bufferedDuringReplay.push(notification);
        }
        return;
      }
      dispatchLiveNotification(notification);
    });

    unsubscribeTimezone = timezoneSync.onChange(({ previous, current }) => {
      if (finished) return;
      void enqueueWrite({
        event: "timezone",
        data: JSON.stringify({ previous, current }),
      });
    });

    notifyRead = (itemId: string) => {
      if (finished || replaying) return;
      void enqueueWrite({
        event: "change",
        data: JSON.stringify({
          seq: 0,
          id: `agent-read:${itemId}`,
          action: "item.agent_read",
          entityType: "item",
          entityId: itemId,
          summary: "Agent read item",
          actorType: "agent",
          createdAt: core.nowIso(),
        }),
      });
    };
    activeReadNotifiers.add(notifyRead);

    notifyOutOfBand = (notification: SlimEventNotification) => {
      if (finished) return;
      if (replaying) {
        if (bufferedOutOfBandDuringReplay.length < 16) {
          bufferedOutOfBandDuringReplay.push(notification);
        }
        return;
      }
      void enqueueWrite({
        event: "change",
        data: JSON.stringify(notification),
      });
    };
    activeOutOfBandNotifiers.add(notifyOutOfBand);

    void (async () => {
      if (finished || reqSignal.aborted || options.shutdownSignal?.aborted) {
        cleanup(options.shutdownSignal?.aborted ? "shutdown" : "client");
        return;
      }

      try {
        const latest = core.listEvents({ limit: 1 })[0]?.seq ?? 0;

        const connectedOk = await writeFrame({
          event: "connected",
          data: JSON.stringify({
            latestSeq: latest,
            ts: core.nowIso(),
            version: B4WORK_VERSION,
            restoredAt: core.getLastRestore()?.at ?? null,
            timeZone: timezoneSync.getCurrentTimeZone(),
          }),
        });
        if (!connectedOk || finished) return;

        if (lastSeq !== null && lastSeq >= 0) {
          const missed = core.listSlimEventsAfter(lastSeq, 200);
          for (const ev of missed) {
            if (finished) return;
            maxReplayedSeq = Math.max(maxReplayedSeq, ev.seq);
            const replayedOk = await writeFrame({
              event: "change",
              id: String(ev.seq),
              data: JSON.stringify(ev),
            });
            if (!replayedOk || finished) return;
          }
        }
      } catch {
        cleanup("error");
        return;
      }

      if (finished) return;
      replaying = false;
      for (const queued of bufferedDuringReplay) {
        if (queued.seq > maxReplayedSeq) {
          dispatchLiveNotification(queued);
        }
      }
      bufferedDuringReplay.length = 0;
      for (const queued of bufferedOutOfBandDuringReplay) {
        void enqueueWrite({
          event: "change",
          data: JSON.stringify(queued),
        });
      }
      bufferedOutOfBandDuringReplay.length = 0;

      if (wantsAlerts && !finished) {
        unsubscribeAlert = core.onAlert((alert) => {
          if (finished || reqSignal.aborted) {
            cleanup("error");
            return false;
          }
          return enqueueWrite({
            event: "alert",
            data: JSON.stringify(alert),
          });
        });
        deliverRemindersIfListening();
      }

      keepalive = setInterval(() => {
        if (finished || pendingWrites > 0) return;
        void enqueueWrite({ event: "ping", data: "" });
      }, 25_000);
    })();

    c.header("Transfer-Encoding", "chunked");
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("Connection", "keep-alive");
    return c.newResponse(readable);
  });

  // -------------------------------------------------------------------------
  // Unified Command Dispatch Endpoint (Ready for MCP / CLI / Proposals)
  // -------------------------------------------------------------------------

  app.get("/api/commands", (c) => {
    const spaceId = c.req.query("spaceId") || null;
    return c.json({ commands: commands.listActiveCommands(spaceId) });
  });

  app.post("/api/commands/:commandId", async (c) => {
    const commandId = c.req.param("commandId");
    const principal = requestPrincipal.get(c.req.raw);
    if (principal === "agent" && !AGENT_COMMAND_IDS.has(commandId)) {
      throw agentForbidden(`run "${commandId}"`);
    }
    const body = await readJsonBody(c.req.raw);
    if (
      principal === "agent" &&
      commandId === "items.bulk_update" &&
      body &&
      typeof body === "object" &&
      Array.isArray((body as { ids?: unknown }).ids)
    ) {
      enforceAgentBulkLimits("agent", (body as { ids: string[] }).ids);
    }
    if (principal === "agent" && commandId === "items.create_plan") {
      enforceAgentPlanLimits("agent", body);
    }
    if (commandId === "items.add_comment") {
      assertAgentCannotPostHumanCommentKind(principal, body);
    }
    const mutationOpts = resolveMutationOptions(c.req.raw);
    const tracksItemEffects =
      commandId === "items.update" ||
      commandId === "board.reorder_items" ||
      commandId === "items.reorder_subtasks" ||
      commandId === "today.rollover";
    const itemEffects = tracksItemEffects ? createItemUpdateEffects() : undefined;
    const tracksPageEffects =
      commandId === "pages.update" || commandId === "pages.upsert_daily_log";
    const pageEffects: PageUpdateEffects | undefined = tracksPageEffects ? {} : undefined;

    const buildCommandEffects = () => {
      const rawEffects = {
        ...(itemEffects?.endedRepeat ? { endedRepeat: true } : {}),
        ...((itemEffects?.endedRepeatCount ?? 0) > 0
          ? { endedRepeatCount: itemEffects?.endedRepeatCount }
          : {}),
        ...(itemEffects?.archivedBecauseNoCanceledStatus
          ? { archivedBecauseNoCanceledStatus: true }
          : {}),
        ...(itemEffects?.lastOccurrence ? { lastOccurrence: true } : {}),
        ...(itemEffects?.textEdit ? { textEdit: itemEffects.textEdit } : {}),
        ...(pageEffects?.textEdit ? { textEdit: pageEffects.textEdit } : {}),
        ...((pageEffects?.refactoredPages ?? 0) > 0
          ? { refactoredPages: pageEffects?.refactoredPages }
          : {}),
        ...((pageEffects?.refactoredItems ?? 0) > 0
          ? { refactoredItems: pageEffects?.refactoredItems }
          : {}),
        ...((pageEffects?.refactoredComments ?? 0) > 0
          ? { refactoredComments: pageEffects?.refactoredComments }
          : {}),
        ...((pageEffects?.refactoredTemplates ?? 0) > 0
          ? { refactoredTemplates: pageEffects?.refactoredTemplates }
          : {}),
        ...((pageEffects?.refactoredInstructions ?? 0) > 0
          ? { refactoredInstructions: pageEffects?.refactoredInstructions }
          : {}),
        ...(principal !== "agent" &&
        mutationOpts.actor?.type !== "agent" &&
        (pageEffects?.skippedClosedSpaceLinks ?? 0) > 0
          ? { skippedClosedSpaceLinks: pageEffects?.skippedClosedSpaceLinks }
          : {}),
      };
      return Object.keys(rawEffects).length > 0 ? rawEffects : undefined;
    };

    if (principal === "agent") {
      commands.assertAgentRawCommandPayload(commandId, body, "command");
      const parsed = commands.parseCommandInput(commandId, body);
      const touched = commands.collectTouchedSpacesForCommand(commandId, parsed);
      core.assertAgentsNotDisabled();
      for (const spaceId of touched) {
        core.assertAgentsAllowedForAgent(spaceId);
      }
      const access = core.getAgentAccess();
      const needsApproval =
        (commandId === "lists.update" && parsed.archivedAt !== undefined) ||
        (!isAgentAskFreeCommand(commandId, parsed) &&
          [...touched].some((spaceId) => access.requiresApprovalFor(spaceId)));

      if (needsApproval) {
        const { parsed: validatedPayload, targetSpaceId } = commands.validateProposalCommand(
          commandId,
          body,
          undefined,
          { checkAgentAccess: true },
        );
        const requestedBy = mutationOpts.actor?.id ?? "mcp-agent";
        const title = describeAgentCommandProposalTitle(core, commandId, validatedPayload);
        const outcome = core.submitProposal(
          {
            commandId,
            payload: validatedPayload,
            spaceId: targetSpaceId,
            title,
            requestedBy,
            kind: "command",
          },
          (proposal, execOpts) =>
            commands.execute(proposal.commandId, proposal.payload, {
              ...execOpts,
              ...(itemEffects ? { itemEffects } : {}),
              ...(pageEffects ? { pageEffects } : {}),
            }),
          mutationOpts,
        );
        if (outcome.autoApproved) {
          const effects = buildCommandEffects();
          return c.json({
            commandId,
            result: sanitizeAgentCommandResult(core, commandId, outcome.executionResult, access),
            autoApproved: true,
            batchId: outcome.batchId,
            ...(effects ? { effects } : {}),
          });
        }
        if (outcome.proposal.status === "failed") {
          throw new B4WorkError("CONFLICT", outcome.proposal.error ?? "The change failed.");
        }
        return c.json(
          {
            commandId,
            queued: true,
            autoApproved: false,
            batchId: null,
            proposal: redactProposalForAgent(core, outcome.proposal, access),
          },
          202,
        );
      }

      if (commandId === "items.bulk_update" && Array.isArray(parsed.ids)) {
        enforceAgentBulkLimits("agent", parsed.ids as string[], core, mutationOpts.batchId);
      } else if (commandId === "items.update" && typeof parsed.id === "string") {
        enforceAgentBulkLimits("agent", [parsed.id], core, mutationOpts.batchId);
      }
    }

    const result = commands.execute(commandId, body, {
      ...mutationOpts,
      ...(itemEffects ? { itemEffects } : {}),
      ...(pageEffects ? { pageEffects } : {}),
    });
    if (
      principal === "agent" &&
      commandId === "events.undo_batch" &&
      result &&
      typeof result === "object"
    ) {
      if (Array.isArray(result)) {
        return c.json({ commandId, result: redactEventsForAgent(result) });
      }
      if ("events" in result && Array.isArray((result as UndoBatchResult).events)) {
        const undoRes = result as UndoBatchResult;
        return c.json({
          commandId,
          result: { ...undoRes, events: redactEventsForAgent(undoRes.events) },
        });
      }
    }
    const effects = buildCommandEffects();
    const responseResult =
      principal === "agent"
        ? sanitizeAgentCommandResult(core, commandId, result, core.getAgentAccess())
        : result;
    return c.json({ commandId, result: responseResult, ...(effects ? { effects } : {}) });
  });

  // -------------------------------------------------------------------------
  // Modules & Onboarding Presets
  // -------------------------------------------------------------------------

  app.get("/api/modules", (c) => {
    const spaceId = c.req.query("spaceId") || null;
    return c.json({
      modules: core.listEffectiveModules(spaceId),
      activeCommands: commands.listActiveCommands(spaceId),
    });
  });

  app.patch("/api/modules/:moduleId", async (c) => {
    const moduleId = ModuleIdSchema.parse(c.req.param("moduleId"));
    const body = await readJsonObjectBody(c.req.raw);
    const updated = commands.execute(
      "modules.set",
      { ...body, moduleId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ module: updated });
  });

  app.post("/api/presets/:presetId", (c) => {
    const presetId = PresetIdSchema.parse(c.req.param("presetId"));
    const modules = commands.execute(
      "presets.apply",
      { presetId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ presetId, modules });
  });

  app.post("/api/onboarding/complete", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const bootstrap = commands.execute(
      "onboarding.complete",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ bootstrap });
  });

  app.patch("/api/onboarding/first-steps", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const firstSteps = commands.execute(
      "onboarding.update_first_steps",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ firstSteps });
  });

  app.post("/api/sample", (c) => {
    const added = commands.execute("sample.add", {}, resolveMutationOptions(c.req.raw));
    return c.json(added as Record<string, unknown>, 201);
  });

  app.delete("/api/sample", (c) => {
    const removed = commands.execute("sample.remove", {}, resolveMutationOptions(c.req.raw));
    return c.json(removed as Record<string, unknown>);
  });

  // -------------------------------------------------------------------------
  // Spaces
  // -------------------------------------------------------------------------

  app.get("/api/spaces", (c) => {
    const rawArchived = c.req.query("archived");
    const listOpts =
      rawArchived === "true"
        ? { archivedOnly: true }
        : rawArchived === "false"
          ? { includeArchived: false }
          : {};
    const spaces = core.listSpacesWithMeta(listOpts);
    const inboxList = core.getInboxList();
    const defaultSpaceId = core.peekDefaultSpaceId();
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const access = core.getAgentAccess();
      const allowed = spaces
        .filter((entry) => access.canAccessSpace(entry.space.id))
        .map((entry) => ({
          ...entry,
          hasRepo: Boolean(entry.space.repoPath),
          space: { ...entry.space, repoPath: null },
        }));
      const lookup = c.req.query("name")?.trim();
      const visible = lookup
        ? allowed.filter(
            ({ space }) =>
              isNamed(space.name, lookup) || space.slug === lookup || isId(space.id, lookup),
          )
        : allowed;
      return c.json({
        spaces: visible,
        partial: !access.allowsGlobal || access.closedSpaceCount > 0,
        ...(lookup
          ? {}
          : {
              inboxListId:
                inboxList && access.canAccessSpace(inboxList.space.id) ? inboxList.list.id : null,
              defaultSpaceId:
                defaultSpaceId && access.canAccessSpace(defaultSpaceId) ? defaultSpaceId : null,
            }),
      });
    }
    return c.json({
      spaces,
      inboxListId: inboxList?.list.id ?? null,
      defaultSpaceId,
    });
  });

  app.post("/api/spaces/reorder", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const result = commands.execute("spaces.reorder", body, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.get("/api/spaces/:id/repo", async (c) => {
    const space = core.getSpace(c.req.param("id"));
    if (!space) {
      return c.json({ error: `Space not found: ${c.req.param("id")}`, code: "NOT_FOUND" }, 404);
    }
    if (requestPrincipal.get(c.req.raw) === "agent") {
      core.assertAgentsAllowedForAgent(space.id);
    }
    const repo = await inspectSpaceGitRepo(space.repoPath, {
      runner: options.gitRunner,
    });
    return c.json({ repo });
  });

  app.get("/api/spaces/:id/overview", (c) => {
    const id = c.req.param("id");
    const rawDate = c.req.query("date");
    const dateKey = rawDate ? DateKeySchema.parse(rawDate) : undefined;
    const overview = core.getSpaceOverview(id, { dateKey });
    if (!overview) {
      return c.json({ error: `Space not found: ${id}`, code: "NOT_FOUND" }, 404);
    }
    if (requestPrincipal.get(c.req.raw) === "agent") {
      core.assertAgentsAllowedForAgent(overview.space.id);
      return c.json({
        overview: sanitizeSpaceOverviewForAgent(core, overview, core.getAgentAccess()),
      });
    }
    return c.json({ overview });
  });

  // -------------------------------------------------------------------------
  // Space Lists
  // -------------------------------------------------------------------------

  app.get("/api/spaces/:spaceId/lists", (c) => {
    const spaceId = c.req.param("spaceId");
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    if (isAgent) {
      core.assertAgentsAllowedForAgent(spaceId);
    }
    if (!core.getSpace(spaceId)) {
      return c.json({ error: `Space not found: ${spaceId}`, code: "NOT_FOUND" }, 404);
    }
    const includeArchived = c.req.query("includeArchived") === "true";
    const lists = core.listListsWithCounts(spaceId, { includeArchived });
    return c.json({ lists });
  });

  app.post("/api/spaces/:spaceId/lists", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const list = commands.execute(
      "lists.create",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ list }, 201);
  });

  app.post("/api/spaces/:spaceId/lists/reorder", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "lists.reorder",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.patch("/api/lists/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const list = commands.execute(
      "lists.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ list });
  });

  app.delete("/api/lists/:id", (c) => {
    const result = commands.execute(
      "lists.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.post("/api/spaces", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const created = commands.execute("spaces.create", body, resolveMutationOptions(c.req.raw));
    return c.json(created, 201);
  });

  app.patch("/api/spaces/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const space = commands.execute(
      "spaces.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ space });
  });

  app.get("/api/spaces/:id/delete-info", (c) => {
    return c.json(core.getSpaceDeleteInfo(c.req.param("id")));
  });

  app.delete("/api/spaces/:id", (c) => {
    const result = commands.execute(
      "spaces.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Reusable Space Item Templates (Human-Only REST; Agents instantiate via commands)
  // -------------------------------------------------------------------------

  app.get("/api/spaces/:spaceId/item-templates", (c) => {
    const spaceId = c.req.param("spaceId");
    return c.json({ templates: core.listSpaceItemTemplates(spaceId) });
  });

  app.post("/api/spaces/:spaceId/item-templates", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const res = commands.execute(
      "spaces.create_item_template",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(res, 201);
  });

  app.patch("/api/spaces/:spaceId/item-templates/:templateId", async (c) => {
    const spaceId = c.req.param("spaceId");
    const templateId = c.req.param("templateId");
    const body = await readJsonObjectBody(c.req.raw);
    const res = commands.execute(
      "spaces.update_item_template",
      { ...body, spaceId, templateId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(res);
  });

  app.delete("/api/spaces/:spaceId/item-templates/:templateId", (c) => {
    const spaceId = c.req.param("spaceId");
    const templateId = c.req.param("templateId");
    const res = commands.execute(
      "spaces.delete_item_template",
      { spaceId, templateId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(res);
  });

  app.post("/api/spaces/:spaceId/item-templates/:templateId/run", async (c) => {
    const spaceId = c.req.param("spaceId");
    const templateId = c.req.param("templateId");
    const body = await readJsonObjectBody(c.req.raw);
    const res = commands.execute(
      "items.instantiate_template",
      { ...body, spaceId, templateId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(res, 201);
  });

  // -------------------------------------------------------------------------
  // Space Statuses (Board Module) & Custom Field Definitions
  // -------------------------------------------------------------------------

  app.post("/api/spaces/:spaceId/statuses", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const status = commands.execute(
      "statuses.create",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ status }, 201);
  });

  app.patch("/api/spaces/:spaceId/statuses/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const status = commands.execute(
      "statuses.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ status });
  });

  app.delete("/api/spaces/:spaceId/statuses/:id", (c) => {
    const id = c.req.param("id");
    const fallbackStatusId = c.req.query("fallbackStatusId") || undefined;
    const result = commands.execute(
      "statuses.delete",
      { id, fallbackStatusId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.get("/api/spaces/:spaceId/archive-done/preview", (c) => {
    const spaceId = c.req.param("spaceId");
    const statusId = z
      .string()
      .min(1)
      .parse(c.req.query("statusId") ?? "");
    const listId = c.req.query("listId") || undefined;
    const rawDate = c.req.query("date");
    const dateKey = rawDate ? DateKeySchema.parse(rawDate) : undefined;
    return c.json(core.previewArchiveDoneItems({ spaceId, statusId, listId, dateKey }));
  });

  app.post("/api/spaces/:spaceId/archive-done", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "items.archive_done",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.get("/api/spaces/:spaceId/fields/deleted", (c) => {
    const spaceId = c.req.param("spaceId");
    core.assertModuleEnabled("custom_fields", spaceId);
    const deletedFields = core.listDeletedFieldDefinitionsWithCounts(spaceId);
    return c.json({ deletedFields });
  });

  app.post("/api/spaces/:spaceId/fields", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const field = commands.execute(
      "fields.create_definition",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ field }, 201);
  });

  app.patch("/api/spaces/:spaceId/fields/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const field = commands.execute(
      "fields.update_definition",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ field });
  });

  app.delete("/api/spaces/:spaceId/fields/:id", (c) => {
    const id = c.req.param("id");
    const result = commands.execute(
      "fields.delete_definition",
      { id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Cycles
  // -------------------------------------------------------------------------

  app.get("/api/cycles", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    if (rawSpaceId === "") {
      throw new B4WorkError("VALIDATION", "spaceId query parameter must be non-empty");
    }
    const spaceId = rawSpaceId || undefined;
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    if (isAgent && spaceId !== undefined) {
      core.assertAgentsAllowedForAgent(spaceId);
    }
    core.assertModuleEnabled("cycles", spaceId ?? null);
    if (spaceId && !core.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }
    const includeCompleted = c.req.query("includeCompleted") === "true";
    const includeArchivedSpaces = c.req.query("includeArchivedSpaces") === "true";
    const cycles = core.listCycles({ spaceId, includeCompleted, includeArchivedSpaces });
    if (isAgent) {
      const access = core.getAgentAccess();
      return c.json({ cycles: cycles.filter((cycle) => access.canAccessSpace(cycle.spaceId)) });
    }
    return c.json({ cycles });
  });

  app.get("/api/spaces/:spaceId/cycles", (c) => {
    const spaceId = c.req.param("spaceId");
    return c.json({ cycles: core.listCyclesWithProgress(spaceId) });
  });

  app.post("/api/spaces/:spaceId/cycles", async (c) => {
    const spaceId = c.req.param("spaceId");
    const body = await readJsonObjectBody(c.req.raw);
    const cycle = commands.execute(
      "cycles.create",
      { ...body, spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ cycle }, 201);
  });

  app.patch("/api/spaces/:spaceId/cycles/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const cycle = commands.execute(
      "cycles.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ cycle });
  });

  app.post("/api/spaces/:spaceId/cycles/:id/finish", async (c) => {
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "cycles.finish",
      { ...body, id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.delete("/api/spaces/:spaceId/cycles/:id", (c) => {
    const id = c.req.param("id");
    const result = commands.execute("cycles.delete", { id }, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Colored Labels (Global & Space-Scoped)
  // -------------------------------------------------------------------------

  app.get("/api/labels", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    if (isAgent && typeof spaceId === "string") {
      core.assertAgentsAllowedForAgent(spaceId);
    }
    const includeGlobal = c.req.query("includeGlobal") === "true";
    const includeCounts = !isAgent && c.req.query("includeCounts") === "true";
    const labels = core.listLabels({ spaceId, includeGlobal, includeCounts });
    if (isAgent) {
      const access = core.getAgentAccess();
      return c.json({
        labels: labels.filter(
          (label) => label.spaceId === null || access.canAccessSpace(label.spaceId),
        ),
      });
    }
    return c.json({ labels });
  });

  app.post("/api/labels", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const label = commands.execute("labels.create", body, resolveMutationOptions(c.req.raw));
    return c.json({ label }, 201);
  });

  app.post("/api/labels/merge", async (c) => {
    const input = MergeLabelsInputSchema.parse(await readJsonBody(c.req.raw));
    const result = core.mergeLabels(input, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.post("/api/labels/:id/promote", async (c) => {
    const raw = await readJsonObjectBody(c.req.raw);
    const input = PromoteLabelInputSchema.parse(raw);
    const result = core.promoteLabel(c.req.param("id"), input, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.patch("/api/labels/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const label = commands.execute(
      "labels.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ label });
  });

  app.delete("/api/labels/:id", (c) => {
    const result = commands.execute(
      "labels.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Unified Items
  // -------------------------------------------------------------------------

  app.get("/api/items", (c) => {
    const rawIdPrefix = c.req.query("idPrefix");
    const rawSpaceId = c.req.query("spaceId");
    const rawListId = c.req.query("listId");
    const rawCycleId = c.req.query("cycleId");
    const rawLabelId = c.req.query("labelId");
    const rawStatusId = c.req.query("statusId");
    const rawParentId = c.req.query("parentId");
    if ([rawSpaceId, rawListId, rawCycleId, rawLabelId, rawStatusId, rawParentId].includes("")) {
      throw new B4WorkError("VALIDATION", "Filter ID query parameters must be non-empty or 'null'");
    }
    const parsed = ListItemsQuerySchema.parse({
      idPrefix: rawIdPrefix !== undefined ? rawIdPrefix : undefined,
      spaceId: rawSpaceId,
      listId: rawListId,
      cycleId: rawCycleId,
      labelId: rawLabelId,
      noLabel: c.req.query("noLabel") || undefined,
      statusId: rawStatusId,
      statusGroup: c.req.query("statusGroup") || undefined,
      titleContains: c.req.query("titleContains") || undefined,
      parentId: rawParentId,
      topLevelOnly: c.req.query("topLevelOnly") || undefined,
      type: c.req.query("type") || undefined,
      excludeType: c.req.query("excludeType") || undefined,
      intake: c.req.query("intake") || undefined,
      excludeIntake: c.req.query("excludeIntake") || undefined,
      priority: c.req.query("priority"),
      scheduledFor: c.req.query("scheduledFor") || undefined,
      scheduledFrom: c.req.query("scheduledFrom") || undefined,
      scheduledTo: c.req.query("scheduledTo") || undefined,
      planned: c.req.query("planned") || undefined,
      dueWindow: c.req.query("dueWindow") || undefined,
      dueBefore: c.req.query("dueBefore") || undefined,
      dueAfter: c.req.query("dueAfter") || undefined,
      estimate: c.req.query("estimate") || undefined,
      createdFrom: c.req.query("createdFrom") || undefined,
      createdTo: c.req.query("createdTo") || undefined,
      updatedFrom: c.req.query("updatedFrom") || undefined,
      updatedTo: c.req.query("updatedTo") || undefined,
      updatedBefore: c.req.query("updatedBefore") || undefined,
      completedFrom: c.req.query("completedFrom") || undefined,
      completedTo: c.req.query("completedTo") || undefined,
      recentCompletedFrom: c.req.query("recentCompletedFrom") || undefined,
      waitingOn: c.req.query("waitingOn"),
      unscheduled: c.req.query("unscheduled") || undefined,
      repeating: c.req.query("repeating") || undefined,
      includeArchived: c.req.query("includeArchived") || undefined,
      archivedOnly: c.req.query("archivedOnly") || undefined,
      includeCompleted: c.req.query("includeCompleted") || undefined,
      unblockedOnly: c.req.query("unblockedOnly") || undefined,
      blockedOnly: c.req.query("blockedOnly") || undefined,
      hasAgentRef: c.req.query("hasAgentRef") || undefined,
      openFirst: c.req.query("openFirst") || undefined,
      urgentFirst: c.req.query("urgentFirst") || undefined,
      sortBy: c.req.query("sortBy") || undefined,
      sortDir: c.req.query("sortDir") || undefined,
      includeCounts: c.req.query("includeCounts") || undefined,
      date: c.req.query("date") || undefined,
      limit: c.req.query("limit") || undefined,
      offset: c.req.query("offset") || undefined,
    });

    const parsedSpaceIds = parsed.spaceId?.map((s) => (s === "null" ? null : s));
    const spaceId =
      parsedSpaceIds === undefined
        ? undefined
        : parsedSpaceIds.length === 1
          ? parsedSpaceIds[0]
          : parsedSpaceIds;
    const cycleId: string | null | string[] | undefined =
      parsed.cycleId === undefined
        ? undefined
        : parsed.cycleId.length === 1 && parsed.cycleId[0] === "null"
          ? null
          : parsed.cycleId.length === 1
            ? parsed.cycleId[0]
            : parsed.cycleId;
    const listId: string | null | string[] | undefined =
      parsed.listId === undefined
        ? undefined
        : parsed.listId.length === 1 && (parsed.listId[0] === "null" || parsed.listId[0] === "none")
          ? null
          : parsed.listId.length === 1
            ? parsed.listId[0]
            : parsed.listId;
    const parentId =
      parsed.parentId === undefined
        ? undefined
        : parsed.parentId === "null"
          ? null
          : parsed.parentId;

    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    let agentSpaceScope: import("@b4work/core").AgentSpaceScope | undefined;
    if (isAgent) {
      if (parsedSpaceIds !== undefined) {
        for (const sid of parsedSpaceIds) {
          core.assertAgentsAllowedForAgent(sid);
        }
      }
      if (parsed.intake === "true" || parsed.type === "intake") {
        const access = core.getAgentAccess();
        const inboxList = core.getInboxList();
        const intakeSpaceId = inboxList ? inboxList.space.id : null;
        if (!access.canAccessSpace(intakeSpaceId)) {
          if (access.globalMode === "disabled") {
            core.assertAgentsAllowedForAgent(null);
          }
          throw new B4WorkError(
            "MODULE_DISABLED",
            !access.allowsGlobal
              ? "Agents are only turned on in chosen Spaces, not outside of Spaces."
              : "Agents can't access Intake.",
            { moduleId: "agents", spaceId: null },
          );
        }
      }
      if (typeof parentId === "string") {
        const parent = core.getItem(parentId);
        if (parent) core.assertAgentsAllowedForAgent(parent.spaceId);
      }
      if (parsed.listId) {
        for (const lid of parsed.listId) {
          if (lid === "null" || lid === "none") continue;
          const list = core.getList(lid);
          if (list) core.assertAgentsAllowedForAgent(list.spaceId);
        }
      }
      if (parsed.cycleId) {
        for (const cid of parsed.cycleId) {
          if (cid === "null" || cid === "none" || cid === "active") continue;
          const cycle = core.getCycle(cid);
          if (cycle) core.assertAgentsAllowedForAgent(cycle.spaceId);
        }
      }
      agentSpaceScope = core.getAgentAccess().scope;
    }

    const filter = {
      idPrefix: parsed.idPrefix,
      spaceId,
      ...(agentSpaceScope ? { agentSpaceScope } : {}),
      listId,
      cycleId,
      labelId: parsed.labelId,
      noLabel: parsed.noLabel === "true",
      statusId: parsed.statusId,
      statusGroup: parsed.statusGroup,
      titleContains: parsed.titleContains,
      parentId,
      topLevelOnly: parsed.topLevelOnly === "true",
      type: parsed.type,
      excludeType: parsed.excludeType,
      intakeOnly: parsed.intake === "true" || undefined,
      excludeIntake: parsed.excludeIntake === "true" || undefined,
      priority: parsed.priority,
      scheduledFor: parsed.scheduledFor,
      scheduledFrom: parsed.scheduledFrom,
      scheduledTo: parsed.scheduledTo,
      planned: parsed.planned,
      dueWindow: parsed.dueWindow,
      dueBefore: parsed.dueBefore,
      dueAfter: parsed.dueAfter,
      estimate: parsed.estimate,
      createdFrom: parsed.createdFrom,
      createdTo: parsed.createdTo,
      updatedFrom: parsed.updatedFrom,
      updatedTo: parsed.updatedTo,
      updatedBefore: parsed.updatedBefore,
      completedFrom: parsed.completedFrom,
      completedTo: parsed.completedTo,
      recentCompletedFrom: parsed.recentCompletedFrom,
      waitingOn: parsed.waitingOn,
      unscheduled: parsed.unscheduled === undefined ? undefined : parsed.unscheduled === "true",
      repeating: parsed.repeating === "true",
      includeArchived: parsed.includeArchived === "true",
      archivedOnly: parsed.archivedOnly === "true",
      includeCompleted:
        parsed.includeCompleted === undefined ? undefined : parsed.includeCompleted === "true",
      unblockedOnly: parsed.unblockedOnly === "true",
      blockedOnly: parsed.blockedOnly === "true",
      hasAgentRef: parsed.hasAgentRef === undefined ? undefined : parsed.hasAgentRef === "true",
      dateKey: parsed.date,
      openFirst: parsed.openFirst === "true",
      urgentFirst: parsed.urgentFirst === "true",
      sortBy: parsed.sortBy,
      sortDir: parsed.sortDir,
      limit: parsed.limit ?? 200,
      offset: parsed.offset ?? 0,
    };

    const items = core.listItems(filter);
    const counted =
      parsed.includeCounts === "true"
        ? core.countItemGroups(filter, { dateKey: parsed.date })
        : { ...core.countItemTotals(filter, { dateKey: parsed.date }), groupCounts: undefined };
    const total = counted.total;
    const hasMore = filter.offset + items.length < total;
    const hiddenCompleted =
      filter.recentCompletedFrom && filter.offset === 0
        ? core.countHiddenCompleted(filter, { dateKey: parsed.date })
        : undefined;
    const subtaskTotal =
      filter.offset === 0 && !hasMore
        ? items.filter((i) => i.parentId !== null).length
        : filter.topLevelOnly || filter.parentId === null
          ? 0
          : typeof filter.parentId === "string"
            ? total
            : Math.max(0, total - core.countItems({ ...filter, topLevelOnly: true }));
    const itemIds = items.map((i) => i.id);
    const subtaskCounts = core.getSubtaskCounts(itemIds);
    const activeBlockerCounts = core.getActiveBlockerCounts(itemIds);
    const activeBlockingCounts = core.getActiveBlockingCounts(itemIds);
    const unreadAnswerItemIds = core.getUnreadAnswerItemIds(
      itemIds,
      isAgent ? { agentKey: resolveActor(c.req.raw).id, includeT3Delivered: true } : undefined,
    );
    const agentAccess = isAgent ? core.getAgentAccess() : null;
    const responseItems = agentAccess ? sanitizeItemsForAgent(core, items, agentAccess) : items;
    return c.json({
      items: responseItems,
      total,
      openCount: counted.openCount,
      doneCount: counted.doneCount,
      canceledCount: counted.canceledCount,
      ...(hiddenCompleted !== undefined
        ? {
            hiddenCompletedCount: hiddenCompleted.count,
            hiddenCompletedByStatus: hiddenCompleted.byStatus,
          }
        : {}),
      subtaskTotal,
      hasMore,
      ...(counted.groupCounts ? { groupCounts: counted.groupCounts } : {}),
      subtaskCounts,
      activeBlockerCounts,
      activeBlockingCounts,
      ...(unreadAnswerItemIds.length > 0 ? { unreadAnswerItemIds } : {}),
    });
  });

  app.get("/api/items/:id", (c) => {
    const item = core.getItem(c.req.param("id"));
    if (!item) {
      return c.json({ error: `Item not found: ${c.req.param("id")}`, code: "NOT_FOUND" }, 404);
    }
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    if (isAgent) {
      core.assertAgentsAllowedForAgent(item.spaceId);
    }
    const filterItems = <T extends { spaceId: string | null }>(list: T[]) =>
      access ? list.filter((entry) => access.canAccessSpace(entry.spaceId)) : list;
    const subtasks = filterItems(core.listSubtasks(item.id));
    const subtaskCounts = core.getSubtaskCounts(subtasks.map((s) => s.id));
    const rawParent = item.parentId ? core.getItem(item.parentId) : null;
    const parent =
      rawParent && (!access || access.canAccessSpace(rawParent.spaceId)) ? rawParent : null;
    const rawAncestors = core.listItemAncestors(item.id);
    const ancestors = access
      ? rawAncestors.filter((anc) => {
          const found = core.getItem(anc.id);
          return found !== null && access.canAccessSpace(found.spaceId);
        })
      : rawAncestors;
    const allBlockedBy = core.listBlockedByItems(item);
    const blockedBy = filterItems(allBlockedBy);
    const hiddenOpenBlockers = access
      ? allBlockedBy.filter(
          (blocker) =>
            !access.canAccessSpace(blocker.spaceId) &&
            blocker.deletedAt === null &&
            blocker.completedAt === null &&
            blocker.archivedAt === null &&
            (!blocker.statusId ||
              !["done", "canceled"].includes(core.getStatus(blocker.statusId)?.group ?? "")),
        ).length
      : 0;
    const blocking = filterItems(core.listBlockingItems(item.id));
    const rawCommentsBefore = c.req.query("commentsBefore")?.trim();
    const commentsBefore = rawCommentsBefore || undefined;
    const newest = core.listItemComments(item.id, {
      limit: MAX_COMMENTS + 1,
      beforeId: commentsBefore,
    });
    const comments = newest.slice(-MAX_COMMENTS);
    const hasMoreComments = newest.length > comments.length;
    const linkedPages = filterItems(core.listLinkedPagesForItem(item.id));
    if (isAgent && !commentsBefore) {
      if (core.recordAgentItemRead(item.id, resolveActor(c.req.raw).id)) {
        notifyAgentRead(item.id);
      }
    }
    const latestUserAnswer = core.getLatestUserAnswerForItem(item.id);
    const responseItem = access ? sanitizeItemForAgent(core, item, access) : item;
    return c.json({
      item: responseItem,
      subtasks: access ? sanitizeItemsForAgent(core, subtasks, access) : subtasks,
      subtaskCounts,
      parent: parent && access ? sanitizeItemForAgent(core, parent, access) : parent,
      ancestors,
      blockedBy: access ? sanitizeItemsForAgent(core, blockedBy, access) : blockedBy,
      ...(hiddenOpenBlockers > 0 ? { hiddenOpenBlockers } : {}),
      blocking: access ? sanitizeItemsForAgent(core, blocking, access) : blocking,
      comments,
      hasMoreComments,
      linkedPages,
      hasT3Chat: getItemChats(core, [item]).has(item.id),
      ...(latestUserAnswer ? { latestUserAnswer } : {}),
    });
  });

  app.get("/api/items/:id/backlinks", (c) => {
    const itemId = c.req.param("id");
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    if (isAgent) {
      const item = core.getItem(itemId);
      if (item) core.assertAgentsAllowedForAgent(item.spaceId);
    }
    const graph = core.getItemBacklinks(
      itemId,
      access ? { agentSpaceScope: access.scope } : undefined,
    );
    return c.json(access ? filterItemBacklinksForAgent(graph, access) : graph);
  });

  app.get("/api/items/:id/timeline", (c) => {
    const itemId = c.req.param("id");
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    if (isAgent) {
      const item = core.getItem(itemId);
      if (item) core.assertAgentsAllowedForAgent(item.spaceId);
    }
    const rawEventLimit = c.req.query("eventLimit") ?? c.req.query("limit");
    const eventLimit =
      rawEventLimit !== undefined
        ? z.coerce.number().int().min(0).max(100).parse(rawEventLimit)
        : 50;
    const rawCommentLimit = c.req.query("commentLimit");
    const commentLimit =
      rawCommentLimit !== undefined
        ? z.coerce.number().int().min(0).max(200).parse(rawCommentLimit)
        : 100;
    const rawCommentsBefore = c.req.query("commentsBefore")?.trim();
    const commentsBefore = rawCommentsBefore || undefined;
    const rawEventsBefore = c.req.query("eventsBefore");
    const eventsBefore =
      rawEventsBefore !== undefined
        ? z.coerce.number().int().min(1).parse(rawEventsBefore)
        : undefined;
    const timeline = core.getItemTimeline(itemId, {
      eventLimit,
      commentLimit,
      commentsBefore,
      eventsBefore,
      ...(access ? { agentSpaceScope: access.scope } : {}),
    });
    return c.json(timeline);
  });

  app.post("/api/items/:id/comments", async (c) => {
    const itemId = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const comment = commands.execute(
      "items.add_comment",
      { ...body, itemId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ comment }, 201);
  });

  app.patch("/api/items/:id/comments/:commentId", async (c) => {
    const body = await readJsonObjectBody(c.req.raw);
    const comment = commands.execute(
      "items.update_comment",
      { ...body, id: c.req.param("commentId"), itemId: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ comment });
  });

  app.delete("/api/items/:id/comments/:commentId", (c) => {
    const result = commands.execute(
      "items.delete_comment",
      { id: c.req.param("commentId"), itemId: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.post("/api/items/:id/reply", async (c) => {
    const itemId = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "items.reply_and_handback",
      { ...body, itemId },
      resolveMutationOptions(c.req.raw),
    ) as ReplyToItemResult;
    const letsUndo = body.letsUndo === true;
    const delivery = await options.t3Work?.deliver(result.comment.id, { letsUndo });
    return c.json({ ...result, ...(delivery && { delivery }) });
  });

  // Human-only: an agent starts on the item in T3 Code, or the user has to choose a project first
  app.post("/api/items/:id/work", async (c) => {
    const input = WorkOnItemInputSchema.parse(await readJsonBody(c.req.raw));
    const mutationOptions = resolveMutationOptions(c.req.raw);
    return c.json(await getT3Work().workOn(c.req.param("id"), input, mutationOptions));
  });

  app.get("/api/items/:id/work", async (c) => {
    return c.json(await getT3Work().getProjectChoice(c.req.param("id")));
  });

  app.post("/api/items/:id/open-chat", async (c) => {
    await getT3Work().open(c.req.param("id"));
    return c.json({ ok: true });
  });

  // Human-only: hand an item to an agent with instructions (1 atomic, undoable batch)
  app.post("/api/items/:id/handoff", async (c) => {
    const itemId = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "items.handoff_to_agent",
      { ...body, itemId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // Agents claim work here; `409 CONFLICT` on open blockers or an existing claim
  app.post("/api/items/:id/start-work", async (c) => {
    const itemId = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "agents.start_work",
      { ...body, itemId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.post("/api/items/:id/duplicate", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const result = commands.execute(
      "items.duplicate",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result, 201);
  });

  app.post("/api/items/:id/skip", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const item = commands.execute(
      "items.skip_occurrence",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ item });
  });

  app.post("/api/items", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const item = commands.execute("items.create", body, resolveMutationOptions(c.req.raw));
    return c.json({ item }, 201);
  });

  app.post("/api/items/reorder", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const itemEffects = createItemUpdateEffects();
    const rawMoves =
      body && typeof body === "object" && Array.isArray((body as { moves?: unknown }).moves)
        ? ((body as { moves: unknown[] }).moves as Array<Record<string, unknown>>)
        : [];
    const isSubtaskReorder =
      rawMoves.length > 0 &&
      rawMoves.every(
        (move) =>
          move &&
          typeof move === "object" &&
          (move.siblingPosition !== undefined || move.parentId !== undefined) &&
          move.position === undefined &&
          move.statusId === undefined,
      );
    const items = commands.execute(
      isSubtaskReorder ? "items.reorder_subtasks" : "board.reorder_items",
      body,
      {
        ...resolveMutationOptions(c.req.raw),
        itemEffects,
      },
    );
    return c.json({
      items,
      ...(itemEffects.affectedSubtasks > 0
        ? { affectedSubtasks: itemEffects.affectedSubtasks }
        : {}),
      ...(itemEffects.endedRepeat ? { endedRepeat: true } : {}),
      ...((itemEffects.endedRepeatCount ?? 0) > 0
        ? { endedRepeatCount: itemEffects.endedRepeatCount }
        : {}),
      ...(itemEffects.openSubtaskIds.length > 0
        ? { openSubtaskIds: itemEffects.openSubtaskIds }
        : {}),
      ...(itemEffects.nextOccurrence ? { nextOccurrence: itemEffects.nextOccurrence } : {}),
      ...(itemEffects.lastOccurrence ? { lastOccurrence: true } : {}),
    });
  });

  app.post("/api/items/bulk", async (c) => {
    const parsed = BulkItemsRequestSchema.parse(await readJsonBody(c.req.raw));
    if (parsed.action === "update") {
      const result = commands.execute(
        "items.bulk_update",
        { ids: parsed.ids, patch: parsed.patch, spaceId: parsed.spaceId },
        resolveMutationOptions(c.req.raw),
      );
      return c.json(result);
    }
    const result = commands.execute(
      "items.bulk_delete",
      { ids: parsed.ids, spaceId: parsed.spaceId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.patch("/api/items/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const itemEffects = createItemUpdateEffects();
    const item = commands.execute(
      "items.update",
      { ...body, id },
      { ...resolveMutationOptions(c.req.raw), itemEffects },
    );
    return c.json({
      item,
      ...(itemEffects.affectedSubtasks > 0
        ? { affectedSubtasks: itemEffects.affectedSubtasks }
        : {}),
      ...((itemEffects.movedPagesCount ?? 0) > 0
        ? { movedPagesCount: itemEffects.movedPagesCount }
        : {}),
      ...((itemEffects.droppedLabels?.length ?? 0) > 0
        ? { droppedLabels: itemEffects.droppedLabels }
        : {}),
      ...(itemEffects.droppedCycleName ? { droppedCycleName: itemEffects.droppedCycleName } : {}),
      ...((itemEffects.droppedCycles?.length ?? 0) > 1
        ? { droppedCycles: itemEffects.droppedCycles }
        : {}),
      ...(itemEffects.detachedFromParentTitle
        ? { detachedFromParentTitle: itemEffects.detachedFromParentTitle }
        : {}),
      ...(itemEffects.archivedBecauseNoCanceledStatus
        ? { archivedBecauseNoCanceledStatus: true }
        : {}),
      ...(itemEffects.endedRepeat ? { endedRepeat: true } : {}),
      ...((itemEffects.endedRepeatCount ?? 0) > 0
        ? { endedRepeatCount: itemEffects.endedRepeatCount }
        : {}),
      ...(itemEffects.openSubtaskIds.length > 0
        ? { openSubtaskIds: itemEffects.openSubtaskIds }
        : {}),
      ...(itemEffects.nextOccurrence ? { nextOccurrence: itemEffects.nextOccurrence } : {}),
      ...(itemEffects.lastOccurrence ? { lastOccurrence: true } : {}),
    });
  });

  app.delete("/api/items/:id", (c) => {
    const result = commands.execute(
      "items.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Calm Today Rollover & Habits (Phase 2 Daily Life Loop)
  // -------------------------------------------------------------------------

  app.get("/api/today", (c) => {
    const query = BootstrapQuerySchema.parse({ date: c.req.query("date") || undefined });
    const agentAccess = requestPrincipal.get(c.req.raw) === "agent" ? core.getAgentAccess() : null;
    const summary = core.getTodaySummary(
      query.date,
      agentAccess ? { agentSpaceScope: agentAccess.scope } : undefined,
    );
    if (agentAccess) {
      return c.json({
        summary: filterTodaySummaryForAgent(
          core,
          summary,
          agentAccess,
          resolveActor(c.req.raw).id,
          { preScoped: true },
        ),
      });
    }
    return c.json({ summary });
  });

  app.get("/api/today/evening-draft", (c) => {
    const query = BootstrapQuerySchema.parse({ date: c.req.query("date") || undefined });
    const draft = core.getEveningDraft(query.date);
    return c.json({ draft });
  });

  app.get("/api/weekly-review", (c) => {
    const query = WeeklyReviewQuerySchema.parse({
      date: c.req.query("date") || undefined,
      week: c.req.query("week") || undefined,
      weekStart: c.req.query("weekStart") || undefined,
    });
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    const review = core.getWeeklyReview(
      query,
      access ? { agentSpaceScope: access.scope } : undefined,
    );
    if (access) {
      return c.json({
        review: {
          ...review,
          needsMe: sanitizeItemsForAgent(core, review.needsMe, access),
          intake: {
            ...review.intake,
            items: sanitizeItemsForAgent(core, review.intake.items, access),
          },
          stuck: {
            ...review.stuck,
            items: review.stuck.items.map((entry) => ({
              ...entry,
              item: sanitizeItemForAgent(core, entry.item, access),
            })),
          },
          later: {
            ...review.later,
            items: review.later.items.map((entry) => ({
              ...entry,
              item: sanitizeItemForAgent(core, entry.item, access),
            })),
          },
          dueSoon: sanitizeItemsForAgent(core, review.dueSoon, access),
        },
      });
    }
    return c.json({ review });
  });

  app.post("/api/weekly-review/page", async (c) => {
    const input = WriteWeeklyPageInputSchema.parse(await readJsonBody(c.req.raw));
    return c.json(core.writeWeeklyPage(input, resolveMutationOptions(c.req.raw)));
  });

  app.post("/api/today/rollover", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const itemEffects = createItemUpdateEffects();
    const item = commands.execute("today.rollover", body, {
      ...resolveMutationOptions(c.req.raw),
      itemEffects,
    });
    return c.json({
      item,
      ...(itemEffects.affectedSubtasks > 0
        ? { affectedSubtasks: itemEffects.affectedSubtasks }
        : {}),
      ...(itemEffects.endedRepeat ? { endedRepeat: true } : {}),
      ...((itemEffects.endedRepeatCount ?? 0) > 0
        ? { endedRepeatCount: itemEffects.endedRepeatCount }
        : {}),
    });
  });

  app.post("/api/today/welcome-back", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const result = commands.execute(
      "today.welcome_back_clear",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.post("/api/today/reorder", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const items = commands.execute("today.reorder_items", body, resolveMutationOptions(c.req.raw));
    return c.json({ items });
  });

  // Cross-Space Smart Views (GET read-only; writes strictly human-only!)
  app.get("/api/smart-views", (c) => {
    const smartViews = core.listSmartViews();
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const access = core.getAgentAccess();
      return c.json({
        smartViews: smartViews.filter((view) => canAgentSeeSmartView(core, view, access)),
      });
    }
    return c.json({ smartViews });
  });

  app.get("/api/smart-views/:id/items", (c) => {
    const parsed = RunSmartViewQuerySchema.parse({
      date: c.req.query("date") || undefined,
      sortBy: c.req.query("sortBy") || undefined,
      sortDir: c.req.query("sortDir") || undefined,
      limit: c.req.query("limit") || undefined,
      offset: c.req.query("offset") || undefined,
    });
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    const res = core.runSmartView(c.req.param("id"), {
      dateKey: parsed.date,
      sortBy: parsed.sortBy,
      sortDir: parsed.sortDir,
      limit: parsed.limit,
      offset: parsed.offset,
      ...(access ? { agentSpaceScope: access.scope } : {}),
    });
    return c.json(access ? { ...res, items: sanitizeItemsForAgent(core, res.items, access) } : res);
  });

  app.post("/api/smart-views", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = CreateSmartViewInputSchema.parse(body);
    const smartView = core.createSmartView(parsed, resolveMutationOptions(c.req.raw));
    return c.json({ smartView }, 201);
  });

  app.patch("/api/smart-views/:id", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = UpdateSmartViewInputSchema.parse(body);
    const smartView = core.updateSmartView(
      c.req.param("id"),
      parsed,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ smartView });
  });

  app.delete("/api/smart-views/:id", (c) => {
    core.deleteSmartView(c.req.param("id"), resolveMutationOptions(c.req.raw));
    return c.json({ deleted: true });
  });

  app.get("/api/habits", (c) => {
    const parsed = ListHabitsQuerySchema.parse({
      date: c.req.query("date") || undefined,
      spaceId: c.req.query("spaceId") || undefined,
      includeArchived: c.req.query("includeArchived") || undefined,
      archivedOnly: c.req.query("archivedOnly") || undefined,
      from: c.req.query("from") || undefined,
      to: c.req.query("to") || undefined,
    });
    const spaceId =
      parsed.spaceId === undefined ? undefined : parsed.spaceId === "null" ? null : parsed.spaceId;
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    if (isAgent && spaceId !== undefined) {
      core.assertAgentsAllowedForAgent(spaceId);
    }
    const habits = core.listHabits({
      dateKey: parsed.date,
      spaceId,
      includeArchived: parsed.includeArchived === "true",
      archivedOnly: parsed.archivedOnly === "true",
      from: parsed.from,
      to: parsed.to,
    });
    const range =
      parsed.from !== undefined
        ? { from: parsed.from, to: parsed.to ?? parsed.date ?? core.todayDateKey() }
        : {};
    if (isAgent) {
      const access = core.getAgentAccess();
      const allowed = habits.filter((h) => access.canAccessSpace(h.habit.spaceId));
      const match = c.req.query("match")?.trim();
      if (match) {
        const openMatch = allowed.some(
          ({ habit }) => isId(habit.id, match) || isNamed(habit.title, match),
        );
        if (!openMatch) {
          const closed = habits.find(
            ({ habit }) =>
              !access.canAccessSpace(habit.spaceId) &&
              (isId(habit.id, match) || isNamed(habit.title, match)),
          );
          if (closed) {
            if (closed.habit.spaceId === null) {
              core.assertAgentsAllowedForAgent(null);
            }
            throw new B4WorkError(
              "MODULE_DISABLED",
              "This habit is in a Space where Agents are switched off.",
              { moduleId: "agents", spaceId: null },
            );
          }
        }
      }
      return c.json({ habits: allowed, ...range });
    }
    return c.json({ habits, ...range });
  });

  app.post("/api/habits/reorder", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const habits = commands.execute("habits.reorder", body, resolveMutationOptions(c.req.raw));
    return c.json({ habits });
  });

  app.post("/api/habits/break", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const result = commands.execute("habits.set_break", body, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.post("/api/habits", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const habit = commands.execute("habits.create", body, resolveMutationOptions(c.req.raw));
    return c.json({ habit }, 201);
  });

  app.patch("/api/habits/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const habit = commands.execute(
      "habits.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ habit });
  });

  app.delete("/api/habits/:id", (c) => {
    const result = commands.execute(
      "habits.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.get("/api/habits/:id/history", (c) => {
    const habitId = c.req.param("id");
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const habit = core.getHabit(habitId);
      if (habit) core.assertAgentsAllowedForAgent(habit.spaceId);
    }
    const parsed = HabitHistoryQuerySchema.parse({
      days: c.req.query("days") || undefined,
      date: c.req.query("date") || undefined,
    });
    const days = core.getHabitHistory(habitId, {
      days: parsed.days,
      dateKey: parsed.date,
    });
    return c.json({ days });
  });

  app.get("/api/habits/:id/notes", (c) => {
    const habitId = c.req.param("id");
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const habit = core.getHabit(habitId);
      if (habit) core.assertAgentsAllowedForAgent(habit.spaceId);
    }
    const notes = core.listHabitNotes(habitId);
    return c.json({ notes });
  });

  app.post("/api/habits/:id/log", async (c) => {
    const habitId = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const entry = commands.execute(
      "habits.log",
      { ...body, habitId },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ entry });
  });

  // -------------------------------------------------------------------------
  // Pages (Docs & Daily Logs — Gated by `pages` Module)
  // -------------------------------------------------------------------------

  app.get("/api/pages", (c) => {
    const parsed = ListPagesQuerySchema.parse({
      idPrefix: c.req.query("idPrefix"),
      spaceId: c.req.query("spaceId") || undefined,
      listId: c.req.query("listId") || undefined,
      kind: c.req.query("kind") || undefined,
      dateKey: c.req.query("dateKey") || undefined,
      linkedItemId: c.req.query("linkedItemId") || undefined,
      q: c.req.query("q") || undefined,
      titleExact: c.req.query("titleExact") || undefined,
      titleContains: c.req.query("titleContains") || undefined,
      preferSpaceId: c.req.query("preferSpaceId") || undefined,
      sort: c.req.query("sort") || undefined,
      limit: c.req.query("limit") || undefined,
      offset: c.req.query("offset") || undefined,
    });

    let spaceId: string | null | undefined =
      parsed.spaceId === undefined ? undefined : parsed.spaceId === "null" ? null : parsed.spaceId;
    const preferSpaceId =
      parsed.preferSpaceId === undefined
        ? undefined
        : parsed.preferSpaceId === "null"
          ? null
          : parsed.preferSpaceId;

    const listId =
      parsed.listId === undefined ? undefined : parsed.listId === "null" ? null : parsed.listId;
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    let agentSpaceScope: import("@b4work/core").AgentSpaceScope | undefined;
    if (spaceId === null && parsed.kind === "daily_log") {
      const defaultPageSpaceId = core.peekDefaultSpaceId("pages");
      if (isAgent) {
        const access = core.getAgentAccess();
        if (!access.canAccessSpace(defaultPageSpaceId)) {
          if (access.globalMode === "disabled") {
            core.assertAgentsAllowedForAgent(null);
          }
          throw new B4WorkError(
            "MODULE_DISABLED",
            !access.allowsGlobal
              ? "Agents are only turned on in chosen Spaces, not outside of Spaces."
              : "Agents can't access the workspace daily log.",
            { moduleId: "agents", spaceId: null },
          );
        }
      }
      if (defaultPageSpaceId === null) {
        core.assertModuleEnabled("pages", null);
        return c.json({ pages: [], total: 0 });
      }
      spaceId = defaultPageSpaceId;
    } else if (isAgent && spaceId !== undefined) {
      core.assertAgentsAllowedForAgent(spaceId);
    }
    if (isAgent) {
      if (typeof listId === "string") {
        const list = core.getList(listId);
        if (list) core.assertAgentsAllowedForAgent(list.spaceId);
      }
      if (parsed.linkedItemId) {
        const linked = core.getItem(parsed.linkedItemId);
        if (linked) core.assertAgentsAllowedForAgent(linked.spaceId);
      }
      agentSpaceScope = core.getAgentAccess().scope;
    }

    core.assertModuleEnabled("pages", spaceId ?? null);

    const includeContent = c.req.query("includeContent") === "true";
    const filter = {
      idPrefix: parsed.idPrefix,
      spaceId,
      listId,
      ...(agentSpaceScope ? { agentSpaceScope } : {}),
      kind: parsed.kind,
      dateKey: parsed.dateKey,
      linkedItemId: parsed.linkedItemId,
      q: parsed.q,
      titleExact: parsed.titleExact,
      titleContains: parsed.titleContains,
      preferSpaceId,
      sort: parsed.sort,
      limit: parsed.limit,
      offset: parsed.offset,
    };
    const pages = core.listPages(filter);
    if (isAgent && pages.length === 0) {
      const access = core.getAgentAccess();
      if (parsed.kind === "daily_log" && spaceId === undefined && !access.allowsGlobal) {
        core.assertAgentsAllowedForAgent(null);
      }
    }
    const total = core.countPages(filter);
    const offset = parsed.offset ?? 0;
    const hasMore = offset + pages.length < total;

    return c.json({
      pages: includeContent ? pages : pages.map((p) => ({ ...p, contentMd: "" })),
      total,
      hasMore,
    });
  });

  app.post("/api/pages/daily", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const page = commands.execute(
      "pages.upsert_daily_log",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ page });
  });

  app.get("/api/pages/graph", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    const spaceId =
      rawSpaceId === undefined
        ? undefined
        : rawSpaceId === "null"
          ? null
          : z.string().min(1).parse(rawSpaceId);
    const rawFocus = c.req.query("focusPageId");
    const focusPageId = rawFocus !== undefined ? z.string().min(1).parse(rawFocus) : undefined;
    const rawDepth = c.req.query("depth");
    const depth =
      rawDepth !== undefined
        ? z.coerce
            .number()
            .int()
            .refine((n): n is 1 | 2 => n === 1 || n === 2, "depth must be 1 or 2")
            .parse(rawDepth)
        : undefined;
    const graph = core.getPagesGraph({
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(focusPageId !== undefined ? { focusPageId } : {}),
      ...(depth !== undefined ? { depth } : {}),
    });
    return c.json(graph);
  });

  app.get("/api/pages/:id/revisions", (c) => {
    const pageId = c.req.param("id");
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? z.coerce.number().int().min(1).max(100).parse(rawLimit) : 25;
    const revisions = core.listPageRevisions(pageId, limit);
    return c.json({ revisions });
  });

  app.delete("/api/pages/:id/revisions/:revisionId", (c) => {
    const result = core.deletePageRevision(
      c.req.param("id"),
      c.req.param("revisionId"),
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  app.get("/api/pages/:id/backlinks", (c) => {
    const pageId = c.req.param("id");
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const access = isAgent ? core.getAgentAccess() : null;
    if (isAgent) {
      const page = core.getPage(pageId);
      if (page) core.assertAgentsAllowedForAgent(page.spaceId);
    }
    const graph = core.getPageBacklinks(
      pageId,
      access ? { agentSpaceScope: access.scope } : undefined,
    );
    return c.json(access ? filterPageBacklinksForAgent(core, graph, access) : graph);
  });

  app.get("/api/pages/:id", (c) => {
    const page = core.getPage(c.req.param("id"));
    if (!page) {
      return c.json({ error: `Page not found: ${c.req.param("id")}`, code: "NOT_FOUND" }, 404);
    }
    if (page.spaceId !== null) {
      core.assertModuleEnabled("pages", page.spaceId);
    } else {
      const globalMode =
        core.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ??
        "disabled";
      if (globalMode !== "enabled") {
        return c.json(
          {
            error: formatModuleDisabledMessage("pages", { perSpace: globalMode === "per_space" }),
            code: "MODULE_DISABLED",
          },
          403,
        );
      }
    }
    return c.json({ page });
  });

  app.post("/api/pages", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const page = commands.execute("pages.create", body, resolveMutationOptions(c.req.raw));
    return c.json({ page }, 201);
  });

  app.patch("/api/pages/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const opts = resolveMutationOptions(c.req.raw);
    if (body && typeof body === "object" && body.refactorWikiLinks) {
      const parsed = UpdatePageInputSchema.parse(body);
      const outcome = core.updatePageWithRefactor(id, parsed, opts);
      if (requestPrincipal.get(c.req.raw) === "agent" || opts.actor?.type === "agent") {
        const { skippedClosedSpaceLinks: _omit, ...agentOutcome } = outcome;
        return c.json(agentOutcome);
      }
      return c.json(outcome);
    }
    const page = commands.execute("pages.update", { ...body, id }, opts);
    return c.json({ page });
  });

  app.delete("/api/pages/:id", (c) => {
    const result = commands.execute(
      "pages.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // User-Authored Page Templates (Wave 21A — human-only mutations, Undoable)
  // -------------------------------------------------------------------------

  app.get("/api/page-templates", (c) => {
    return c.json({ templates: core.listUserPageTemplates() });
  });

  app.post("/api/page-templates", async (c) => {
    const body = await readJsonBody(c.req.raw, 128 * 1024, "Page template body");
    const template = commands.execute(
      "page_templates.create",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ template }, 201);
  });

  app.patch("/api/page-templates/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw, 128 * 1024, "Page template update body");
    const template = commands.execute(
      "page_templates.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ template });
  });

  app.delete("/api/page-templates/:id", (c) => {
    const result = commands.execute(
      "page_templates.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Search & Event Log / 1-Click Undo + Redo
  // -------------------------------------------------------------------------

  app.get("/api/search", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    const rawListId = c.req.query("listId");
    const rawLabelId = c.req.query("labelId");
    const rawLabelIds = c.req.queries("labelIds");
    if (
      rawSpaceId === "" ||
      rawListId === "" ||
      rawLabelId === "" ||
      rawLabelIds?.some((v) => v === "")
    ) {
      throw new B4WorkError("VALIDATION", "Filter ID query parameters must be non-empty or 'null'");
    }
    const joinedLabelIds =
      rawLabelIds && rawLabelIds.length > 0 ? rawLabelIds.join(",") : undefined;
    const parsed = SearchQuerySchema.parse({
      q: c.req.query("q") ?? "",
      limit: c.req.query("limit") || undefined,
      offset: c.req.query("offset") || undefined,
      spaceId: rawSpaceId,
      listId: rawListId,
      entityType: c.req.query("entityType") || undefined,
      status: c.req.query("status") || undefined,
      statusGroup: c.req.query("statusGroup") || undefined,
      priority: c.req.query("priority") || undefined,
      waitingOn: c.req.query("waitingOn") || undefined,
      labelId: rawLabelId,
      labelIds: joinedLabelIds,
      noLabel: c.req.query("noLabel") || undefined,
      planned: c.req.query("planned") || undefined,
      dueWindow: c.req.query("dueWindow") || undefined,
      estimate: c.req.query("estimate") || undefined,
      createdWindow: c.req.query("createdWindow") || undefined,
      updatedWindow: c.req.query("updatedWindow") || undefined,
      completedWindow: c.req.query("completedWindow") || undefined,
      blockedState: c.req.query("blockedState") || undefined,
      date: c.req.query("date") || undefined,
      includeArchived: c.req.query("includeArchived") || undefined,
      archivedLast: c.req.query("archivedLast") || undefined,
      includeTrashCount: c.req.query("includeTrashCount") || undefined,
    });
    const searchSpaceIds = parsed.spaceId?.map((s) => (s === "null" ? null : s));
    const searchLabelIds = Array.from(
      new Set([...(parsed.labelIds ?? []), ...(parsed.labelId ?? [])]),
    );
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    let agentSpaceScope: import("@b4work/core").AgentSpaceScope | undefined;
    if (isAgent) {
      if (searchSpaceIds !== undefined) {
        for (const sid of searchSpaceIds) {
          core.assertAgentsAllowedForAgent(sid);
        }
      }
      if (parsed.listId) {
        for (const lid of parsed.listId) {
          if (lid === "null" || lid === "none") continue;
          const list = core.getList(lid);
          if (list) core.assertAgentsAllowedForAgent(list.spaceId);
        }
      }
      agentSpaceScope = core.getAgentAccess().scope;
    }
    const searchOptions = {
      limit: parsed.limit,
      offset: parsed.offset,
      ...(searchSpaceIds !== undefined
        ? searchSpaceIds.length === 1
          ? { spaceId: searchSpaceIds[0] }
          : { spaceIds: searchSpaceIds }
        : {}),
      ...(parsed.listId && parsed.listId.length > 0 ? { listIds: parsed.listId } : {}),
      ...(agentSpaceScope ? { agentSpaceScope } : {}),
      entityType: parsed.entityType,
      status: parsed.status,
      ...(parsed.statusGroup ? { statusGroups: parsed.statusGroup } : {}),
      ...(parsed.priority ? { priorities: parsed.priority } : {}),
      ...(parsed.waitingOn ? { waitingOnList: parsed.waitingOn } : {}),
      ...(searchLabelIds.length > 0 ? { labelIds: searchLabelIds } : {}),
      ...(parsed.noLabel === "true" ? { noLabel: true } : {}),
      ...(parsed.planned ? { planned: parsed.planned } : {}),
      ...(parsed.dueWindow ? { dueWindows: parsed.dueWindow } : {}),
      ...(parsed.estimate ? { estimates: parsed.estimate } : {}),
      ...(parsed.createdWindow ? { createdWindow: parsed.createdWindow } : {}),
      ...(parsed.updatedWindow ? { updatedWindow: parsed.updatedWindow } : {}),
      ...(parsed.completedWindow ? { completedWindow: parsed.completedWindow } : {}),
      ...(parsed.blockedState ? { blockedState: parsed.blockedState } : {}),
      ...(parsed.date ? { dateKey: parsed.date } : {}),
      includeArchived: parsed.includeArchived === "true",
      archivedLast: parsed.archivedLast === "true",
    };
    const { results, total, hasMore } = core.searchWithTotal(parsed.q, searchOptions);
    const inTrash =
      total === 0 && parsed.includeTrashCount === "true"
        ? core.countTrashSearchMatches(parsed.q, {
            ...searchOptions,
            includeHabits:
              parsed.entityType === undefined ||
              parsed.entityType === "all" ||
              parsed.entityType === "habit",
          })
        : 0;
    return c.json({
      query: parsed.q,
      results,
      total,
      hasMore,
      ...(inTrash > 0 ? { inTrash } : {}),
    });
  });

  app.get("/api/search/results", (c) => {
    const { ids } = SearchResultsQuerySchema.parse({ ids: c.req.query("ids") });
    return c.json({ results: core.listSearchResults(ids) });
  });

  app.get("/api/events", (c) => {
    const parsed = ListEventsQuerySchema.parse({
      limit: c.req.query("limit") || undefined,
      afterSeq: c.req.query("afterSeq") || undefined,
      actorType: c.req.query("actorType") || undefined,
      entityType: c.req.query("entityType") || undefined,
      threadId: c.req.query("threadId") || undefined,
      batchId: c.req.query("batchId") || undefined,
      q: c.req.query("q") || undefined,
    });
    const events = core.listEvents({
      limit: parsed.limit,
      afterSeq: parsed.afterSeq,
      actorType: parsed.actorType,
      entityType: parsed.entityType,
      threadId: parsed.threadId,
      batchId: parsed.batchId,
      q: parsed.q,
    });
    return c.json({ events });
  });

  app.get("/api/history", (c) => {
    const query = ListHistoryQuerySchema.parse(c.req.query());
    return c.json({ entries: core.listHistory(query) });
  });

  // -------------------------------------------------------------------------
  // Recently Deleted / Trash (Strictly Human-Only — Blocked for Agent Tokens)
  // -------------------------------------------------------------------------

  app.get("/api/trash", (c) => {
    const parsed = ListTrashQuerySchema.parse({
      entityType: c.req.query("entityType") || undefined,
      idPrefix: c.req.query("idPrefix") || undefined,
      q: c.req.query("q") || undefined,
      limit: c.req.query("limit") || undefined,
    });
    const entries = core.listTrash({
      entityType: parsed.entityType,
      idPrefix: parsed.idPrefix,
      q: parsed.q,
      limit: parsed.limit,
    });
    return c.json({ entries });
  });

  app.post("/api/trash/restore", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const restored = commands.execute("trash.restore", body, resolveMutationOptions(c.req.raw));
    return c.json({ restored });
  });

  app.post("/api/trash/purge", async (c) => {
    const input = PurgeTrashInputSchema.parse(await readJsonBody(c.req.raw));
    const purged = core.purgeFromTrash(input, resolveMutationOptions(c.req.raw));
    // Broadcast a secret-free out-of-band refresh so other open tabs clear purged items/history
    // immediately without writing any title or purged details to event_log or the stream.
    notifyOutOfBandChange({
      seq: 0,
      id: `purge:${randomUUID()}`,
      action: "workspace.purged",
      entityType: "*",
      entityId: "*",
      summary: "",
      actorType: "user",
      createdAt: core.nowIso(),
    });
    return c.json({ purged });
  });

  app.post("/api/events/:id/undo", (c) => {
    const undone = commands.execute(
      "events.undo",
      { eventId: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json(undone);
  });

  app.post("/api/events/:id/redact", (c) => {
    const redacted = core.redactEvent(c.req.param("id"), resolveMutationOptions(c.req.raw));
    // Broadcast a secret-free out-of-band refresh so other open tabs drop redacted secrets from
    // cached History, What agents did, timelines, and file storage immediately.
    notifyOutOfBandChange({
      seq: 0,
      id: `redact:${randomUUID()}`,
      action: "event.redacted",
      entityType: "*",
      entityId: "*",
      summary: "",
      actorType: "user",
      createdAt: core.nowIso(),
    });
    return c.json(redacted);
  });

  app.post("/api/undo/latest", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        skipKeys: z.array(z.string().min(1).max(200)).max(50).optional(),
        skipEventIds: z.array(z.string().min(1).max(200)).max(50).optional(),
      })
      .strict()
      .parse(body);
    const result = core.undoLatestUserAction(
      { skipKeys: parsed.skipKeys, skipEventIds: parsed.skipEventIds },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ result });
  });

  app.post("/api/redo/latest", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        skipKeys: z.array(z.string().min(1).max(200)).max(50).optional(),
      })
      .strict()
      .parse(body);
    const result = core.redoLatestUserAction(
      { skipKeys: parsed.skipKeys },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ result });
  });

  app.get("/api/batches", (c) => {
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? z.coerce.number().int().min(1).max(50).parse(rawLimit) : 20;
    const rawActorType = c.req.query("actorType");
    const actorType = rawActorType ? ActorTypeSchema.parse(rawActorType) : undefined;
    const rawSpaceId = c.req.query("spaceId");
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const batches = core.listBatches({ limit, actorType, spaceId });
    return c.json({ batches });
  });

  app.get("/api/batches/:batchId/undo-preview", (c) => {
    const preview = core.previewUndoBatch(
      c.req.param("batchId"),
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ preview });
  });

  app.post("/api/batches/:batchId/undo", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        dryRun: z.boolean().optional(),
        forceDeleteIds: z.array(z.string().min(1).max(64)).max(200).optional(),
      })
      .strict()
      .parse(body);
    const mutOpts = resolveMutationOptions(c.req.raw);
    if (parsed.dryRun) {
      const preview = core.previewUndoBatch(c.req.param("batchId"), {
        ...mutOpts,
        forceDeleteIds: parsed.forceDeleteIds,
      });
      return c.json({ preview, events: [], ...preview });
    }
    const result = commands.execute(
      "events.undo_batch",
      {
        batchId: c.req.param("batchId"),
        ...(parsed.forceDeleteIds && parsed.forceDeleteIds.length > 0
          ? { forceDeleteIds: parsed.forceDeleteIds }
          : {}),
      },
      mutOpts,
    ) as UndoBatchResult;
    return c.json(result);
  });

  app.post("/api/batches/:batchId/redo", (c) => {
    const events = commands.execute(
      "events.redo_batch",
      { batchId: c.req.param("batchId") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ events });
  });

  app.post("/api/undo-batches/:undoBatchId/redo", (c) => {
    const events = core.redoUndoBatch(
      c.req.param("undoBatchId"),
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ events });
  });

  // -------------------------------------------------------------------------
  // Agent Proposals Approval Queue & Local Connectors (Senses)
  // -------------------------------------------------------------------------

  app.get("/api/proposals", (c) => {
    const rawStatus = c.req.query("status");
    const status =
      !rawStatus || rawStatus === "all" ? "all" : ProposalStatusSchema.parse(rawStatus);
    const rawSpaceId = c.req.query("spaceId");
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const itemId = c.req.query("itemId")?.trim() || undefined;
    const pageId = c.req.query("pageId")?.trim() || undefined;
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    if (isAgent) {
      if (spaceId !== undefined) {
        core.assertAgentsAllowedForAgent(spaceId);
      }
      if (itemId) {
        const item = core.getItem(itemId);
        if (item) core.assertAgentsAllowedForAgent(item.spaceId);
      }
      if (pageId) {
        const page = core.getPage(pageId);
        if (page) core.assertAgentsAllowedForAgent(page.spaceId);
      }
    }
    core.assertModuleEnabled("agents", spaceId ?? null);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? z.coerce.number().int().min(1).max(200).parse(rawLimit) : 50;
    const rawProposals = core.listProposals({ status, spaceId, itemId, pageId, limit });
    const access = isAgent ? core.getAgentAccess() : null;
    const proposals = access
      ? rawProposals.filter((proposal) => canAgentSeeProposal(core, proposal, access))
      : rawProposals;
    const diffs = core.computeProposalDiffs(proposals, {
      includeTextDiffs: !isAgent,
      ...(access ? { agentSpaceScope: access.scope } : {}),
    });
    if (isAgent && access) {
      return c.json({
        proposals: proposals.map((proposal) => redactProposalForAgent(core, proposal, access)),
        diffs: redactProposalDiffsForAgent(diffs),
      });
    }
    return c.json({ proposals, diffs, harmlessIds: core.findHarmlessProposals(proposals) });
  });

  app.post("/api/proposals/approve-safe", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = ApproveSafeProposalsInputSchema.parse(body);
    const outcome = core.approveSafeProposals(
      parsed,
      (proposal, execOpts) => commands.execute(proposal.commandId, proposal.payload, execOpts),
      resolveMutationOptions(c.req.raw),
    );
    return c.json(outcome);
  });

  app.post("/api/proposals", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = CreateProposalInputSchema.parse(body);
    const mutationOpts = resolveMutationOptions(c.req.raw);
    const isAgent = requestPrincipal.get(c.req.raw) === "agent";
    const { parsed: validatedPayload, targetSpaceId } = commands.validateProposalCommand(
      parsed.commandId,
      parsed.payload,
      parsed.spaceId,
      { checkAgentAccess: isAgent },
    );
    if (parsed.basedOnItemId) {
      const sourceItem = core.getItem(parsed.basedOnItemId);
      if (!sourceItem) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${parsed.basedOnItemId}`);
      }
      if (isAgent) {
        core.assertAgentsAllowedForAgent(sourceItem.spaceId);
      }
    }
    // When using scoped agentToken, ALWAYS bind requestedBy to resolveActor().id (X-B4Work-Actor-Id
    // or "mcp-agent") so an agent can never spoof another actorId in the JSON body!
    const requestedBy = isAgent ? (mutationOpts.actor?.id ?? "mcp-agent") : parsed.requestedBy;

    const outcome = core.submitProposal(
      {
        ...parsed,
        spaceId: targetSpaceId,
        payload: validatedPayload,
        requestedBy,
      },
      (proposal, execOpts) => commands.execute(proposal.commandId, proposal.payload, execOpts),
      mutationOpts,
    );
    if (isAgent) {
      const access = core.getAgentAccess();
      const safeOutcome = {
        ...outcome,
        proposal: redactProposalForAgent(core, outcome.proposal, access),
        ...(outcome.executionResult !== undefined
          ? {
              executionResult: sanitizeAgentCommandResult(
                core,
                parsed.commandId,
                outcome.executionResult,
                access,
              ),
            }
          : {}),
      };
      return c.json(redactDeepRepoPath(safeOutcome), 201);
    }
    return c.json(outcome, 201);
  });

  app.get("/api/proposals/:id", (c) => {
    const proposal = core.getProposal(c.req.param("id"));
    if (!proposal) {
      throw new B4WorkError("NOT_FOUND", `Proposal not found: ${c.req.param("id")}`);
    }
    core.assertModuleEnabled("agents", proposal.spaceId);
    return c.json({ proposal });
  });

  app.post("/api/proposals/:id/approve", async (c) => {
    const id = c.req.param("id");
    const rawBody = await readJsonBody(c.req.raw);
    const parsedBody = ApproveProposalInputSchema.parse(rawBody);
    const outcome = core.approveProposal(
      id,
      (proposal, execOpts) => commands.execute(proposal.commandId, proposal.payload, execOpts),
      {
        ...resolveMutationOptions(c.req.raw),
        ...(parsedBody.planEdits ? { planEdits: parsedBody.planEdits } : {}),
      },
    );
    return c.json(outcome);
  });

  app.post("/api/proposals/:id/reject", async (c) => {
    const id = c.req.param("id");
    const rawBody = await readJsonBody(c.req.raw);
    const body = z.object({ reason: z.unknown().optional() }).passthrough().parse(rawBody);
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 400) : undefined;
    const proposal = core.rejectProposal(id, reason, resolveMutationOptions(c.req.raw));
    return c.json({ proposal });
  });

  // Standing Orders (human-only)
  app.get("/api/standing-orders", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const includeGlobal = c.req.query("includeGlobal") === "true";
    const standingOrders = core.listStandingOrders({ spaceId, includeGlobal });
    const statsByOrderId = core.getStandingOrderStats(standingOrders.map((o) => o.id));
    return c.json({ standingOrders, statsByOrderId });
  });

  app.post("/api/standing-orders", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const standingOrder = commands.execute(
      "standing_orders.create",
      body,
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ standingOrder }, 201);
  });

  app.patch("/api/standing-orders/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const standingOrder = commands.execute(
      "standing_orders.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ standingOrder });
  });

  app.delete("/api/standing-orders/:id", (c) => {
    commands.execute(
      "standing_orders.delete",
      { id: c.req.param("id") },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ deleted: true });
  });

  app.get("/api/connectors/status", async (c) => {
    const github = await checkGithubCliStatus();
    return c.json({
      github,
      ics: { available: true, detail: "Paste or upload any standard .ics calendar export" },
    });
  });

  app.post("/api/connectors/ics/sync", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        icsText: z.string().min(1),
        spaceId: z.string().nullable().optional(),
        fromDateKey: DateKeySchema.optional(),
        toDateKey: DateKeySchema.optional(),
      })
      .strict()
      .parse(body);
    if (Buffer.byteLength(parsed.icsText, "utf8") > MAX_ICS_TEXT_BYTES) {
      throw new B4WorkError(
        "PAYLOAD_TOO_LARGE",
        "That calendar file is too large (the limit is 1 MB).",
      );
    }
    const result = syncIcsToCore(core, parsed, resolveMutationOptions(c.req.raw));
    return c.json({ result });
  });

  // -------------------------------------------------------------------------
  // Email (off until the user connects a mailbox)
  // -------------------------------------------------------------------------

  function getEmailWatcher(): EmailWatcher {
    if (!options.emailWatcher) throw new B4WorkError("NOT_FOUND", "Email isn't available here");
    return options.emailWatcher;
  }

  app.get("/api/email", (c) => {
    return c.json({ email: getEmailWatcher().getStatus() });
  });

  app.put("/api/email", async (c) => {
    const parsed = EmailSetupInputSchema.safeParse(await readJsonBody(c.req.raw));
    if (!parsed.success) {
      const messages = new Set(parsed.error.issues.map((issue) => issue.message));
      throw new B4WorkError("VALIDATION", [...messages].join(" "));
    }
    const email = getEmailWatcher().update(parsed.data, resolveMutationOptions(c.req.raw));
    return c.json({ email });
  });

  app.delete("/api/email", (c) => {
    const email = getEmailWatcher().remove(resolveMutationOptions(c.req.raw));
    return c.json({ email });
  });

  app.post("/api/email/check", async (c) => {
    const result = await getEmailWatcher().checkNow();
    return c.json({ result, email: getEmailWatcher().getStatus() });
  });

  // -------------------------------------------------------------------------
  // Agents in T3 Code (off until the user switches it on)
  // -------------------------------------------------------------------------

  function getT3Work(): T3Work {
    if (!options.t3Work) throw new B4WorkError("NOT_FOUND", "T3 Code isn't available here");
    return options.t3Work;
  }

  app.get("/api/t3", (c) => {
    return c.json({ t3: getT3Work().getStatus() });
  });

  app.put("/api/t3", async (c) => {
    const input = UpdateT3SettingsInputSchema.parse(await readJsonBody(c.req.raw));
    const t3 = await getT3Work().update(input, resolveMutationOptions(c.req.raw));
    return c.json({ t3 });
  });

  app.get("/api/t3/models", async (c) => {
    return c.json({ models: await getT3Work().listModels() });
  });

  app.post("/api/t3/sync", async (c) => {
    const result = await getT3Work().syncNow(resolveMutationOptions(c.req.raw));
    return c.json({ result });
  });

  // -------------------------------------------------------------------------
  // Outbound Read-Only Calendar Feed (.ics) & Rotatable Feed Token
  // -------------------------------------------------------------------------

  function resolveCalendarBaseUrl(req: Request, hostHeader?: string): string | undefined {
    try {
      const parsed = new URL(req.url);
      const protocol = parsed.protocol === "https:" ? "https:" : "http:";
      const trimmedHost = hostHeader?.trim();
      if (trimmedHost) {
        if (extractHostnameFromHostHeader(trimmedHost) === null) return undefined;
        const hostUrl = new URL(`${protocol}//${trimmedHost}`);
        if (hostUrl.username !== "" || hostUrl.password !== "") return undefined;
        return hostUrl.origin;
      }
      if (parsed.username !== "" || parsed.password !== "") return undefined;
      if (parsed.port) {
        return parsed.origin;
      }
    } catch {
      // Fall back to default daemon origin inside exportCalendarIcs
    }
    return undefined;
  }

  app.get("/api/calendar.ics", (c) => {
    const rawSpaceId = c.req.query("spaceId");
    if (rawSpaceId === "") {
      throw new B4WorkError("VALIDATION", "spaceId query parameter must not be empty");
    }
    const parsed = CalendarIcsQuerySchema.parse({
      spaceId: rawSpaceId,
      includeCompleted: c.req.query("includeCompleted"),
      includeCycles: c.req.query("includeCycles"),
      summaryOnly: c.req.query("summaryOnly"),
      reminders: c.req.query("reminders"),
    });
    const spaceId =
      parsed.spaceId === undefined ? undefined : parsed.spaceId === "null" ? null : parsed.spaceId;
    const includeReminders =
      parsed.reminders === undefined
        ? undefined
        : parsed.reminders === "1" || parsed.reminders === "true";
    const ics = core.exportCalendarIcs({
      spaceId,
      includeCompleted: parsed.includeCompleted === "true",
      includeCycles: parsed.includeCycles !== "false",
      summaryOnly: parsed.summaryOnly !== "false",
      includeReminders,
      baseUrl: resolveCalendarBaseUrl(c.req.raw, c.req.header("host")),
    });
    return c.body(ics, 200, {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="b4work.ics"',
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
  });

  app.get("/api/calendar/feed-token", (c) => {
    core.assertModuleEnabled("calendar");
    c.header("Cache-Control", "no-store, private");
    return c.json({
      token: getOrInitCalendarToken(),
      feedPath: "/api/calendar.ics" as const,
      summaryOnlyDefault: true as const,
    });
  });

  app.post("/api/calendar/feed-token/rotate", (c) => {
    core.assertModuleEnabled("calendar");
    if (options.calendarTokenPinnedByEnv) {
      throw new B4WorkError(
        "CONFLICT",
        "Calendar feed token is managed via B4WORK_CALENDAR_TOKEN; unset it to rotate from B4Work",
      );
    }
    const nextToken = options.rotateCalendarToken
      ? options.rotateCalendarToken()
      : rotateCalendarToken(core.dbPath).token;
    assertDistinctTokens({
      daemonToken: options.authToken,
      agentToken: options.agentToken,
      calendarToken: nextToken,
    });
    currentCalendarToken = nextToken;
    c.header("Cache-Control", "no-store, private");
    return c.json({
      token: nextToken,
      feedPath: "/api/calendar.ics" as const,
      summaryOnlyDefault: true as const,
    });
  });

  // -------------------------------------------------------------------------
  // Calm Focus Sessions (Gated by `today` Module; Mutating Routes Human-Only)
  // -------------------------------------------------------------------------

  app.get("/api/focus", (c) => {
    const rawDate = c.req.query("date");
    const rawFrom = c.req.query("from");
    const rawTo = c.req.query("to");
    const rawSpaceId = c.req.query("spaceId");
    const rawLimit = c.req.query("limit");
    if (rawSpaceId === "") {
      throw new B4WorkError("VALIDATION", "spaceId must be non-empty or 'null'");
    }
    const dateKey = rawDate ? DateKeySchema.parse(rawDate) : core.todayDateKey();
    const fromDateKey = rawFrom ? DateKeySchema.parse(rawFrom) : undefined;
    const toDateKey = rawTo ? DateKeySchema.parse(rawTo) : undefined;
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const limit = rawLimit ? z.coerce.number().int().min(1).max(500).parse(rawLimit) : 50;
    try {
      core.checkFocusSession();
    } catch {
      // Ignore settlement errors on read path
    }
    const active = core.getActiveFocusSession();
    const sessions =
      fromDateKey || toDateKey
        ? core.listFocusSessions({ fromDateKey, toDateKey, spaceId, limit })
        : core.listFocusSessions({ dateKey, spaceId, limit });
    const summary = core.getFocusSummaryForDate(dateKey);
    return c.json({
      dateKey,
      active,
      sessions,
      todayMinutes: summary.totalMinutes,
      todaySessionsCount: summary.sessionCount,
    });
  });

  app.get("/api/focus/item/:itemId", (c) => {
    const itemId = c.req.param("itemId");
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const item = core.getItem(itemId);
      if (item) core.assertAgentsAllowedForAgent(item.spaceId);
    }
    const summary = core.getItemFocusSummary(itemId);
    return c.json({ summary });
  });

  app.post("/api/pins/toggle", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = TogglePinInputSchema.parse(body);
    const result = core.togglePin(parsed, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.post("/api/pins/reorder", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = ReorderPinsInputSchema.parse(body);
    const result = core.reorderPins(parsed, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  app.post("/api/focus/start", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const session = commands.execute("focus.start", body, resolveMutationOptions(c.req.raw));
    return c.json({ session }, 201);
  });

  app.post("/api/focus/log", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const session = commands.execute("focus.log_manual", body, resolveMutationOptions(c.req.raw));
    return c.json({ session }, 201);
  });

  app.post("/api/focus/:id/pause", (c) => {
    const id = c.req.param("id");
    const session = commands.execute("focus.pause", { id }, resolveMutationOptions(c.req.raw));
    return c.json({ session });
  });

  app.post("/api/focus/:id/resume", (c) => {
    const id = c.req.param("id");
    const session = commands.execute("focus.resume", { id }, resolveMutationOptions(c.req.raw));
    return c.json({ session });
  });

  app.post("/api/focus/:id/check-in", (c) => {
    const id = c.req.param("id");
    const session = commands.execute("focus.check_in", { id }, resolveMutationOptions(c.req.raw));
    return c.json({ session });
  });

  app.post("/api/focus/:id/complete", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const session = commands.execute(
      "focus.complete",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ session });
  });

  app.post("/api/focus/:id/cancel", (c) => {
    const id = c.req.param("id");
    const session = commands.execute("focus.cancel", { id }, resolveMutationOptions(c.req.raw));
    return c.json({ session });
  });

  app.post("/api/focus/:id/extend", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const focusExtendEffects = { addedMinutes: 0 };
    const session = commands.execute(
      "focus.extend",
      { ...body, id },
      { ...resolveMutationOptions(c.req.raw), focusExtendEffects },
    );
    return c.json({ session, addedMinutes: focusExtendEffects.addedMinutes });
  });

  app.patch("/api/focus/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonObjectBody(c.req.raw);
    const session = commands.execute(
      "focus.update",
      { ...body, id },
      resolveMutationOptions(c.req.raw),
    );
    return c.json({ session });
  });

  app.delete("/api/focus/:id", (c) => {
    const id = c.req.param("id");
    const result = commands.execute("focus.delete", { id }, resolveMutationOptions(c.req.raw));
    return c.json(result);
  });

  // -------------------------------------------------------------------------
  // Local Backups (VACUUM INTO), Workspace Export (JSON/Markdown) & MCP Setup
  // -------------------------------------------------------------------------

  app.get("/api/backups", (c) => {
    let lastRestore = null;
    try {
      lastRestore = core.getLastRestore();
    } catch {
      // Allow listing local backups even when the live database is damaged.
    }
    return c.json({
      backups: listBackups(core.dbPath, undefined, { source: "local" }),
      lastRestore,
    });
  });

  app.post("/api/backups/browse", async (c) => {
    const input = BrowseBackupsInputSchema.parse(await readJsonBody(c.req.raw));
    const found = await browseBackupsInFolderAsync(input.dir, {
      homeDir: options.backupHomeDir,
    });
    return c.json(found);
  });

  const offsiteFilesWaitMs = options.offsiteFilesWaitMs ?? 1500;
  const FILES_STILL_RUNNING = Symbol("files_still_running");

  async function waitForSyncOrReturnProgress(
    session: OffsiteBackupSyncSession,
    backupsDone: BackupsDoneEvent,
  ): Promise<BackupOffsiteSyncResult> {
    if (backupsDone.totalFiles === 0) {
      return session.completionPromise;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const outcome = await Promise.race([
      session.completionPromise,
      new Promise<typeof FILES_STILL_RUNNING>((resolveWait) => {
        timer = setTimeout(() => resolveWait(FILES_STILL_RUNNING), Math.max(0, offsiteFilesWaitMs));
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome !== FILES_STILL_RUNNING) {
      return outcome;
    }
    const progress = session.getProgress();
    return {
      targetDir: backupsDone.targetDir,
      copied: backupsDone.copied,
      skipped: backupsDone.skipped,
      copiedFiles: progress.copiedFiles,
      failed: backupsDone.failed,
      syncedAt: core.nowIso(),
      createdFolder: backupsDone.createdFolder,
      filesInProgress: true,
      copyProgress: progress,
    };
  }

  function attachBackgroundSyncErrorRecorder(
    session: OffsiteBackupSyncSession,
    targetDir: string,
  ): void {
    if (session.isJoined) return;
    session.completionPromise.catch((err) => {
      try {
        const current = core.getBackupOffsiteConfig();
        if (current.dir && current.dir === targetDir) {
          const problem = err instanceof Error ? err.message : String(err);
          core.recordBackupOffsiteSync({ error: problem });
        }
      } catch {
        // Core may already be closed during daemon shutdown or test teardown.
      }
    });
  }

  app.post("/api/backups", async (c) => {
    const backup = createSqliteBackup(core, { dedupWindowMs: BACKUP_DEDUP_WINDOW_MS });
    const offsite = core.getBackupOffsiteConfig();
    let offsiteSync: BackupOffsiteSyncResult | null = null;
    let offsiteError: string | null = null;
    if (offsite.dir && offsite.autoCopy) {
      try {
        const session = startOffsiteBackupSync(core, {
          homeDir: options.backupHomeDir,
          signal: options.shutdownSignal,
        });
        const backupsDone = await session.backupsDonePromise;
        attachBackgroundSyncErrorRecorder(session, backupsDone.targetDir);
        offsiteSync = await waitForSyncOrReturnProgress(session, backupsDone);
      } catch (err) {
        offsiteError = err instanceof Error ? err.message : String(err);
        core.recordBackupOffsiteSync({ error: offsiteError });
      }
    }
    return c.json({ backup, offsiteSync, offsiteError }, 201);
  });

  app.get("/api/backups/offsite", async (c) => {
    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    return c.json({
      offsite: await getBackupOffsiteStatusAsync(core, {
        homeDir: options.backupHomeDir,
        platform: options.backupPlatform,
        noDialogs: dialogsDisabled,
      }),
    });
  });

  app.put("/api/backups/offsite", async (c) => {
    const input = UpdateBackupOffsiteConfigInputSchema.parse(await readJsonBody(c.req.raw));
    let validatedDir: string | null | undefined = input.dir;
    let skipFsValidation = false;
    if (typeof input.dir === "string" && input.dir.trim().length > 0) {
      validatedDir = await validateBackupOffsiteSetupDirAsync(input.dir, core.dbPath, {
        homeDir: options.backupHomeDir,
      });
      skipFsValidation = true;
    }
    core.setBackupOffsiteConfig(
      { ...input, dir: validatedDir },
      {
        ...resolveMutationOptions(c.req.raw),
        homeDir: options.backupHomeDir,
        skipFsValidation,
      },
    );
    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    return c.json({
      offsite: await getBackupOffsiteStatusAsync(core, {
        homeDir: options.backupHomeDir,
        platform: options.backupPlatform,
        noDialogs: dialogsDisabled,
      }),
    });
  });

  app.post("/api/backups/offsite/sync", async (c) => {
    const parsed = UpdateBackupOffsiteConfigInputSchema.parse(await readJsonBody(c.req.raw));
    const mutationOpts = resolveMutationOptions(c.req.raw);

    if (parsed.dir === null) {
      throw new B4WorkError("VALIDATION", "No off-site backup folder is configured");
    }

    let result: BackupOffsiteSyncResult;
    if (parsed.dir !== undefined) {
      const currentDir = core.getBackupOffsiteConfig().dir;
      const session = startOffsiteBackupSync(core, {
        targetDir: parsed.dir,
        computerName: parsed.computerName,
        homeDir: options.backupHomeDir,
        createIfMissing: true,
        signal: options.shutdownSignal,
      });

      let savedConfig = false;
      const saveFolderConfig = (targetDir: string, hasCopies: boolean) => {
        if (savedConfig) return;
        savedConfig = true;
        core.setBackupOffsiteConfig(
          { dir: targetDir, autoCopy: parsed.autoCopy, computerName: parsed.computerName },
          { ...mutationOpts, homeDir: options.backupHomeDir, skipFsValidation: true },
        );
        core.recordBackupOffsiteSync({
          syncedAt: core.nowIso(),
          error: null,
          hasCopies,
        });
      };

      // First-time setup: save the folder as soon as the first backup lands so slow picture
      // copies or later hiccups never discard a working backup folder.
      let unsubscribeFirstBackup = () => {};
      if (currentDir === null) {
        unsubscribeFirstBackup = session.onFirstBackupLanded((ev) => {
          try {
            saveFolderConfig(ev.targetDir, ev.filename !== null);
          } catch {
            // Core may have closed during shutdown.
          }
        });
      }

      let backupsDone: BackupsDoneEvent;
      try {
        backupsDone = await session.backupsDonePromise;
      } finally {
        unsubscribeFirstBackup();
      }

      const isReplacingWorkingDir = currentDir !== null && currentDir !== backupsDone.targetDir;
      if (isReplacingWorkingDir && backupsDone.failed.length > 0) {
        const firstProblem = backupsDone.failed[0]?.error;
        throw new B4WorkError(
          "VALIDATION",
          firstProblem
            ? firstProblem.startsWith("Couldn't ")
              ? firstProblem
              : `Couldn't copy backups into that folder: ${firstProblem}`
            : "Couldn't copy backups into that folder. Your current backup folder was kept.",
        );
      }

      saveFolderConfig(
        backupsDone.targetDir,
        backupsDone.copied.length > 0 || backupsDone.skipped.length > 0,
      );
      if (backupsDone.failed[0]) {
        core.recordBackupOffsiteSync({
          syncedAt: core.nowIso(),
          error: `${backupsDone.failed.length} not copied. ${backupsDone.failed[0].error}`,
          hasCopies: backupsDone.copied.length > 0 || backupsDone.skipped.length > 0,
        });
      }
      attachBackgroundSyncErrorRecorder(session, backupsDone.targetDir);
      result = await waitForSyncOrReturnProgress(session, backupsDone);
    } else {
      if (parsed.autoCopy !== undefined || parsed.computerName !== undefined) {
        core.setBackupOffsiteConfig(
          { autoCopy: parsed.autoCopy, computerName: parsed.computerName },
          { ...mutationOpts, homeDir: options.backupHomeDir },
        );
      }
      try {
        const session = startOffsiteBackupSync(core, {
          homeDir: options.backupHomeDir,
          signal: options.shutdownSignal,
        });
        const backupsDone = await session.backupsDonePromise;
        attachBackgroundSyncErrorRecorder(session, backupsDone.targetDir);
        result = await waitForSyncOrReturnProgress(session, backupsDone);
      } catch (err) {
        const problem = err instanceof Error ? err.message : String(err);
        core.recordBackupOffsiteSync({ error: problem });
        throw err;
      }
    }

    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    const offsite = await getBackupOffsiteStatusAsync(core, {
      homeDir: options.backupHomeDir,
      platform: options.backupPlatform,
      noDialogs: dialogsDisabled,
    });
    return c.json({ result, offsite });
  });

  app.post("/api/backups/offsite/encryption/inspect", async (c) => {
    const input = InspectUnencryptedOffsiteInputSchema.parse(await readJsonBody(c.req.raw));
    const summary = await inspectUnencryptedOffsiteCopiesAsync(core, {
      dir: input.dir,
      homeDir: options.backupHomeDir,
    });
    return c.json(summary);
  });

  app.post("/api/backups/offsite/encryption", async (c) => {
    const input = EnableBackupEncryptionInputSchema.parse(await readJsonBody(c.req.raw));
    const mutationOpts = resolveMutationOptions(c.req.raw);
    const { migration, syncResult } = await enableOffsiteBackupEncryption(core, {
      password: input.password,
      existingCopies: input.existingCopies,
      dir: input.dir,
      computerName: input.computerName,
      autoCopy: input.autoCopy,
      homeDir: options.backupHomeDir,
      mutationOptions: mutationOpts,
      signal: options.shutdownSignal,
    });
    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    const offsite = await getBackupOffsiteStatusAsync(core, {
      homeDir: options.backupHomeDir,
      platform: options.backupPlatform,
      noDialogs: dialogsDisabled,
    });
    return c.json({ offsite, migration, result: syncResult });
  });

  app.delete("/api/backups/offsite/encryption", async (c) => {
    disableOffsiteBackupEncryption(core, {
      mutationOptions: resolveMutationOptions(c.req.raw),
      homeDir: options.backupHomeDir,
    });
    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    const offsite = await getBackupOffsiteStatusAsync(core, {
      homeDir: options.backupHomeDir,
      platform: options.backupPlatform,
      noDialogs: dialogsDisabled,
    });
    return c.json({ offsite });
  });

  app.post("/api/backups/offsite/pick-folder", async (c) => {
    const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
    if (options.noDialogs === true || (dialogsDisabled && !options.pickBackupFolder)) {
      throw new B4WorkError(
        "VALIDATION",
        "Folder picker is turned off in this copy. Enter the path directly.",
      );
    }
    const rawBody = await readJsonObjectBody(c.req.raw);
    const mode = rawBody.mode === "browse" ? "browse" : "copy";
    const picked = options.pickBackupFolder
      ? await options.pickBackupFolder()
      : await defaultMacOsPickBackupFolder(mode);
    if (!picked) {
      return c.json({ canceled: true, dir: null });
    }
    const safeDir =
      mode === "browse"
        ? resolveSafeBackupBrowseDir(picked, options.backupHomeDir)
        : resolveSafeBackupCopyDir(picked, core.dbPath, { homeDir: options.backupHomeDir });
    return c.json({ canceled: false, dir: safeDir });
  });

  async function resolveBackupForRoute(
    filename: string,
    locator: FindBackupOptions & { includeFiles?: boolean } = {},
  ): Promise<{ path: string; cleanup: () => void; extraSanitizeDirs: string[] }> {
    if (!isValidBackupFilename(filename)) {
      throw new B4WorkError("VALIDATION", "Invalid backup filename");
    }
    if (locator.computerName && !isSafeComputerSubdirName(locator.computerName)) {
      throw new B4WorkError("VALIDATION", "Invalid computer folder name");
    }
    if (locator.source === "folder") {
      if (!locator.dir?.trim()) {
        throw new B4WorkError("VALIDATION", "Enter a full path to a folder.");
      }
    } else if (!getBackupsDir(core.dbPath)) {
      throw new B4WorkError("VALIDATION", "Backups are not available for an in-memory database");
    }

    // 1. Explicit local backup: fast synchronous local lookup, never touches remote mounts.
    if (locator.source === "local") {
      const localPath = findBackup(core, filename, {
        source: "local",
        homeDir: options.backupHomeDir,
      });
      if (!localPath) throw new B4WorkError("NOT_FOUND", `Backup not found: ${filename}`);
      return { path: localPath, cleanup: () => {}, extraSanitizeDirs: [] };
    }

    // 2. Unspecified source & computerName: prefer local backups first (zero remote I/O).
    if (locator.source === undefined && locator.computerName === undefined) {
      const localPath = findBackup(core, filename, {
        source: "local",
        homeDir: options.backupHomeDir,
      });
      if (localPath) {
        return { path: localPath, cleanup: () => {}, extraSanitizeDirs: [] };
      }
    }

    // 3. Remote lookup (`source: "folder"`, `source: "offsite"`, or off-site fallback):
    //    Guard hanging folders immediately and stage reads inside the isolated killable worker
    //    so a slow or hung cloud mount never blocks the daemon's main thread or libuv pool.
    let rawDir: string;
    let isBrowseDir = false;
    let preferredComputerName: string | null | undefined;
    if (locator.source === "folder") {
      rawDir = locator.dir?.trim() ?? "";
      isBrowseDir = true;
    } else {
      let offsiteConfig: ReturnType<B4WorkCore["getBackupOffsiteConfig"]> | null = null;
      try {
        offsiteConfig = core.getBackupOffsiteConfig();
      } catch {
        offsiteConfig = null;
      }
      if (!offsiteConfig?.dir) {
        throw new B4WorkError("NOT_FOUND", `Backup not found: ${filename}`);
      }
      rawDir = offsiteConfig.dir;
      preferredComputerName = offsiteConfig.computerName;
    }

    if (isOffsiteFolderHanging(rawDir, options.backupHomeDir)) {
      throw new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE);
    }

    const stageDir = mkdtempSync(join(tmpdir(), "b4work-stage-"));
    const cleanup = () => {
      try {
        rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore cleanup races
      }
    };
    try {
      const existingLocalFiles =
        locator.includeFiles && core.filesDir && existsSync(core.filesDir)
          ? readdirSync(core.filesDir)
          : undefined;
      const staged = await runOffsiteStageBackupInWorker({
        rawDir,
        isBrowseDir,
        filename,
        computerName: locator.computerName,
        preferredComputerName,
        stageDir,
        includeFiles: locator.includeFiles,
        targetFilesDir: locator.includeFiles ? (core.filesDir ?? undefined) : undefined,
        existingLocalFiles,
        dbPath: core.dbPath,
        homeDir: options.backupHomeDir,
      });
      return {
        path: staged.stagedPath,
        cleanup,
        extraSanitizeDirs: [stageDir, staged.resolvedDir],
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  function sanitizeVerificationResponse(
    filename: string,
    targetPath: string,
    dirsToStrip: readonly (string | undefined)[],
    verification: ReturnType<typeof verifySqliteBackup>,
  ) {
    // Never expose absolute host filesystem paths in filePath or error messages
    const sanitizedErrors = verification.errors.map((e) => {
      let clean = e.replaceAll(targetPath, filename).replaceAll(dirname(targetPath), "backups");
      for (const dir of dirsToStrip) {
        if (dir) clean = clean.replaceAll(dir, "backups");
      }
      return clean;
    });
    return {
      ...verification,
      filePath: filename,
      errors: sanitizedErrors,
    };
  }

  app.get("/api/backups/:filename/verify", async (c) => {
    const filename = c.req.param("filename");
    const rawSource = c.req.query("source");
    const source = rawSource ? BackupSourceSchema.parse(rawSource) : undefined;
    const rawComputer = c.req.query("computer");
    const computerName =
      rawComputer === undefined ? undefined : rawComputer.length > 0 ? rawComputer : null;
    const dir = c.req.query("dir") || undefined;
    const resolved = await resolveBackupForRoute(filename, { source, computerName, dir });
    try {
      const verification = verifySqliteBackup(resolved.path, { dbPath: core.dbPath });
      return c.json({
        verification: sanitizeVerificationResponse(
          filename,
          resolved.path,
          [dir, ...resolved.extraSanitizeDirs],
          verification,
        ),
      });
    } finally {
      resolved.cleanup();
    }
  });

  app.post("/api/backups/:filename/verify", async (c) => {
    const filename = c.req.param("filename");
    const body = VerifyBackupInputSchema.parse(await readJsonBody(c.req.raw));
    const rawSource = body.source ?? c.req.query("source");
    const source = rawSource ? BackupSourceSchema.parse(rawSource) : undefined;
    const rawComputer =
      body.computerName !== undefined ? body.computerName : c.req.query("computer");
    const computerName =
      rawComputer === undefined
        ? undefined
        : rawComputer && rawComputer.length > 0
          ? rawComputer
          : null;
    const dir = body.dir ?? (c.req.query("dir") || undefined);
    const resolved = await resolveBackupForRoute(filename, { source, computerName, dir });
    try {
      const verification = verifySqliteBackup(resolved.path, {
        password: body.password,
        dbPath: core.dbPath,
      });
      return c.json({
        verification: sanitizeVerificationResponse(
          filename,
          resolved.path,
          [dir, ...resolved.extraSanitizeDirs],
          verification,
        ),
      });
    } finally {
      resolved.cleanup();
    }
  });

  app.post("/api/backups/:filename/restore", async (c) => {
    const filename = c.req.param("filename");
    const body = RestoreBackupInputSchema.parse(await readJsonBody(c.req.raw));
    const rawSource = body.source ?? c.req.query("source");
    const source = rawSource ? BackupSourceSchema.parse(rawSource) : undefined;
    const rawComputer =
      body.computerName !== undefined ? body.computerName : c.req.query("computer");
    const computerName =
      rawComputer === undefined
        ? undefined
        : rawComputer && rawComputer.length > 0
          ? rawComputer
          : null;
    const dir = body.dir ?? (c.req.query("dir") || undefined);
    const resolved = await resolveBackupForRoute(filename, {
      source,
      computerName,
      dir,
      includeFiles: true,
    });
    let resumeEmail: (() => void) | undefined;
    let resumeT3: (() => void) | undefined;
    try {
      await Promise.all([
        options.emailWatcher?.resetForRestore().then((fn) => {
          resumeEmail = fn;
        }),
        options.t3Work?.resetForRestore().then((fn) => {
          resumeT3 = fn;
        }),
      ]);
      const { counts, notBroughtAlong } = await core.restoreBackup(resolved.path, {
        backupComputerName: computerName || null,
        password: body.password,
      });
      // Everything the open tabs know is out of date. They reload once they reconnect.
      for (const endStream of [...activeSseCleanups]) endStream();
      return c.json({ restore: core.getLastRestore(), counts, notBroughtAlong });
    } finally {
      resumeT3?.();
      resumeEmail?.();
      resolved.cleanup();
    }
  });

  app.post("/api/backups/delete-older", async (c) => {
    const input = DeleteOlderBackupsInputSchema.parse(await readJsonBody(c.req.raw));
    const result = deleteOlderLocalBackups(core, input);
    return c.json(result);
  });

  app.delete("/api/backups/:filename", (c) => {
    const result = deleteSqliteBackup(core, c.req.param("filename"));
    return c.json(result);
  });

  app.get("/api/export", (c) => {
    const format = c.req.query("format") === "markdown" ? "markdown" : "json";
    if (format === "markdown") {
      const md = buildWorkspaceMarkdownExport(core);
      return c.body(md, 200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="b4work-export-${core.todayDateKey()}.md"`,
      });
    }
    const payload = buildWorkspaceJsonExport(core);
    return c.body(JSON.stringify(payload), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="b4work-export-${core.todayDateKey()}.json"`,
    });
  });

  app.get("/api/metrics", (c) => {
    const rawDays = c.req.query("days");
    const rawDate = c.req.query("date");
    const rawFrom = c.req.query("from");
    const rawTo = c.req.query("to");
    const rawSpaceId = c.req.query("spaceId");
    if (rawSpaceId === "") {
      throw new B4WorkError("VALIDATION", "spaceId must be non-empty or 'null'");
    }
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const from = rawFrom ? DateKeySchema.parse(rawFrom) : undefined;
    const to = rawTo ? DateKeySchema.parse(rawTo) : undefined;
    const days = rawDays
      ? z.coerce.number().int().min(1).max(MAX_METRICS_DAYS).parse(rawDays)
      : undefined;
    const dateKey = rawDate ? DateKeySchema.parse(rawDate) : undefined;
    const metrics = core.getMetricsSummary({
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(dateKey ? { dateKey } : {}),
      ...(spaceId !== undefined ? { spaceId } : {}),
    });
    return c.json({ metrics });
  });

  app.get("/api/metrics/sessions.csv", (c) => {
    const rawFrom = c.req.query("from");
    const rawTo = c.req.query("to");
    const rawSpaceId = c.req.query("spaceId");
    if (rawSpaceId === "") {
      throw new B4WorkError("VALIDATION", "spaceId must be non-empty or 'null'");
    }
    if (!rawFrom || !rawTo) {
      throw new B4WorkError("VALIDATION", 'Both "from" and "to" dates (YYYY-MM-DD) are required.');
    }
    const from = DateKeySchema.parse(rawFrom);
    const to = DateKeySchema.parse(rawTo);
    const spaceId =
      rawSpaceId === undefined ? undefined : rawSpaceId === "null" ? null : rawSpaceId;
    const csv = core.exportFocusSessionsCsv({ from, to, spaceId });
    return c.text(csv, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="b4work-focus-${from}-to-${to}.csv"`,
    });
  });

  app.get("/api/mirror/config", (c) => {
    return c.json({ dir: core.getVaultMirrorDir() });
  });

  app.post("/api/mirror/export", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        dir: z.string().trim().min(1).max(500),
        overwriteDirty: z.boolean().optional(),
        onlyFiles: z.array(z.string().min(1)).max(5000).optional(),
        dryRun: z.boolean().optional(),
      })
      .parse(body);
    const result = exportVaultMirror(core, parsed.dir, {
      overwriteDirty: parsed.overwriteDirty,
      onlyFiles: parsed.onlyFiles,
      dryRun: parsed.dryRun,
      homeDir: options.backupHomeDir,
    });
    if (!parsed.dryRun) {
      core.setVaultMirrorDir(result.targetDir, {
        ...resolveMutationOptions(c.req.raw),
        homeDir: options.backupHomeDir,
      });
    }
    return c.json({ result });
  });

  // -------------------------------------------------------------------------
  // Universal Local Importer (Human-Only, up to 100 MiB B4Work JSON / 2 MiB third-party)
  // -------------------------------------------------------------------------

  async function readImportJsonBody(req: Request): Promise<unknown> {
    return readJsonBody(req, MAX_IMPORT_HTTP_BYTES, "Import HTTP request");
  }

  app.post("/api/import/preview", async (c) => {
    const input = WorkspaceImportInputSchema.parse(await readImportJsonBody(c.req.raw));
    const preview = previewWorkspaceImport(core, input);
    return c.json({ preview });
  });

  app.post("/api/import/commit", async (c) => {
    const input = WorkspaceImportInputSchema.parse(await readImportJsonBody(c.req.raw));
    const result = commitWorkspaceImport(core, input, resolveMutationOptions(c.req.raw));
    return c.json({ result }, 201);
  });

  app.post("/api/mirror/import", async (c) => {
    const body = await readJsonBody(c.req.raw);
    const parsed = z
      .object({
        dir: z.string().trim().min(1).max(500),
        force: z.boolean().optional(),
        onlyFiles: z.array(z.string().min(1)).max(5000).optional(),
        dryRun: z.boolean().optional(),
        importNewPages: z.boolean().optional(),
      })
      .parse(body);
    const opts = resolveMutationOptions(c.req.raw);
    const result = importVaultMirror(core, parsed.dir, {
      ...opts,
      force: parsed.force,
      onlyFiles: parsed.onlyFiles,
      dryRun: parsed.dryRun,
      importNewPages: parsed.importNewPages,
      homeDir: options.backupHomeDir,
    });
    if (!parsed.dryRun) {
      core.setVaultMirrorDir(result.sourceDir, {
        ...opts,
        homeDir: options.backupHomeDir,
      });
    }
    return c.json({ result });
  });

  app.get("/api/routines", (c) => {
    return c.json({
      routines: core.listRoutines(),
      runs: core.listRoutineRuns(20),
    });
  });

  app.patch("/api/routines/:id", async (c) => {
    const id = c.req.param("id");
    const body = await readJsonBody(c.req.raw);
    const parsed = UpdateRoutineInputSchema.parse(body);
    const routine = core.updateRoutine(id, parsed, resolveMutationOptions(c.req.raw));
    return c.json({ routine });
  });

  app.post("/api/routines/:id/run", async (c) => {
    const id = c.req.param("id");
    const outcome = await core.runRoutine(id, {
      manual: true,
      mutationOptions: resolveMutationOptions(c.req.raw),
      githubRunner: options.githubRunner,
      signal: options.shutdownSignal,
    });
    return c.json(outcome);
  });

  const updates =
    options.updateChecker ?? createUpdateChecker(core, { shutdownSignal: options.shutdownSignal });

  app.get("/api/about", (c) => {
    const dataDir = core.dbPath === ":memory:" ? null : dirname(resolve(core.dbPath));
    const storage =
      dataDir !== null || core.filesDir !== null
        ? {
            databaseSizeBytes: getDatabaseSizeBytes(core.dbPath),
            ...getStoredFilesTotals(core.filesDir),
          }
        : null;
    const buildInfo = options.buildInfo !== undefined ? options.buildInfo : readBuildInfo();
    return c.json({
      version: B4WORK_VERSION,
      ...(buildInfo ? { build: buildInfo } : {}),
      dataDir,
      storage,
      changelog: updates.getChangelog(),
      update: updates.getStatus(),
    });
  });

  app.post("/api/about/check-updates", async (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may check for updates");
    }
    return c.json({ update: await updates.checkNow(options.shutdownSignal) });
  });

  app.post("/api/about/install-update", async (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may install updates");
    }
    return c.json({ update: await updates.installUpdate(options.shutdownSignal) });
  });

  const UpdateAppSettingsSchema = z
    .object({
      autoCheck: z.boolean().optional(),
      repository: z.string().max(200).nullable().optional(),
    })
    .strict();

  app.patch("/api/about/update-settings", async (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may change update settings");
    }
    const body = UpdateAppSettingsSchema.parse(await readJsonBody(c.req.raw));
    const update = updates.updateSettings(body, resolveMutationOptions(c.req.raw));
    return c.json({ update });
  });

  function getAgentConnector(): AgentConnector {
    if (options.agentConnector) return options.agentConnector;
    throw new B4WorkError("NOT_FOUND", "This B4Work can't connect agents");
  }

  app.get("/api/agents/connections", (c) => {
    const connector = getAgentConnector();
    return c.json({ agents: connector.list(), server: connector.server });
  });

  app.put("/api/agents/connections/:id", async (c) => {
    const replace = c.req.query("replace") === "true";
    return c.json({ agent: await getAgentConnector().connect(c.req.param("id"), { replace }) });
  });

  app.delete("/api/agents/connections/:id", async (c) => {
    const replace = c.req.query("replace") === "true";
    return c.json({ agent: await getAgentConnector().disconnect(c.req.param("id"), { replace }) });
  });

  // -------------------------------------------------------------------------
  // Files that are part of a text
  // -------------------------------------------------------------------------

  app.get("/api/files/storage", (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user can inspect file storage.");
    }
    return c.json({ storage: core.getFileStorage(resolveMutationOptions(c.req.raw)) });
  });

  app.post("/api/files/cleanup", (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user can delete unused files.");
    }
    return c.json(core.deleteUnusedFiles(resolveMutationOptions(c.req.raw)));
  });

  app.post(FILES_PATH, async (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const access = core.getAgentAccess();
      if (!access.allowsGlobal && access.allowedSpaceIds.size === 0) {
        throw new B4WorkError("MODULE_DISABLED", "Agents are not turned on in any Space.", {
          moduleId: "agents",
          spaceId: null,
        });
      }
    }
    const name = z.string().trim().min(1).max(500).parse(c.req.query("name"));
    const content = await readCapped(c.req.raw, MAX_FILE_BYTES, () => tooLarge(name));
    return c.json({ file: addFile(core, { name, content }) }, 201);
  });

  // Texts have this address in them, so it can never change
  app.get("/files/:id/:name", async (c) => {
    if (requestPrincipal.get(c.req.raw) === "agent") {
      const access = core.getAgentAccess();
      if (!access.allowsGlobal && access.allowedSpaceIds.size === 0) {
        throw new B4WorkError("MODULE_DISABLED", "Agents are not turned on in any Space.", {
          moduleId: "agents",
          spaceId: null,
        });
      }
      if (!isFileReadableByAgent(core, c.req.path, access)) {
        throw new B4WorkError("MODULE_DISABLED", "Agents can't read this file.", {
          moduleId: "agents",
          spaceId: null,
        });
      }
    }
    const path = findFile(core.filesDir, c.req.path);
    if (!path) return c.text("This file isn't on this computer.", 404);
    const type = shownType(path);
    return c.body(await readFile(path), 200, {
      "Content-Type": type ?? "application/octet-stream",
      ...(type ? {} : { "Content-Disposition": "attachment" }),
      // Files never change, because another content has another address
      "Cache-Control": "private, max-age=31536000, immutable",
      // Whatever is in the file, a browser must not run it. PDFs use the browser's built-in viewer,
      // which needs `object-src 'self'` without `sandbox`, while still blocking scripts, framing,
      // base overrides, and form submissions.
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        type === "application/pdf"
          ? "default-src 'none'; object-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
          : "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Frame-Options": "DENY",
    });
  });

  // -------------------------------------------------------------------------
  // Optional Standalone Static Web Bundle Serving (for local daemon / desktop)
  // -------------------------------------------------------------------------

  if (options.webDistDir && existsSync(options.webDistDir)) {
    const distRoot = resolve(options.webDistDir);
    const distPrefix = distRoot.endsWith(sep) ? distRoot : `${distRoot}${sep}`;
    const indexHtmlPath = join(distRoot, "index.html");
    let cachedIndexHtml: Buffer | null = null;
    let cachedIndexCsp: string | null = null;

    function cspHeaderFor(safePath: string, content: Buffer): Record<string, string> {
      if (extname(safePath) !== ".html") return {};
      if (safePath === indexHtmlPath && cachedIndexHtml?.equals(content) && cachedIndexCsp) {
        return { "Content-Security-Policy": cachedIndexCsp };
      }
      const policy = buildAppContentSecurityPolicy(content.toString("utf8"));
      if (safePath === indexHtmlPath) {
        cachedIndexHtml = content;
        cachedIndexCsp = policy;
      }
      return { "Content-Security-Policy": policy };
    }

    app.get("*", (c) => {
      if (c.req.path.startsWith("/api/")) {
        return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
      }

      const relPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
      const candidate = resolve(distRoot, relPath);
      const isFile =
        candidate.startsWith(distPrefix) && existsSync(candidate) && statSync(candidate).isFile();
      // The build puts a hash of the contents in these names, so a missing one is from another version
      const isHashedAsset = c.req.path.startsWith("/assets/");
      if (!isFile && isHashedAsset) return c.text("Not found", 404);
      const safePath = isFile ? candidate : indexHtmlPath;

      if (!existsSync(safePath)) {
        return c.text("Web build not found", 404);
      }

      // Single-use handoff code exchange (?handoff=<code>): sets the HttpOnly SameSite=Strict
      // cookie and redirects to strip the code from the URL so it never stays in history.
      const handoffValues = safePath === indexHtmlPath ? c.req.queries("handoff") : undefined;
      if (handoffValues && handoffValues.length > 0) {
        const handoffValid =
          c.req.method === "GET" &&
          handoffValues.length === 1 &&
          consumeHandoffCode(handoffValues[0] ?? "");
        if (handoffValid) {
          const reqUrl = new URL(c.req.url);
          reqUrl.searchParams.delete("handoff");
          const rawPath = reqUrl.pathname.replace(/^\/+/, "");
          const cleanPath = rawPath.startsWith("\\") ? "/" : `/${rawPath}`;
          const cleanSearch = reqUrl.searchParams.toString();
          const location = cleanSearch ? `${cleanPath}?${cleanSearch}` : cleanPath;
          return c.body(null, 302, {
            Location: location,
            "Set-Cookie": sessionCookie,
            "Cache-Control": "no-store, private",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY",
          });
        }
        const content = readFileSync(safePath);
        const mime = MIME_TYPES[extname(safePath)] ?? "application/octet-stream";
        return c.body(content, 200, {
          "Content-Type": mime,
          "Cache-Control": "no-store, private",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          ...cspHeaderFor(safePath, content),
        });
      }

      const content = readFileSync(safePath);
      const mime = MIME_TYPES[extname(safePath)] ?? "application/octet-stream";

      // Auto-issue HttpOnly SameSite=Strict cookie ONLY on loopback-only daemon binds when
      // "Ask for the key in a new browser" is off, the Host header is verified loopback,
      // and the request is not a cross-origin/same-site fetch from another port or site.
      const hostHeader = c.req.header("host");
      const hostname = hostHeader ? extractHostnameFromHostHeader(hostHeader) : null;
      const shouldSetAutoCookie =
        safePath === indexHtmlPath &&
        allowAutoCookie &&
        !readRequireBrowserTokenSafe() &&
        hostname !== null &&
        isLoopbackHost(hostname) &&
        !isCrossOriginFetchSite(c.req.header("sec-fetch-site"));
      if (shouldSetAutoCookie) {
        c.header("Set-Cookie", sessionCookie);
      }

      return c.body(content, 200, {
        "Content-Type": mime,
        "Cache-Control": shouldSetAutoCookie
          ? "no-store, private"
          : isHashedAsset
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        // To the browser, a page on another local port is same-site: a frame there would be signed in
        "X-Frame-Options": "DENY",
        ...cspHeaderFor(safePath, content),
      });
    });
  }

  return app;
}

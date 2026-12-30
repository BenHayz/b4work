import type {
  BootstrapPayload,
  CommandDescriptor,
  CompleteOnboardingInput,
} from "@b4work/contracts";
import { B4WORK_VERSION } from "@b4work/contracts";
import { ONBOARDING_PRESETS, SPACE_TEMPLATE_LIST } from "@b4work/modules";
import { readAppState, writeAppState } from "./appState.ts";
import {
  evaluateLocalBackupHealth,
  evaluateOffsiteBackupHealth,
  isDamagedBackupFilename,
  listBackups,
  OFFSITE_FAILURE_ALERT_MS,
  parseBackupOffsiteConfig,
  REQUIRE_BROWSER_TOKEN_KEY,
} from "./backup.ts";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { listCycles } from "./cycles.ts";
import { listDueItems } from "./deadlines.ts";
import { B4WorkError } from "./errors.ts";
import { listEvents } from "./events.ts";
import { getFirstSteps, startFirstSteps } from "./firstSteps.ts";
import { getActiveFocusSession } from "./focus.ts";
import { buildIntakeSql, INBOX_LIST_ID_KEY, readInboxListId } from "./inbox.ts";
import { listChatItemIds, listWaitingReplyItemIds } from "./itemChats.ts";
import { ITEM_EFFECTIVE_END_DATE_SQL } from "./itemSql.ts";
import { listLabels } from "./labels.ts";
import { createList } from "./lists.ts";
import { omitLargeStrings } from "./mappers.ts";
import { applyPreset, buildAgentScopeSql, getAgentAccess } from "./modules.ts";
import { countPages } from "./pages.ts";
import { listHydratedPins } from "./pins.ts";
import { countWaitingProposals } from "./proposals.ts";
import { getReminderSettings } from "./reminders.ts";
import { GITHUB_SYNC_FAILING_SINCE_KEY } from "./routines.ts";
import { addSample, getSample } from "./sample.ts";
import { listSmartViews } from "./smartViews.ts";
import { createSpace, listSpaces, listSpacesWithMeta } from "./spaces.ts";
import { getT3Settings, listSpaceIdsWithProject } from "./t3Settings.ts";
import { setUpdateAutoCheck } from "./updateSettings.ts";
import { countOldLaterItems, countUntouchedBacklogItems } from "./weeklyReview.ts";

const ONBOARDED_KEY = "onboarding_completed";
export const DAILY_CAPACITY_MINUTES_KEY = "daily_capacity_minutes";

export function readDailyCapacityMinutes(ctx: Pick<CoreContext, "conn">): number | null {
  const raw = readAppState<unknown>(ctx, DAILY_CAPACITY_MINUTES_KEY);
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 1440 ? raw : null;
}

export function isFirstRun(ctx: CoreContext): boolean {
  if (readAppState<boolean>(ctx, ONBOARDED_KEY) === true) return false;
  const spaceCount = (
    ctx.conn.db.prepare("SELECT COUNT(*) AS cnt FROM spaces WHERE deleted_at IS NULL").get() as {
      cnt: number;
    }
  ).cnt;
  return spaceCount === 0;
}

export function markOnboardingCompleted(ctx: CoreContext): void {
  writeAppState(ctx, ONBOARDED_KEY, true);
}

export function completeOnboarding(
  ctx: CoreContext,
  input: CompleteOnboardingInput,
  options: MutationOptions = {},
): BootstrapPayload {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can set up a workspace");
  }
  return ctx.conn.transaction(() => {
    if (input.presetId) {
      applyPreset(ctx, input.presetId, options);
    } else {
      markOnboardingCompleted(ctx);
    }

    if (input.seedStarterSpaces && listSpaces(ctx).length === 0) {
      const { space: personal } = createSpace(
        ctx,
        {
          name: "Personal",
          template: "life_area",
          description: "Everyday goals, life admin, habits, and notes.",
        },
        options,
      );
      const personalInbox = createList(
        ctx,
        {
          spaceId: personal.id,
          name: "Inbox",
          color: "#6366f1",
        },
        options,
      );
      writeAppState(ctx, INBOX_LIST_ID_KEY, personalInbox.id);
      createSpace(
        ctx,
        {
          name: "Work",
          template: "project",
          description: "Structured lists and active deliverables.",
        },
        options,
      );
    }

    if (input.addSample && !getSample(ctx)) addSample(ctx, options);
    if (typeof input.autoCheckUpdates === "boolean") {
      setUpdateAutoCheck(ctx, input.autoCheckUpdates);
    }
    startFirstSteps(ctx);

    return getBootstrap(ctx);
  });
}

function buildItemScopeClause(agentSpaceScope?: AgentSpaceScope): {
  sql: string;
  params: string[];
} {
  if (!agentSpaceScope) return { sql: "", params: [] };
  const { allowsGlobal, allowedSpaceIds } = agentSpaceScope;
  if (!allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: "AND 1 = 0", params: [] };
  }
  if (allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: "AND i.space_id IS NULL", params: [] };
  }
  if (!allowsGlobal) {
    return {
      sql: "AND i.space_id IN (SELECT value FROM json_each(?))",
      params: [JSON.stringify(allowedSpaceIds)],
    };
  }
  return {
    sql: "AND (i.space_id IS NULL OR i.space_id IN (SELECT value FROM json_each(?)))",
    params: [JSON.stringify(allowedSpaceIds)],
  };
}

export interface BootstrapItemCounts {
  openItems: number;
  intake: number;
  today: number;
  todayAttention: number;
  needsMe: number;
  waitingOnAgents: number;
  later: number;
}

/**
 * Single-pass bootstrap item counts (matching human Today, multi-day spans, deadlines, and Later
 * semantics), optionally scoped to an agent's permitted Spaces and global access.
 */
export function countBootstrapItems(
  ctx: CoreContext,
  todayDateKey: string,
  agentSpaceScope?: AgentSpaceScope,
): BootstrapItemCounts {
  const scope = buildItemScopeClause(agentSpaceScope);

  const agentsEnabledSql = buildAgentScopeSql(getAgentAccess(ctx).scope, "i.space_id");
  const intakeSql = buildIntakeSql(ctx, { useJoinedParentTopLevel: true });

  // Single-pass conditional aggregate collapsing 7 item COUNT(*) scans into 1!
  const itemCounts = ctx.conn.db
    .prepare(
      `SELECT
         COUNT(*) AS open_items,
         COALESCE(SUM(CASE WHEN ${intakeSql.sql} THEN 1 ELSE 0 END), 0) AS intake_count,
         COALESCE(SUM(CASE WHEN i.scheduled_for IS NOT NULL AND i.scheduled_for <= ? AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ? THEN 1 ELSE 0 END), 0) AS today_count,
         COALESCE(SUM(CASE WHEN (i.scheduled_for IS NOT NULL AND i.scheduled_for <= ? AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?) OR i.waiting_on = 'me' THEN 1 ELSE 0 END), 0) AS today_attention_count,
         COALESCE(SUM(CASE WHEN i.waiting_on = 'me' THEN 1 ELSE 0 END), 0) AS needs_me_count,
         COALESCE(SUM(CASE WHEN i.waiting_on = 'agent' AND ${agentsEnabledSql.sql} THEN 1 ELSE 0 END), 0) AS waiting_on_agents_count,
         COALESCE(SUM(CASE WHEN i.waiting_on = 'date' THEN 1 ELSE 0 END), 0) AS later_count
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND sp.deleted_at IS NULL
         AND sp.archived_at IS NULL
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
         ${scope.sql}`,
    )
    .get(
      ...intakeSql.params,
      todayDateKey,
      todayDateKey,
      todayDateKey,
      todayDateKey,
      ...agentsEnabledSql.params,
      ...scope.params,
    ) as {
    open_items: number;
    intake_count: number;
    today_count: number;
    today_attention_count: number;
    needs_me_count: number;
    waiting_on_agents_count: number;
    later_count: number;
  };

  const openItems = Number(itemCounts.open_items ?? 0);
  const intake = Number(itemCounts.intake_count ?? 0);
  const today = Number(itemCounts.today_count ?? 0);
  // A deadline needs attention once it is due, unless the first count already has the item
  const dueCount = listDueItems(ctx, todayDateKey, todayDateKey, agentSpaceScope).filter((it) => {
    if (it.waitingOn === "me") return false;
    if (it.scheduledFor === todayDateKey) return false;
    const endDate = typeof it.meta.endDate === "string" ? it.meta.endDate : null;
    if (
      it.scheduledFor !== null &&
      endDate !== null &&
      it.scheduledFor <= todayDateKey &&
      endDate >= todayDateKey
    ) {
      return false;
    }
    return true;
  }).length;
  const todayAttention = Number(itemCounts.today_attention_count ?? 0) + dueCount;
  const needsMe = Number(itemCounts.needs_me_count ?? 0);
  const waitingOnAgents = Number(itemCounts.waiting_on_agents_count ?? 0);
  const later = Number(itemCounts.later_count ?? 0);

  return {
    openItems,
    intake,
    today,
    todayAttention,
    needsMe,
    waitingOnAgents,
    later,
  };
}

export function getBootstrap(
  ctx: CoreContext,
  options: {
    dateKey?: string;
    activeCommands?: CommandDescriptor[];
    backupHomeDir?: string;
    /** Set false in HTTP `/api/bootstrap` so opening the app never blocks on off-site folder I/O. */
    checkOffsiteFilesystem?: boolean;
    agentSpaceScope?: AgentSpaceScope;
  } = {},
): BootstrapPayload {
  const todayDateKey = options.dateKey ?? ctx.todayDateKey();
  const spacesWithMeta = listSpacesWithMeta(ctx);
  const scopeOpt = options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {};

  const {
    openItems,
    intake: intakeCount,
    today: todayCount,
    todayAttention: todayAttentionCount,
    needsMe: needsMeCount,
    waitingOnAgents: waitingOnAgentsCount,
    later: laterCount,
  } = countBootstrapItems(ctx, todayDateKey, options.agentSpaceScope);

  const pagesCount = countPages(ctx, scopeOpt);

  // Slim out large page & template content bodies from bootstrap recentEvents
  const recentEvents = listEvents(ctx, { limit: 20 }).map((ev) => {
    const slim = ev.entityType === "page" || ev.entityType === "page_template";
    return {
      ...ev,
      patchBefore: slim ? omitLargeStrings(ev.patchBefore) : ev.patchBefore,
      patchAfter: slim ? omitLargeStrings(ev.patchAfter) : ev.patchAfter,
    };
  });

  const spaceMap = new Map(spacesWithMeta.map((s) => [s.space.id, s.space]));

  const now = new Date(ctx.nowIso());

  let backupProblem: BootstrapPayload["backupProblem"] = null;
  if (ctx.conn.dbPath !== ":memory:") {
    const dailyBackupRoutine = ctx.conn.db
      .prepare("SELECT enabled FROM scheduled_routines WHERE kind = 'daily_backup' LIMIT 1")
      .get() as { enabled: number } | undefined;
    const dailyBackupEnabled = dailyBackupRoutine ? Boolean(dailyBackupRoutine.enabled) : true;
    const localHealth = evaluateLocalBackupHealth(ctx.conn.dbPath, {
      now,
      dailyBackupEnabled,
    });
    if (localHealth?.alertNow && localHealth.message) {
      backupProblem = {
        since: localHealth.since,
        message: localHealth.message,
        corrupt: localHealth.corrupt,
        lastGoodBackup: localHealth.lastGoodBackup,
      };
    }
  }

  let backupCopyProblem: BootstrapPayload["backupCopyProblem"] = null;
  const offsiteConfig = parseBackupOffsiteConfig(readAppState(ctx, "backup_offsite_config"));
  if (offsiteConfig.dir && (offsiteConfig.autoCopy || offsiteConfig.lastError !== null)) {
    const syncedAtMs = offsiteConfig.lastSyncedAt
      ? Date.parse(offsiteConfig.lastSyncedAt)
      : Number.NaN;
    const staleSync =
      offsiteConfig.lastSyncedAt === null ||
      Number.isNaN(syncedAtMs) ||
      now.getTime() - syncedAtMs >= OFFSITE_FAILURE_ALERT_MS;
    const checkFilesystem =
      options.checkOffsiteFilesystem !== false &&
      ctx.conn.dbPath !== ":memory:" &&
      (offsiteConfig.lastError !== null || staleSync);
    const localBackupNames = checkFilesystem
      ? listBackups(ctx.conn.dbPath)
          .filter((entry) => !entry.invalidReason && !isDamagedBackupFilename(entry.filename))
          .map((entry) => entry.filename)
      : undefined;
    const health = evaluateOffsiteBackupHealth(offsiteConfig, {
      now,
      homeDir: options.backupHomeDir,
      checkFilesystem,
      localBackupNames,
    });
    if (health?.failingOverDay && health.message) {
      backupCopyProblem = { since: health.since, message: health.message };
    }
  }

  let githubSyncProblem: BootstrapPayload["githubSyncProblem"] = null;
  const ghRoutine = ctx.conn.db
    .prepare(
      "SELECT enabled, last_status, last_summary FROM scheduled_routines WHERE kind = 'github_sync' LIMIT 1",
    )
    .get() as
    | { enabled: number; last_status: string | null; last_summary: string | null }
    | undefined;
  if (ghRoutine?.enabled && ghRoutine.last_status === "error") {
    const failingSince = readAppState<string | null>(ctx, GITHUB_SYNC_FAILING_SINCE_KEY);
    if (typeof failingSince === "string") {
      const failingMs = Date.parse(failingSince);
      const nowMs = Date.parse(ctx.nowIso());
      if (!Number.isNaN(failingMs) && nowMs - failingMs >= OFFSITE_FAILURE_ALERT_MS) {
        githubSyncProblem = {
          since: failingSince,
          message: ghRoutine.last_summary ?? "GitHub sync hasn't worked.",
        };
      }
    }
  }

  return {
    version: B4WORK_VERSION,
    isFirstRun: isFirstRun(ctx),
    todayDateKey,
    modules: ctx.listEffectiveModules(),
    presets: [...ONBOARDING_PRESETS],
    spaceTemplates: [...SPACE_TEMPLATE_LIST],
    activeCommands: options.activeCommands ?? [],
    spaces: spacesWithMeta,
    labels: listLabels(ctx, { includeCounts: true }),
    pins: listHydratedPins(ctx, spaceMap),
    smartViews: listSmartViews(ctx),
    activeCycles: listCycles(ctx, { dateKey: todayDateKey }),
    recentEvents,
    activeFocusSession: getActiveFocusSession(ctx),
    firstSteps: getFirstSteps(ctx),
    sample: getSample(ctx),
    t3: getT3Settings(ctx).enabled
      ? {
          chatItemIds: listChatItemIds(ctx),
          spaceIds: listSpaceIdsWithProject(ctx, [...spaceMap.values()]),
          waitingReplyItemIds: listWaitingReplyItemIds(ctx),
        }
      : null,
    backupProblem,
    backupCopyProblem,
    githubSyncProblem,
    requireBrowserToken: readAppState<boolean>(ctx, REQUIRE_BROWSER_TOKEN_KEY) === true,
    reminderSettings: getReminderSettings(ctx),
    dailyCapacityMinutes: readDailyCapacityMinutes(ctx),
    inboxListId: readInboxListId(ctx),
    counts: {
      intake: intakeCount,
      today: todayCount,
      todayAttention: todayAttentionCount,
      needsMe: needsMeCount,
      waitingOnAgents: waitingOnAgentsCount,
      pendingProposals: countWaitingProposals(ctx),
      later: laterCount,
      laterStale: countOldLaterItems(ctx, todayDateKey, scopeOpt),
      untouchedBacklog: countUntouchedBacklogItems(ctx, todayDateKey, scopeOpt),
      openItems,
      pages: pagesCount,
    },
  };
}

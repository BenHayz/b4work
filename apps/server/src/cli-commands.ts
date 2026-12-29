import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type ActivityWindow,
  type ApproveSafeProposalsResult,
  actorName,
  agentName,
  agentRefName,
  type BackupOffsiteConfig,
  type BlockedState,
  buildItemHandoffPrompt,
  CreateItemInputSchema,
  type Cycle,
  type CycleWithProgress,
  computeFocusState,
  DateKeySchema,
  type DueWindow,
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  describeValidationError,
  type EstimateFilter,
  type EventLogEntry,
  type FocusSession,
  focusPausedMinutes,
  formatBulkEndedRepeatNote,
  formatDuration,
  formatHumanDateKey,
  formatProposalDiffLines,
  formatRepeatRuleLabel,
  formatSingleEndedRepeatNote,
  getLocalDateKey,
  type HandoffToAgentResult,
  type Item,
  type ItemComment,
  ItemIdPrefixSchema,
  type ItemPriority,
  ItemPrioritySchema,
  type Label,
  type LatestUserAnswer,
  type LinkedPageSummary,
  type ModuleId,
  type Page,
  type PlannedWindow,
  type Proposal,
  type ProposalDiffSummary,
  type ProposalStatus,
  ProposalStatusSchema,
  parseQuickCapture,
  parseSearchQuery,
  type RepeatRule,
  type ReplyHandbackMode,
  type ReplyToItemResult,
  type RestoreTrashResult,
  readItemLinks,
  readItemStartTime,
  readOpenQuestions,
  readSuggestedAnswers,
  type SearchEntityFilter,
  type SearchResult,
  type SearchStatusFilter,
  type SearchWaitingFilter,
  type SpaceWithMeta,
  type StatusGroup,
  shortAddress,
  type T3Delivery,
  type TodaySummary,
  type TrashEntityType,
  TrashEntityTypeSchema,
  type TrashEntry,
  type UpdatedWindow,
} from "@b4work/contracts";
import { itemStatusName, subtaskStatusChoices } from "@b4work/contracts/statuses";
import { countOf, formatByteSize } from "@b4work/contracts/words";
import {
  B4WorkCore,
  CommandRegistry,
  classifyStorageError,
  createItemUpdateEffects,
  evaluateLocalBackupHealth,
  evaluateOffsiteBackupHealth,
  type FilesHealthReport,
  formatModuleDisabledMessage,
  getFilesDir,
  inspectBackupKeyFilePermissions,
  inspectFilesHealth,
  isBeforeUpgradeBackupFilename,
  isDamagedBackupFilename,
  isPreRestoreBackupFilename,
  isValidRegularBackup,
  listBackups,
  listPartialBackupFiles,
  parseBackupOffsiteConfig,
  readBackupStatus,
  verifySqliteBackup,
} from "@b4work/core";
import {
  type CliConnectionArgs,
  type CliConnectionInfo,
  type CliIo,
  createTerminalIo,
  httpJson,
  resolveCliConnection,
} from "./cliApi.ts";

/** Opens SQLite for a direct CLI command without ever migrating an older database. */
function openCoreForCli(dbPath: string, io: CliIo): B4WorkCore | null {
  try {
    return new B4WorkCore(dbPath, { allowMigrate: false });
  } catch (err) {
    const storage = classifyStorageError(err, { dbPath, operation: "open" });
    io.stderr(`${storage ? storage.message : err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}

function isValidCalendarDateKey(raw: string): boolean {
  if (!DateKeySchema.safeParse(raw).success) return false;
  const parts = raw.split("-").map(Number);
  const y = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const d = parts[2] ?? 0;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizePriorityArg(raw: string): ItemPriority | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "p1") return "urgent";
  if (lower === "p2") return "high";
  if (lower === "p3" || lower === "med") return "medium";
  if (lower === "p4") return "low";
  const parsed = ItemPrioritySchema.safeParse(lower);
  return parsed.success ? parsed.data : null;
}

function formatSpaceNotFound(
  given: string,
  spaces: ReadonlyArray<{ name: string }>,
  options: { allowNone?: boolean } = {},
): string {
  const names = spaces.map((s) => s.name).join(", ");
  const noneHint = options.allowNone ? ' (or "none")' : "";
  if (!names) {
    return options.allowNone
      ? `There is no Space called "${given}". There are no Spaces yet (or use "none").`
      : `There is no Space called "${given}". There are no Spaces yet.`;
  }
  return `There is no Space called "${given}". Available Spaces: ${names}${noneHint}.`;
}

function formatWaitingLabel(waitingOn: NonNullable<Item["waitingOn"]>): string {
  switch (waitingOn) {
    case "me":
      return "Needs me";
    case "agent":
      return "With an agent";
    case "other":
      return "Someone else";
    case "date":
      return "Later";
  }
}

/** Finds unquoted `#word` tags from quick capture that didn't match any Space or label. */
function findUnmatchedHashTags(rawText: string, finalTitle: string): string[] {
  const titleWords = new Set(finalTitle.split(/\s+/).filter(Boolean));
  const unmatched: string[] = [];
  const seen = new Set<string>();
  let inQuotes = false;
  let tokenStart = -1;
  const flush = (end: number) => {
    if (tokenStart < 0) return;
    const tok = rawText.slice(tokenStart, end);
    tokenStart = -1;
    if (/^#[\p{L}][\p{L}\p{N}_-]*$/u.test(tok) && titleWords.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      unmatched.push(tok);
    }
  };
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i] ?? "";
    if (ch === '"') {
      flush(i);
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (/\s/.test(ch)) {
      flush(i);
    } else if (tokenStart < 0) {
      tokenStart = i;
    }
  }
  if (!inQuotes) flush(rawText.length);
  return unmatched;
}

// ---------------------------------------------------------------------------
// `b4work today`
// ---------------------------------------------------------------------------

export interface TodayCommandArgs extends CliConnectionArgs {
  dateKey?: string;
  json?: boolean;
}

export async function runTodayCommand(args: TodayCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const dateKey = args.dateKey ?? getLocalDateKey(new Date());
  if (!isValidCalendarDateKey(dateKey)) {
    io.stderr(`Invalid --date "${dateKey}". Expected a valid calendar date (YYYY-MM-DD).\n`);
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let summary: TodaySummary;
  let pendingProposals: Proposal[] = [];
  const spaceNameById = new Map<string, string>();

  if (conn.mode === "http") {
    try {
      const todayRes = await httpJson<{ summary: TodaySummary }>(
        conn,
        `/api/today?date=${encodeURIComponent(dateKey)}`,
      );
      summary = todayRes.summary;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }

    try {
      const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
      for (const s of spacesRes.spaces) spaceNameById.set(s.space.id, s.space.name);
    } catch {
      // Non-fatal
    }

    try {
      const propRes = await httpJson<{ proposals: Proposal[] }>(
        conn,
        "/api/proposals?status=pending&limit=50",
      );
      pendingProposals = propRes.proposals;
    } catch {
      // Agents module may be disabled
    }
  } else {
    if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
      io.stderr(`Database file not found: ${conn.dbPath}\n`);
      return 1;
    }
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      try {
        summary = core.getTodaySummary(dateKey);
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      for (const s of core.listSpaces()) {
        spaceNameById.set(s.id, s.name);
      }
      if (core.isModuleEnabled("agents")) {
        pendingProposals = core.listProposals({ status: "pending", limit: 50 });
      }
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({
      dateKey,
      source: conn.mode,
      summary,
      pendingProposals,
    });
    return 0;
  }

  const fmtTitle = (it: Pick<Item, "title" | "parentTitle">) =>
    it.parentTitle ? `${it.title} · ${it.parentTitle}` : it.title;
  const fmtSpace = (spaceId: string | null) =>
    spaceId ? ` (${spaceNameById.get(spaceId) ?? spaceId.slice(0, 8)})` : "";
  const fmtPriority = (p: ItemPriority) => (p === "none" ? "" : `[${p}] `);
  const fmtCount = (shown: number, total?: number) =>
    total !== undefined && total > shown ? `${shown} of ${total}` : String(total ?? shown);
  const pushMore = (shown: number, total?: number) => {
    if (total !== undefined && total > shown) {
      lines.push(`  … and ${total - shown} more`);
    }
  };

  const lines: string[] = [];
  lines.push(`B4Work Today — ${dateKey} (${formatHumanDateKey(dateKey)})`);
  lines.push("");

  lines.push(`Needs me (${fmtCount(summary.needsMeItems.length, summary.needsMeTotal)})`);
  if (summary.needsMeItems.length === 0) {
    lines.push("  (none)");
  } else {
    for (const it of summary.needsMeItems) {
      lines.push(
        `  - [${it.id.slice(0, 6)}] ${fmtPriority(it.priority)}${fmtTitle(it)}${fmtSpace(it.spaceId)}`,
      );
      const openQuestions = readOpenQuestions(it);
      if (openQuestions.length > 1) {
        for (const q of openQuestions) {
          lines.push(`      ↳ ${q.question}`);
          if (q.answers.length > 0) {
            const formatted = q.answers.map(
              ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
            );
            lines.push(`        Answers: ${formatted.join(", ")}`);
          }
        }
      } else {
        if (it.waitingNote) lines.push(`      ↳ ${it.waitingNote}`);
        const answers = readSuggestedAnswers(it).map(
          ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
        );
        if (answers.length > 0) lines.push(`      Answers: ${answers.join(", ")}`);
      }
      if (it.agentRef) lines.push(`      ${agentRefName(it.agentRef)}`);
      for (const link of readItemLinks(it.meta).filter(({ url }) => url !== it.agentRef)) {
        lines.push(link.title ? `      ↗ ${link.title}: ${link.url}` : `      ↗ ${link.url}`);
      }
    }
    pushMore(summary.needsMeItems.length, summary.needsMeTotal);
  }

  const upcomingProjects = summary.upcomingProjects ?? [];
  if (upcomingProjects.length > 0) {
    lines.push("");
    lines.push(`Projects (${upcomingProjects.length})`);
    for (const project of upcomingProjects) {
      const target = describeTargetDate(project.targetDate, dateKey, { style: "short" });
      const parts = [
        target.label,
        describeProjectProgress(project.doneItems, project.totalItems),
        project.dueAfterTargetCount > 0
          ? describeItemsDueAfterTarget(project.dueAfterTargetCount)
          : null,
      ].filter((part): part is string => Boolean(part));
      const label = project.projectName
        ? `${project.projectName} (${project.spaceName})`
        : project.spaceName;
      lines.push(`  - ${label} · ${parts.join(" · ")}`);
    }
  }

  const dueItems = summary.dueItems ?? [];
  if (dueItems.length > 0) {
    lines.push("");
    lines.push(`Due soon (${fmtCount(dueItems.length, summary.dueTotal)})`);
    for (const it of dueItems) {
      const dueDate = it.dueAt ? it.dueAt.slice(0, 10) : "";
      const dueBadge = dueDate ? ` [${dueDate < dateKey ? "overdue" : "due"}: ${dueDate}]` : "";
      lines.push(
        `  - [${it.id.slice(0, 6)}] ${fmtPriority(it.priority)}${fmtTitle(it)}${fmtSpace(it.spaceId)}${dueBadge}`,
      );
    }
    pushMore(dueItems.length, summary.dueTotal);
  }

  lines.push("");
  lines.push(
    `Left from earlier (${fmtCount(summary.rolloverItems.length, summary.rolloverTotal)})`,
  );
  if (summary.rolloverItems.length === 0) {
    lines.push("  (none)");
  } else {
    for (const it of summary.rolloverItems) {
      lines.push(
        `  - [${it.id.slice(0, 6)}] [${it.scheduledFor ?? "earlier"}] ${fmtTitle(it)}${fmtSpace(it.spaceId)}`,
      );
    }
    pushMore(summary.rolloverItems.length, summary.rolloverTotal);
  }

  lines.push("");
  const minutesToDo = summary.scheduledItems
    .filter((it) => !it.completedAt)
    .reduce((sum, it) => sum + (it.estimatedMinutes ?? 0), 0);
  const planHeading =
    dateKey === getLocalDateKey(new Date())
      ? "Plan for today"
      : `Plan for ${formatHumanDateKey(dateKey)}`;
  lines.push(
    `${planHeading} (${fmtCount(summary.scheduledItems.length, summary.scheduledTotal)})${
      minutesToDo > 0 ? `, ~${formatDuration(minutesToDo)} to do` : ""
    }`,
  );
  if (summary.scheduledItems.length === 0) {
    lines.push("  (none)");
  } else {
    for (const it of summary.scheduledItems) {
      const mark = it.completedAt ? "x" : " ";
      const estTag = it.estimatedMinutes !== null ? ` [~${it.estimatedMinutes}m]` : "";
      const startTime = readItemStartTime(it.meta);
      const timeTag =
        startTime && !it.title.includes(startTime)
          ? ` [${startTime}]`
          : it.daySlot
            ? ` [${it.daySlot}]`
            : "";
      const waitTag = it.waitingOn ? ` [${formatWaitingLabel(it.waitingOn)}]` : "";
      lines.push(
        `  - [${mark}] [${it.id.slice(0, 6)}] ${fmtPriority(it.priority)}${fmtTitle(it)}${fmtSpace(it.spaceId)}${estTag}${timeTag}${waitTag}`,
      );
    }
    pushMore(summary.scheduledItems.length, summary.scheduledTotal);
  }

  lines.push("");
  lines.push(`Approvals waiting (${pendingProposals.length})`);
  if (pendingProposals.length === 0) {
    lines.push("  (none)");
  } else {
    for (const prop of pendingProposals) {
      const outsideTag = prop.tainted ? " [based on text from outside]" : "";
      const who = agentName(prop.requestedBy);
      lines.push(`  - [${prop.id.slice(0, 6)}] ${prop.title} · ${who}${outsideTag}`);
    }
  }

  if (summary.waitingOnAgentItems.length > 0) {
    lines.push("");
    lines.push(
      `With agents (${fmtCount(summary.waitingOnAgentItems.length, summary.waitingOnAgentTotal)})`,
    );
    for (const it of summary.waitingOnAgentItems) {
      const refTag = it.agentRef ? ` · ${agentRefName(it.agentRef)}` : "";
      lines.push(
        `  - [${it.id.slice(0, 6)}] ${fmtPriority(it.priority)}${fmtTitle(it)}${fmtSpace(it.spaceId)}${refTag}`,
      );
      if (it.waitingNote) lines.push(`      ↳ ${it.waitingNote}`);
      for (const link of readItemLinks(it.meta).filter(({ url }) => url !== it.agentRef)) {
        lines.push(link.title ? `      ↗ ${link.title}: ${link.url}` : `      ↗ ${link.url}`);
      }
    }
    pushMore(summary.waitingOnAgentItems.length, summary.waitingOnAgentTotal);
  }

  if (summary.laterCount > 0) {
    lines.push("");
    lines.push(`Later: ${summary.laterCount}`);
  }

  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work add`
// ---------------------------------------------------------------------------

export interface AddCommandArgs extends CliConnectionArgs {
  rawText: string;
  spaceFlag?: string;
  projectFlag?: string;
  todayFlag?: boolean;
  priorityFlag?: string;
  json?: boolean;
  todayKeyOverride?: string;
}

export async function runAddCommand(args: AddCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const rawText = args.rawText.trim();
  if (!rawText) {
    io.stderr(
      'Usage: b4work add "<text>" [--space <name|none>] [--project <name|id>] [--today] [--priority <p>] [--json] [--db <path>]\n',
    );
    return 1;
  }

  let explicitPriority: ItemPriority | undefined;
  if (args.priorityFlag !== undefined) {
    const normalized = normalizePriorityArg(args.priorityFlag);
    if (!normalized) {
      io.stderr(
        `Invalid --priority "${args.priorityFlag}". Use none|low|medium|high|urgent or p1..p4.\n`,
      );
      return 1;
    }
    explicitPriority = normalized;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const todayKey = args.todayKeyOverride ?? getLocalDateKey(new Date());

  const runWithSpaces = async (
    spaces: Array<{ id: string; slug: string; name: string; archivedAt: string | null }>,
    projects: Array<{
      id: string;
      spaceId: string;
      slug: string;
      name: string;
      archivedAt: string | null;
    }>,
    labels: Array<{ id: string; name: string; spaceId: string | null }>,
    allowAgent: boolean,
    createFn: (payload: {
      title: string;
      type: "task" | "intake";
      spaceId: string | null;
      projectId?: string | null;
      labelIds?: string[];
      scheduledFor: string | null;
      startTime?: string | null;
      dueAt?: string | null;
      estimatedMinutes?: number | null;
      daySlot?: "morning" | "afternoon" | "evening" | null;
      repeatRule?: RepeatRule | null;
      priority: ItemPriority;
      waitingOn: "me" | "agent" | "other" | "date" | null;
      waitingNote?: string | null;
      meta?: Record<string, unknown>;
    }) => Promise<Item>,
  ): Promise<number> => {
    const activeSpaces = spaces.filter((s) => s.archivedAt === null);
    let explicitSpace: { id: string; slug: string; name: string } | null = null;
    let explicitNoSpace = false;
    if (args.spaceFlag !== undefined) {
      const trimmedFlag = args.spaceFlag.trim();
      const needle = trimmedFlag.toLowerCase();
      const matched = spaces.find(
        (s) =>
          s.slug.toLowerCase() === needle ||
          s.name.toLowerCase() === needle ||
          s.id === trimmedFlag,
      );
      if (matched) {
        if (matched.archivedAt !== null) {
          io.stderr(`The Space "${matched.name}" is archived. Unarchive it first.\n`);
          return 1;
        }
        explicitSpace = matched;
      } else if (needle === "none") {
        explicitNoSpace = true;
      } else {
        io.stderr(`${formatSpaceNotFound(args.spaceFlag, activeSpaces, { allowNone: true })}\n`);
        return 1;
      }
    }

    let explicitProject: { id: string; spaceId: string; name: string } | null = null;
    if (args.projectFlag !== undefined) {
      const trimmedProj = args.projectFlag.trim();
      const projNeedle = trimmedProj.toLowerCase();
      if (projNeedle !== "none") {
        if (explicitNoSpace) {
          io.stderr("Items without a Space cannot belong to a project. Leave out --space none.\n");
          return 1;
        }
        const candidates = explicitSpace
          ? projects.filter((p) => p.spaceId === explicitSpace?.id)
          : projects;
        const byId = candidates.filter(
          (p) => p.id === trimmedProj || (trimmedProj.length >= 6 && p.id.startsWith(trimmedProj)),
        );
        const byName = candidates.filter(
          (p) => p.slug.toLowerCase() === projNeedle || p.name.toLowerCase() === projNeedle,
        );
        let matched: (typeof projects)[number] | undefined;
        if (byId.length === 1) {
          matched = byId[0];
        } else if (byId.length > 1) {
          io.stderr(
            `Several projects match "${args.projectFlag}". Give more characters of the ID.\n`,
          );
          return 1;
        } else if (new Set(byName.map((p) => p.spaceId)).size > 1) {
          io.stderr(
            `Several Spaces have a project called "${args.projectFlag}". Pass --space <name>.\n`,
          );
          return 1;
        } else {
          matched = byName.find((p) => p.archivedAt === null) ?? byName[0];
        }
        if (!matched) {
          const names = candidates
            .filter((p) => p.archivedAt === null)
            .map((p) => p.name)
            .join(", ");
          const where = explicitSpace ? ` in ${explicitSpace.name}` : "";
          io.stderr(
            `There is no project called "${args.projectFlag}"${where}.${names ? ` Available projects: ${names}.` : ""}\n`,
          );
          return 1;
        }
        explicitProject = matched;
        if (!explicitSpace) {
          const owningSpace = spaces.find((s) => s.id === matched.spaceId);
          if (owningSpace) {
            if (owningSpace.archivedAt !== null) {
              io.stderr(`The Space "${owningSpace.name}" is archived. Unarchive it first.\n`);
              return 1;
            }
            explicitSpace = owningSpace;
          }
        }
      }
    }

    const scopedLabels = explicitNoSpace
      ? labels.filter((l) => l.spaceId === null)
      : explicitSpace
        ? labels.filter((l) => l.spaceId === null || l.spaceId === explicitSpace.id)
        : labels;

    const parsed = parseQuickCapture(rawText, todayKey, activeSpaces, scopedLabels, {
      allowAgent,
      defaultSpaceId: explicitSpace?.id ?? null,
    });
    const spaceId: string | null = explicitNoSpace
      ? null
      : (explicitSpace?.id ?? parsed.spaceId ?? null);
    const spaceName: string | null = explicitNoSpace
      ? null
      : (explicitSpace?.name ?? parsed.spaceName ?? null);
    const projectId: string | null | undefined =
      explicitProject && explicitProject.spaceId === spaceId ? explicitProject.id : undefined;
    const projectName: string | null =
      explicitProject && explicitProject.spaceId === spaceId ? explicitProject.name : null;

    // Filter out any parsed Space-scoped labels that don't belong to the final resolved spaceId
    const labelById = new Map(labels.map((l) => [l.id, l]));
    const labelIds = parsed.labelIds.filter((lid) => {
      const lbl = labelById.get(lid);
      return lbl && (lbl.spaceId === null || lbl.spaceId === spaceId);
    });
    const labelNames = labelIds
      .map((lid) => labelById.get(lid)?.name)
      .filter((n): n is string => Boolean(n));

    const scheduledFor = args.todayFlag ? todayKey : (parsed.scheduledFor ?? null);
    const startTime = parsed.startTime ?? null;
    const dueAt = parsed.dueAt ?? null;
    const estimatedMinutes = parsed.estimatedMinutes ?? null;
    const daySlot = parsed.daySlot ?? null;
    const repeatRule = parsed.repeatRule ?? null;
    const priority: ItemPriority = explicitPriority ?? parsed.priority ?? "none";
    const waitingOn = parsed.waitingOn ?? null;
    const waitingNote = parsed.waitingNote ?? null;
    const meta =
      parsed.links.length > 0
        ? {
            links: parsed.links.map((link) => ({
              id: randomUUID().slice(0, 12),
              url: link.url,
              title: link.title,
              kind: link.kind,
            })),
          }
        : undefined;
    const type: "task" | "intake" = spaceId || scheduledFor ? "task" : "intake";

    const payload = {
      title: parsed.title,
      type,
      spaceId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(labelIds.length > 0 ? { labelIds } : {}),
      scheduledFor,
      ...(startTime ? { startTime } : {}),
      ...(dueAt ? { dueAt } : {}),
      ...(estimatedMinutes !== null ? { estimatedMinutes } : {}),
      ...(daySlot ? { daySlot } : {}),
      ...(repeatRule ? { repeatRule } : {}),
      priority,
      waitingOn,
      ...(waitingNote ? { waitingNote } : {}),
      ...(meta ? { meta } : {}),
    };
    const checked = CreateItemInputSchema.safeParse(payload);
    if (!checked.success) {
      const msg = describeValidationError("Invalid item.", checked.error.issues);
      io.stderr(`Invalid item: ${msg}\n`);
      return 1;
    }

    const item = await createFn({
      title: checked.data.title,
      type,
      spaceId,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(labelIds.length > 0 ? { labelIds } : {}),
      scheduledFor,
      ...(startTime ? { startTime } : {}),
      ...(dueAt ? { dueAt } : {}),
      ...(estimatedMinutes !== null ? { estimatedMinutes } : {}),
      ...(daySlot ? { daySlot } : {}),
      ...(repeatRule ? { repeatRule } : {}),
      priority,
      waitingOn,
      ...(waitingNote ? { waitingNote } : {}),
      ...(meta ? { meta } : {}),
    });

    if (args.json) {
      io.json({ item, source: conn.mode, warnings: parsed.warnings });
      return 0;
    }

    const dest = spaceName ?? (type === "intake" ? "Intake" : "No Space");
    const extras: string[] = [dest];
    if (projectName) extras.push(projectName);
    const savedStartTime = readItemStartTime(item.meta);
    for (const ln of labelNames) extras.push(`#${ln}`);
    if (item.scheduledFor) {
      extras.push(savedStartTime ? `${item.scheduledFor} ${savedStartTime}` : item.scheduledFor);
    } else if (savedStartTime) {
      extras.push(`at ${savedStartTime}`);
    }
    if (item.dueAt) extras.push(`due:${item.dueAt.slice(0, 10)}`);
    if (item.estimatedMinutes !== null) extras.push(`~${item.estimatedMinutes}m`);
    if (item.daySlot) extras.push(`@${item.daySlot}`);
    if (item.repeatRule) extras.push(formatRepeatRuleLabel(item.repeatRule));
    if (item.priority !== "none") extras.push(item.priority);
    if (item.waitingOn) {
      extras.push(
        item.waitingOn === "other" && item.waitingNote
          ? `waiting for ${item.waitingNote}`
          : `@${item.waitingOn}`,
      );
    }
    for (const link of readItemLinks(item.meta)) {
      extras.push(shortAddress(link.url));
    }
    io.stdout(`Added [${item.id.slice(0, 6)}] "${item.title}" [${extras.join(" · ")}]\n`);
    for (const warning of parsed.warnings) {
      io.stderr(`Note: ${warning.reason}\n`);
    }
    for (const tag of findUnmatchedHashTags(rawText, item.title)) {
      io.stderr(`Note: ${tag} didn't match any Space or label, so it stayed in the title.\n`);
    }
    return 0;
  };

  if (conn.mode === "http") {
    try {
      const [spacesRes, labelsRes] = await Promise.all([
        httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces"),
        httpJson<{ labels: Array<{ id: string; name: string; spaceId: string | null }> }>(
          conn,
          "/api/labels",
        ).catch(() => ({ labels: [] })),
      ]);
      const spaces = spacesRes.spaces.map((s) => ({
        id: s.space.id,
        slug: s.space.slug,
        name: s.space.name,
        archivedAt: s.space.archivedAt,
      }));
      const projects = spacesRes.spaces.flatMap((s) =>
        (s.projects ?? []).map((p) => ({
          id: p.id,
          spaceId: p.spaceId,
          slug: p.slug,
          name: p.name,
          archivedAt: p.archivedAt,
        })),
      );
      const allowAgent = conn.nonDisabledModules
        ? conn.nonDisabledModules.includes("agents")
        : true;
      return await runWithSpaces(
        spaces,
        projects,
        labelsRes.labels,
        allowAgent,
        async (payload) => {
          const created = await httpJson<{ item: Item }>(conn, "/api/items", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          return created.item;
        },
      );
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const core = openCoreForCli(conn.dbPath, io);
  if (!core) return 1;
  try {
    const spaces = core
      .listSpaces()
      .map((s) => ({ id: s.id, slug: s.slug, name: s.name, archivedAt: s.archivedAt }));
    const projects = spaces.flatMap((s) =>
      core.listProjects(s.id, { includeArchived: true, includeClosed: true }).map((p) => ({
        id: p.id,
        spaceId: p.spaceId,
        slug: p.slug,
        name: p.name,
        archivedAt: p.archivedAt,
      })),
    );
    const labels = core.listLabels().map((l) => ({ id: l.id, name: l.name, spaceId: l.spaceId }));
    const allowAgent = core.isModuleEnabled("agents");
    return await runWithSpaces(spaces, projects, labels, allowAgent, async (payload) =>
      core.createItem(payload, { actor: { type: "user", id: "cli" } }),
    );
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    core.close();
  }
}

// ---------------------------------------------------------------------------
// Shared CLI Helpers for v0.8c Power Commands (`search`, `inbox`, `done`, `focus`)
// ---------------------------------------------------------------------------

async function assertHttpModuleEnabled(
  conn: CliConnectionInfo,
  moduleId: ModuleId,
  options: { perSpaceFlagHint?: string } = {},
): Promise<void> {
  if (Array.isArray(conn.enabledModules)) {
    if (!conn.enabledModules.includes(moduleId)) {
      if (
        options.perSpaceFlagHint &&
        Array.isArray(conn.nonDisabledModules) &&
        conn.nonDisabledModules.includes(moduleId)
      ) {
        throw new Error(
          formatModuleDisabledMessage(moduleId, {
            perSpace: true,
            perSpaceFlagHint: options.perSpaceFlagHint,
          }),
        );
      }
      throw new Error(formatModuleDisabledMessage(moduleId));
    }
    return;
  }
  const modRes = await httpJson<{
    modules: Array<{ manifest: { id: string }; effectiveEnabled: boolean; globalMode?: string }>;
  }>(conn, "/api/modules");
  const mod = modRes.modules.find((m) => m.manifest.id === moduleId);
  if (mod && !mod.effectiveEnabled) {
    if (options.perSpaceFlagHint && mod.globalMode === "per_space") {
      throw new Error(
        formatModuleDisabledMessage(moduleId, {
          perSpace: true,
          perSpaceFlagHint: options.perSpaceFlagHint,
        }),
      );
    }
    throw new Error(formatModuleDisabledMessage(moduleId));
  }
}

async function resolveItemByIdOrPrefix(
  conn: CliConnectionInfo,
  rawIdOrPrefix: string,
  io: CliIo,
  openCore?: B4WorkCore,
  options: { includeArchived?: boolean } = {},
): Promise<Item | null> {
  const trimmed = rawIdOrPrefix.trim();
  if (trimmed.length < 6) {
    io.stderr("Give at least the first 6 characters of an item's ID.\n");
    return null;
  }
  const parsed = ItemIdPrefixSchema.safeParse(trimmed);
  if (!parsed.success) {
    io.stderr(`No item starts with "${rawIdOrPrefix}".\n`);
    return null;
  }
  const needle = parsed.data;
  const needleLower = needle.toLowerCase();
  const includeArchived = Boolean(options.includeArchived);
  let matches: Item[];
  let total: number;

  if (conn.mode === "http") {
    const res = await httpJson<{ items: Item[]; total: number }>(
      conn,
      `/api/items?idPrefix=${encodeURIComponent(needle)}&includeCompleted=true${includeArchived ? "&includeArchived=true" : ""}&limit=10`,
    );
    // Guard against older pre-v0.8 daemons that ignore the `idPrefix` query param and return unfiltered items!
    const hasNonMatchingRow = res.items.some((it) => !it.id.toLowerCase().startsWith(needleLower));
    if (hasNonMatchingRow) {
      io.stderr(
        "The running B4Work server is older than this CLI. Restart B4Work and try again.\n",
      );
      return null;
    }
    matches = res.items.filter((it) => it.id.toLowerCase().startsWith(needleLower));
    total = matches.length < res.items.length ? matches.length : res.total;
  } else {
    const core = openCore ?? openCoreForCli(conn.dbPath, io);
    if (!core) return null;
    try {
      matches = core.listItems({
        idPrefix: needle,
        includeCompleted: true,
        includeArchived,
        limit: 10,
      });
      total = core.countItems({ idPrefix: needle, includeCompleted: true, includeArchived });
    } finally {
      if (!openCore) core.close();
    }
  }

  if (matches.length === 0) {
    io.stderr(`No ${includeArchived ? "" : "active "}item starts with "${rawIdOrPrefix}".\n`);
    return null;
  }

  const exact = matches.find((it) => it.id.toLowerCase() === needleLower);
  if (exact) return exact;
  if (matches.length === 1) return matches[0] ?? null;

  io.stderr(`${total} items start with "${rawIdOrPrefix}":\n`);
  for (const it of matches) {
    const mark = it.completedAt ? "x" : " ";
    io.stderr(`  - [${mark}] ${it.id}  ${it.title}\n`);
  }
  if (total > matches.length) {
    io.stderr(`  …and ${total - matches.length} more. Give more of the ID.\n`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// `b4work search ["<query>"] [--space <name|none>] [--type item|page] [--open|--done] [--priority ...] [--waiting ...] [--limit N] [--json]`
// ---------------------------------------------------------------------------

const VALID_SEARCH_WAITING = new Set<SearchWaitingFilter>([
  "me",
  "agent",
  "other",
  "date",
  "any",
  "none",
]);

export interface SearchCommandArgs extends CliConnectionArgs {
  query?: string;
  spaceFlag?: string;
  entityType?: SearchEntityFilter;
  status?: SearchStatusFilter;
  open?: boolean;
  done?: boolean;
  priority?: string;
  waitingOn?: string;
  limit?: number;
  json?: boolean;
}

export async function runSearchCommand(args: SearchCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const rawQuery = (args.query ?? "").trim();

  if (args.open && args.done) {
    io.stderr("Cannot combine --open and --done on `b4work search`.\n");
    return 1;
  }

  let explicitStatus: SearchStatusFilter | undefined;
  if (args.open) {
    if (args.status !== undefined && args.status !== "open" && args.status !== "all") {
      io.stderr("Cannot combine --open with conflicting status filter.\n");
      return 1;
    }
    explicitStatus = "open";
  } else if (args.done) {
    if (args.status !== undefined && args.status !== "done" && args.status !== "all") {
      io.stderr("Cannot combine --done with conflicting status filter.\n");
      return 1;
    }
    explicitStatus = "done";
  } else if (args.status !== undefined) {
    const lowerStatus = args.status.trim().toLowerCase();
    if (lowerStatus !== "all" && lowerStatus !== "open" && lowerStatus !== "done") {
      io.stderr(`Invalid status "${args.status}". Expected: all, open, or done.\n`);
      return 1;
    }
    explicitStatus = lowerStatus;
  }

  let explicitEntityType: SearchEntityFilter | undefined;
  if (args.entityType !== undefined) {
    const lowerType = args.entityType.trim().toLowerCase();
    if (
      lowerType !== "all" &&
      lowerType !== "item" &&
      lowerType !== "page" &&
      lowerType !== "habit"
    ) {
      io.stderr(`Invalid --type "${args.entityType}". Expected: item, page, or habit.\n`);
      return 1;
    }
    explicitEntityType = lowerType;
  }

  let explicitPriority: ItemPriority | undefined;
  if (args.priority !== undefined) {
    const normalized = normalizePriorityArg(args.priority);
    if (!normalized) {
      io.stderr(
        `Invalid --priority "${args.priority}". Expected: urgent, high, medium, low, or none (or p1..p4).\n`,
      );
      return 1;
    }
    explicitPriority = normalized;
  }

  let explicitWaitingOn: SearchWaitingFilter | undefined;
  if (args.waitingOn !== undefined) {
    const lowerWaiting = args.waitingOn.trim().toLowerCase() as SearchWaitingFilter;
    if (!VALID_SEARCH_WAITING.has(lowerWaiting)) {
      io.stderr(
        `Invalid --waiting "${args.waitingOn}". Expected: me, agent, other, date, any, or none.\n`,
      );
      return 1;
    }
    explicitWaitingOn = lowerWaiting;
  }

  const limit = args.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    io.stderr(`Invalid --limit "${limit}". Expected an integer between 1 and 100.\n`);
    return 1;
  }

  const hasCliFilter =
    args.spaceFlag !== undefined ||
    (explicitEntityType !== undefined && explicitEntityType !== "all") ||
    (explicitStatus !== undefined && explicitStatus !== "all") ||
    explicitPriority !== undefined ||
    explicitWaitingOn !== undefined;

  if (!rawQuery && !hasCliFilter) {
    io.stderr(
      'Usage: b4work search ["<query>"] [--space <name|none>] [--type item|page|habit] [--open|--done] [--priority urgent|high|medium|low|none] [--waiting me|agent|other|date|any|none] [--limit N] [--json]\n',
    );
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  const resolveExplicitSpaceFlag = (
    spaces: ReadonlyArray<{ id: string; slug: string; name: string }>,
  ): { ok: true; spaceId: string | null | undefined } | { ok: false } => {
    if (args.spaceFlag === undefined) return { ok: true, spaceId: undefined };
    const trimmed = args.spaceFlag.trim();
    const needle = trimmed.toLowerCase();
    const matched = spaces.find(
      (s) => s.slug.toLowerCase() === needle || s.name.toLowerCase() === needle || s.id === trimmed,
    );
    if (matched) {
      return { ok: true, spaceId: matched.id };
    }
    if (needle === "none" || needle === "intake" || needle === "personal") {
      return { ok: true, spaceId: null };
    }
    io.stderr(`${formatSpaceNotFound(args.spaceFlag, spaces, { allowNone: true })}\n`);
    return { ok: false };
  };

  let results: SearchResult[];
  let textQuery = rawQuery;
  let finalSpaceId: string | null | undefined;
  let finalSpaceIds: Array<string | null> | undefined;
  let finalEntityType: SearchEntityFilter | undefined;
  let finalStatus: SearchStatusFilter | undefined;
  let finalStatusGroups: StatusGroup[] | undefined;
  let finalPriority: ItemPriority | undefined;
  let finalPriorities: ItemPriority[] | undefined;
  let finalWaitingOn: SearchWaitingFilter | undefined;
  let finalWaitingOnList: SearchWaitingFilter[] | undefined;
  let finalLabelId: string | undefined;
  let finalLabelIds: string[] | undefined;
  let finalNoLabel = false;
  let finalPlanned: PlannedWindow[] | undefined;
  let finalDueWindows: DueWindow[] | undefined;
  let finalEstimates: EstimateFilter[] | undefined;
  let finalCreatedWindow: Exclude<ActivityWindow, "any"> | undefined;
  let finalUpdatedWindow: Exclude<UpdatedWindow, "any"> | undefined;
  let finalCompletedWindow: Exclude<ActivityWindow, "any"> | undefined;
  let finalBlockedState: Exclude<BlockedState, "all"> | undefined;
  const spaceNameById = new Map<string, string>();
  const labelNameById = new Map<string, string>();

  const computeEffectiveQuery = (
    spaces: ReadonlyArray<{ id: string; slug: string; name: string }>,
    labels: ReadonlyArray<{ id: string; name: string; spaceId: string | null }>,
    allowAgent: boolean,
    allowPages: boolean,
    allowHabits: boolean,
  ): boolean => {
    for (const s of spaces) spaceNameById.set(s.id, s.name);
    for (const l of labels) labelNameById.set(l.id, l.name);

    const resolvedSpace = resolveExplicitSpaceFlag(spaces);
    if (!resolvedSpace.ok) return false;
    const explicitSpaceId = resolvedSpace.spaceId;

    const scopedLabels =
      explicitSpaceId !== undefined
        ? labels.filter((l) => l.spaceId === null || l.spaceId === explicitSpaceId)
        : labels;

    const parsed = parseSearchQuery(rawQuery, spaces, scopedLabels, {
      allowAgent,
      allowPages,
      allowHabits,
    });

    textQuery = parsed.textQuery;
    finalSpaceId = explicitSpaceId !== undefined ? explicitSpaceId : parsed.spaceId;
    finalSpaceIds = explicitSpaceId !== undefined ? [explicitSpaceId] : parsed.spaceIds;
    finalEntityType =
      explicitEntityType !== undefined && explicitEntityType !== "all"
        ? explicitEntityType
        : parsed.entityType;
    finalStatus =
      explicitStatus !== undefined && explicitStatus !== "all" ? explicitStatus : parsed.status;
    finalStatusGroups = parsed.statusGroups;
    finalPriority = explicitPriority ?? parsed.priority;
    finalPriorities = explicitPriority ? [explicitPriority] : parsed.priorities;
    finalWaitingOn = explicitWaitingOn ?? parsed.waitingOn;
    finalWaitingOnList = explicitWaitingOn ? [explicitWaitingOn] : parsed.waitingOnList;
    finalLabelId = parsed.labelId;
    finalLabelIds = parsed.labelIds;
    finalNoLabel = Boolean(parsed.noLabel);
    finalPlanned = parsed.planned;
    finalDueWindows = parsed.dueWindows;
    finalEstimates = parsed.estimates;
    finalCreatedWindow = parsed.createdWindow;
    finalUpdatedWindow = parsed.updatedWindow;
    finalCompletedWindow = parsed.completedWindow;
    finalBlockedState = parsed.blockedState;
    return true;
  };

  if (conn.mode === "http") {
    try {
      const [spacesRes, labelsRes] = await Promise.all([
        args.spaceFlag !== undefined
          ? httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces")
          : httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces").catch(() => ({
              spaces: [] as SpaceWithMeta[],
            })),
        httpJson<{ labels: Label[] }>(conn, "/api/labels").catch(() => ({
          labels: [] as Label[],
        })),
      ]);
      const spaceOpts = spacesRes.spaces.map((s) => ({
        id: s.space.id,
        slug: s.space.slug,
        name: s.space.name,
      }));
      const labelOpts = labelsRes.labels.map((l) => ({
        id: l.id,
        name: l.name,
        spaceId: l.spaceId,
      }));
      const allowAgent = conn.nonDisabledModules
        ? conn.nonDisabledModules.includes("agents")
        : true;
      const allowPages = conn.nonDisabledModules ? conn.nonDisabledModules.includes("pages") : true;
      const allowHabits = conn.nonDisabledModules
        ? conn.nonDisabledModules.includes("habits")
        : true;

      if (!computeEffectiveQuery(spaceOpts, labelOpts, allowAgent, allowPages, allowHabits)) {
        return 1;
      }

      const qs = new URLSearchParams();
      qs.set("q", textQuery);
      qs.set("limit", String(limit));
      if (finalSpaceIds && finalSpaceIds.length > 0) {
        qs.set("spaceId", finalSpaceIds.map((s) => (s === null ? "null" : s)).join(","));
      }
      if (finalEntityType && finalEntityType !== "all") {
        qs.set("entityType", finalEntityType);
      }
      if (finalStatus && finalStatus !== "all") {
        qs.set("status", finalStatus);
      }
      if (finalStatusGroups && finalStatusGroups.length > 0) {
        qs.set("statusGroup", finalStatusGroups.join(","));
      }
      if (finalPriorities && finalPriorities.length > 0) {
        qs.set("priority", finalPriorities.join(","));
      }
      if (finalWaitingOnList && finalWaitingOnList.length > 0) {
        qs.set("waitingOn", finalWaitingOnList.join(","));
      }
      if (finalLabelIds && finalLabelIds.length > 1) {
        qs.set("labelIds", finalLabelIds.join(","));
      } else if (finalLabelId) {
        qs.set("labelId", finalLabelId);
      }
      if (finalNoLabel) qs.set("noLabel", "true");
      if (finalPlanned && finalPlanned.length > 0) qs.set("planned", finalPlanned.join(","));
      if (finalDueWindows && finalDueWindows.length > 0) {
        qs.set("dueWindow", finalDueWindows.join(","));
      }
      if (finalEstimates && finalEstimates.length > 0) qs.set("estimate", finalEstimates.join(","));
      if (finalCreatedWindow) qs.set("createdWindow", finalCreatedWindow);
      if (finalUpdatedWindow) qs.set("updatedWindow", finalUpdatedWindow);
      if (finalCompletedWindow) qs.set("completedWindow", finalCompletedWindow);
      if (finalBlockedState) qs.set("blockedState", finalBlockedState);

      const res = await httpJson<{ query?: string; results: SearchResult[] }>(
        conn,
        `/api/search?${qs.toString()}`,
      );
      results = res.results;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const spaceOpts = core.listSpaces().map((s) => ({ id: s.id, slug: s.slug, name: s.name }));
      const labelOpts = core
        .listLabels()
        .map((l) => ({ id: l.id, name: l.name, spaceId: l.spaceId }));
      const effectiveMods = core.listEffectiveModules();
      const allowAgent =
        (effectiveMods.find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled") !==
        "disabled";
      const allowPages =
        (effectiveMods.find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled") !==
        "disabled";
      const allowHabits =
        (effectiveMods.find((m) => m.manifest.id === "habits")?.globalMode ?? "disabled") !==
        "disabled";

      if (!computeEffectiveQuery(spaceOpts, labelOpts, allowAgent, allowPages, allowHabits)) {
        return 1;
      }

      results = core.search(textQuery, {
        limit,
        ...(finalSpaceIds && finalSpaceIds.length > 0 ? { spaceIds: finalSpaceIds } : {}),
        ...(finalEntityType ? { entityType: finalEntityType } : {}),
        ...(finalStatus ? { status: finalStatus } : {}),
        ...(finalStatusGroups && finalStatusGroups.length > 0
          ? { statusGroups: finalStatusGroups }
          : {}),
        ...(finalPriorities && finalPriorities.length > 0 ? { priorities: finalPriorities } : {}),
        ...(finalWaitingOnList && finalWaitingOnList.length > 0
          ? { waitingOnList: finalWaitingOnList }
          : {}),
        ...(finalLabelIds && finalLabelIds.length > 0
          ? { labelIds: finalLabelIds }
          : finalLabelId
            ? { labelId: finalLabelId }
            : {}),
        ...(finalNoLabel ? { noLabel: true } : {}),
        ...(finalPlanned && finalPlanned.length > 0 ? { planned: finalPlanned } : {}),
        ...(finalDueWindows && finalDueWindows.length > 0 ? { dueWindows: finalDueWindows } : {}),
        ...(finalEstimates && finalEstimates.length > 0 ? { estimates: finalEstimates } : {}),
        ...(finalCreatedWindow ? { createdWindow: finalCreatedWindow } : {}),
        ...(finalUpdatedWindow ? { updatedWindow: finalUpdatedWindow } : {}),
        ...(finalCompletedWindow ? { completedWindow: finalCompletedWindow } : {}),
        ...(finalBlockedState ? { blockedState: finalBlockedState } : {}),
      });
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  const activeFilters = {
    ...(finalSpaceId !== undefined ? { spaceId: finalSpaceId } : {}),
    ...(finalEntityType && finalEntityType !== "all" ? { entityType: finalEntityType } : {}),
    ...(finalStatus && finalStatus !== "all" ? { status: finalStatus } : {}),
    ...(finalPriority ? { priority: finalPriority } : {}),
    ...(finalWaitingOn ? { waitingOn: finalWaitingOn } : {}),
    ...(finalLabelId ? { labelId: finalLabelId } : {}),
    ...(finalLabelIds && finalLabelIds.length > 0 ? { labelIds: finalLabelIds } : {}),
  };

  if (args.json) {
    io.json({
      query: textQuery,
      rawQuery,
      filters: activeFilters,
      source: conn.mode,
      results,
    });
    return 0;
  }

  const activeFilterTags: string[] = [];
  if (finalSpaceId !== undefined) {
    activeFilterTags.push(
      finalSpaceId === null
        ? "space:No Space"
        : `space:${spaceNameById.get(finalSpaceId) ?? finalSpaceId.slice(0, 8)}`,
    );
  }
  if (finalEntityType && finalEntityType !== "all") {
    activeFilterTags.push(`type:${finalEntityType}`);
  }
  if (finalStatus && finalStatus !== "all") {
    activeFilterTags.push(`status:${finalStatus}`);
  }
  if (finalPriority) activeFilterTags.push(`priority:${finalPriority}`);
  if (finalWaitingOn) activeFilterTags.push(`waiting:${finalWaitingOn}`);
  if (finalLabelId) {
    const lblName = labelNameById.get(finalLabelId);
    activeFilterTags.push(lblName ? `#${lblName}` : `label:${finalLabelId.slice(0, 6)}`);
  }

  const headerScope =
    textQuery && activeFilterTags.length > 0
      ? `"${textQuery}" [${activeFilterTags.join(" · ")}]`
      : textQuery
        ? `"${textQuery}"`
        : `[${activeFilterTags.join(" · ")}]`;

  const fmtSpace = (spaceId: string | null, spaceArchived?: boolean) => {
    if (!spaceId) return "";
    const name = spaceNameById.get(spaceId) ?? spaceId.slice(0, 8);
    return spaceArchived ? ` (${name}, archived)` : ` (${name})`;
  };
  const lines: string[] = [];
  lines.push(`B4Work Search — ${headerScope} (${countOf(results.length, "result")})`);
  if (results.length === 0) {
    lines.push("  Nothing found");
  } else {
    for (const r of results) {
      if (r.entityType === "item") {
        const mark = r.completed ? "x" : " ";
        const prioTag = r.priority && r.priority !== "none" ? ` [${r.priority}]` : "";
        const waitTag = r.waitingOn ? ` [${formatWaitingLabel(r.waitingOn)}]` : "";
        const titleWithParent = r.parentTitle ? `${r.title} · ${r.parentTitle}` : r.title;
        lines.push(
          `  - [${mark}] [${r.id.slice(0, 6)}] [item]${prioTag} ${titleWithParent}${fmtSpace(r.spaceId, r.spaceArchived)}${waitTag}`,
        );
      } else if (r.entityType === "habit") {
        const archTag = r.archived ? " [archived]" : "";
        lines.push(`  - [${r.id.slice(0, 6)}] [habit] ${r.title}${fmtSpace(r.spaceId)}${archTag}`);
      } else {
        lines.push(
          `  - [${r.id.slice(0, 6)}] [page] ${r.title}${fmtSpace(r.spaceId, r.spaceArchived)}`,
        );
      }
      if (r.snippet) {
        const prefix =
          r.matchSource === "comment"
            ? "In a comment: "
            : r.matchSource === "habit_note" && r.dateKey
              ? `${formatHumanDateKey(r.dateKey)}: `
              : "";
        lines.push(`      ${prefix}${r.snippet}`);
      }
    }
  }
  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work inbox [--later] [--json]`
// ---------------------------------------------------------------------------

export interface InboxCommandArgs extends CliConnectionArgs {
  later?: boolean;
  json?: boolean;
}

export async function runInboxCommand(args: InboxCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const later = Boolean(args.later);

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  let items: Item[];
  const spaceNameById = new Map<string, string>();

  if (conn.mode === "http") {
    try {
      await assertHttpModuleEnabled(conn, "intake");
      if (!later) {
        const res = await httpJson<{ items: Item[] }>(
          conn,
          "/api/items?spaceId=null&type=intake&includeCompleted=false&limit=200",
        );
        items = res.items;
      } else {
        const [personalRes, waitingRes] = await Promise.all([
          httpJson<{ items: Item[] }>(
            conn,
            "/api/items?spaceId=null&type=task&unscheduled=true&includeCompleted=false&limit=200",
          ),
          httpJson<{ items: Item[] }>(
            conn,
            "/api/items?waitingOn=date&includeCompleted=false&limit=200",
          ),
        ]);
        const byId = new Map<string, Item>();
        for (const it of [...personalRes.items, ...waitingRes.items]) {
          if (!byId.has(it.id)) byId.set(it.id, it);
        }
        items = Array.from(byId.values());
      }
      try {
        const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
        for (const s of spacesRes.spaces) spaceNameById.set(s.space.id, s.space.name);
      } catch {
        // Non-fatal
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
      io.stderr(`Database file not found: ${conn.dbPath}\n`);
      return 1;
    }
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      core.assertModuleEnabled("intake");
      if (!later) {
        items = core.listItems({
          spaceId: null,
          type: "intake",
          includeCompleted: false,
          limit: 200,
        });
      } else {
        const personalUnscheduled = core.listItems({
          spaceId: null,
          type: "task",
          unscheduled: true,
          includeCompleted: false,
          limit: 200,
        });
        const waitingDate = core.listItems({
          waitingOn: "date",
          includeCompleted: false,
          limit: 200,
        });
        const byId = new Map<string, Item>();
        for (const it of [...personalUnscheduled, ...waitingDate]) {
          if (!byId.has(it.id)) byId.set(it.id, it);
        }
        items = Array.from(byId.values());
      }
      for (const s of core.listSpaces()) spaceNameById.set(s.id, s.name);
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({ view: later ? "later" : "intake", source: conn.mode, items });
    return 0;
  }

  const fmtSpace = (spaceId: string | null) =>
    spaceId ? ` (${spaceNameById.get(spaceId) ?? spaceId.slice(0, 8)})` : "";
  const fmtPriority = (p: ItemPriority) => (p === "none" ? "" : `[${p}] `);
  const lines: string[] = [];
  lines.push(`${later ? "B4Work Later" : "B4Work Intake"} (${items.length})`);
  if (items.length === 0) {
    lines.push("  (empty)");
  } else {
    for (const it of items) {
      const titleWithParent = it.parentTitle ? `${it.title} · ${it.parentTitle}` : it.title;
      lines.push(
        `  - [${it.id.slice(0, 6)}] ${fmtPriority(it.priority)}${titleWithParent}${fmtSpace(it.spaceId)}`,
      );
    }
  }
  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work done <id-or-prefix> [--reopen] [--json]`
// ---------------------------------------------------------------------------

export interface DoneCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  reopen?: boolean;
  json?: boolean;
}

export async function runDoneCommand(args: DoneCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const reopen = Boolean(args.reopen);
  const action = reopen ? "reopen" : "done";

  if (!args.idOrPrefix.trim()) {
    io.stderr("Usage: b4work done <id> [--reopen] [--json]\n");
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  let updatedItem: Item;
  let changed = true;
  let nextOccurrence: { id: string; scheduledFor: string | null; dueAt: string | null } | undefined;
  let lastOccurrence = false;

  if (conn.mode === "http") {
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io);
      if (!target) return 1;
      let reopenStatusId: string | undefined;
      if (reopen && target.completedAt === null && target.spaceId && target.statusId) {
        try {
          const spRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
          const sp = spRes.spaces.find((s) => s.space.id === target.spaceId);
          const curStatus = sp?.statuses.find((st) => st.id === target.statusId);
          if (curStatus?.group === "canceled") {
            const openFallback =
              (target.parentId !== null
                ? subtaskStatusChoices(sp?.statuses ?? []).find(
                    (st) => st.group !== "done" && st.group !== "canceled",
                  )
                : undefined) ??
              sp?.statuses.find(
                (st) => st.isDefault && st.group !== "done" && st.group !== "canceled",
              ) ??
              sp?.statuses.find((st) => st.group !== "done" && st.group !== "canceled");
            if (openFallback) reopenStatusId = openFallback.id;
          }
        } catch {
          // Best-effort canceled-status check
        }
      }
      if (
        (!reopen && target.completedAt !== null) ||
        (reopen && target.completedAt === null && !reopenStatusId)
      ) {
        updatedItem = target;
        changed = false;
      } else {
        const res = await httpJson<{
          item: Item;
          nextOccurrence?: { id: string; scheduledFor: string | null; dueAt: string | null };
          lastOccurrence?: boolean;
        }>(conn, `/api/items/${encodeURIComponent(target.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            completedAt: reopen ? null : new Date().toISOString(),
            ...(reopenStatusId ? { statusId: reopenStatusId } : {}),
            expectedVersion: target.version,
          }),
        });
        updatedItem = res.item;
        nextOccurrence = res.nextOccurrence;
        lastOccurrence = Boolean(res.lastOccurrence);
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
      io.stderr(`Database file not found: ${conn.dbPath}\n`);
      return 1;
    }
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core);
      if (!target) return 1;
      let reopenStatusId: string | undefined;
      if (reopen && target.completedAt === null && target.spaceId && target.statusId) {
        const statuses = core.listStatuses(target.spaceId);
        const curStatus = statuses.find((st) => st.id === target.statusId);
        if (curStatus?.group === "canceled") {
          const openFallback =
            (target.parentId !== null
              ? subtaskStatusChoices(statuses).find(
                  (st) => st.group !== "done" && st.group !== "canceled",
                )
              : undefined) ??
            statuses.find((st) => st.isDefault && st.group !== "done" && st.group !== "canceled") ??
            statuses.find((st) => st.group !== "done" && st.group !== "canceled");
          if (openFallback) reopenStatusId = openFallback.id;
        }
      }
      if (
        (!reopen && target.completedAt !== null) ||
        (reopen && target.completedAt === null && !reopenStatusId)
      ) {
        updatedItem = target;
        changed = false;
      } else {
        const itemEffects = createItemUpdateEffects();
        updatedItem = core.updateItem(
          target.id,
          {
            completedAt: reopen ? null : new Date().toISOString(),
            ...(reopenStatusId ? { statusId: reopenStatusId } : {}),
            expectedVersion: target.version,
          },
          { actor: { type: "user", id: "cli" }, itemEffects },
        );
        nextOccurrence = itemEffects.nextOccurrence;
        lastOccurrence = Boolean(itemEffects.lastOccurrence);
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({
      action,
      changed,
      source: conn.mode,
      item: updatedItem,
      ...(nextOccurrence ? { nextOccurrence } : {}),
      ...(lastOccurrence ? { lastOccurrence: true } : {}),
    });
    return 0;
  }

  if (!changed) {
    io.stdout(
      `[${updatedItem.id.slice(0, 6)}] "${updatedItem.title}" is already ${reopen ? "open" : "complete"}.\n`,
    );
    return 0;
  }
  if (!reopen && nextOccurrence) {
    const nextDay = nextOccurrence.scheduledFor ?? nextOccurrence.dueAt?.slice(0, 10) ?? null;
    const when = nextDay ? `for ${formatHumanDateKey(nextDay)}` : "ready";
    io.stdout(
      `Completed [${updatedItem.id.slice(0, 6)}] "${updatedItem.title}". Next one is ${when} [${nextOccurrence.id.slice(0, 6)}].\n`,
    );
    return 0;
  }
  if (!reopen && lastOccurrence) {
    io.stdout(
      `Completed [${updatedItem.id.slice(0, 6)}] "${updatedItem.title}". That was the last time.\n`,
    );
    return 0;
  }
  io.stdout(
    `${reopen ? "Reopened" : "Completed"} [${updatedItem.id.slice(0, 6)}] "${updatedItem.title}".\n`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work focus [status | start [mins=25 | --open] [--item <prefix>] [--label "..."] | pause | resume | extend [mins=10] | complete [--minutes <n>] [--note "..."] | cancel] [--json]`
// ---------------------------------------------------------------------------

export type FocusSubcommand =
  "status" | "start" | "pause" | "resume" | "extend" | "complete" | "cancel";

export interface FocusCommandArgs extends CliConnectionArgs {
  subcommand?: FocusSubcommand;
  minutes?: number;
  openEnded?: boolean;
  note?: string;
  itemIdOrPrefix?: string;
  label?: string;
  dateKey?: string;
  json?: boolean;
}

function formatActiveFocusStatusLine(active: FocusSession, nowMs: number): string {
  const state = computeFocusState(active, nowMs);
  const elapsedMin = Math.floor(state.elapsedSec / 60);
  const priorBreakMin = focusPausedMinutes(state.priorPausedMs);
  const breakSuffix = priorBreakMin > 0 ? ` · ${formatDuration(priorBreakMin)} break` : "";

  if (state.isPaused) {
    const pausedMin = Math.floor(state.currentPauseSec / 60);
    if (active.plannedMinutes === null) {
      return `Focus timer paused: "${active.label}" (${formatDuration(elapsedMin)} so far · until you stop · paused for ${formatDuration(pausedMin)})\n`;
    }
    const remainingMin = Math.max(0, active.plannedMinutes - elapsedMin);
    const tail = state.isDone
      ? "time is up"
      : `${formatDuration(remainingMin)} left of ${formatDuration(active.plannedMinutes)}`;
    return `Focus timer paused: "${active.label}" (${formatDuration(elapsedMin)} done · ${tail} · paused for ${formatDuration(pausedMin)})\n`;
  }

  if (active.plannedMinutes === null) {
    const checkInSuffix = state.needsCheckIn ? " · still focusing?" : "";
    return `Focus timer running: "${active.label}" (${formatDuration(elapsedMin)} so far · until you stop${breakSuffix}${checkInSuffix})\n`;
  }

  if (state.isDone) {
    if (state.isOvertime) {
      return `Focus timer running (time is up): "${active.label}" (${formatDuration(active.plannedMinutes)} planned · ${formatDuration(state.elapsedMinutes)} since you started${breakSuffix})\n`;
    }
    return `Focus timer running (time is up): "${active.label}" (${formatDuration(active.plannedMinutes)} planned${breakSuffix})\n`;
  }

  const remainingMin = Math.max(0, active.plannedMinutes - elapsedMin);
  return `Focus timer running: "${active.label}" (${formatDuration(elapsedMin)} done · ${formatDuration(remainingMin)} left of ${formatDuration(active.plannedMinutes)}${breakSuffix})\n`;
}

export async function runFocusCommand(args: FocusCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const subcommand: FocusSubcommand = args.subcommand ?? "status";
  const dateKey = args.dateKey ?? getLocalDateKey(new Date());
  if (!isValidCalendarDateKey(dateKey)) {
    io.stderr(`Invalid --date "${dateKey}". Expected a valid calendar date (YYYY-MM-DD).\n`);
    return 1;
  }

  if (subcommand === "start") {
    if (args.openEnded && args.minutes !== undefined) {
      io.stderr("Choose either a number of minutes or --open, not both.\n");
      return 1;
    }
    if (!args.openEnded) {
      const mins = args.minutes ?? 25;
      if (!Number.isInteger(mins) || mins < 1 || mins > 240) {
        io.stderr(
          `Invalid focus duration "${mins}". Expected an integer between 1 and 240 minutes.\n`,
        );
        return 1;
      }
    }
    if (args.label !== undefined && args.label.trim().length > 200) {
      io.stderr("Focus --label must be at most 200 characters.\n");
      return 1;
    }
  } else if (subcommand === "extend") {
    const addMins = args.minutes ?? 10;
    if (!Number.isInteger(addMins) || addMins < 1 || addMins > 120) {
      io.stderr(
        `Invalid extend duration "${addMins}". Expected an integer between 1 and 120 minutes.\n`,
      );
      return 1;
    }
  } else if (subcommand === "complete") {
    if (args.minutes !== undefined) {
      if (!Number.isInteger(args.minutes) || args.minutes < 1 || args.minutes > 240) {
        io.stderr(
          `Invalid focus duration "${args.minutes}". Expected an integer between 1 and 240 minutes.\n`,
        );
        return 1;
      }
    }
    if (args.note !== undefined && args.note.trim().length > 500) {
      io.stderr("Focus --note must be at most 500 characters.\n");
      return 1;
    }
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (
    conn.mode === "sqlite" &&
    args.explicitDbFlag &&
    (subcommand !== "start" || Boolean(args.itemIdOrPrefix)) &&
    !existsSync(conn.dbPath)
  ) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  if (conn.mode === "http") {
    try {
      await assertHttpModuleEnabled(conn, "today");

      if (subcommand === "status") {
        const data = await httpJson<{
          active: FocusSession | null;
          sessions: FocusSession[];
          todayMinutes: number;
          todaySessionsCount?: number;
          completedCount?: number;
        }>(conn, `/api/focus?date=${encodeURIComponent(dateKey)}`);
        const completedCount = data.completedCount ?? data.todaySessionsCount ?? 0;
        if (args.json) {
          io.json({
            action: "status",
            source: conn.mode,
            active: data.active,
            sessions: data.sessions,
            todayMinutes: data.todayMinutes,
            completedCount,
          });
          return 0;
        }
        if (data.active) {
          io.stdout(formatActiveFocusStatusLine(data.active, Date.now()));
        } else {
          io.stdout("No focus timer is running.\n");
        }
        io.stdout(
          `Today (${formatHumanDateKey(dateKey)}): ${formatDuration(data.todayMinutes)} focused across ${countOf(completedCount, "focus session")}.\n`,
        );
        return 0;
      }

      if (subcommand === "start") {
        let itemId: string | undefined;
        if (args.itemIdOrPrefix) {
          const target = await resolveItemByIdOrPrefix(conn, args.itemIdOrPrefix, io);
          if (!target) return 1;
          itemId = target.id;
        }
        const plannedMinutes = args.openEnded ? null : (args.minutes ?? 25);
        const res = await httpJson<{ session: FocusSession }>(conn, "/api/focus/start", {
          method: "POST",
          body: JSON.stringify({
            plannedMinutes,
            ...(itemId ? { itemId } : {}),
            ...(args.label?.trim() ? { label: args.label.trim() } : {}),
          }),
        });
        if (args.json) {
          io.json({ action: "start", source: conn.mode, session: res.session });
          return 0;
        }
        io.stdout(
          res.session.plannedMinutes === null
            ? `Started open-ended focus timer: "${res.session.label}".\n`
            : `Started ${formatDuration(res.session.plannedMinutes)} focus timer: "${res.session.label}".\n`,
        );
        return 0;
      }

      // pause | resume | extend | complete | cancel
      const statusData = await httpJson<{ active: FocusSession | null }>(
        conn,
        `/api/focus?date=${encodeURIComponent(dateKey)}`,
      );
      if (!statusData.active) {
        io.stderr("No focus timer is running.\n");
        return 1;
      }
      if (subcommand === "pause") {
        const res = await httpJson<{ session: FocusSession }>(
          conn,
          `/api/focus/${encodeURIComponent(statusData.active.id)}/pause`,
          { method: "POST", body: "{}" },
        );
        if (args.json) {
          io.json({ action: "pause", source: conn.mode, session: res.session });
          return 0;
        }
        const doneMin = Math.floor(computeFocusState(res.session, Date.now()).elapsedSec / 60);
        io.stdout(`Paused focus timer "${res.session.label}" (${formatDuration(doneMin)} done).\n`);
        return 0;
      }
      if (subcommand === "resume") {
        const res = await httpJson<{ session: FocusSession }>(
          conn,
          `/api/focus/${encodeURIComponent(statusData.active.id)}/resume`,
          { method: "POST", body: "{}" },
        );
        if (args.json) {
          io.json({ action: "resume", source: conn.mode, session: res.session });
          return 0;
        }
        io.stdout(`Resumed focus timer "${res.session.label}".\n`);
        return 0;
      }
      if (subcommand === "extend") {
        const addMinutes = args.minutes ?? 10;
        const res = await httpJson<{ session: FocusSession }>(
          conn,
          `/api/focus/${encodeURIComponent(statusData.active.id)}/extend`,
          { method: "POST", body: JSON.stringify({ addMinutes }) },
        );
        if (args.json) {
          io.json({ action: "extend", source: conn.mode, session: res.session });
          return 0;
        }
        io.stdout(
          `Extended "${res.session.label}" to ${formatDuration(res.session.plannedMinutes ?? 0)}.\n`,
        );
        return 0;
      }
      const completeBody =
        subcommand === "complete"
          ? JSON.stringify({
              ...(args.minutes !== undefined ? { actualMinutes: args.minutes } : {}),
              ...(args.note !== undefined ? { note: args.note.trim() } : {}),
            })
          : "{}";
      const res = await httpJson<{ session: FocusSession }>(
        conn,
        `/api/focus/${encodeURIComponent(statusData.active.id)}/${subcommand}`,
        { method: "POST", body: completeBody },
      );
      if (args.json) {
        io.json({ action: subcommand, source: conn.mode, session: res.session });
        return 0;
      }
      io.stdout(
        subcommand === "complete"
          ? `Finished focus timer "${res.session.label}" (${formatDuration(res.session.actualMinutes)} logged).\n`
          : `Canceled focus timer "${res.session.label}".\n`,
      );
      return 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  // SQLite mode — ALWAYS assert `today` enabled FIRST (getActiveFocusSession silently returns null when disabled!)
  const core = openCoreForCli(conn.dbPath, io);
  if (!core) return 1;
  try {
    core.assertModuleEnabled("today");
    core.checkFocusSession();

    if (subcommand === "status") {
      const active = core.getActiveFocusSession();
      const sessions = core.listFocusSessions({ dateKey });
      const summary = core.getFocusSummaryForDate(dateKey);
      if (args.json) {
        io.json({
          action: "status",
          source: conn.mode,
          active,
          sessions,
          todayMinutes: summary.totalMinutes,
          completedCount: summary.sessionCount,
        });
        return 0;
      }
      if (active) {
        io.stdout(formatActiveFocusStatusLine(active, Date.now()));
      } else {
        io.stdout("No focus timer is running.\n");
      }
      io.stdout(
        `Today (${formatHumanDateKey(dateKey)}): ${formatDuration(summary.totalMinutes)} focused across ${countOf(summary.sessionCount, "focus session")}.\n`,
      );
      return 0;
    }

    if (subcommand === "start") {
      let itemId: string | undefined;
      if (args.itemIdOrPrefix) {
        const target = await resolveItemByIdOrPrefix(conn, args.itemIdOrPrefix, io, core);
        if (!target) return 1;
        itemId = target.id;
      }
      const session = core.startFocusSession(
        {
          plannedMinutes: args.openEnded ? null : (args.minutes ?? 25),
          ...(itemId ? { itemId } : {}),
          ...(args.label?.trim() ? { label: args.label.trim() } : {}),
        },
        { actor: { type: "user", id: "cli" } },
      );
      if (args.json) {
        io.json({ action: "start", source: conn.mode, session });
        return 0;
      }
      io.stdout(
        session.plannedMinutes === null
          ? `Started open-ended focus timer: "${session.label}".\n`
          : `Started ${formatDuration(session.plannedMinutes)} focus timer: "${session.label}".\n`,
      );
      return 0;
    }

    const active = core.getActiveFocusSession();
    if (!active) {
      io.stderr("No focus timer is running.\n");
      return 1;
    }
    if (subcommand === "pause") {
      const session = core.pauseFocusSession(active.id, { actor: { type: "user", id: "cli" } });
      if (args.json) {
        io.json({ action: "pause", source: conn.mode, session });
        return 0;
      }
      const doneMin = Math.floor(computeFocusState(session, Date.now()).elapsedSec / 60);
      io.stdout(`Paused focus timer "${session.label}" (${formatDuration(doneMin)} done).\n`);
      return 0;
    }
    if (subcommand === "resume") {
      const session = core.resumeFocusSession(active.id, { actor: { type: "user", id: "cli" } });
      if (args.json) {
        io.json({ action: "resume", source: conn.mode, session });
        return 0;
      }
      io.stdout(`Resumed focus timer "${session.label}".\n`);
      return 0;
    }
    if (subcommand === "extend") {
      const addMinutes = args.minutes ?? 10;
      const session = core.extendFocusSession(
        { id: active.id, addMinutes },
        { actor: { type: "user", id: "cli" } },
      );
      if (args.json) {
        io.json({ action: "extend", source: conn.mode, session });
        return 0;
      }
      io.stdout(`Extended "${session.label}" to ${formatDuration(session.plannedMinutes ?? 0)}.\n`);
      return 0;
    }
    const session =
      subcommand === "complete"
        ? core.completeFocusSession(
            {
              id: active.id,
              ...(args.minutes !== undefined ? { actualMinutes: args.minutes } : {}),
              ...(args.note !== undefined ? { note: args.note.trim() } : {}),
            },
            { actor: { type: "user", id: "cli" } },
          )
        : core.cancelFocusSession(active.id, { actor: { type: "user", id: "cli" } });
    if (args.json) {
      io.json({ action: subcommand, source: conn.mode, session });
      return 0;
    }
    io.stdout(
      subcommand === "complete"
        ? `Finished focus timer "${session.label}" (${formatDuration(session.actualMinutes)} logged).\n`
        : `Canceled focus timer "${session.label}".\n`,
    );
    return 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    core.close();
  }
}

// ---------------------------------------------------------------------------
// `b4work doctor` (Strictly Non-Mutating Health & Integrity Diagnostics)
// ---------------------------------------------------------------------------

export interface DoctorCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  remediation?: string;
}

export interface DoctorReport {
  ok: boolean;
  dbPath: string;
  checks: DoctorCheck[];
}

function formatAgeHours(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function checkTokenFile(tokenPath: string, id: string, label: string): DoctorCheck {
  const lst = lstatSafe(tokenPath);
  if (!lst) {
    return {
      id,
      label,
      status: "ok",
      detail: "Will be created when B4Work starts",
    };
  }
  try {
    if (lst.isSymbolicLink()) {
      return {
        id,
        label,
        status: "warn",
        detail: "Key file is a symbolic link",
        remediation: `Replace ${tokenPath} with a regular private file (chmod 600)`,
      };
    }
    if (process.platform !== "win32") {
      const mode = statSync(tokenPath).mode & 0o777;
      if (mode !== 0o600) {
        return {
          id,
          label,
          status: "warn",
          detail: `File permissions are 0${mode.toString(8)} (should be private: 0600)`,
          remediation: `chmod 600 ${tokenPath}`,
        };
      }
    }
    const raw = readFileSync(tokenPath, "utf8").trim();
    if (raw.length < 16) {
      return {
        id,
        label,
        status: "warn",
        detail: "Key file is empty or too short",
        remediation: `Delete ${tokenPath} and restart B4Work to create a new one`,
      };
    }
    return { id, label, status: "ok", detail: "Present and private" };
  } catch (err) {
    return {
      id,
      label,
      status: "warn",
      detail: `Could not check key file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function inspectWorkspaceHealth(
  dbPath: string,
  now = new Date(),
  options: { homeDir?: string } = {},
): DoctorReport {
  const absDb = resolve(dbPath);
  const filesDir = getFilesDir(absDb);
  const checks: DoctorCheck[] = [];
  let offsiteConfig: BackupOffsiteConfig | null = null;
  let filesHealth: FilesHealthReport | null = null;

  if (!existsSync(absDb)) {
    checks.push({
      id: "db_exists",
      label: "Data file",
      status: "fail",
      detail: `Data file not found at ${absDb}`,
      remediation: "Run `b4work start`, which creates it",
    });
  } else {
    // Inspect an isolated temp copy (including any -wal / -shm sidecars) so `doctor` NEVER
    // checkpoints a leftover WAL or modifies a single byte of the live database files on disk.
    // Retry up to 3 times if a live writer checkpoints mid-copy (torn snapshot guard).
    const inspectCopyOnce = (): {
      checks: DoctorCheck[];
      offsiteConfig: BackupOffsiteConfig | null;
      filesHealth: FilesHealthReport | null;
    } => {
      const copyChecks: DoctorCheck[] = [];
      let readOffsiteConfig: BackupOffsiteConfig | null = null;
      let readFilesHealth: FilesHealthReport | null = null;
      let db: DatabaseSync | null = null;
      let tempInspectDir: string | null = null;
      try {
        const fileSize = statSync(absDb).size;
        let targetPath = absDb;
        let openReadOnly = false;
        if (fileSize <= 200 * 1024 * 1024) {
          tempInspectDir = mkdtempSync(join(tmpdir(), "b4work-doctor-"));
          const baseName = basename(absDb);
          targetPath = join(tempInspectDir, baseName);
          copyFileSync(absDb, targetPath);
          for (const suffix of ["-wal", "-shm"] as const) {
            const sidecar = `${absDb}${suffix}`;
            if (existsSync(sidecar)) {
              copyFileSync(sidecar, `${targetPath}${suffix}`);
            }
          }
        } else {
          openReadOnly = true;
        }

        db = openReadOnly
          ? new DatabaseSync(targetPath, { readOnly: true })
          : new DatabaseSync(targetPath);
        db.exec("PRAGMA busy_timeout = 5000;");

        // 1. SQLite structural B-tree integrity check
        const intRows = db.prepare("PRAGMA integrity_check;").all() as Array<{
          integrity_check: string;
        }>;
        if (intRows.length === 1 && intRows[0]?.integrity_check === "ok") {
          copyChecks.push({
            id: "sqlite_integrity",
            label: "Data file",
            status: "ok",
            detail: "The data file is whole",
          });
        } else {
          copyChecks.push({
            id: "sqlite_integrity",
            label: "Data file",
            status: "fail",
            detail: intRows.map((r) => r.integrity_check).join("; ") || "The data file is damaged",
            remediation: "Go back to a backup in backups/ with `b4work backup restore <file>`",
          });
        }

        // 2. Foreign key check
        const fkRows = db.prepare("PRAGMA foreign_key_check;").all();
        if (fkRows.length === 0) {
          copyChecks.push({
            id: "sqlite_foreign_keys",
            label: "Data links",
            status: "ok",
            detail: "The links in the data file are intact",
          });
        } else {
          copyChecks.push({
            id: "sqlite_foreign_keys",
            label: "Data links",
            status: "fail",
            detail: `${countOf(fkRows.length, "broken link")} in the data file`,
          });
        }

        // 3. FTS5 external-content checksum verification (`rank = 1` checks content tables!)
        const existingTables = new Set(
          (
            db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
              name: string;
            }>
          ).map((r) => r.name),
        );
        const ftsLabels: Record<"items_fts" | "pages_fts", string> = {
          items_fts: "Search index (items)",
          pages_fts: "Search index (pages)",
        };
        for (const ftsTable of ["items_fts", "pages_fts"] as const) {
          const ftsLabel = ftsLabels[ftsTable];
          if (!existingTables.has(ftsTable)) {
            copyChecks.push({
              id: `fts5_${ftsTable}`,
              label: ftsLabel,
              status: "fail",
              detail: `Missing search index (${ftsTable})`,
            });
            continue;
          }
          try {
            db.exec(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('integrity-check', 1);`);
            copyChecks.push({
              id: `fts5_${ftsTable}`,
              label: ftsLabel,
              status: "ok",
              detail: "The search index is up to date",
            });
          } catch (err) {
            copyChecks.push({
              id: `fts5_${ftsTable}`,
              label: ftsLabel,
              status: "fail",
              detail: err instanceof Error ? err.message : String(err),
              remediation: `Rebuild the search index: INSERT INTO ${ftsTable}(${ftsTable}) VALUES('rebuild');`,
            });
          }
        }

        // Check v0.8+ `item_comments_fts` without failing valid pre-v0.8 databases
        const hasCore7 =
          existingTables.has("schema_migrations") &&
          Boolean(
            db.prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 7").get(),
          );
        if (existingTables.has("item_comments_fts")) {
          try {
            db.exec(
              "INSERT INTO item_comments_fts(item_comments_fts, rank) VALUES('integrity-check', 1);",
            );
            copyChecks.push({
              id: "fts5_item_comments_fts",
              label: "Search index (comments)",
              status: "ok",
              detail: "The search index is up to date",
            });
          } catch (err) {
            copyChecks.push({
              id: "fts5_item_comments_fts",
              label: "Search index (comments)",
              status: "fail",
              detail: err instanceof Error ? err.message : String(err),
              remediation:
                "Rebuild the search index: INSERT INTO item_comments_fts(item_comments_fts) VALUES('rebuild');",
            });
          }
        } else if (hasCore7) {
          copyChecks.push({
            id: "fts5_item_comments_fts",
            label: "Search index (comments)",
            status: "fail",
            detail: "Missing search index (item_comments_fts)",
          });
        }

        if (existingTables.has("app_state")) {
          const offsiteRow = db
            .prepare("SELECT value_json FROM app_state WHERE key = 'backup_offsite_config'")
            .get() as { value_json: string } | undefined;
          if (offsiteRow) {
            readOffsiteConfig = parseBackupOffsiteConfig(offsiteRow.value_json);
          }
        }

        readFilesHealth = inspectFilesHealth(db, existingTables, filesDir);
      } catch (err) {
        copyChecks.push({
          id: "sqlite_integrity",
          label: "Data file",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
          remediation:
            "Check that the file is a valid B4Work data file, or go back to a backup in backups/",
        });
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors on corrupt handles
        }
        if (tempInspectDir) {
          try {
            rmSync(tempInspectDir, { recursive: true, force: true });
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      return {
        checks: copyChecks,
        offsiteConfig: readOffsiteConfig,
        filesHealth: readFilesHealth,
      };
    };

    let inspected = inspectCopyOnce();
    if (
      existsSync(`${absDb}-wal`) &&
      inspected.checks.some((c) => c.status === "fail" && c.id === "sqlite_integrity")
    ) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        inspected = inspectCopyOnce();
        if (!inspected.checks.some((c) => c.status === "fail" && c.id === "sqlite_integrity")) {
          break;
        }
      }
    }
    checks.push(...inspected.checks);
    offsiteConfig = inspected.offsiteConfig;
    filesHealth = inspected.filesHealth;
  }

  // 4. Token permissions (daemon.token, agent.token, and optional calendar.token)
  const dataDir = dirname(absDb);
  checks.push(checkTokenFile(join(dataDir, "daemon.token"), "token_daemon", "Sign-in key"));
  checks.push(checkTokenFile(join(dataDir, "agent.token"), "token_agent", "Agent key"));
  const calendarTokenPath = join(dataDir, "calendar.token");
  let hasCalendarTokenEntry = false;
  try {
    lstatSync(calendarTokenPath);
    hasCalendarTokenEntry = true;
  } catch {
    hasCalendarTokenEntry = false;
  }
  if (hasCalendarTokenEntry) {
    checks.push(checkTokenFile(calendarTokenPath, "token_calendar", "Calendar feed key"));
  }

  // 4b. Pictures and files (count, total size, and missing references in active/archived texts)
  const resolvedFilesHealth = filesHealth ?? inspectFilesHealth(null, null, filesDir);
  const filesSummary = `${countOf(resolvedFilesHealth.fileCount, "file")} (${formatByteSize(resolvedFilesHealth.totalBytes)})`;
  if (resolvedFilesHealth.missingFiles.length === 0) {
    checks.push({
      id: "files",
      label: "Pictures and files",
      status: "ok",
      detail: filesSummary,
    });
  } else {
    const missing = resolvedFilesHealth.missingFiles;
    const sampleNames = missing
      .slice(0, 3)
      .map((m) => m.name)
      .join(", ");
    const more = missing.length > 3 ? ", ..." : "";
    checks.push({
      id: "files",
      label: "Pictures and files",
      status: "warn",
      detail: `${filesSummary}; ${countOf(missing.length, "file")} mentioned in your texts ${missing.length === 1 ? "is" : "are"} missing (${sampleNames}${more})`,
      remediation: offsiteConfig?.dir
        ? "Copy the missing files back into files/ from your other backup folder, or restore a backup from there"
        : "Copy the missing files back into files/ from another backup if you have one",
    });
  }

  // 5. Latest backup freshness (only valid snapshots; prefer regular over pre-restore/pre-upgrade)
  const backups = listBackups(absDb);
  const validRegularBackups = backups.filter(isValidRegularBackup);
  const validSafetyBackups = backups.filter(
    (b) =>
      (isPreRestoreBackupFilename(b.filename) || isBeforeUpgradeBackupFilename(b.filename)) &&
      !isDamagedBackupFilename(b.filename) &&
      !b.invalidReason,
  );
  const invalidBackupFiles = backups.filter(
    (b) => !isDamagedBackupFilename(b.filename) && Boolean(b.invalidReason),
  );
  const partialBackupFiles = listPartialBackupFiles(absDb);
  const latest = validRegularBackups[0] ?? validSafetyBackups[0];
  const validCount =
    validRegularBackups.length > 0 ? validRegularBackups.length : validSafetyBackups.length;
  if (!latest) {
    checks.push({
      id: "backup_age",
      label: "Backups",
      status: "warn",
      detail:
        invalidBackupFiles.length > 0
          ? `No valid backups found (${countOf(invalidBackupFiles.length, "empty or invalid file")} in backups/)`
          : "No backups found yet",
      remediation: "Run `b4work backup`",
    });
  } else {
    const ageHours = Math.max(0, (now.getTime() - Date.parse(latest.createdAt)) / 3_600_000);
    if (ageHours <= 48) {
      checks.push({
        id: "backup_age",
        label: "Backups",
        status: "ok",
        detail: `${latest.filename} (${formatAgeHours(ageHours)} ago, ${countOf(validCount, "backup")})`,
      });
    } else {
      checks.push({
        id: "backup_age",
        label: "Backups",
        status: "warn",
        detail: `${latest.filename} is ${formatAgeHours(ageHours)} old (more than 48 hours)`,
        remediation: "Run `b4work backup`",
      });
    }
  }

  if (invalidBackupFiles.length > 0 || partialBackupFiles.length > 0) {
    const parts: string[] = [];
    const emptyFiles = invalidBackupFiles.filter((b) => b.invalidReason === "empty");
    const nonSqliteFiles = invalidBackupFiles.filter((b) => b.invalidReason === "invalid");
    if (emptyFiles.length > 0) {
      parts.push(`${emptyFiles.length} empty 0-byte file${emptyFiles.length === 1 ? "" : "s"}`);
    }
    if (nonSqliteFiles.length > 0) {
      parts.push(
        `${nonSqliteFiles.length} invalid non-SQLite file${nonSqliteFiles.length === 1 ? "" : "s"}`,
      );
    }
    if (partialBackupFiles.length > 0) {
      parts.push(
        `${partialBackupFiles.length} unfinished .partial file${partialBackupFiles.length === 1 ? "" : "s"}`,
      );
    }
    const sampleNames = [...invalidBackupFiles.map((b) => b.filename), ...partialBackupFiles].slice(
      0,
      3,
    );
    const totalBad = invalidBackupFiles.length + partialBackupFiles.length;
    const more = totalBad > sampleNames.length ? ", ..." : "";
    checks.push({
      id: "backup_invalid_files",
      label: "Backup files",
      status: "warn",
      detail: `Found ${parts.join(", ")} in backups/ (${sampleNames.join(", ")}${more})`,
      remediation:
        "Delete invalid files in Settings → Backups or remove them from backups/, then run `b4work backup`",
    });
  }

  const backupStatus = readBackupStatus(absDb);
  if (backupStatus?.lastError) {
    const localHealth = evaluateLocalBackupHealth(absDb, { now });
    checks.push({
      id: "backup_last_error",
      label: "Last backup",
      status: backupStatus.corrupt || localHealth?.alertNow ? "fail" : "warn",
      detail: backupStatus.lastError,
      remediation: backupStatus.corrupt
        ? "Restore from the latest valid backup in backups/ with `b4work backup restore <file>`"
        : "Resolve the error and run `b4work backup`",
    });
  }

  // 6. Off-site backup copies (only checked when configured)
  if (offsiteConfig?.dir) {
    const health = evaluateOffsiteBackupHealth(offsiteConfig, { now, homeDir: options.homeDir });
    if (health) {
      if (health.status === "ok") {
        const lastAge = offsiteConfig.lastSyncedAt
          ? `${formatAgeHours(Math.max(0, (now.getTime() - Date.parse(offsiteConfig.lastSyncedAt)) / 3_600_000))} ago`
          : null;
        checks.push({
          id: "backup_offsite",
          label: "Backup copies",
          status: "ok",
          detail: lastAge ? `Last copied ${lastAge}` : "Configured (not copied yet)",
        });
      } else {
        const manualPaused = !offsiteConfig.autoCopy && offsiteConfig.lastError === null;
        const status = manualPaused && health.status === "fail" ? "warn" : health.status;
        const failingAge =
          !manualPaused && health.since && !Number.isNaN(Date.parse(health.since))
            ? formatAgeHours(Math.max(0, (now.getTime() - Date.parse(health.since)) / 3_600_000))
            : null;
        const suffix = manualPaused
          ? " (automatic copying is off)"
          : failingAge
            ? ` (failing for ${failingAge})`
            : "";
        checks.push({
          id: "backup_offsite",
          label: "Backup copies",
          status,
          detail: `${health.message ?? "Copies to the other folder are failing"}${suffix}`,
          remediation: "Reconnect the disk or cloud drive, or open Settings → Backups",
        });
      }
    }

    if (offsiteConfig.encrypt) {
      const keyCheck = inspectBackupKeyFilePermissions(absDb);
      if (!keyCheck.exists) {
        checks.push({
          id: "backup_offsite_encryption",
          label: "Encrypted backup copies",
          status: "fail",
          detail: "Backup encryption is on, but the encryption key (backup.key) is missing",
          remediation: "Open Settings → Backups to set your password again or turn encryption off",
        });
      } else if (!keyCheck.valid) {
        checks.push({
          id: "backup_offsite_encryption",
          label: "Encrypted backup copies",
          status: "fail",
          detail: keyCheck.error ?? "The backup encryption key (backup.key) is unreadable",
          remediation: "Open Settings → Backups to set your password again or turn encryption off",
        });
      } else if (keyCheck.tooPermissive) {
        const modeStr = keyCheck.mode !== null ? keyCheck.mode.toString(8).padStart(4, "0") : "";
        checks.push({
          id: "backup_offsite_encryption",
          label: "Encrypted backup copies",
          status: "warn",
          detail: `backup.key has permissions ${modeStr} (expected 0600)`,
          remediation: keyCheck.path ? `Run chmod 600 ${keyCheck.path}` : undefined,
        });
      } else if (health?.accessible) {
        const offsiteBackups = listBackups(absDb, offsiteConfig.dir, {
          includeSubfolders: true,
          source: "offsite",
        }).filter((b) => b.encrypted && !isDamagedBackupFilename(b.filename));
        const preferredComputer = offsiteConfig.computerName ?? null;
        const latestEncrypted =
          (preferredComputer
            ? offsiteBackups.find((b) => b.computerName === preferredComputer)
            : undefined) ?? offsiteBackups[0];

        if (!latestEncrypted) {
          checks.push({
            id: "backup_offsite_encryption",
            label: "Encrypted backup copies",
            status: "ok",
            detail: "Encryption is on (no encrypted copies in the folder yet)",
          });
        } else {
          const latestPath = latestEncrypted.computerName
            ? join(offsiteConfig.dir, latestEncrypted.computerName, latestEncrypted.filename)
            : join(offsiteConfig.dir, latestEncrypted.filename);
          const report = verifySqliteBackup(latestPath, { dbPath: absDb });
          if (report.ok) {
            checks.push({
              id: "backup_offsite_encryption",
              label: "Encrypted backup copies",
              status: "ok",
              detail: `Encryption is on; latest copy (${latestEncrypted.filename}) verified`,
            });
          } else if (report.passwordRequired) {
            checks.push({
              id: "backup_offsite_encryption",
              label: "Encrypted backup copies",
              status: "warn",
              detail: `Latest encrypted copy (${latestEncrypted.filename}) uses a different password than this computer's key`,
              remediation:
                "Open Settings → Backups to check your backup password or run `b4work backup verify` with your password",
            });
          } else {
            checks.push({
              id: "backup_offsite_encryption",
              label: "Encrypted backup copies",
              status: "fail",
              detail: `Latest encrypted copy (${latestEncrypted.filename}) failed verification: ${report.errors.join("; ")}`,
              remediation:
                "Open Settings → Backups and copy a fresh backup, or check the backup folder",
            });
          }
        }
      }
    }
  }

  const ok = !checks.some((c) => c.status === "fail");
  return { ok, dbPath: absDb, checks };
}

export function runDoctorCommand(args: {
  dbPath: string;
  json?: boolean;
  now?: Date;
  io?: CliIo;
}): number {
  const io = createTerminalIo(args.io);
  const report = inspectWorkspaceHealth(args.dbPath, args.now);

  if (args.json) {
    io.json(report);
    return report.ok ? 0 : 1;
  }

  io.stdout(`B4Work Doctor — ${report.dbPath}\n\n`);
  for (const check of report.checks) {
    const badge = check.status === "ok" ? "[OK]  " : check.status === "warn" ? "[WARN]" : "[FAIL]";
    io.stdout(`${badge} ${check.label}: ${check.detail}\n`);
    if (check.remediation) {
      io.stdout(`       ↳ ${check.remediation}\n`);
    }
  }
  io.stdout(`\nOverall: ${report.ok ? "Everything looks good" : "Problems found"}\n`);
  return report.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// `undo`, `log` and `proposals`
// ---------------------------------------------------------------------------

const CLI_USER_ACTOR = { type: "user", id: "cli" } as const;

export interface UndoCommandArgs extends CliConnectionArgs {
  batchId?: string;
  redo?: boolean;
  json?: boolean;
}

export async function runUndoCommand(args: UndoCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const redo = Boolean(args.redo);

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  if (args.batchId) {
    const batchId = args.batchId.trim();
    let events: EventLogEntry[];
    let skipped: Array<{ id: string; entityType: string; title: string; reason: string }> = [];
    let keptCreated: Array<{ id: string; entityType: string; title: string; reason: string }> = [];
    let alreadyRevertedCount = 0;
    let totalCount = 0;
    if (conn.mode === "http") {
      try {
        const endpoint = redo
          ? `/api/batches/${encodeURIComponent(batchId)}/redo`
          : `/api/batches/${encodeURIComponent(batchId)}/undo`;
        const res = await httpJson<{
          events: EventLogEntry[];
          skipped?: typeof skipped;
          keptCreated?: typeof keptCreated;
          alreadyRevertedCount?: number;
          totalCount?: number;
        }>(conn, endpoint, {
          method: "POST",
          body: "{}",
        });
        events = res.events;
        skipped = res.skipped ?? [];
        keptCreated = res.keptCreated ?? [];
        alreadyRevertedCount = res.alreadyRevertedCount ?? 0;
        totalCount = res.totalCount ?? events.length;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    } else {
      const core = openCoreForCli(conn.dbPath, io);
      if (!core) return 1;
      try {
        if (redo) {
          events = core.redoBatch(batchId, { actor: CLI_USER_ACTOR });
          totalCount = events.length;
        } else {
          const res = core.undoBatch(batchId, { actor: CLI_USER_ACTOR });
          events = res.events;
          skipped = res.skipped;
          keptCreated = res.keptCreated;
          alreadyRevertedCount = res.alreadyRevertedCount;
          totalCount = res.totalCount;
        }
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        core.close();
      }
    }

    if (args.json) {
      io.json({
        op: redo ? "redo_batch" : "undo_batch",
        batchId,
        source: conn.mode,
        events,
        ...(!redo
          ? {
              totalCount,
              undoneCount: events.length,
              alreadyRevertedCount,
              skipped,
              keptCreated,
            }
          : {}),
      });
      return 0;
    }
    const verb = redo ? "Redid" : "Undid";
    const ofTotal = !redo && totalCount > events.length ? ` of ${totalCount}` : "";
    io.stdout(
      `${verb} batch ${batchId} (${events.length}${ofTotal} change${events.length === 1 && !ofTotal ? "" : "s"}).\n`,
    );
    for (const item of [...skipped, ...keptCreated]) {
      io.stdout(`  Kept: ${item.reason}\n`);
    }
    return 0;
  }

  let result: {
    status?: "undone" | "redone" | "not_undoable";
    kind: "batch" | "event" | "not_undoable";
    targetKey: string;
    summary: string;
    batchId: string | null;
    undoBatchId: string | null;
    undoEventId: string | null;
    events: EventLogEntry[];
    skipped?: Array<{ id: string; entityType: string; title: string; reason: string }>;
    keptCreated?: Array<{ id: string; entityType: string; title: string; reason: string }>;
  } | null;

  if (conn.mode === "http") {
    try {
      const res = await httpJson<{ result: typeof result }>(
        conn,
        redo ? "/api/redo/latest" : "/api/undo/latest",
        { method: "POST", body: "{}" },
      );
      result = res.result;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      result = redo
        ? core.redoLatestUserAction({}, { actor: CLI_USER_ACTOR })
        : core.undoLatestUserAction({}, { actor: CLI_USER_ACTOR });
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({ op: redo ? "redo" : "undo", source: conn.mode, result });
    return 0;
  }
  if (!result) {
    io.stdout(redo ? "Nothing to redo.\n" : "Nothing to undo.\n");
    return 0;
  }
  if (result.status === "not_undoable" || result.kind === "not_undoable") {
    io.stdout(`${result.summary}\n`);
    return 0;
  }
  const verb = redo ? "Redid" : "Undid";
  io.stdout(`${verb}: ${result.summary}\n`);
  for (const item of [...(result.skipped ?? []), ...(result.keptCreated ?? [])]) {
    io.stdout(`  Kept: ${item.reason}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work log ["<text>"] [--date YYYY-MM-DD] [--space <name>] [--json]`
// ---------------------------------------------------------------------------

export interface LogCommandArgs extends CliConnectionArgs {
  text?: string;
  dateKey?: string;
  spaceFlag?: string;
  json?: boolean;
}

export async function runLogCommand(args: LogCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const dateKey = args.dateKey ?? getLocalDateKey(new Date());
  if (!isValidCalendarDateKey(dateKey)) {
    io.stderr(`Invalid --date "${dateKey}". Expected a valid calendar date (YYYY-MM-DD).\n`);
    return 1;
  }
  const text = (args.text ?? "").trim();

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  const resolveSpaceId = (
    spaces: Array<{ id: string; slug: string; name: string }>,
  ): { ok: true; spaceId: string | null; spaceName: string | null } | { ok: false } => {
    if (!args.spaceFlag) return { ok: true, spaceId: null, spaceName: null };
    const needle = args.spaceFlag.trim().toLowerCase();
    const matched = spaces.find(
      (s) => s.slug.toLowerCase() === needle || s.name.toLowerCase() === needle,
    );
    if (!matched) {
      io.stderr(`${formatSpaceNotFound(args.spaceFlag, spaces)}\n`);
      return { ok: false };
    }
    return { ok: true, spaceId: matched.id, spaceName: matched.name };
  };

  if (conn.mode === "http") {
    try {
      let spaceId: string | null = null;
      let spaceName: string | null = null;
      if (args.spaceFlag) {
        const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
        const resolved = resolveSpaceId(
          spacesRes.spaces.map((s) => ({ id: s.space.id, slug: s.space.slug, name: s.space.name })),
        );
        if (!resolved.ok) return 1;
        spaceId = resolved.spaceId;
        spaceName = resolved.spaceName;
      } else {
        await assertHttpModuleEnabled(conn, "pages", {
          perSpaceFlagHint: "--space <name>",
        });
      }

      if (!text) {
        const qs = new URLSearchParams({
          kind: "daily_log",
          dateKey,
          spaceId: spaceId ?? "null",
          includeContent: "true",
          limit: "1",
        });
        const res = await httpJson<{ pages: Page[] }>(conn, `/api/pages?${qs.toString()}`);
        const page = res.pages[0] ?? null;
        if (args.json) {
          io.json({ dateKey, spaceId, source: conn.mode, page });
          return 0;
        }
        if (!page) {
          io.stdout(
            `No daily log for ${formatHumanDateKey(dateKey)}${spaceName ? ` (${spaceName})` : ""} yet.\n`,
          );
          return 0;
        }
        io.stdout(`${page.title}\n\n${page.contentMd.trimEnd()}\n`);
        return 0;
      }

      const { page } = await httpJson<{ page: Page }>(conn, "/api/pages/daily", {
        method: "POST",
        body: JSON.stringify({
          dateKey,
          spaceId,
          contentMd: text,
          mode: "append",
        }),
      });
      if (args.json) {
        io.json({ action: "appended", dateKey, source: conn.mode, page });
        return 0;
      }
      io.stdout(
        `Added to "${page.title}" (${formatHumanDateKey(dateKey)}${spaceName ? ` · ${spaceName}` : ""}).\n`,
      );
      return 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const core = openCoreForCli(conn.dbPath, io);
  if (!core) return 1;
  try {
    const resolved = resolveSpaceId(
      core.listSpaces().map((s) => ({ id: s.id, slug: s.slug, name: s.name })),
    );
    if (!resolved.ok) return 1;
    const { spaceId, spaceName } = resolved;

    if (spaceId === null) {
      const pagesMode =
        core.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ??
        "disabled";
      if (pagesMode !== "enabled") {
        io.stderr(
          `${formatModuleDisabledMessage("pages", {
            perSpace: pagesMode === "per_space",
            perSpaceFlagHint: "--space <name>",
          })}\n`,
        );
        return 1;
      }
    } else {
      core.assertModuleEnabled("pages", spaceId);
    }

    if (!text) {
      const page = core.listPages({ kind: "daily_log", dateKey, spaceId, limit: 1 })[0] ?? null;
      if (args.json) {
        io.json({ dateKey, spaceId, source: conn.mode, page });
        return 0;
      }
      if (!page) {
        io.stdout(
          `No daily log for ${formatHumanDateKey(dateKey)}${spaceName ? ` (${spaceName})` : ""} yet.\n`,
        );
        return 0;
      }
      io.stdout(`${page.title}\n\n${page.contentMd.trimEnd()}\n`);
      return 0;
    }

    const page = core.upsertDailyLog(
      { dateKey, spaceId, contentMd: text, mode: "append" },
      { actor: CLI_USER_ACTOR },
    );
    if (args.json) {
      io.json({ action: "appended", dateKey, source: conn.mode, page });
      return 0;
    }
    io.stdout(
      `Added to "${page.title}" (${formatHumanDateKey(dateKey)}${spaceName ? ` · ${spaceName}` : ""}).\n`,
    );
    return 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    core.close();
  }
}

// ---------------------------------------------------------------------------
// `b4work approvals [list|approve <pfx>|reject <pfx>|approve-safe]`
// ---------------------------------------------------------------------------

export interface ProposalsCommandArgs extends CliConnectionArgs {
  subcommand: "list" | "approve" | "reject" | "approve-safe";
  idOrPrefix?: string;
  status?: ProposalStatus | "all";
  spaceFlag?: string;
  reason?: string;
  confirmTainted?: boolean;
  json?: boolean;
}

const MAX_LISTED_AFFECTED_ITEMS = 20;

/** What approving would really do, using the single shared plain-language summary. */
function describeProposalDiff(diff: ProposalDiffSummary): string[] {
  return formatProposalDiffLines(diff, { maxListedItems: MAX_LISTED_AFFECTED_ITEMS });
}

export async function runProposalsCommand(args: ProposalsCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const sub = args.subcommand;

  if (args.status !== undefined && args.status !== "all") {
    const parsedStatus = ProposalStatusSchema.safeParse(args.status);
    if (!parsedStatus.success) {
      io.stderr(
        `Invalid --status "${args.status}". Expected: pending, approved, executed, rejected, failed, expired, or all.\n`,
      );
      return 1;
    }
  }

  let validatedPrefix: string | null = null;
  if (sub === "approve" || sub === "reject") {
    const parsed = ItemIdPrefixSchema.safeParse(args.idOrPrefix ?? "");
    if (!parsed.success) {
      io.stderr(
        `"${args.idOrPrefix ?? ""}" is not the ID of a request. Give at least its first 6 characters.\n`,
      );
      return 1;
    }
    validatedPrefix = parsed.data.toLowerCase();
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PENDING_WINDOW_LIMIT = 200;
  const APPROVE_SAFE_CHUNK = 50;

  const emitProposalList = (
    status: ProposalStatus | "all",
    proposals: readonly Proposal[],
    diffs: Record<string, ProposalDiffSummary>,
  ): number => {
    if (args.json) {
      io.json({ source: conn.mode, status, proposals, diffs });
      return 0;
    }
    io.line(
      status === "pending"
        ? `Approvals waiting (${proposals.length})`
        : `Approvals (${status}: ${proposals.length})`,
    );
    if (proposals.length === 0) io.line("  (none)");
    for (const p of proposals) {
      const outsideTag = p.tainted ? " [based on text from outside]" : "";
      const statusTag = status === "pending" ? "" : ` [${p.status}]`;
      io.line(
        `  - [${p.id.slice(0, 6)}]${statusTag} ${p.title} · ${agentName(p.requestedBy)}${outsideTag}`,
      );
      const diff = diffs[p.id];
      if (diff) describeProposalDiff(diff).forEach(io.line);
    }
    return 0;
  };

  const pickPendingProposal = (
    pending: readonly Proposal[],
    prefixLower: string,
    windowSaturated: boolean,
  ): Proposal | null => {
    const exact = pending.find((p) => p.id.toLowerCase() === prefixLower);
    if (exact) return exact;
    if (windowSaturated) {
      io.stderr(
        `More than ${PENDING_WINDOW_LIMIT} requests are waiting. Give the whole ID instead of "${args.idOrPrefix}".\n`,
      );
      return null;
    }
    const matches = pending.filter((p) => p.id.toLowerCase().startsWith(prefixLower));
    if (matches.length === 0) {
      io.stderr(`No waiting request has the ID "${args.idOrPrefix}".\n`);
      return null;
    }
    if (matches.length === 1) return matches[0] ?? null;
    io.stderr(`${matches.length} requests start with "${args.idOrPrefix}":\n`);
    for (const p of matches) {
      io.stderr(`  - ${p.id}  ${p.title}\n`);
    }
    return null;
  };

  const emitApproveOutcome = (
    source: CliConnectionInfo["mode"],
    res: {
      proposal: Proposal;
      result?: unknown;
      batchId: string;
      endedRepeat?: boolean;
      endedRepeatCount?: number;
    },
  ): number => {
    const failed = res.proposal.status !== "executed";
    if (args.json) {
      io.json({ source, ...res });
      return failed ? 1 : 0;
    }
    if (failed) {
      io.stderr(
        `Approved [${res.proposal.id.slice(0, 6)}] "${res.proposal.title}", but it failed: ${res.proposal.error ?? res.proposal.status}\n`,
      );
      return 1;
    }
    io.stdout(
      `Approved [${res.proposal.id.slice(0, 6)}] "${res.proposal.title}" (batch ${res.batchId}).\n`,
    );
    const isBulkCommand =
      res.proposal.commandId === "items.bulk_update" ||
      res.proposal.commandId === "today.welcome_back_clear" ||
      res.proposal.commandId === "board.reorder_items" ||
      res.proposal.commandId === "items.reorder_subtasks";
    const resultObj =
      res.result && typeof res.result === "object" ? (res.result as Record<string, unknown>) : null;
    const bulkTotal =
      typeof resultObj?.updatedCount === "number"
        ? resultObj.updatedCount +
          (typeof resultObj.affectedSubtasks === "number" ? resultObj.affectedSubtasks : 0)
        : typeof resultObj?.count === "number"
          ? resultObj.count
          : undefined;
    const repeatNote = isBulkCommand
      ? formatBulkEndedRepeatNote(res.endedRepeatCount, bulkTotal)
      : formatSingleEndedRepeatNote(res);
    if (repeatNote) {
      io.stdout(`  ${repeatNote}\n`);
    }
    return 0;
  };

  const emitApproveSafeOutcome = (
    source: CliConnectionInfo["mode"],
    res: ApproveSafeProposalsResult,
    hasMore: boolean,
    batchIds: readonly string[],
  ): number => {
    const hasFailed = res.failed.length > 0;
    if (args.json) {
      io.json({ source, result: res, ...(batchIds.length > 1 ? { batchIds } : {}), hasMore });
      return hasFailed ? 1 : 0;
    }
    const batchNote =
      batchIds.length > 1
        ? ` (${countOf(batchIds.length, "batch")}: ${batchIds.join(", ")})`
        : res.batchId
          ? ` (batch ${res.batchId})`
          : "";
    io.stdout(
      `Approved ${countOf(res.executed.length, "harmless request")}, skipped ${res.skipped.length}, failed ${res.failed.length}${batchNote}.\n`,
    );
    if (hasFailed) {
      for (const f of res.failed) {
        io.stderr(`  - Failed [${f.id.slice(0, 6)}]: ${f.error}\n`);
      }
    }
    if (hasMore) {
      io.stdout(
        res.executed.length === 0
          ? `The newest ${PENDING_WINDOW_LIMIT} requests all need a closer look. Answer some of them to get to the older ones.\n`
          : `This looked at the newest ${PENDING_WINDOW_LIMIT} requests. Run it again for the others.\n`,
      );
    }
    return hasFailed ? 1 : 0;
  };

  const resolveSpaceId = (
    spaces: Array<{ id: string; slug: string; name: string }>,
  ): { ok: true; spaceId: string | undefined } | { ok: false } => {
    if (!args.spaceFlag) return { ok: true, spaceId: undefined };
    const needle = args.spaceFlag.trim().toLowerCase();
    const matched = spaces.find(
      (s) => s.slug.toLowerCase() === needle || s.name.toLowerCase() === needle,
    );
    if (!matched) {
      io.stderr(`${formatSpaceNotFound(args.spaceFlag, spaces)}\n`);
      return { ok: false };
    }
    return { ok: true, spaceId: matched.id };
  };

  if (conn.mode === "http") {
    try {
      let spaceId: string | undefined;
      if (args.spaceFlag) {
        const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
        const resolved = resolveSpaceId(
          spacesRes.spaces.map((s) => ({ id: s.space.id, slug: s.space.slug, name: s.space.name })),
        );
        if (!resolved.ok) return 1;
        spaceId = resolved.spaceId;
      }

      if (sub === "list") {
        const status = args.status ?? "pending";
        const qs = new URLSearchParams({ status, limit: "100" });
        if (spaceId) qs.set("spaceId", spaceId);
        const { proposals, diffs = {} } = await httpJson<{
          proposals: Proposal[];
          diffs?: Record<string, ProposalDiffSummary>;
        }>(conn, `/api/proposals?${qs.toString()}`);
        return emitProposalList(status, proposals, diffs);
      }

      if (sub === "approve-safe") {
        const qs = new URLSearchParams({ status: "pending", limit: String(PENDING_WINDOW_LIMIT) });
        if (spaceId) qs.set("spaceId", spaceId);
        const { proposals: pending } = await httpJson<{ proposals: Proposal[] }>(
          conn,
          `/api/proposals?${qs.toString()}`,
        );
        const hasMore = pending.length >= PENDING_WINDOW_LIMIT;
        const agg: ApproveSafeProposalsResult = {
          batchId: null,
          executed: [],
          skipped: [],
          failed: [],
        };
        const batchIds: string[] = [];
        for (let i = 0; i < pending.length; i += APPROVE_SAFE_CHUNK) {
          const chunkIds = pending.slice(i, i + APPROVE_SAFE_CHUNK).map((p) => p.id);
          if (chunkIds.length === 0) continue;
          const chunkRes = await httpJson<ApproveSafeProposalsResult>(
            conn,
            "/api/proposals/approve-safe",
            {
              method: "POST",
              body: JSON.stringify({
                proposalIds: chunkIds,
                ...(spaceId ? { spaceId } : {}),
              }),
            },
          );
          if (chunkRes.batchId) {
            agg.batchId = chunkRes.batchId;
            batchIds.push(chunkRes.batchId);
          }
          agg.executed.push(...chunkRes.executed);
          agg.skipped.push(...chunkRes.skipped);
          agg.failed.push(...chunkRes.failed);
        }
        return emitApproveSafeOutcome(conn.mode, agg, hasMore, batchIds);
      }

      // approve / reject: support direct lookup for exact UUIDs (past 200-item window!),
      // and fail-closed prefix matching when the 200-item window is saturated!
      let target: Proposal | null = null;
      const prefixLower = validatedPrefix as string;
      if (FULL_UUID_RE.test(prefixLower)) {
        try {
          const direct = await httpJson<{ proposal: Proposal }>(
            conn,
            `/api/proposals/${encodeURIComponent(prefixLower)}`,
          );
          if (
            direct.proposal.status === "pending" &&
            (spaceId === undefined || direct.proposal.spaceId === spaceId)
          ) {
            target = direct.proposal;
          } else {
            io.stderr(
              direct.proposal.status !== "pending"
                ? `Request [${direct.proposal.id.slice(0, 6)}] is not waiting any more: ${direct.proposal.status}.\n`
                : `No waiting request in this Space has the ID "${args.idOrPrefix}".\n`,
            );
            return 1;
          }
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 404) {
            io.stderr(`No waiting request has the ID "${args.idOrPrefix}".\n`);
            return 1;
          }
          throw err;
        }
      } else {
        const qs = new URLSearchParams({ status: "pending", limit: String(PENDING_WINDOW_LIMIT) });
        if (spaceId) qs.set("spaceId", spaceId);
        const { proposals: pending } = await httpJson<{ proposals: Proposal[] }>(
          conn,
          `/api/proposals?${qs.toString()}`,
        );
        target = pickPendingProposal(pending, prefixLower, pending.length >= PENDING_WINDOW_LIMIT);
        if (!target) return 1;
      }

      if (sub === "approve") {
        if (target.tainted && !args.confirmTainted) {
          io.stderr(
            `[${target.id.slice(0, 6)}] "${target.title}" is based on text from outside, such as an email. Read all of it, and then add --confirm-tainted to approve it.\n`,
          );
          return 1;
        }
        const res = await httpJson<{
          proposal: Proposal;
          result?: unknown;
          batchId: string;
          endedRepeat?: boolean;
          endedRepeatCount?: number;
        }>(conn, `/api/proposals/${encodeURIComponent(target.id)}/approve`, {
          method: "POST",
          body: "{}",
        });
        return emitApproveOutcome(conn.mode, res);
      }

      const res = await httpJson<{ proposal: Proposal }>(
        conn,
        `/api/proposals/${encodeURIComponent(target.id)}/reject`,
        { method: "POST", body: JSON.stringify(args.reason ? { reason: args.reason } : {}) },
      );
      if (args.json) {
        io.json({ source: conn.mode, ...res });
        return 0;
      }
      io.stdout(`Rejected [${res.proposal.id.slice(0, 6)}] "${res.proposal.title}".\n`);
      return 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const core = openCoreForCli(conn.dbPath, io);
  if (!core) return 1;
  try {
    const resolved = resolveSpaceId(
      core.listSpaces().map((s) => ({ id: s.id, slug: s.slug, name: s.name })),
    );
    if (!resolved.ok) return 1;
    const spaceId = resolved.spaceId;
    core.assertModuleEnabled("agents", spaceId ?? null);

    if (sub === "list") {
      const status = args.status ?? "pending";
      const proposals = core.listProposals({ status, spaceId, limit: 100 });
      return emitProposalList(status, proposals, core.computeProposalDiffs(proposals));
    }

    const commands = new CommandRegistry(core);

    if (sub === "approve-safe") {
      const pending = core.listProposals({
        status: "pending",
        spaceId,
        limit: PENDING_WINDOW_LIMIT,
      });
      const hasMore = pending.length >= PENDING_WINDOW_LIMIT;
      const agg: ApproveSafeProposalsResult = {
        batchId: null,
        executed: [],
        skipped: [],
        failed: [],
      };
      const batchIds: string[] = [];
      for (let i = 0; i < pending.length; i += APPROVE_SAFE_CHUNK) {
        const chunkIds = pending.slice(i, i + APPROVE_SAFE_CHUNK).map((p) => p.id);
        if (chunkIds.length === 0) continue;
        const chunkRes = core.approveSafeProposals(
          { proposalIds: chunkIds, ...(spaceId ? { spaceId } : {}) },
          (prop, execOpts) => commands.execute(prop.commandId, prop.payload, execOpts),
          { actor: CLI_USER_ACTOR },
        );
        if (chunkRes.batchId) {
          agg.batchId = chunkRes.batchId;
          batchIds.push(chunkRes.batchId);
        }
        agg.executed.push(...chunkRes.executed);
        agg.skipped.push(...chunkRes.skipped);
        agg.failed.push(...chunkRes.failed);
      }
      return emitApproveSafeOutcome(conn.mode, agg, hasMore, batchIds);
    }

    let target: Proposal | null = null;
    const prefixLower = validatedPrefix as string;
    if (FULL_UUID_RE.test(prefixLower)) {
      const direct = core.getProposal(prefixLower);
      if (!direct) {
        io.stderr(`No waiting request has the ID "${args.idOrPrefix}".\n`);
        return 1;
      }
      if (direct.status !== "pending") {
        io.stderr(
          `Request [${direct.id.slice(0, 6)}] is not waiting any more: ${direct.status}.\n`,
        );
        return 1;
      }
      if (spaceId !== undefined && direct.spaceId !== spaceId) {
        io.stderr(`No waiting request in this Space has the ID "${args.idOrPrefix}".\n`);
        return 1;
      }
      target = direct;
    } else {
      const pending = core.listProposals({
        status: "pending",
        spaceId,
        limit: PENDING_WINDOW_LIMIT,
      });
      target = pickPendingProposal(pending, prefixLower, pending.length >= PENDING_WINDOW_LIMIT);
      if (!target) return 1;
    }

    if (sub === "approve") {
      if (target.tainted && !args.confirmTainted) {
        io.stderr(
          `[${target.id.slice(0, 6)}] "${target.title}" is based on text from outside, such as an email. Read all of it, and then add --confirm-tainted to approve it.\n`,
        );
        return 1;
      }
      const res = core.approveProposal(
        target.id,
        (prop, execOpts) => commands.execute(prop.commandId, prop.payload, execOpts),
        { actor: CLI_USER_ACTOR },
      );
      return emitApproveOutcome(conn.mode, res);
    }

    const proposal = core.rejectProposal(target.id, args.reason, { actor: CLI_USER_ACTOR });
    if (args.json) {
      io.json({ source: conn.mode, proposal });
      return 0;
    }
    io.stdout(`Rejected [${proposal.id.slice(0, 6)}] "${proposal.title}".\n`);
    return 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    core.close();
  }
}

// ---------------------------------------------------------------------------
// `b4work show <id-or-prefix> [--json]`
// ---------------------------------------------------------------------------

export interface ShowCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  json?: boolean;
}

export async function runShowCommand(args: ShowCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  if (!args.idOrPrefix.trim()) {
    io.stderr("Usage: b4work show <id> [--json]\n");
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  let item: Item;
  let subtasks: Item[] = [];
  let parent: Item | null = null;
  let cycle: Cycle | null = null;
  let blockedBy: Item[] = [];
  let blocking: Item[] = [];
  let linkedPages: LinkedPageSummary[] = [];
  let comments: ItemComment[] = [];
  let spaceName: string | null = null;
  let statusName: string | null = null;
  let statusGroup: StatusGroup | null = null;
  let labelNames: string[] = [];

  if (conn.mode === "http") {
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, undefined, {
        includeArchived: true,
      });
      if (!target) return 1;
      const detail = await httpJson<{
        item: Item;
        subtasks: Item[];
        parent: Item | null;
        blockedBy: Item[];
        blocking: Item[];
        linkedPages?: LinkedPageSummary[];
        comments: ItemComment[];
      }>(conn, `/api/items/${encodeURIComponent(target.id)}`);
      item = detail.item;
      subtasks = detail.subtasks ?? [];
      parent = detail.parent ?? null;
      blockedBy = detail.blockedBy ?? [];
      blocking = detail.blocking ?? [];
      linkedPages = detail.linkedPages ?? [];
      comments = detail.comments ?? [];

      try {
        const [spacesRes, labelsRes, cyclesRes] = await Promise.all([
          httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces"),
          item.labelIds.length > 0
            ? httpJson<{ labels: Label[] }>(conn, "/api/labels")
            : Promise.resolve({ labels: [] as Label[] }),
          item.cycleId && item.spaceId
            ? httpJson<{ cycles: CycleWithProgress[] }>(
                conn,
                `/api/spaces/${encodeURIComponent(item.spaceId)}/cycles`,
              ).catch(() => ({ cycles: [] as CycleWithProgress[] }))
            : Promise.resolve({ cycles: [] as CycleWithProgress[] }),
        ]);
        if (item.spaceId) {
          const sp = spacesRes.spaces.find((s) => s.space.id === item.spaceId);
          spaceName = sp?.space.name ?? null;
          if (item.statusId) {
            const st = sp?.statuses.find((s) => s.id === item.statusId);
            statusName = itemStatusName(item, st);
            statusGroup = st?.group ?? null;
          }
          if (
            item.cycleId &&
            sp?.modules.some((m) => m.manifest.id === "cycles" && m.effectiveEnabled)
          ) {
            cycle = cyclesRes.cycles.find((c) => c.cycle.id === item.cycleId)?.cycle ?? null;
          }
        }
        if (item.labelIds.length > 0) {
          const byId = new Map(labelsRes.labels.map((l) => [l.id, l.name]));
          labelNames = item.labelIds
            .map((id) => byId.get(id))
            .filter((name): name is string => Boolean(name));
        }
      } catch {
        // Metadata enrichment is best-effort
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core, {
        includeArchived: true,
      });
      if (!target) return 1;
      const loaded = core.getItem(target.id);
      if (!loaded) {
        io.stderr(`No item starts with "${args.idOrPrefix}".\n`);
        return 1;
      }
      item = loaded;
      subtasks = core.listSubtasks(item.id);
      parent = item.parentId ? core.getItem(item.parentId) : null;
      blockedBy = core.listBlockedByItems(item);
      blocking = core.listBlockingItems(item.id);
      linkedPages = core.listLinkedPagesForItem(item.id);
      comments = core.listItemComments(item.id, { limit: 50 });
      if (item.spaceId) {
        spaceName = core.getSpace(item.spaceId)?.name ?? null;
        if (item.statusId) {
          const st = core.listStatuses(item.spaceId).find((s) => s.id === item.statusId);
          statusName = itemStatusName(item, st);
          statusGroup = st?.group ?? null;
        }
        if (item.cycleId && core.isModuleEnabled("cycles", item.spaceId)) {
          cycle = core.getCycle(item.cycleId);
        }
      }
      if (item.labelIds.length > 0) {
        const byId = new Map(core.listLabels().map((l) => [l.id, l.name]));
        labelNames = item.labelIds
          .map((id) => byId.get(id))
          .filter((name): name is string => Boolean(name));
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  const links = readItemLinks(item.meta);

  if (args.json) {
    io.json({
      source: conn.mode,
      item,
      spaceName,
      statusName,
      labelNames,
      parent,
      cycle,
      subtasks,
      blockedBy,
      blocking,
      linkedPages,
      links,
      comments,
    });
    return 0;
  }

  const isCanceled = statusGroup === "canceled";
  const stateTag = item.archivedAt
    ? "archived"
    : item.completedAt
      ? "done"
      : isCanceled
        ? "canceled"
        : "open";
  const lines: string[] = [];
  lines.push(`[${item.id.slice(0, 6)}] ${item.title}  (${stateTag})`);
  if (spaceName || statusName) {
    const parts = [
      spaceName ? `Space: ${spaceName}` : null,
      statusName ? `Status: ${statusName}` : null,
    ].filter(Boolean);
    lines.push(`  ${parts.join(" · ")}`);
  }
  const startTime = readItemStartTime(item.meta);
  if (item.priority !== "none") lines.push(`  Priority:  ${item.priority}`);
  if (item.scheduledFor) {
    lines.push(
      `  Scheduled: ${formatHumanDateKey(item.scheduledFor)}${startTime ? ` at ${startTime}` : ""}`,
    );
  }
  if (item.dueAt) lines.push(`  Due:       ${formatHumanDateKey(item.dueAt.slice(0, 10))}`);
  if (item.estimatedMinutes !== null) lines.push(`  Estimate:  ~${item.estimatedMinutes}m`);
  if (item.daySlot) lines.push(`  Time:      ${item.daySlot}`);
  else if (startTime && !item.scheduledFor) lines.push(`  Time:      ${startTime}`);
  if (item.waitingOn) {
    const waitingLabel = formatWaitingLabel(item.waitingOn);
    const openQuestions = readOpenQuestions(item);
    if (openQuestions.length > 1) {
      lines.push(`  Waiting:   ${waitingLabel} (${openQuestions.length} open questions)`);
      for (const q of openQuestions) {
        lines.push(`             - ${q.question}`);
        if (q.answers.length > 0) {
          const formatted = q.answers.map(
            ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
          );
          lines.push(`               Answers: ${formatted.join(", ")}`);
        }
      }
    } else {
      const note = item.waitingNote ? ` — ${item.waitingNote}` : "";
      lines.push(`  Waiting:   ${waitingLabel}${note}`);
      const answers = readSuggestedAnswers(item).map(
        ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
      );
      if (answers.length > 0) lines.push(`  Answers:   ${answers.join(", ")}`);
    }
  }
  if (item.repeatRule) {
    const fromSuffix = item.repeatRule.from === "completion" ? " (from completion)" : "";
    const repeatEndedNote =
      item.completedAt === null
        ? item.archivedAt !== null
          ? " — won't come back while archived"
          : isCanceled
            ? " — won't come back while canceled"
            : ""
        : "";
    lines.push(
      `  Repeat:    ${formatRepeatRuleLabel(item.repeatRule)}${fromSuffix}${repeatEndedNote}`,
    );
  }
  if (labelNames.length > 0) {
    lines.push(`  Labels:    ${labelNames.join(", ")}`);
  }
  if (item.agentRef) {
    lines.push(`  Agent:     ${agentRefName(item.agentRef)}`);
  }
  if (parent) {
    lines.push(`  Parent:    [${parent.id.slice(0, 6)}] ${parent.title}`);
  }
  if (cycle) {
    lines.push(`  Cycle:     ${cycle.name} (${cycle.startDate} → ${cycle.endDate})`);
  }
  if (item.description.trim()) {
    lines.push("");
    lines.push("Notes:");
    for (const l of item.description.trim().split("\n")) {
      lines.push(`  ${l}`);
    }
  }
  if (blockedBy.length > 0) {
    lines.push("");
    lines.push(`Blocked by (${blockedBy.length}):`);
    for (const b of blockedBy) {
      lines.push(`  - [${b.completedAt ? "x" : " "}] [${b.id.slice(0, 6)}] ${b.title}`);
    }
  }
  if (blocking.length > 0) {
    lines.push("");
    lines.push(`Blocking (${blocking.length}):`);
    for (const b of blocking) {
      lines.push(`  - [${b.completedAt ? "x" : " "}] [${b.id.slice(0, 6)}] ${b.title}`);
    }
  }
  if (subtasks.length > 0) {
    const doneCount = subtasks.filter((s) => s.completedAt !== null).length;
    lines.push("");
    lines.push(`Subtasks (${doneCount}/${subtasks.length}):`);
    for (const s of subtasks) {
      lines.push(`  - [${s.completedAt ? "x" : " "}] [${s.id.slice(0, 6)}] ${s.title}`);
    }
  }
  if (linkedPages.length > 0) {
    lines.push("");
    lines.push(`Pages (${linkedPages.length}):`);
    for (const pg of linkedPages) {
      lines.push(`  - [${pg.id.slice(0, 6)}] [${pg.kind}] ${pg.title}`);
    }
  }
  if (links.length > 0) {
    lines.push("");
    lines.push(`Links (${links.length}):`);
    for (const link of links) {
      const tag = `[${link.kind.toUpperCase()}]`;
      const rendered = link.title ? `${link.title} — ${link.url}` : link.url;
      lines.push(`  - ${tag} ${rendered}`);
    }
  }
  if (comments.length > 0) {
    const shown = comments.slice(-10);
    lines.push("");
    lines.push(`Thread (${comments.length} comment${comments.length === 1 ? "" : "s"}):`);
    for (const c of shown) {
      const compact = c.body.replace(/\s+/g, " ").trim();
      lines.push(`  - [${c.kind}] ${actorName(c)}: ${compact}`);
    }
  }

  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work reply <id> "<answer>" [--keep|--done] [--note "..."] [--json]`
// ---------------------------------------------------------------------------

export interface ReplyCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  body: string;
  handback?: ReplyHandbackMode;
  waitingNote?: string;
  json?: boolean;
}

export async function runReplyCommand(args: ReplyCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const body = args.body.trim();

  if (!args.idOrPrefix.trim() || !body) {
    io.stderr('Usage: b4work reply <id> "<answer>" [--keep|--done] [--note "..."] [--json]\n');
    return 1;
  }
  if (body.length > 4000) {
    io.stderr("Reply text must be at most 4000 characters.\n");
    return 1;
  }
  if (args.waitingNote !== undefined && args.waitingNote.trim().length > 500) {
    io.stderr("--note must be at most 500 characters.\n");
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  let handback: ReplyHandbackMode = args.handback ?? "agent";
  let result: ReplyToItemResult & { delivery?: T3Delivery };

  if (conn.mode === "http") {
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io);
      if (!target) return 1;
      if (target.waitingOn !== "me" || target.completedAt !== null) {
        io.stderr(`[${target.id.slice(0, 6)}] "${target.title}" isn't waiting for an answer.\n`);
        return 1;
      }
      if (args.handback === undefined) {
        let agentsOn = true;
        try {
          if (target.spaceId) {
            const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
            const sp = spacesRes.spaces.find((s) => s.space.id === target.spaceId);
            if (sp) {
              agentsOn = sp.modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled);
            }
          } else if (conn.enabledModules) {
            agentsOn = conn.enabledModules.includes("agents");
          } else {
            const modsRes = await httpJson<{
              modules: Array<{ manifest: { id: string }; effectiveEnabled: boolean }>;
            }>(conn, "/api/modules");
            agentsOn = Boolean(
              modsRes.modules.find((m) => m.manifest.id === "agents")?.effectiveEnabled,
            );
          }
        } catch {
          agentsOn = true;
        }
        handback = agentsOn ? "agent" : "clear";
      }
      if (args.waitingNote !== undefined && handback !== "agent") {
        io.stderr("--note can only be used when handing the item back to an agent.\n");
        return 1;
      }
      result = await httpJson<ReplyToItemResult & { delivery?: T3Delivery }>(
        conn,
        `/api/items/${encodeURIComponent(target.id)}/reply`,
        {
          method: "POST",
          body: JSON.stringify({
            body,
            handback,
            ...(args.waitingNote !== undefined ? { waitingNote: args.waitingNote.trim() } : {}),
            expectedVersion: target.version,
          }),
        },
      );
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core);
      if (!target) return 1;
      if (target.waitingOn !== "me" || target.completedAt !== null) {
        io.stderr(`[${target.id.slice(0, 6)}] "${target.title}" isn't waiting for an answer.\n`);
        return 1;
      }
      if (args.handback === undefined) {
        handback = core.isModuleEnabled("agents", target.spaceId) ? "agent" : "clear";
      }
      if (args.waitingNote !== undefined && handback !== "agent") {
        io.stderr("--note can only be used when handing the item back to an agent.\n");
        return 1;
      }
      result = core.replyToItem(
        {
          itemId: target.id,
          body,
          handback,
          ...(args.waitingNote !== undefined ? { waitingNote: args.waitingNote.trim() } : {}),
          expectedVersion: target.version,
        },
        { actor: CLI_USER_ACTOR },
      );
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({ source: conn.mode, handback, ...result });
    return 0;
  }

  if (result.remainingQuestions && result.remainingQuestions > 0) {
    io.stdout(
      `Answered "${body}" on "${result.item.title}". ${countOf(result.remainingQuestions, "question")} left.\n`,
    );
    return 0;
  }
  if (result.delivery) {
    switch (result.delivery.status) {
      case "sent":
        io.stdout(`Sent to the agent that works on "${result.item.title}".\n`);
        return 0;
      case "soon":
        io.stdout(`Answered "${body}" on "${result.item.title}".\n`);
        return 0;
      case "waits":
        io.stdout("T3 Code doesn't answer right now. The agent gets this once it does.\n");
        return 0;
      case "refused":
        io.stdout(`Replied, and "${result.item.title}" is with the agent again.\n`);
        io.stderr(`${result.delivery.problem}\n`);
        return 0;
    }
  }
  if (handback === "agent") {
    io.stdout(`Replied, and "${result.item.title}" is with the agent again.\n`);
    return 0;
  }
  if (handback === "complete") {
    io.stdout(`Replied, and completed "${result.item.title}".\n`);
    if (result.openSubtaskIds && result.openSubtaskIds.length > 0) {
      io.stdout(
        `  ${countOf(result.openSubtaskIds.length, "subtask")} ${result.openSubtaskIds.length === 1 ? "is" : "are"} still open.\n`,
      );
    }
    return 0;
  }
  io.stdout(`Replied to "${result.item.title}".\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// Shared Enriched Item Prompt Builders (`b4work prompt` & `b4work handoff --prompt`)
// ---------------------------------------------------------------------------

function buildEnrichedItemPromptFromCore(
  core: B4WorkCore,
  item: Item,
): { prompt: string; includeAgentContext: boolean } {
  const parent = item.parentId ? core.getItem(item.parentId) : null;
  const subtasks = core.listSubtasks(item.id);
  const blockedBy = core.listBlockedByItems(item);
  const blocking = core.listBlockingItems(item.id);
  const linkedPages = core.listLinkedPagesForItem(item.id);
  const comments = core.listItemComments(item.id, { limit: 20 });

  let space: { name: string; slug?: string; settings?: Record<string, unknown> } | null = null;
  let statusName: string | null = null;
  let cycle: Cycle | null = null;
  if (item.spaceId) {
    const sp = core.getSpace(item.spaceId);
    if (sp) {
      space = { name: sp.name, slug: sp.slug, settings: sp.settings };
      if (item.statusId) {
        statusName = itemStatusName(
          item,
          core.listStatuses(sp.id).find((st) => st.id === item.statusId),
        );
      }
      if (item.cycleId && core.isModuleEnabled("cycles", sp.id)) {
        cycle = core.getCycle(item.cycleId);
      }
    }
  }

  const includeAgentContext = item.spaceId
    ? core.isModuleEnabled("agents", item.spaceId)
    : Boolean(
        core.listEffectiveModules().find((m) => m.manifest.id === "agents")?.effectiveEnabled,
      );

  let labelNames: string[] = [];
  if (item.labelIds.length > 0) {
    const byId = new Map(core.listLabels().map((l) => [l.id, l.name]));
    labelNames = item.labelIds
      .map((id) => byId.get(id))
      .filter((name): name is string => Boolean(name));
  }

  const prompt = buildItemHandoffPrompt({
    item,
    space,
    statusName,
    labelNames,
    parent,
    cycle,
    subtasks,
    blockedBy,
    blocking,
    linkedPages,
    comments,
    includeAgentContext,
  });

  return { prompt, includeAgentContext };
}

async function buildEnrichedItemPromptFromHttp(
  conn: CliConnectionInfo,
  itemId: string,
): Promise<{ item: Item; prompt: string; includeAgentContext: boolean }> {
  const detail = await httpJson<{
    item: Item;
    subtasks: Item[];
    parent: Item | null;
    blockedBy: Item[];
    blocking: Item[];
    linkedPages?: LinkedPageSummary[];
    comments: ItemComment[];
  }>(conn, `/api/items/${encodeURIComponent(itemId)}`);

  const item = detail.item;
  const subtasks = detail.subtasks ?? [];
  const parent = detail.parent ?? null;
  const blockedBy = detail.blockedBy ?? [];
  const blocking = detail.blocking ?? [];
  const linkedPages = detail.linkedPages ?? [];
  const comments = detail.comments ?? [];

  const [spacesRes, labelsRes, modulesRes, cyclesRes] = await Promise.all([
    httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces").catch(() => ({
      spaces: [] as SpaceWithMeta[],
    })),
    item.labelIds.length > 0
      ? httpJson<{ labels: Label[] }>(conn, "/api/labels").catch(() => ({
          labels: [] as Label[],
        }))
      : Promise.resolve({ labels: [] as Label[] }),
    httpJson<{
      modules: Array<{
        manifest: { id: string };
        globalMode: string;
        effectiveEnabled: boolean;
      }>;
    }>(conn, "/api/modules").catch(() => ({ modules: [] })),
    item.cycleId && item.spaceId
      ? httpJson<{ cycles: CycleWithProgress[] }>(
          conn,
          `/api/spaces/${encodeURIComponent(item.spaceId)}/cycles`,
        ).catch(() => ({ cycles: [] as CycleWithProgress[] }))
      : Promise.resolve({ cycles: [] as CycleWithProgress[] }),
  ]);

  let space: { name: string; slug?: string; settings?: Record<string, unknown> } | null = null;
  let statusName: string | null = null;
  let cycle: Cycle | null = null;
  let includeAgentContext = false;

  if (item.spaceId) {
    const sp = spacesRes.spaces.find((s) => s.space.id === item.spaceId);
    if (sp) {
      space = {
        name: sp.space.name,
        slug: sp.space.slug,
        settings: sp.space.settings,
      };
      if (item.statusId) {
        statusName = itemStatusName(
          item,
          sp.statuses.find((st) => st.id === item.statusId),
        );
      }
      includeAgentContext = sp.modules.some(
        (m) => m.manifest.id === "agents" && m.effectiveEnabled,
      );
      if (
        item.cycleId &&
        sp.modules.some((m) => m.manifest.id === "cycles" && m.effectiveEnabled)
      ) {
        cycle = cyclesRes.cycles.find((c) => c.cycle.id === item.cycleId)?.cycle ?? null;
      }
    }
  } else {
    const globalAgents = modulesRes.modules.find((m) => m.manifest.id === "agents");
    includeAgentContext = Boolean(globalAgents?.effectiveEnabled);
  }

  let labelNames: string[] = [];
  if (item.labelIds.length > 0) {
    const byId = new Map(labelsRes.labels.map((l) => [l.id, l.name]));
    labelNames = item.labelIds
      .map((id) => byId.get(id))
      .filter((name): name is string => Boolean(name));
  }

  const prompt = buildItemHandoffPrompt({
    item,
    space,
    statusName,
    labelNames,
    parent,
    cycle,
    subtasks,
    blockedBy,
    blocking,
    linkedPages,
    comments,
    includeAgentContext,
  });

  return { item, prompt, includeAgentContext };
}

// ---------------------------------------------------------------------------
// `b4work handoff <id-or-prefix> "<instructions>" [--ref "..."] [--in-progress] [--prompt] [--json]`
// ---------------------------------------------------------------------------

export interface HandoffCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  instructions: string;
  agentRef?: string;
  moveToInProgress?: boolean;
  prompt?: boolean;
  json?: boolean;
}

export async function runHandoffCommand(args: HandoffCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const instructions = args.instructions.trim();

  if (!args.idOrPrefix.trim() || !instructions) {
    io.stderr(
      'Usage: b4work handoff <id> "<instructions>" [--ref "..."] [--in-progress] [--prompt] [--json]\n',
    );
    return 1;
  }
  if (instructions.length > 4000) {
    io.stderr("The instructions must be at most 4000 characters.\n");
    return 1;
  }
  if (args.agentRef !== undefined && args.agentRef.trim().length > 500) {
    io.stderr("--ref must be at most 500 characters.\n");
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  const trimmedRef = args.agentRef !== undefined ? args.agentRef.trim() || null : undefined;
  let result: HandoffToAgentResult;
  let promptText: string | undefined;

  if (conn.mode === "http") {
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io);
      if (!target) return 1;
      result = await httpJson<HandoffToAgentResult>(
        conn,
        `/api/items/${encodeURIComponent(target.id)}/handoff`,
        {
          method: "POST",
          body: JSON.stringify({
            instructions,
            ...(trimmedRef !== undefined ? { agentRef: trimmedRef } : {}),
            ...(args.moveToInProgress ? { moveToInProgress: true } : {}),
            expectedVersion: target.version,
          }),
        },
      );
      if (args.prompt) {
        const built = await buildEnrichedItemPromptFromHttp(conn, result.item.id);
        promptText = built.prompt;
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core);
      if (!target) return 1;
      result = core.handoffItemToAgent(
        {
          itemId: target.id,
          instructions,
          ...(trimmedRef !== undefined ? { agentRef: trimmedRef } : {}),
          ...(args.moveToInProgress ? { moveToInProgress: true } : {}),
          expectedVersion: target.version,
        },
        { actor: CLI_USER_ACTOR },
      );
      if (args.prompt) {
        const built = buildEnrichedItemPromptFromCore(core, result.item);
        promptText = built.prompt;
      }
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({
      source: conn.mode,
      ...result,
      ...(promptText !== undefined ? { prompt: promptText } : {}),
    });
    return 0;
  }

  if (args.prompt && promptText !== undefined) {
    io.stdout(`${promptText}\n`);
    io.stderr(`Handed off [${result.item.id.slice(0, 6)}] "${result.item.title}" to an agent.\n`);
    return 0;
  }

  const refSuffix = result.item.agentRef ? ` · ${agentRefName(result.item.agentRef)}` : "";
  io.stdout(
    `Handed off [${result.item.id.slice(0, 6)}] "${result.item.title}" to an agent${refSuffix}.\n`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work prompt <id-or-prefix> [--raw] [--json]`
// ---------------------------------------------------------------------------

export interface PromptCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  raw?: boolean;
  json?: boolean;
}

export async function runPromptCommand(args: PromptCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  if (!args.idOrPrefix.trim()) {
    io.stderr("Usage: b4work prompt <id> [--raw] [--json]\n");
    return 1;
  }
  if (args.raw && args.json) {
    io.stderr("Cannot combine --raw and --json on `b4work prompt`.\n");
    return 1;
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  let item: Item;
  let prompt: string;
  let includeAgentContext = false;

  if (conn.mode === "http") {
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, undefined, {
        includeArchived: true,
      });
      if (!target) return 1;
      const built = await buildEnrichedItemPromptFromHttp(conn, target.id);
      item = built.item;
      prompt = built.prompt;
      includeAgentContext = built.includeAgentContext;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      const target = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core, {
        includeArchived: true,
      });
      if (!target) return 1;
      item = target;
      const built = buildEnrichedItemPromptFromCore(core, item);
      prompt = built.prompt;
      includeAgentContext = built.includeAgentContext;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.json) {
    io.json({ source: conn.mode, itemId: item.id, includeAgentContext, prompt });
    return 0;
  }

  io.stdout(`${prompt}\n`);
  if (!args.raw) {
    io.stderr(`B4Work prompt for [${item.id.slice(0, 6)}] (${prompt.length} chars)\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work calendar export [--space <slug>] [--include-completed] [--full] [--no-cycles] [--reminders] [--out <path.ics>]`
// ---------------------------------------------------------------------------

export interface CalendarExportCommandArgs extends CliConnectionArgs {
  spaceFlag?: string;
  includeCompleted?: boolean;
  full?: boolean;
  noCycles?: boolean;
  reminders?: boolean;
  outPath?: string;
}

function writeIcsFileAtomicSafe(outPath: string, content: string): string {
  const absOut = resolve(outPath);
  const existingBefore = lstatSafe(absOut);
  if (existingBefore) {
    if (existingBefore.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${absOut}`);
    }
    if (existingBefore.isDirectory()) {
      throw new Error(`Output path is a directory: ${absOut}`);
    }
  }
  const parentDir = dirname(absOut);
  mkdirSync(parentDir, { recursive: true });
  const tmpPath = join(parentDir, `.b4work-ics-${randomUUID()}.tmp`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    if (lstatSafe(absOut)?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${absOut}`);
    }
    renameSync(tmpPath, absOut);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return absOut;
}

export async function runCalendarExportCommand(args: CalendarExportCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let icsText: string;

  if (conn.mode === "http") {
    try {
      let spaceId: string | undefined;
      if (args.spaceFlag !== undefined) {
        const needle = args.spaceFlag.trim().toLowerCase();
        const spacesRes = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
        const matched = spacesRes.spaces.find(
          (s) => s.space.slug.toLowerCase() === needle || s.space.name.toLowerCase() === needle,
        );
        if (!matched) {
          io.stderr(
            `${formatSpaceNotFound(
              args.spaceFlag,
              spacesRes.spaces.map((s) => s.space),
            )}\n`,
          );
          return 1;
        }
        spaceId = matched.space.id;
      }

      const qs = new URLSearchParams();
      if (spaceId) qs.set("spaceId", spaceId);
      if (args.includeCompleted) qs.set("includeCompleted", "true");
      if (args.full) qs.set("summaryOnly", "false");
      if (args.noCycles) qs.set("includeCycles", "false");
      if (args.reminders) qs.set("reminders", "1");
      const queryStr = qs.toString() ? `?${qs.toString()}` : "";

      const res = await fetch(`${conn.baseUrl}/api/calendar.ics${queryStr}`, {
        headers: {
          authorization: `Bearer ${conn.token}`,
          "x-b4work-actor-type": "user",
          "x-b4work-actor-id": "cli",
        },
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        io.stderr(`${body.error ?? `HTTP ${res.status}`}\n`);
        return 1;
      }
      icsText = await res.text();
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else {
    if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
      io.stderr(`Database file not found: ${conn.dbPath}\n`);
      return 1;
    }
    const core = openCoreForCli(conn.dbPath, io);
    if (!core) return 1;
    try {
      let spaceId: string | undefined;
      if (args.spaceFlag !== undefined) {
        const needle = args.spaceFlag.trim().toLowerCase();
        const spaces = core.listSpaces();
        const matched = spaces.find(
          (s) => s.slug.toLowerCase() === needle || s.name.toLowerCase() === needle,
        );
        if (!matched) {
          io.stderr(`${formatSpaceNotFound(args.spaceFlag, spaces)}\n`);
          return 1;
        }
        spaceId = matched.id;
      }
      icsText = core.exportCalendarIcs({
        spaceId,
        includeCompleted: Boolean(args.includeCompleted),
        summaryOnly: !args.full,
        includeCycles: !args.noCycles,
        ...(args.reminders ? { includeReminders: true } : {}),
      });
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      core.close();
    }
  }

  if (args.outPath) {
    try {
      const savedPath = writeIcsFileAtomicSafe(args.outPath, icsText);
      const eventCount = (icsText.match(/^BEGIN:VEVENT\r?$/gm) ?? []).length;
      io.stdout(`Exported calendar (.ics) to ${savedPath} (${countOf(eventCount, "event")}).\n`);
      return 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  io.raw(icsText);
  return 0;
}

// ---------------------------------------------------------------------------
// `b4work trash [list | restore <type> <id-or-prefix>] [--type <type>] [--q <query>] [--json]`
// ---------------------------------------------------------------------------

export interface TrashCommandArgs extends CliConnectionArgs {
  subcommand?: "list" | "restore";
  entityType?: TrashEntityType;
  idOrPrefix?: string;
  query?: string;
  limit?: number;
  json?: boolean;
}

export async function runTrashCommand(args: TrashCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const sub = args.subcommand ?? "list";

  if (args.entityType !== undefined) {
    const parsedType = TrashEntityTypeSchema.safeParse(args.entityType);
    if (!parsedType.success) {
      io.stderr(
        `Invalid trash entity type "${String(args.entityType)}". Expected: item, page, space, habit, or cycle.\n`,
      );
      return 1;
    }
  }

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (sub === "list") {
    let entries: TrashEntry[] = [];
    if (conn.mode === "http") {
      try {
        const qs = new URLSearchParams();
        if (args.entityType) qs.set("entityType", args.entityType);
        if (args.query?.trim()) qs.set("q", args.query.trim());
        if (args.limit !== undefined) qs.set("limit", String(args.limit));
        const res = await httpJson<{ entries: TrashEntry[] }>(
          conn,
          `/api/trash${qs.toString() ? `?${qs.toString()}` : ""}`,
        );
        entries = res.entries;
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    } else {
      if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
        io.stderr(`Database file not found: ${conn.dbPath}\n`);
        return 1;
      }
      const core = openCoreForCli(conn.dbPath, io);
      if (!core) return 1;
      try {
        entries = core.listTrash({
          entityType: args.entityType,
          q: args.query,
          limit: args.limit,
        });
      } catch (err) {
        io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        core.close();
      }
    }

    if (args.json) {
      io.json({ source: conn.mode, entries });
      return 0;
    }

    io.stdout(`Trash (${entries.length}):\n`);
    if (entries.length === 0) {
      io.stdout("  (empty)\n");
      return 0;
    }
    for (const e of entries) {
      const spSuffix = e.spaceName && e.entityType !== "space" ? ` · ${e.spaceName}` : "";
      const blockedSuffix = e.parentSpaceDeleted ? " [restore Space first]" : "";
      io.stdout(
        `  - [${e.entityType}] [${e.id.slice(0, 6)}] ${e.title}${spSuffix}${blockedSuffix}\n`,
      );
    }
    return 0;
  }

  // restore <type> <id>
  if (!args.entityType || !args.idOrPrefix?.trim()) {
    io.stderr("Usage: b4work trash restore <item|page|space|habit|cycle> <id> [--json]\n");
    return 1;
  }
  const needle = args.idOrPrefix.trim().toLowerCase();
  if (!/^[0-9a-f-]{6,36}$/.test(needle)) {
    io.stderr(`No deleted ${args.entityType} starts with "${args.idOrPrefix}".\n`);
    return 1;
  }

  const isFullUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(needle);

  if (conn.mode === "http") {
    try {
      let targetId = needle;
      if (!isFullUuid) {
        const listRes = await httpJson<{ entries: TrashEntry[] }>(
          conn,
          `/api/trash?entityType=${encodeURIComponent(args.entityType)}&idPrefix=${encodeURIComponent(needle)}&limit=10`,
        );
        if (listRes.entries.some((e) => !e.id.toLowerCase().startsWith(needle))) {
          io.stderr(
            "The running B4Work is older than this command. Restart B4Work or pass the full ID.\n",
          );
          return 1;
        }
        const matches = listRes.entries;
        if (matches.length === 0) {
          io.stderr(`No deleted ${args.entityType} starts with "${args.idOrPrefix}".\n`);
          return 1;
        }
        if (matches.length > 1) {
          io.stderr(
            `${matches.length >= 10 ? "10+" : matches.length} deleted ${args.entityType}s start with "${args.idOrPrefix}". Write more of the ID:\n`,
          );
          for (const m of matches.slice(0, 5)) {
            io.stderr(`  - [${m.id.slice(0, 8)}] ${m.title}\n`);
          }
          return 1;
        }
        const target = matches[0];
        if (!target) return 1;
        targetId = target.id;
      }
      const res = await httpJson<{ restored: RestoreTrashResult }>(conn, "/api/trash/restore", {
        method: "POST",
        body: JSON.stringify({ entityType: args.entityType, id: targetId }),
      });
      if (args.json) {
        io.json({ source: conn.mode, restored: res.restored });
        return 0;
      }
      io.stdout(
        `Restored ${res.restored.entityType} [${res.restored.id.slice(0, 6)}] "${res.restored.title}".\n`,
      );
      for (const w of res.restored.warnings) io.stdout(`  Note: ${w}\n`);
      return 0;
    } catch (err) {
      io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }
  const core = openCoreForCli(conn.dbPath, io);
  if (!core) return 1;
  try {
    let targetId = needle;
    if (!isFullUuid) {
      const matches = core.listTrash({
        entityType: args.entityType,
        idPrefix: needle,
        limit: 10,
      });
      if (matches.length === 0) {
        io.stderr(`No deleted ${args.entityType} starts with "${args.idOrPrefix}".\n`);
        return 1;
      }
      if (matches.length > 1) {
        io.stderr(
          `${matches.length >= 10 ? "10+" : matches.length} deleted ${args.entityType}s start with "${args.idOrPrefix}". Write more of the ID:\n`,
        );
        for (const m of matches.slice(0, 5)) {
          io.stderr(`  - [${m.id.slice(0, 8)}] ${m.title}\n`);
        }
        return 1;
      }
      const target = matches[0];
      if (!target) return 1;
      targetId = target.id;
    }
    const restored = core.restoreFromTrash(
      { entityType: args.entityType, id: targetId },
      { actor: { type: "user", id: "cli" } },
    );
    if (args.json) {
      io.json({ source: conn.mode, restored });
      return 0;
    }
    io.stdout(
      `Restored ${restored.entityType} [${restored.id.slice(0, 6)}] "${restored.title}".\n`,
    );
    for (const w of restored.warnings) io.stdout(`  Note: ${w}\n`);
    return 0;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    core.close();
  }
}

// ---------------------------------------------------------------------------
// `b4work wait <id-or-prefix> [--timeout <seconds|duration>] [--json]`
// ---------------------------------------------------------------------------

const DEFAULT_WAIT_TIMEOUT_MS = 3600 * 1000;
const MAX_WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_POLL_MS = 1000;

export function parseWaitTimeoutMs(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_WAIT_TIMEOUT_MS;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = match[2] ?? "s";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(amount * mult);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_TIMEOUT_MS) return null;
  return ms;
}

type WaitStopReason =
  | "taken_back"
  | "archived"
  | "canceled"
  | "deleted"
  | "completed"
  | "deferred"
  | "waiting_on_other"
  | "not_waiting";

type WaitEvaluation =
  | { done: false }
  | {
      done: true;
      code: 0;
      answer: LatestUserAnswer;
      title: string;
      waitingOn: Item["waitingOn"];
      completed: boolean;
      takenOver: boolean;
    }
  | {
      done: true;
      code: 3;
      reason: WaitStopReason;
      title: string;
      message: string;
    };

function evaluateWaitState(
  itemId: string,
  lastKnownTitle: string,
  item: Item | null,
  statusGroup: StatusGroup | null,
  latestUserAnswer: LatestUserAnswer | null,
): WaitEvaluation {
  const short = itemId.slice(0, 6);
  if (!item) {
    return {
      done: true,
      code: 3,
      reason: "deleted",
      title: lastKnownTitle,
      message: `No longer waiting: [${short}] "${lastKnownTitle}" was deleted.`,
    };
  }
  if (item.archivedAt !== null) {
    return {
      done: true,
      code: 3,
      reason: "archived",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" was archived.`,
    };
  }
  if (statusGroup === "canceled") {
    return {
      done: true,
      code: 3,
      reason: "canceled",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" was canceled.`,
    };
  }
  if (item.completedAt !== null || statusGroup === "done") {
    if (latestUserAnswer) {
      return {
        done: true,
        code: 0,
        answer: latestUserAnswer,
        title: item.title,
        waitingOn: item.waitingOn,
        completed: true,
        takenOver: false,
      };
    }
    return {
      done: true,
      code: 3,
      reason: "completed",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" was completed without an approval or answer.`,
    };
  }
  if (item.waitingOn === "me") {
    if (item.waitingNote === "You took this back.") {
      return {
        done: true,
        code: 3,
        reason: "taken_back",
        title: item.title,
        message: `No longer waiting: [${short}] "${item.title}" was taken back by the user.`,
      };
    }
    return { done: false };
  }
  if (item.waitingOn === "agent") {
    if (latestUserAnswer) {
      return {
        done: true,
        code: 0,
        answer: latestUserAnswer,
        title: item.title,
        waitingOn: item.waitingOn,
        completed: false,
        takenOver: false,
      };
    }
    return {
      done: true,
      code: 3,
      reason: "not_waiting",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" is with an agent and not waiting for an answer.`,
    };
  }
  if (latestUserAnswer) {
    return {
      done: true,
      code: 0,
      answer: latestUserAnswer,
      title: item.title,
      waitingOn: item.waitingOn,
      completed: false,
      takenOver: true,
    };
  }
  if (item.waitingOn === "date") {
    return {
      done: true,
      code: 3,
      reason: "deferred",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" was put off to Later.`,
    };
  }
  if (item.waitingOn === "other") {
    return {
      done: true,
      code: 3,
      reason: "waiting_on_other",
      title: item.title,
      message: `No longer waiting: [${short}] "${item.title}" is now waiting on someone else.`,
    };
  }
  return {
    done: true,
    code: 3,
    reason: "taken_back",
    title: item.title,
    message: `No longer waiting: [${short}] "${item.title}" was taken back by the user.`,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatTimeoutLabel(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

export interface WaitCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  timeout?: string;
  json?: boolean;
  /** Internal polling interval override for tests (default 1000ms). */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export async function runWaitCommand(args: WaitCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  if (!args.idOrPrefix.trim()) {
    io.stderr("Usage: b4work wait <id> [--timeout <seconds|duration>] [--json]\n");
    return 1;
  }

  const timeoutMs = parseWaitTimeoutMs(args.timeout);
  if (timeoutMs === null) {
    io.stderr(
      `Invalid --timeout "${args.timeout}". Expected seconds (e.g. 3600) or a duration (e.g. 30s, 15m, 2h).\n`,
    );
    return 1;
  }
  const pollIntervalMs = Math.max(10, args.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS);

  let conn: CliConnectionInfo;
  try {
    conn = await resolveCliConnection({
      dbPath: args.dbPath,
      explicitDbFlag: Boolean(args.explicitDbFlag),
      directSqliteOnly: args.directSqliteOnly,
      host: args.host,
      port: args.port,
      explicitHttpTarget: Boolean(args.explicitHttpTarget),
      preferHostPortOverEnvUrl: Boolean(args.preferHostPortOverEnvUrl),
      envUrl: args.envUrl,
      envToken: args.envToken,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (conn.mode === "sqlite" && args.explicitDbFlag && !existsSync(conn.dbPath)) {
    io.stderr(`Database file not found: ${conn.dbPath}\n`);
    return 1;
  }

  const abortController = new AbortController();
  const forwardAbort = () => abortController.abort();
  args.signal?.addEventListener("abort", forwardAbort, { once: true });
  const onSigInt = () => abortController.abort();
  const onSigTerm = () => abortController.abort();
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const core = conn.mode === "sqlite" ? openCoreForCli(conn.dbPath, io) : null;
  if (conn.mode === "sqlite" && !core) {
    args.signal?.removeEventListener("abort", forwardAbort);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    return 1;
  }

  try {
    const initial = await resolveItemByIdOrPrefix(conn, args.idOrPrefix, io, core ?? undefined, {
      includeArchived: true,
    });
    if (!initial) return 1;

    const itemId = initial.id;
    let lastKnownTitle = initial.title;

    const statusGroupById = new Map<string, StatusGroup>();
    const loadHttpStatusGroups = async (): Promise<void> => {
      if (conn.mode !== "http") return;
      try {
        const res = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
        statusGroupById.clear();
        for (const entry of res.spaces) {
          for (const st of entry.statuses) {
            statusGroupById.set(st.id, st.group);
          }
        }
      } catch {
        // Non-fatal: status group lookup is only needed to distinguish canceled statuses
      }
    };
    if (conn.mode === "http") {
      await loadHttpStatusGroups();
    }

    const fetchState = async (): Promise<{
      item: Item | null;
      statusGroup: StatusGroup | null;
      latestUserAnswer: LatestUserAnswer | null;
    }> => {
      if (conn.mode === "http") {
        try {
          const detail = await httpJson<{
            item: Item;
            comments: ItemComment[];
            latestUserAnswer?: LatestUserAnswer;
          }>(conn, `/api/items/${encodeURIComponent(itemId)}`);
          let statusGroup: StatusGroup | null = null;
          if (detail.item.statusId) {
            statusGroup = statusGroupById.get(detail.item.statusId) ?? null;
            if (statusGroup === null) {
              await loadHttpStatusGroups();
              statusGroup = statusGroupById.get(detail.item.statusId) ?? null;
            }
          }
          return {
            item: detail.item,
            statusGroup,
            latestUserAnswer: detail.latestUserAnswer ?? null,
          };
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status === 404) {
            return { item: null, statusGroup: null, latestUserAnswer: null };
          }
          throw err;
        }
      }
      const liveCore = core as B4WorkCore;
      const item = liveCore.getItem(itemId);
      if (!item) {
        return { item: null, statusGroup: null, latestUserAnswer: null };
      }
      const statusGroup = item.statusId ? (liveCore.getStatus(item.statusId)?.group ?? null) : null;
      const latestUserAnswer = liveCore.getLatestUserAnswerForItem(itemId);
      return { item, statusGroup, latestUserAnswer };
    };

    const deadline = Date.now() + timeoutMs;
    let consecutiveNetworkErrors = 0;

    while (true) {
      let state: {
        item: Item | null;
        statusGroup: StatusGroup | null;
        latestUserAnswer: LatestUserAnswer | null;
      };
      try {
        state = await fetchState();
        consecutiveNetworkErrors = 0;
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 401 || status === 403 || status === 400) {
          io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
        consecutiveNetworkErrors += 1;
        if (consecutiveNetworkErrors >= 3) {
          io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const ok = await sleepAbortable(
          Math.min(pollIntervalMs, remaining),
          abortController.signal,
        );
        if (!ok) return 130;
        continue;
      }

      if (state.item) lastKnownTitle = state.item.title;
      const evaluated = evaluateWaitState(
        itemId,
        lastKnownTitle,
        state.item,
        state.statusGroup,
        state.latestUserAnswer,
      );
      if (evaluated.done) {
        if (evaluated.code === 0) {
          const { answer, title, waitingOn, completed, takenOver } = evaluated;
          if (args.json) {
            io.json({
              source: conn.mode,
              status: "answered",
              itemId,
              title,
              kind: answer.kind,
              question: answer.question,
              answer: answer.answer,
              answeredAt: answer.answeredAt,
              waitingOn,
              completed,
              ...(takenOver ? { takenOver: true } : {}),
            });
            return 0;
          }
          const short = itemId.slice(0, 6);
          const heading =
            answer.kind === "approved"
              ? `Approved: [${short}] ${title}`
              : answer.kind === "changes"
                ? `Changes requested: [${short}] ${title}`
                : completed
                  ? `Answered (completed): [${short}] ${title}`
                  : takenOver
                    ? `Answered (taken over by user): [${short}] ${title}`
                    : `Answered: [${short}] ${title}`;
          const lines = [heading];
          if (answer.question) {
            lines.push(
              `${answer.kind === "answer" ? "Question" : "Handed in"}: ${answer.question}`,
            );
          }
          lines.push(`${answer.kind === "changes" ? "Changes" : "Answer"}: ${answer.answer}`);
          io.stdout(`${lines.join("\n")}\n`);
          return 0;
        }

        if (args.json) {
          io.json({
            source: conn.mode,
            status: "stopped",
            reason: evaluated.reason,
            itemId,
            title: evaluated.title,
            message: evaluated.message,
          });
          return 3;
        }
        io.stdout(`${evaluated.message}\n`);
        return 3;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const ok = await sleepAbortable(Math.min(pollIntervalMs, remaining), abortController.signal);
      if (!ok) return 130;
    }

    const short = itemId.slice(0, 6);
    const timeoutLabel = formatTimeoutLabel(timeoutMs);
    const timeoutMessage = `Timed out waiting for an answer on [${short}] "${lastKnownTitle}" after ${timeoutLabel}.`;
    if (args.json) {
      io.json({
        source: conn.mode,
        status: "timeout",
        itemId,
        title: lastKnownTitle,
        timeoutSeconds: Math.round(timeoutMs / 1000),
        message: timeoutMessage,
      });
      return 2;
    }
    io.stderr(`${timeoutMessage}\n`);
    return 2;
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    args.signal?.removeEventListener("abort", forwardAbort);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    core?.close();
  }
}

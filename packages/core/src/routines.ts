import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type BackupInfo,
  getLocalDateKey,
  mondayOf,
  type RoutineCadence,
  type RoutineKind,
  type RoutineRun,
  type ScheduledRoutine,
  type UpdateRoutineInput,
} from "@b4work/contracts";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import {
  createSqliteBackup,
  ensureDailyBackupWithStatus,
  syncBackupsToOffsiteDir,
} from "./backup.ts";
import { type GithubQueryRunner, syncGithubToCore } from "./connectors.ts";
import { B4WorkError } from "./errors.ts";
import { safeJsonParse } from "./mappers.ts";

const activeRoutineIds = new Set<string>();
export const GITHUB_SYNC_FAILING_SINCE_KEY = "github_sync_failing_since";

interface RoutineRow {
  id: string;
  kind: string;
  name: string;
  description: string;
  cadence: string;
  enabled: number;
  config_json: string;
  last_run_at: string | null;
  last_status: string | null;
  last_summary: string | null;
  created_at: string;
  updated_at: string;
}

interface RoutineRunRow {
  id: string;
  routine_id: string;
  status: string;
  summary: string;
  started_at: string;
  finished_at: string;
}

export interface RoutineOutcome {
  routine: ScheduledRoutine;
  run: RoutineRun;
  /** Undoes everything the run changed. Null when that isn't one batch, or nothing changed. */
  batchId: string | null;
}

function mapRoutineRow(row: RoutineRow): ScheduledRoutine {
  // The stored name is from the version that added the routine
  const builtIn = DEFAULT_ROUTINES.find((routine) => routine.kind === row.kind);
  return {
    id: row.id,
    kind: row.kind as RoutineKind,
    name: builtIn?.name ?? row.name,
    description: builtIn?.description ?? row.description,
    cadence: row.cadence as RoutineCadence,
    enabled: Boolean(row.enabled),
    config: safeJsonParse(row.config_json, {}),
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status as "ok" | "error" | null,
    lastSummary: row.last_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRoutineRunRow(row: RoutineRunRow): RoutineRun {
  return {
    id: row.id,
    routineId: row.routine_id,
    status: row.status as "ok" | "error",
    summary: row.summary,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

const DEFAULT_ROUTINES: ReadonlyArray<{
  id: string;
  kind: RoutineKind;
  name: string;
  description: string;
  cadence: RoutineCadence;
  enabled: boolean;
}> = [
  {
    id: "routine-daily-backup",
    kind: "daily_backup",
    name: "Daily backup",
    description: "Saves everything, and keeps the last 14 days, and up to three backups of a day.",
    cadence: "daily",
    enabled: true,
  },
  {
    id: "routine-weekly-review",
    kind: "weekly_review_page",
    name: "Weekly review page",
    description:
      "Every Monday, writes a page about the week before: what got done, your habits and your cycles.",
    cadence: "weekly",
    // Nobody should find pages that they didn't ask for
    enabled: false,
  },
  {
    id: "routine-github-sync",
    kind: "github_sync",
    name: "GitHub sync",
    description: "Brings in pull requests that wait for your review and issues assigned to you.",
    cadence: "hourly",
    enabled: false,
  },
];

export function ensureDefaultRoutines(db: DatabaseSync, nowIso: string): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO scheduled_routines
      (id, kind, name, description, cadence, enabled, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
  );
  for (const r of DEFAULT_ROUTINES) {
    stmt.run(r.id, r.kind, r.name, r.description, r.cadence, r.enabled ? 1 : 0, nowIso, nowIso);
  }
}

export function listScheduledRoutines(db: DatabaseSync, nowIso: string): ScheduledRoutine[] {
  ensureDefaultRoutines(db, nowIso);
  const rows = db
    .prepare("SELECT * FROM scheduled_routines ORDER BY created_at ASC, id ASC")
    .all() as unknown as RoutineRow[];
  return rows.map(mapRoutineRow);
}

export function getScheduledRoutine(
  db: DatabaseSync,
  id: string,
  nowIso: string,
): ScheduledRoutine | null {
  ensureDefaultRoutines(db, nowIso);
  const row = db.prepare("SELECT * FROM scheduled_routines WHERE id = ?").get(id) as unknown as
    | RoutineRow
    | undefined;
  return row ? mapRoutineRow(row) : null;
}

export function updateScheduledRoutine(
  db: DatabaseSync,
  id: string,
  patch: UpdateRoutineInput,
  nowIso: string,
): ScheduledRoutine {
  const existing = getScheduledRoutine(db, id, nowIso);
  if (!existing) throw new B4WorkError("NOT_FOUND", `Routine not found: ${id}`);

  const enabled = patch.enabled ?? existing.enabled;
  const cadence = patch.cadence ?? existing.cadence;
  const config = patch.config ? { ...existing.config, ...patch.config } : existing.config;

  if (patch.config && Object.hasOwn(patch.config, "spaceId")) {
    const rawSpaceId = patch.config.spaceId;
    if (rawSpaceId !== null && rawSpaceId !== undefined) {
      if (typeof rawSpaceId !== "string" || rawSpaceId.trim() === "") {
        throw new B4WorkError("VALIDATION", "Routine spaceId must be a valid Space ID or null");
      }
      const space = db
        .prepare("SELECT id FROM spaces WHERE id = ? AND deleted_at IS NULL")
        .get(rawSpaceId) as { id: string } | undefined;
      if (!space) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${rawSpaceId}`);
      }
    }
  }

  db.prepare(
    `UPDATE scheduled_routines
     SET enabled = ?, cadence = ?, config_json = ?, updated_at = ?
     WHERE id = ?`,
  ).run(enabled ? 1 : 0, cadence, JSON.stringify(config), nowIso, id);

  if (existing.kind === "github_sync" && (!enabled || !existing.enabled)) {
    db.prepare("DELETE FROM app_state WHERE key = ?").run(GITHUB_SYNC_FAILING_SINCE_KEY);
  }

  return {
    ...existing,
    enabled,
    cadence,
    config,
    updatedAt: nowIso,
  };
}

export function listRoutineRuns(db: DatabaseSync, limit = 20): RoutineRun[] {
  const clamped = Math.max(1, Math.min(limit, 100));
  const rows = db
    .prepare("SELECT * FROM routine_runs ORDER BY finished_at DESC LIMIT ?")
    .all(clamped) as unknown as RoutineRunRow[];
  return rows.map(mapRoutineRunRow);
}

export function isRoutineDue(routine: ScheduledRoutine, now: Date = new Date()): boolean {
  if (!routine.enabled) return false;
  if (routine.cadence === "weekly" && routine.lastStatus !== "error") {
    // The first time in a new week. That it ran is also a change, and so is switching it on: it
    // starts with the next week then, not with one that was over before.
    return getLocalDateKey(new Date(routine.updatedAt)) < mondayOf(getLocalDateKey(now));
  }
  if (!routine.lastRunAt) return true;
  const lastMs = Date.parse(routine.lastRunAt);
  if (Number.isNaN(lastMs)) return true;

  const elapsedMs = now.getTime() - lastMs;
  // Retry failed routines after 15 minutes instead of waiting 24h or 7 days
  if (routine.lastStatus === "error") {
    return elapsedMs >= 15 * 60 * 1000;
  }
  if (routine.cadence === "hourly") {
    return elapsedMs >= 60 * 60 * 1000;
  }
  const todayKey = getLocalDateKey(now);
  const lastKey = getLocalDateKey(new Date(lastMs));
  return todayKey !== lastKey && elapsedMs >= 6 * 60 * 60 * 1000;
}

export async function runScheduledRoutine(
  core: B4WorkCore,
  db: DatabaseSync,
  routineId: string,
  options: {
    manual?: boolean;
    mutationOptions?: MutationOptions;
    githubRunner?: GithubQueryRunner;
    signal?: AbortSignal;
  } = {},
): Promise<RoutineOutcome> {
  if (activeRoutineIds.has(routineId)) {
    throw new B4WorkError("CONFLICT", `Routine "${routineId}" is already running`);
  }

  const startedAt = core.nowIso();
  const routine = getScheduledRoutine(db, routineId, startedAt);
  if (!routine) {
    throw new B4WorkError("NOT_FOUND", `Routine not found: ${routineId}`);
  }

  activeRoutineIds.add(routineId);
  try {
    const runOpts: MutationOptions = {
      ...options.mutationOptions,
      actor: options.mutationOptions?.actor ?? { type: "system", id: `routine:${routine.kind}` },
    };

    let status: "ok" | "error" = "ok";
    let summary = "";
    let batchId: string | null = null;

    try {
      if (routine.kind === "daily_backup") {
        if (core.dbPath === ":memory:") {
          summary = "Skipped backup on in-memory database";
        } else {
          let backup: BackupInfo | null = null;
          let created = false;
          if (options.manual) {
            backup = createSqliteBackup(core);
            created = true;
          } else {
            const ensured = ensureDailyBackupWithStatus(core);
            backup = ensured?.backup ?? null;
            created = ensured?.created ?? false;
          }
          summary = !backup
            ? "Backup skipped"
            : created
              ? `Saved ${backup.filename}`
              : "Already backed up today";
          const offsite = core.getBackupOffsiteConfig();
          if (backup && offsite.dir && offsite.autoCopy) {
            try {
              const { copied, copiedFiles, failed } = await syncBackupsToOffsiteDir(core, {
                signal: options.signal,
              });
              if (failed.length > 0) {
                summary += `, but ${failed.length} could not be copied to your other folder`;
              } else if (created) {
                summary += " and copied it to your other folder";
              } else if (copied.length > 0 || copiedFiles > 0) {
                summary += ", and copied backups to your other folder";
              }
            } catch (syncErr) {
              const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
              core.recordBackupOffsiteSync({ error: msg });
              summary += `, but could not copy it to your other folder: ${msg}`;
            }
          }
        }
      } else if (routine.kind === "weekly_review_page") {
        summary = core.writeLastWeeksPage(runOpts);
      } else if (routine.kind === "github_sync") {
        const spaceId =
          typeof routine.config.spaceId === "string" && routine.config.spaceId
            ? routine.config.spaceId
            : null;
        const res = await syncGithubToCore(
          core,
          { spaceId, runner: options.githubRunner, signal: options.signal },
          runOpts,
        );
        const parts = [`${res.created} new, ${res.updated} updated, ${res.skipped} unchanged`];
        if (res.inTrash && res.inTrash > 0) {
          parts.push(`${res.inTrash} in Trash`);
        }
        if (res.truncatedPrs || res.truncatedIssues) {
          parts.push("more on GitHub");
        }
        summary = parts.join(" · ");
        batchId = res.batchId;
      }
    } catch (err) {
      status = "error";
      summary = err instanceof Error ? err.message : String(err);
    }

    if (options.signal?.aborted) {
      throw new B4WorkError("CONFLICT", "Routine run aborted during daemon shutdown");
    }

    const finishedAt = core.nowIso();
    const runId = randomUUID();
    const isRepeatedError =
      !options.manual &&
      status === "error" &&
      routine.lastStatus === "error" &&
      routine.lastSummary === summary;

    core.runInTransaction(() => {
      if (routine.kind === "github_sync") {
        if (status === "ok") {
          db.prepare("DELETE FROM app_state WHERE key = ?").run(GITHUB_SYNC_FAILING_SINCE_KEY);
        } else if (!core.getAppStateJson<string | null>(GITHUB_SYNC_FAILING_SINCE_KEY, null)) {
          core.setAppStateJson(GITHUB_SYNC_FAILING_SINCE_KEY, finishedAt);
        }
      }

      db.prepare(
        `UPDATE scheduled_routines
         SET last_run_at = ?, last_status = ?, last_summary = ?, updated_at = ?
         WHERE id = ?`,
      ).run(finishedAt, status, summary, finishedAt, routine.id);

      if (!isRepeatedError) {
        db.prepare(
          `INSERT INTO routine_runs (id, routine_id, status, summary, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(runId, routine.id, status, summary, startedAt, finishedAt);

        db.prepare(
          `DELETE FROM routine_runs
           WHERE id NOT IN (SELECT id FROM routine_runs ORDER BY finished_at DESC LIMIT 50)`,
        ).run();

        core.recordRoutineAuditEvent({
          action: "routine.ran",
          routineId: routine.id,
          summary: `Routine "${routine.name}": ${summary}`,
          patchAfter: { status, summary },
          options: runOpts,
        });
      }
    });

    const updated = getScheduledRoutine(db, routine.id, finishedAt);
    if (!updated) throw new B4WorkError("NOT_FOUND", `Routine not found: ${routine.id}`);

    return {
      routine: updated,
      run: {
        id: runId,
        routineId: routine.id,
        status,
        summary,
        startedAt,
        finishedAt,
      },
      batchId,
    };
  } finally {
    activeRoutineIds.delete(routineId);
  }
}

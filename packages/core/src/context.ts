import type {
  Actor,
  Cycle,
  DueWindow,
  EffectiveModuleState,
  EstimateFilter,
  EventLogEntry,
  Item,
  ItemPriority,
  ItemSortBy,
  ItemType,
  ModuleId,
  Page,
  PageKind,
  PageSort,
  PlannedWindow,
  SortDir,
  Space,
  SpaceList,
  StatusGroup,
  UpdateItemInput,
  WaitingOnFilter,
} from "@b4work/contracts";
import type { SqliteConnection } from "./db.ts";

export const DEFAULT_ACTOR: Actor = { type: "user", id: "local" };

/** The sample is B4Work's own work, so that none of it counts as something the user did. */
export const SAMPLE_ACTOR: Actor = { type: "system", id: "sample" };

type WaitingOnQuery = WaitingOnFilter | "any";

/** Where an agent is allowed to read and write when Agents is on or in Per Space mode. */
export interface AgentSpaceScope {
  allowsGlobal: boolean;
  allowedSpaceIds: readonly string[];
}

export interface ListItemsFilter {
  idPrefix?: string;
  spaceId?: string | null | ReadonlyArray<string | null>;
  agentSpaceScope?: AgentSpaceScope;
  listId?: string | null | readonly string[];
  cycleId?: string | null | readonly string[];
  /** A filter with several values asks for items with any of them. */
  labelId?: string | readonly string[];
  /** Include items with no labels (ORed with `labelId` when both are set). */
  noLabel?: boolean;
  statusId?: string | readonly string[];
  statusGroup?: StatusGroup | readonly StatusGroup[];
  titleContains?: string;
  parentId?: string | null;
  topLevelOnly?: boolean;
  type?: ItemType;
  excludeType?: ItemType;
  /** SSOT Intake view: top-level open unscheduled non-Later items inside `inboxListId`. */
  intakeOnly?: boolean;
  /** Excludes items currently in Intake (`inboxListId` unscheduled non-Later top-level items). */
  excludeIntake?: boolean;
  priority?: ItemPriority | readonly ItemPriority[];
  scheduledFor?: string;
  scheduledFrom?: string;
  scheduledTo?: string;
  planned?: PlannedWindow | readonly PlannedWindow[];
  dueWindow?: DueWindow | readonly DueWindow[];
  dueBefore?: string;
  dueAfter?: string;
  estimate?: EstimateFilter | readonly EstimateFilter[];
  /** Local days, both ends included. */
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  /** Local day (inclusive): matches items whose `updated_at` falls on or before this day. */
  updatedBefore?: string;
  /** Local days, the last one included. */
  completedFrom?: string;
  completedTo?: string;
  /** Local day: keeps open items (`completed_at IS NULL`) and completed items finished on or after this day. */
  recentCompletedFrom?: string;
  waitingOn?: WaitingOnQuery | readonly WaitingOnQuery[];
  unscheduled?: boolean;
  /** Only what comes back after it is done. */
  repeating?: boolean;
  includeArchived?: boolean;
  archivedOnly?: boolean;
  /** Include items from archived Spaces even when `spaceId` is not explicitly set. */
  includeArchivedSpaces?: boolean;
  includeCompleted?: boolean;
  unblockedOnly?: boolean;
  blockedOnly?: boolean;
  hasAgentRef?: boolean;
  /** Internal escape hatch: bypass per-Space Agents visibility redaction (used by export and T3 sync). */
  includeDisabledAgents?: boolean;
  /** Local day (YYYY-MM-DD) for evaluating relative `planned` and `dueWindow` filters. */
  dateKey?: string;
  /** Puts done and canceled items last, so that the first page has what is still to do. */
  openFirst?: boolean;
  /** Puts what has the highest priority first. */
  urgentFirst?: boolean;
  /** Explicit column sort order across all matching items. */
  sortBy?: ItemSortBy;
  sortDir?: SortDir;
  limit?: number;
  offset?: number;
}

export interface ListPagesFilter {
  idPrefix?: string;
  spaceId?: string | null;
  listId?: string | null;
  agentSpaceScope?: AgentSpaceScope;
  kind?: PageKind;
  dateKey?: string;
  linkedItemId?: string;
  /** Include pages from archived Spaces even when `spaceId` is not explicitly set. */
  includeArchivedSpaces?: boolean;
  q?: string;
  titleExact?: string;
  titleContains?: string;
  preferSpaceId?: string | null;
  sort?: PageSort;
  limit?: number;
  offset?: number;
}

export interface TextEditEffect {
  replacements: number;
  lines: string[];
}

export interface PageUpdateEffects {
  refactoredPages?: number;
  refactoredItems?: number;
  refactoredComments?: number;
  refactoredTemplates?: number;
  refactoredInstructions?: number;
  skippedClosedSpaceLinks?: number;
  textEdit?: TextEditEffect;
}

export interface ItemUpdateEffects {
  affectedSubtasks: number;
  movedPagesCount?: number;
  droppedLabels?: string[];
  droppedCycleName?: string | null;
  droppedCycles?: string[];
  detachedFromParentTitle?: string | null;
  archivedBecauseNoCanceledStatus: boolean;
  /** True when the directly updated item had a live repeat that ended (canceled or archived). */
  endedRepeat?: boolean;
  /** Total distinct items (target + cascaded subtasks) whose live repeat ended. */
  endedRepeatCount?: number;
  /** Internal set used to deduplicate ended-repeat counts across cascades and bulk operations. */
  endedRepeatIds?: Set<string>;
  openSubtaskIds: string[];
  cascadedIds?: Set<string>;
  /** Populated when completing a repeating item creates its next occurrence. */
  nextOccurrence?: {
    id: string;
    scheduledFor: string | null;
    dueAt: string | null;
  };
  /** True when completing a repeating item reached its end (`count` or `until`) so no next occurrence was made. */
  lastOccurrence?: boolean;
  /** Populated when a targeted find/replaceWith edit updated an item's description. */
  textEdit?: TextEditEffect;
}

export interface FocusExtendEffects {
  addedMinutes: number;
}

export interface MutationOptions {
  actor?: Actor;
  batchId?: string | null;
  threadId?: string | null;
  /** Optional human-readable History summary for an update event (e.g. why a sync completed an item). */
  eventSummary?: string;
  /** Internal: set only by `approveProposal` after verifying a human user approved the action. */
  humanApproved?: boolean;
  /** Internal: set only by trusted core workflows (agentWork, recurrence, duplication, templates) that author internal `meta`/`source` fields on an agent's behalf. */
  allowInternalAgentFields?: boolean;
  /** Internal: set only by `startAgentWork` after verifying an explicit `takeover: true`. */
  skipAgentOwnershipCheck?: boolean;
  /** Internal: set by `finishCycle` / `deleteCycle` while moving items out so auto-finalize doesn't race. */
  skipAutoFinalizeCycle?: boolean;
  /** Internal: collects cascaded subtask counts and warnings for HTTP/UI responses. */
  itemEffects?: ItemUpdateEffects;
  /** Internal: collects page refactor and targeted text-edit summaries for HTTP/MCP responses. */
  pageEffects?: PageUpdateEffects;
  /** Internal: records how many minutes were actually added when extending a focus session. */
  focusExtendEffects?: FocusExtendEffects;
}

export interface B4WorkCoreOptions {
  clock?: () => Date;
  /** Where the files of texts are, unless they are beside the database. */
  filesDir?: string | null;
  /**
   * Allows applying pending schema migrations to an existing older database.
   * Defaults to `false`; only the server daemon and backup restore enable this.
   */
  allowMigrate?: boolean;
  /**
   * Whether to save and verify a `b4work-before-upgrade-*` backup before migrating an existing
   * database when `allowMigrate` is enabled. Defaults to `true`.
   */
  backupBeforeMigrate?: boolean;
}

export interface RecordEventParams {
  options?: MutationOptions;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  patchBefore: Record<string, unknown> | null;
  patchAfter: Record<string, unknown> | null;
  undoesSeq?: number | null;
}

/**
 * Shared internal context passed from the `B4WorkCore` facade into domain modules.
 * Keeping cross-domain lookups behind this interface enforces a strictly acyclic DAG.
 */
export interface CoreContext {
  readonly conn: SqliteConnection;
  readonly filesDir: string | null;
  nowIso(): string;
  todayDateKey(): string;
  recordEvent(params: RecordEventParams): EventLogEntry;
  markOnboardingCompleted(): void;
  isFirstRun(): boolean;
  isModuleEnabled(moduleId: ModuleId, spaceId?: string | null): boolean;
  assertModuleEnabled(moduleId: ModuleId, spaceId?: string | null): void;
  assertAgentsAllowedForAgent(spaceId: string | null): void;
  canAgentAccessSpace(spaceId: string | null): boolean;
  listEffectiveModules(spaceId?: string | null): EffectiveModuleState[];
  getSpace(id: string): Space | null;
  getList(id: string): SpaceList | null;
  getDefaultListForSpace(spaceId: string): SpaceList | null;
  getItem(id: string): Item | null;
  getPage(id: string): Page | null;
  getCycle(id: string): Cycle | null;
  isAutoCompletedCycle(cycleId: string): boolean;
  freezeAutoCompletedCycleIfNeeded(cycleId: string, options: MutationOptions): void;
  updateItem(id: string, patch: UpdateItemInput, options?: MutationOptions): Item;
  deleteItem(
    id: string,
    options?: MutationOptions,
  ): { deleted: true; deletedCount: number; batchId: string };
}

import type {
  ActorType,
  AddSampleResult,
  AgentBatchSummary,
  Alert,
  AnsweredByUserItem,
  ApproveSafeProposalsInput,
  ApproveSafeProposalsResult,
  ArchiveDoneItemsInput,
  ArchiveDoneItemsPreview,
  ArchiveDoneItemsResult,
  AskHumanInput,
  BackupOffsiteConfig,
  BackupRestoreResult,
  BootstrapPayload,
  BulkDeleteItemsInput,
  BulkDeleteItemsResult,
  BulkUpdateItemsInput,
  BulkUpdateItemsResult,
  CleanupUnusedFilesResult,
  CommandDescriptor,
  CompleteFocusSessionInput,
  CompleteOnboardingInput,
  CreateCycleInput,
  CreateFieldDefinitionInput,
  CreateHabitInput,
  CreateItemCommentInput,
  CreateItemInput,
  CreateItemsPlanInput,
  CreateItemsPlanResult,
  CreateLabelInput,
  CreateListInput,
  CreatePageInput,
  CreateProposalInput,
  CreateSmartViewInput,
  CreateSpaceInput,
  CreateSpaceItemTemplateInput,
  CreateStandingOrderInput,
  CreateStatusInput,
  CreateUserPageTemplateInput,
  Cycle,
  CycleWithProgress,
  DeletedFieldDefinitionSummary,
  DeletePageRevisionResult,
  DuplicateItemInput,
  DuplicateItemResult,
  EffectiveModuleState,
  EveningDraft,
  EventLogEntry,
  ExtendFocusSessionInput,
  FieldDefinition,
  FileStorageSummary,
  FinishAgentWorkInput,
  FinishCycleInput,
  FinishCycleResult,
  FirstSteps,
  FocusSession,
  Habit,
  HabitDayCell,
  HabitEntry,
  HabitWithProgress,
  HandoffToAgentInput,
  HandoffToAgentResult,
  HistoryEntry,
  InboxSettings,
  InstantiateItemTemplateInput,
  InstantiateItemTemplateResult,
  Item,
  ItemAncestor,
  ItemBacklinksResponse,
  ItemComment,
  ItemCommentKind,
  ItemFocusSummary,
  ItemGroupCounts,
  ItemSortBy,
  ItemTimelineResponse,
  Label,
  LastRestore,
  LatestUserAnswer,
  LinkedPageSummary,
  ListHistoryQuery,
  LogHabitInput,
  LogManualFocusSessionInput,
  MergeLabelsInput,
  MergeLabelsResult,
  MetricsSummary,
  ModuleId,
  Page,
  PageBacklinksResponse,
  PageKind,
  PageRevision,
  PagesGraphQuery,
  PagesGraphResponse,
  PinnedEntry,
  PresetId,
  PromoteLabelInput,
  Proposal,
  ProposalDiffSummary,
  ProposalStatus,
  PurgeTrashInput,
  PurgeTrashResult,
  RedactEventResult,
  ReminderSettings,
  RemoveSampleResult,
  ReorderHabitsInput,
  ReorderItemsInput,
  ReorderListsInput,
  ReorderPinsInput,
  ReorderSpacesInput,
  ReplyToItemInput,
  ReplyToItemResult,
  RestoreTrashInput,
  RestoreTrashResult,
  RolloverItemInput,
  RoutineRun,
  RunSmartViewResult,
  ScheduledRoutine,
  SearchResult,
  SetHabitsBreakInput,
  SetModuleConfigInput,
  SlimEventNotification,
  SmartView,
  SortDir,
  Space,
  SpaceDeleteInfo,
  SpaceItemTemplate,
  SpaceList,
  SpaceListWithCounts,
  SpaceOverview,
  SpaceWithMeta,
  StandingOrder,
  StandingOrderStats,
  StartAgentWorkInput,
  StartAgentWorkResult,
  StartFocusSessionInput,
  Status,
  SubtaskCount,
  TodayReorderItemsInput,
  TodaySummary,
  TogglePinInput,
  TrashEntityType,
  TrashEntry,
  UndoBatchPreview,
  UndoBatchResult,
  UpdateCycleInput,
  UpdateFieldDefinitionInput,
  UpdateFirstStepsInput,
  UpdateFocusSessionInput,
  UpdateHabitInput,
  UpdateItemCommentInput,
  UpdateItemInput,
  UpdateLabelInput,
  UpdateListInput,
  UpdatePageInput,
  UpdateReminderSettingsInput,
  UpdateRoutineInput,
  UpdateSmartViewInput,
  UpdateSpaceInput,
  UpdateSpaceItemTemplateInput,
  UpdateStandingOrderInput,
  UpdateStatusInput,
  UpdateUserPageTemplateInput,
  UpsertDailyLogInput,
  UserPageTemplate,
  WeeklyReview,
  WeeklyReviewQuery,
  WelcomeBackClearInput,
  WriteWeeklyPageInput,
  WrittenWeeklyPage,
} from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts";
import * as agentReadsDomain from "./agentReads.ts";
import * as agentWorkDomain from "./agentWork.ts";
import {
  checkMorningReminder,
  checkTimedItemReminders,
  describeAlert,
  evaluateMorningReminder,
  evaluateTimedItemReminders,
  markMorningReminderSent,
  markTimedItemRemindersSent,
  type TimedItemReminderMatch,
} from "./alerts.ts";
import { readAppState, writeAppState } from "./appState.ts";
import {
  defaultComputerName,
  parseBackupOffsiteConfig,
  REQUIRE_BROWSER_TOKEN_KEY,
  validateBackupOffsiteSetupDir,
  validateComputerName,
} from "./backup.ts";
import { deleteBackupKeyFile } from "./backupCrypto.ts";
import * as bootstrapDomain from "./bootstrap.ts";
import { type CalendarIcsExportOptions, exportCalendarIcs } from "./calendarExport.ts";
import * as commentsDomain from "./comments.ts";
import type { GithubQueryRunner } from "./connectors.ts";
import {
  type AgentSpaceScope,
  type B4WorkCoreOptions,
  type CoreContext,
  DEFAULT_ACTOR,
  type ListItemsFilter,
  type ListPagesFilter,
  type MutationOptions,
  type PageUpdateEffects,
  type TextEditEffect,
} from "./context.ts";
import * as cyclesDomain from "./cycles.ts";
import { SqliteConnection } from "./db.ts";
import { B4WorkError } from "./errors.ts";
import * as eventsDomain from "./events.ts";
import { toHistoryEntries } from "./fieldChanges.ts";
import { deleteUnusedFiles, getFilesDir, inspectFileStorage } from "./files.ts";
import * as firstStepsDomain from "./firstSteps.ts";
import * as focusDomain from "./focus.ts";
import * as habitsDomain from "./habits.ts";
import * as inboxDomain from "./inbox.ts";
import * as itemBacklinksDomain from "./itemBacklinks.ts";
import { ITEM_COLUMNS_SQL } from "./itemSql.ts";
import * as itemsDomain from "./items.ts";
import * as labelsDomain from "./labels.ts";
import * as listsDomain from "./lists.ts";
import { buildSafeFtsQuery, type ItemRow, mapItemRow } from "./mappers.ts";
import { exportFocusSessionsCsv, summarizeDays, summarizeRange } from "./metrics.ts";
import { resolveSafeMirrorDir } from "./mirrorPaths.ts";
import * as modulesDomain from "./modules.ts";
import { cancelOffsiteWorkersForDb } from "./offsiteWorkerClient.ts";
import * as pagesDomain from "./pages.ts";
import * as pageTemplatesDomain from "./pageTemplates.ts";
import * as pinsDomain from "./pins.ts";
import * as proposalsDomain from "./proposals.ts";
import { getReminderSettings, updateReminderSettings } from "./reminders.ts";
import { restoreSqliteBackup } from "./restore.ts";
import {
  listRoutineRuns,
  listScheduledRoutines,
  type RoutineOutcome,
  runScheduledRoutine,
  updateScheduledRoutine,
} from "./routines.ts";
import * as sampleDomain from "./sample.ts";
import {
  countTrashSearchMatches,
  listSearchResults,
  type SearchOptions,
  type SearchPageResult,
  search,
  searchWithTotal,
  type TrashSearchCountOptions,
} from "./search.ts";
import { returnSilentAgentItems } from "./silentAgents.ts";
import * as smartViewsDomain from "./smartViews.ts";
import { getSpaceOverview } from "./spaceOverview.ts";
import * as spacesDomain from "./spaces.ts";
import * as standingOrdersDomain from "./standingOrders.ts";
import * as statusesDomain from "./statuses.ts";
import * as todayDomain from "./today.ts";
import * as trashDomain from "./trash.ts";
import {
  countOldLaterItems,
  countUntouchedBacklogItems,
  getWeeklyReview,
  listOldLaterItems,
  writeLastWeeksPage,
  writeWeeklyPage,
} from "./weeklyReview.ts";

export type { AgentAccess } from "./modules.ts";
export type {
  AgentSpaceScope,
  B4WorkCoreOptions,
  ListItemsFilter,
  ListPagesFilter,
  MutationOptions,
  PageUpdateEffects,
  SearchPageResult,
  TextEditEffect,
};
export { buildSafeFtsQuery, DEFAULT_ACTOR };

export type AlertListener = (alert: Alert) => unknown;

/**
 * Public facade for the local-first B4Work SQLite engine.
 * Delegates all domain operations cleanly to acyclic modules under `packages/core/src/`.
 */
export class B4WorkCore {
  readonly conn: SqliteConnection;
  /** The folder with the files that belong to texts. A database in memory has none. */
  readonly filesDir: string | null;
  private readonly clock: () => Date;
  private readonly listeners = new Set<(notification: SlimEventNotification) => void>();
  private readonly alertListeners = new Set<AlertListener>();
  private lastNotifiedSeq = 0;
  private restoring = false;
  private closed = false;
  private pendingMorningReminderDate: string | null = null;
  private readonly pendingTimedReminderKeys = new Set<string>();
  private readonly ctx: CoreContext;

  constructor(dbPath: string, options: B4WorkCoreOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.conn = new SqliteConnection(dbPath, {
      allowMigrate: options.allowMigrate,
      backupBeforeMigrate: options.backupBeforeMigrate,
      clock: this.clock,
    });
    this.filesDir = options.filesDir ?? getFilesDir(dbPath);
    this.ctx = {
      conn: this.conn,
      filesDir: this.filesDir,
      nowIso: () => this.nowIso(),
      todayDateKey: () => this.todayDateKey(),
      recordEvent: (params) =>
        eventsDomain.recordEvent(
          this.ctx,
          (seq) => {
            if (seq > this.lastNotifiedSeq) this.notifyNewEvents();
          },
          params,
        ),
      markOnboardingCompleted: () => bootstrapDomain.markOnboardingCompleted(this.ctx),
      isFirstRun: () => bootstrapDomain.isFirstRun(this.ctx),
      isModuleEnabled: (moduleId, spaceId) =>
        modulesDomain.isModuleEnabled(this.ctx, moduleId, spaceId),
      assertModuleEnabled: (moduleId, spaceId) =>
        modulesDomain.assertModuleEnabled(this.ctx, moduleId, spaceId),
      assertAgentsAllowedForAgent: (spaceId) =>
        modulesDomain.assertAgentsAllowedForAgent(this.ctx, spaceId),
      canAgentAccessSpace: (spaceId) =>
        modulesDomain.getAgentAccess(this.ctx).canAccessSpace(spaceId),
      listEffectiveModules: (spaceId) => modulesDomain.listEffectiveModules(this.ctx, spaceId),
      getSpace: (id) => spacesDomain.getSpace(this.ctx, id),
      getList: (id) => listsDomain.getList(this.ctx, id),
      getDefaultListForSpace: (spaceId) => listsDomain.getDefaultListForSpace(this.ctx, spaceId),
      getItem: (id) => itemsDomain.getItem(this.ctx, id),
      getPage: (id) => pagesDomain.getPage(this.ctx, id),
      getCycle: (id) => cyclesDomain.getCycle(this.ctx, id),
      isAutoCompletedCycle: (cycleId) => cyclesDomain.isAutoCompletedCycle(this.ctx, cycleId),
      freezeAutoCompletedCycleIfNeeded: (cycleId, opts) =>
        cyclesDomain.freezeAutoCompletedCycleIfNeeded(this.ctx, cycleId, opts),
      updateItem: (id, patch, opts) => itemsDomain.updateItem(this.ctx, id, patch, opts),
      deleteItem: (id, opts) => itemsDomain.deleteItem(this.ctx, id, opts),
    };
  }

  get dbPath(): string {
    return this.conn.dbPath;
  }

  nowIso(): string {
    return this.clock().toISOString();
  }

  todayDateKey(): string {
    return getLocalDateKey(this.clock());
  }

  close(): void {
    this.closed = true;
    cancelOffsiteWorkersForDb(this.dbPath);
    this.conn.close();
  }

  runInTransaction<T>(fn: () => T): T {
    return this.conn.transaction(fn);
  }

  onEvent(listener: (notification: SlimEventNotification) => void): () => void {
    // The cursor stands still while nobody listens, so the first listener starts from now.
    if (this.listeners.size === 0) {
      this.lastNotifiedSeq = eventsDomain.getLatestEventSeq(this.ctx);
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onAlert(listener: AlertListener): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  hasAlertListeners(): boolean {
    return this.alertListeners.size > 0;
  }

  private invokeAlertListeners(alert: Alert): {
    syncDelivered: boolean;
    pending: Promise<boolean>[];
  } {
    let syncDelivered = false;
    const pending: Promise<boolean>[] = [];
    for (const listener of [...this.alertListeners]) {
      try {
        const result = listener(alert);
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          pending.push(
            Promise.resolve(result as PromiseLike<unknown>).then(
              (value) => value !== false,
              (err) => {
                console.error("[b4work-core] alert listener rejected:", err);
                return false;
              },
            ),
          );
        } else if (result !== false) {
          syncDelivered = true;
        }
      } catch (err) {
        console.error("[b4work-core] alert listener threw:", err);
      }
    }
    return { syncDelivered, pending };
  }

  emitAlert(alert: Alert): void {
    this.invokeAlertListeners(alert);
  }

  /** Delivers an alert to all registered listeners and resolves `true` iff at least one succeeded. */
  async deliverAlert(alert: Alert): Promise<boolean> {
    const { syncDelivered, pending } = this.invokeAlertListeners(alert);
    if (pending.length === 0) return syncDelivered;
    const results = await Promise.all(pending);
    return syncDelivered || results.some(Boolean);
  }

  /**
   * Sends `onEvent` listeners every event committed since the last call, in order. Runs after each
   * local commit. Call it on a timer to also pick up commits from other processes, such as the CLI
   * or an MCP server using SQLite directly.
   */
  notifyNewEvents(): void {
    if (this.closed || this.listeners.size === 0) return;
    const pageSize = 200;
    let events: SlimEventNotification[];
    do {
      events = this.listSlimEventsAfter(this.lastNotifiedSeq, pageSize);
      for (const event of events) {
        // A listener that writes re-enters this method, which may already have sent the rest.
        if (event.seq <= this.lastNotifiedSeq) continue;
        this.lastNotifiedSeq = event.seq;
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch (err) {
            console.error("[b4work-core] event listener threw:", err);
          }
        }
      }
    } while (events.length === pageSize);
  }

  recordRoutineAuditEvent(params: {
    action: "routine.ran" | "routine.updated";
    routineId: string;
    summary: string;
    patchBefore?: Record<string, unknown> | null;
    patchAfter?: Record<string, unknown> | null;
    options?: MutationOptions;
  }): void {
    this.ctx.recordEvent({
      options: params.options,
      action: params.action,
      entityType: "routine",
      entityId: params.routineId,
      summary: params.summary,
      patchBefore: params.patchBefore ?? null,
      patchAfter: params.patchAfter ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // Onboarding & Bootstrap
  // -------------------------------------------------------------------------

  isFirstRun(): boolean {
    return bootstrapDomain.isFirstRun(this.ctx);
  }

  markOnboardingCompleted(): void {
    bootstrapDomain.markOnboardingCompleted(this.ctx);
  }

  completeOnboarding(
    input: CompleteOnboardingInput,
    options: MutationOptions = {},
  ): BootstrapPayload {
    return bootstrapDomain.completeOnboarding(this.ctx, input, options);
  }

  updateFirstSteps(input: UpdateFirstStepsInput, options: MutationOptions = {}): FirstSteps | null {
    return firstStepsDomain.updateFirstSteps(this.ctx, input, options);
  }

  addSample(options: MutationOptions = {}): AddSampleResult {
    return sampleDomain.addSample(this.ctx, options);
  }

  removeSample(options: MutationOptions = {}): RemoveSampleResult {
    return sampleDomain.removeSample(this.ctx, options);
  }

  getBootstrap(
    options: {
      dateKey?: string;
      activeCommands?: CommandDescriptor[];
      backupHomeDir?: string;
      checkOffsiteFilesystem?: boolean;
      agentSpaceScope?: AgentSpaceScope;
    } = {},
  ): BootstrapPayload {
    return bootstrapDomain.getBootstrap(this.ctx, options);
  }

  countBootstrapItems(
    dateKey?: string,
    agentSpaceScope?: AgentSpaceScope,
  ): bootstrapDomain.BootstrapItemCounts {
    return bootstrapDomain.countBootstrapItems(
      this.ctx,
      dateKey ?? this.todayDateKey(),
      agentSpaceScope,
    );
  }

  // -------------------------------------------------------------------------
  // Append-Only Event Log & Patch-Based Undo / Redo
  // -------------------------------------------------------------------------

  listEvents(
    options: {
      limit?: number;
      afterSeq?: number;
      actorType?: ActorType;
      entityType?: string;
      threadId?: string;
      batchId?: string;
      q?: string;
    } = {},
  ): EventLogEntry[] {
    return eventsDomain.listEvents(this.ctx, options);
  }

  /** Newest first, with what each change did in words. */
  listHistory(query: ListHistoryQuery = {}): HistoryEntry[] {
    return toHistoryEntries(this.ctx, eventsDomain.listEvents(this.ctx, query));
  }

  listTrash(
    filter: { entityType?: TrashEntityType; idPrefix?: string; q?: string; limit?: number } = {},
  ): TrashEntry[] {
    return trashDomain.listTrash(this.ctx, filter);
  }

  restoreFromTrash(input: RestoreTrashInput, options: MutationOptions = {}): RestoreTrashResult {
    return trashDomain.restoreFromTrash(this.ctx, input, options);
  }

  purgeFromTrash(input: PurgeTrashInput, options: MutationOptions = {}): PurgeTrashResult {
    return trashDomain.purgeFromTrash(this.ctx, input, options);
  }

  redactEvent(eventId: string, options: MutationOptions = {}): RedactEventResult {
    return eventsDomain.redactEvent(this.ctx, eventId, options);
  }

  listAllEventsForExport(limit?: number): EventLogEntry[] {
    return eventsDomain.listAllEventsForExport(this.ctx, limit);
  }

  listSlimEventsAfter(afterSeq: number, limit = 100): SlimEventNotification[] {
    return eventsDomain.listSlimEventsAfter(this.ctx, afterSeq, limit);
  }

  /** What to tell the user about a change right away, or null when it can wait. */
  describeAlert(event: SlimEventNotification): Alert | null {
    return describeAlert(this.ctx, event);
  }

  /**
   * Checks whether the opt-in daily morning reminder should fire now. When listeners are
   * registered, persists today's local date key only if at least one listener accepts delivery.
   */
  checkMorningReminder(now?: Date): Alert | null {
    if (this.closed) return null;
    if (this.alertListeners.size === 0) {
      return checkMorningReminder(this.ctx, now);
    }
    const match = evaluateMorningReminder(this.ctx, now);
    if (!match) return null;
    if (this.pendingMorningReminderDate === match.dateKey) return null;
    const { syncDelivered, pending } = this.invokeAlertListeners(match.alert);
    if (syncDelivered) {
      markMorningReminderSent(this.ctx, match.dateKey);
      return match.alert;
    }
    if (pending.length === 0) return null;
    this.pendingMorningReminderDate = match.dateKey;
    void Promise.all(pending)
      .then((results) => {
        if (!this.closed && results.some(Boolean)) {
          markMorningReminderSent(this.ctx, match.dateKey);
        }
      })
      .catch((err) => {
        console.error("[b4work-core] morning reminder persistence failed:", err);
      })
      .finally(() => {
        if (this.pendingMorningReminderDate === match.dateKey) {
          this.pendingMorningReminderDate = null;
        }
      });
    return match.alert;
  }

  /**
   * Evaluates and delivers the opt-in daily morning reminder to alert-capable listeners, persisting
   * today's local date key in `app_state` only after at least one listener confirms delivery.
   */
  async deliverMorningReminder(now?: Date): Promise<Alert | null> {
    if (this.closed || this.alertListeners.size === 0) return null;
    const match = evaluateMorningReminder(this.ctx, now);
    if (!match) return null;
    if (this.pendingMorningReminderDate === match.dateKey) return null;
    this.pendingMorningReminderDate = match.dateKey;
    try {
      const delivered = await this.deliverAlert(match.alert);
      if (!delivered || this.closed) return null;
      markMorningReminderSent(this.ctx, match.dateKey);
      return match.alert;
    } finally {
      if (this.pendingMorningReminderDate === match.dateKey) {
        this.pendingMorningReminderDate = null;
      }
    }
  }

  /**
   * Checks whether any opt-in 10-minute-before timed-item notifications should fire now. When
   * listeners are registered, persists emitted keys only for alerts accepted by at least one listener.
   */
  checkTimedItemReminders(now?: Date): Alert[] {
    if (this.closed) return [];
    if (this.alertListeners.size === 0) {
      return checkTimedItemReminders(this.ctx, now);
    }
    const current = now ?? new Date(this.ctx.nowIso());
    const todayKey = getLocalDateKey(current);
    const matches = evaluateTimedItemReminders(this.ctx, current).filter(
      (match) => !this.pendingTimedReminderKeys.has(match.sentKey),
    );
    if (matches.length === 0) return [];
    const syncDeliveredEntries: Array<{ sentKey: string; dateKey: string }> = [];
    const returned: Alert[] = [];
    for (const match of matches) {
      const { syncDelivered, pending } = this.invokeAlertListeners(match.alert);
      if (syncDelivered) {
        syncDeliveredEntries.push({ sentKey: match.sentKey, dateKey: match.dateKey });
        returned.push(match.alert);
      } else if (pending.length > 0) {
        this.pendingTimedReminderKeys.add(match.sentKey);
        returned.push(match.alert);
        void Promise.all(pending)
          .then((results) => {
            if (!this.closed && results.some(Boolean)) {
              markTimedItemRemindersSent(
                this.ctx,
                [{ sentKey: match.sentKey, dateKey: match.dateKey }],
                todayKey,
              );
            }
          })
          .catch((err) => {
            console.error("[b4work-core] timed reminder persistence failed:", err);
          })
          .finally(() => {
            this.pendingTimedReminderKeys.delete(match.sentKey);
          });
      }
    }
    if (syncDeliveredEntries.length > 0) {
      markTimedItemRemindersSent(this.ctx, syncDeliveredEntries, todayKey);
    }
    return returned;
  }

  /**
   * Evaluates and delivers opt-in 10-minute-before timed-item notifications to alert-capable
   * listeners, persisting each sent key in `app_state` only after delivery succeeds.
   */
  async deliverTimedItemReminders(now?: Date): Promise<Alert[]> {
    if (this.closed || this.alertListeners.size === 0) return [];
    const current = now ?? new Date(this.ctx.nowIso());
    const todayKey = getLocalDateKey(current);
    const matches = evaluateTimedItemReminders(this.ctx, current).filter(
      (match) => !this.pendingTimedReminderKeys.has(match.sentKey),
    );
    if (matches.length === 0) return [];
    for (const match of matches) {
      this.pendingTimedReminderKeys.add(match.sentKey);
    }
    try {
      const deliveredMatches: TimedItemReminderMatch[] = [];
      for (const match of matches) {
        if (this.closed) break;
        const delivered = await this.deliverAlert(match.alert);
        if (delivered) deliveredMatches.push(match);
      }
      if (deliveredMatches.length > 0 && !this.closed) {
        markTimedItemRemindersSent(
          this.ctx,
          deliveredMatches.map(({ sentKey, dateKey }) => ({ sentKey, dateKey })),
          todayKey,
        );
      }
      return deliveredMatches.map((m) => m.alert);
    } finally {
      for (const match of matches) {
        this.pendingTimedReminderKeys.delete(match.sentKey);
      }
    }
  }

  getReminderSettings(): ReminderSettings {
    return getReminderSettings(this.ctx);
  }

  updateReminderSettings(
    patch: UpdateReminderSettingsInput,
    options: MutationOptions = {},
  ): ReminderSettings {
    return updateReminderSettings(this.ctx, patch, options);
  }

  listBatches(
    options: { limit?: number; actorType?: ActorType; spaceId?: string | null } = {},
  ): AgentBatchSummary[] {
    return eventsDomain.listBatches(this.ctx, options);
  }

  undoEvent(eventId: string, options: MutationOptions = {}): EventLogEntry {
    return eventsDomain.undoEvent(this.ctx, eventId, options);
  }

  undoChange(
    eventId: string,
    options: MutationOptions = {},
  ): { event: EventLogEntry; keptCount: number } {
    return eventsDomain.undoChange(this.ctx, eventId, options);
  }

  previewUndoBatch(batchId: string, options: eventsDomain.UndoBatchOptions = {}): UndoBatchPreview {
    return eventsDomain.previewUndoBatch(this.ctx, batchId, options);
  }

  undoBatch(batchId: string, options: eventsDomain.UndoBatchOptions = {}): UndoBatchResult {
    return eventsDomain.undoBatch(this.ctx, batchId, options);
  }

  redoBatch(batchId: string, options: MutationOptions = {}): EventLogEntry[] {
    return eventsDomain.redoBatch(this.ctx, batchId, options);
  }

  redoUndoBatch(undoBatchId: string, options: MutationOptions = {}): EventLogEntry[] {
    return eventsDomain.redoUndoBatch(this.ctx, undoBatchId, options);
  }

  undoLatestUserAction(
    params: { skipKeys?: readonly string[]; skipEventIds?: readonly string[] } = {},
    options: MutationOptions = {},
  ): eventsDomain.GlobalUndoRedoResult | null {
    return eventsDomain.undoLatestUserAction(this.ctx, params, options);
  }

  redoLatestUserAction(
    params: { skipKeys?: readonly string[] } = {},
    options: MutationOptions = {},
  ): eventsDomain.GlobalUndoRedoResult | null {
    return eventsDomain.redoLatestUserAction(this.ctx, params, options);
  }

  // -------------------------------------------------------------------------
  // Module Registry (Global Mode + Per-Space Overrides + Presets)
  // -------------------------------------------------------------------------

  listEffectiveModules(spaceId?: string | null): EffectiveModuleState[] {
    return modulesDomain.listEffectiveModules(this.ctx, spaceId);
  }

  isModuleEnabled(moduleId: ModuleId, spaceId?: string | null): boolean {
    return modulesDomain.isModuleEnabled(this.ctx, moduleId, spaceId);
  }

  assertModuleEnabled(moduleId: ModuleId, spaceId?: string | null): void {
    modulesDomain.assertModuleEnabled(this.ctx, moduleId, spaceId);
  }

  getAgentAccess(): modulesDomain.AgentAccess {
    return modulesDomain.getAgentAccess(this.ctx);
  }

  assertAgentsNotDisabled(): void {
    modulesDomain.assertAgentsNotDisabled(this.ctx);
  }

  assertAgentsAllowedForAgent(spaceId: string | null): void {
    modulesDomain.assertAgentsAllowedForAgent(this.ctx, spaceId);
  }

  resolveEntitySpaceIds(entityType: string, entityId: string): Array<string | null> {
    return eventsDomain.resolveEntitySpaceIds(this.ctx, entityType, entityId);
  }

  resolveEventSpaceIds(event: {
    seq?: number;
    entityType: string;
    entityId: string;
    patchBefore?: Record<string, unknown> | null;
    patchAfter?: Record<string, unknown> | null;
  }): Array<string | null> {
    return eventsDomain.resolveEventSpaceIds(this.ctx, event);
  }

  setModuleConfig(
    moduleId: ModuleId,
    input: SetModuleConfigInput,
    options: MutationOptions = {},
  ): EffectiveModuleState {
    return modulesDomain.setModuleConfig(this.ctx, moduleId, input, options);
  }

  applyPreset(presetId: PresetId, options: MutationOptions = {}): EffectiveModuleState[] {
    return modulesDomain.applyPreset(this.ctx, presetId, options);
  }

  // -------------------------------------------------------------------------
  // Spaces, Statuses & Typed Custom Field Definitions
  // -------------------------------------------------------------------------

  listSpaces(options?: spacesDomain.ListSpacesOptions): Space[] {
    return spacesDomain.listSpaces(this.ctx, options);
  }

  listSpacesWithMeta(options?: spacesDomain.ListSpacesOptions): SpaceWithMeta[] {
    return spacesDomain.listSpacesWithMeta(this.ctx, options);
  }

  getSpace(id: string): Space | null {
    return spacesDomain.getSpace(this.ctx, id);
  }

  getSpaceBySlug(slug: string): Space | null {
    return spacesDomain.getSpaceBySlug(this.ctx, slug);
  }

  getSpaceOverview(
    spaceIdOrSlug: string,
    options: { dateKey?: string } = {},
  ): SpaceOverview | null {
    return getSpaceOverview(this.ctx, spaceIdOrSlug, options);
  }

  listLists(spaceId: string, options?: listsDomain.ListListsOptions): SpaceList[] {
    return listsDomain.listLists(this.ctx, spaceId, options);
  }

  listListsWithCounts(
    spaceId: string,
    options?: listsDomain.ListListsOptions,
  ): SpaceListWithCounts[] {
    return listsDomain.listListsWithCounts(this.ctx, spaceId, options);
  }

  listAllListsForExport(): SpaceList[] {
    return listsDomain.listAllListsForExport(this.ctx);
  }

  getList(id: string): SpaceList | null {
    return listsDomain.getList(this.ctx, id);
  }

  getListBySlug(spaceId: string, slug: string): SpaceList | null {
    return listsDomain.getListBySlug(this.ctx, spaceId, slug);
  }

  getDefaultListForSpace(spaceId: string): SpaceList | null {
    return listsDomain.getDefaultListForSpace(this.ctx, spaceId);
  }

  createList(input: CreateListInput, options: MutationOptions = {}): SpaceList {
    return listsDomain.createList(this.ctx, input, options);
  }

  updateList(id: string, patch: UpdateListInput, options: MutationOptions = {}): SpaceList {
    return listsDomain.updateList(this.ctx, id, patch, options);
  }

  reorderLists(input: ReorderListsInput, options: MutationOptions = {}): SpaceList[] {
    return listsDomain.reorderLists(this.ctx, input, options);
  }

  deleteList(
    id: string,
    options: MutationOptions = {},
  ): {
    deleted: true;
    batchId: string;
    deletedItemIds: string[];
    affectedItems: number;
  } {
    return listsDomain.deleteList(this.ctx, id, options);
  }

  createSpace(
    input: CreateSpaceInput,
    options: MutationOptions & {
      initialStatuses?: readonly spacesDomain.InitialSpaceStatusSpec[];
      skipDefaultList?: boolean;
    } = {},
  ): SpaceWithMeta {
    return spacesDomain.createSpace(this.ctx, input, options);
  }

  updateSpace(id: string, patch: UpdateSpaceInput, options: MutationOptions = {}): Space {
    return spacesDomain.updateSpace(this.ctx, id, patch, options);
  }

  reorderSpaces(input: ReorderSpacesInput, options: MutationOptions = {}): Space[] {
    return spacesDomain.reorderSpaces(this.ctx, input, options);
  }

  getSpaceDeleteInfo(id: string): SpaceDeleteInfo {
    return spacesDomain.getSpaceDeleteInfo(this.ctx, id);
  }

  deleteSpace(id: string, options: MutationOptions = {}): void {
    spacesDomain.deleteSpace(this.ctx, id, options);
  }

  listSpaceItemTemplates(spaceId: string): SpaceItemTemplate[] {
    return spacesDomain.listSpaceItemTemplates(this.ctx, spaceId);
  }

  createSpaceItemTemplate(
    input: CreateSpaceItemTemplateInput,
    options: MutationOptions = {},
  ): { template: SpaceItemTemplate; space: Space } {
    return spacesDomain.createSpaceItemTemplate(this.ctx, input, options);
  }

  updateSpaceItemTemplate(
    input: UpdateSpaceItemTemplateInput,
    options: MutationOptions = {},
  ): { template: SpaceItemTemplate; space: Space } {
    return spacesDomain.updateSpaceItemTemplate(this.ctx, input, options);
  }

  deleteSpaceItemTemplate(
    spaceId: string,
    templateId: string,
    options: MutationOptions = {},
  ): { deleted: true; space: Space } {
    return spacesDomain.deleteSpaceItemTemplate(this.ctx, spaceId, templateId, options);
  }

  instantiateItemTemplate(
    input: InstantiateItemTemplateInput,
    options: MutationOptions = {},
  ): InstantiateItemTemplateResult {
    return itemsDomain.instantiateItemTemplate(this.ctx, input, options);
  }

  listStatuses(spaceId: string): Status[] {
    return statusesDomain.listStatuses(this.ctx, spaceId);
  }

  getStatus(id: string): Status | null {
    return statusesDomain.getStatus(this.ctx, id);
  }

  createStatus(input: CreateStatusInput, options: MutationOptions = {}): Status {
    return statusesDomain.createStatus(this.ctx, input, options);
  }

  updateStatus(id: string, patch: UpdateStatusInput, options: MutationOptions = {}): Status {
    return statusesDomain.updateStatus(this.ctx, id, patch, options);
  }

  deleteStatus(
    id: string,
    fallbackStatusId?: string | null,
    options: MutationOptions = {},
  ): {
    deleted: true;
    batchId: string;
    affectedSavedViewCount: number;
    affectedSavedViewNames: string[];
  } {
    return statusesDomain.deleteStatus(this.ctx, id, fallbackStatusId, options);
  }

  listFieldDefinitions(spaceId: string): FieldDefinition[] {
    return spacesDomain.listFieldDefinitions(this.ctx, spaceId);
  }

  listDeletedFieldDefinitionsWithCounts(spaceId: string): DeletedFieldDefinitionSummary[] {
    return spacesDomain.listDeletedFieldDefinitionsWithCounts(this.ctx, spaceId);
  }

  collectUsedFieldKeys(spaceId: string): Set<string> {
    return spacesDomain.collectUsedFieldKeys(this.ctx, spaceId);
  }

  findReusableDeletedFieldKey(
    spaceId: string,
    label: string,
    type: FieldDefinition["type"],
  ): string | null {
    const activeKeys = new Set(this.listFieldDefinitions(spaceId).map((f) => f.key));
    return spacesDomain.findReusableDeletedFieldKey(this.ctx, spaceId, label, type, activeKeys);
  }

  getFieldDefinition(id: string): FieldDefinition | null {
    return spacesDomain.getFieldDefinition(this.ctx, id);
  }

  createFieldDefinition(
    input: CreateFieldDefinitionInput,
    options: MutationOptions = {},
  ): FieldDefinition {
    return spacesDomain.createFieldDefinition(this.ctx, input, options);
  }

  updateFieldDefinition(
    id: string,
    patch: UpdateFieldDefinitionInput,
    options: MutationOptions = {},
  ): FieldDefinition {
    return spacesDomain.updateFieldDefinition(this.ctx, id, patch, options);
  }

  deleteFieldDefinition(id: string, options: MutationOptions = {}): void {
    spacesDomain.deleteFieldDefinition(this.ctx, id, options);
  }

  // -------------------------------------------------------------------------
  // Colored Labels (Global & Per-Space)
  // -------------------------------------------------------------------------

  listLabels(
    filter: { spaceId?: string | null; includeGlobal?: boolean; includeCounts?: boolean } = {},
  ): Label[] {
    return labelsDomain.listLabels(this.ctx, filter);
  }

  listAllLabelsForExport(): Label[] {
    return labelsDomain.listAllLabelsForExport(this.ctx);
  }

  getLabel(id: string): Label | null {
    return labelsDomain.getLabel(this.ctx, id);
  }

  createLabel(input: CreateLabelInput, options: MutationOptions = {}): Label {
    return labelsDomain.createLabel(this.ctx, input, options);
  }

  updateLabel(id: string, patch: UpdateLabelInput, options: MutationOptions = {}): Label {
    return labelsDomain.updateLabel(this.ctx, id, patch, options);
  }

  deleteLabel(
    id: string,
    options: MutationOptions = {},
  ): {
    deleted: true;
    batchId: string;
    affectedItemCount: number;
    affectedSavedViewCount: number;
    affectedSavedViewNames: string[];
  } {
    return labelsDomain.deleteLabel(this.ctx, id, options);
  }

  mergeLabels(input: MergeLabelsInput, options: MutationOptions = {}): MergeLabelsResult {
    return labelsDomain.mergeLabels(this.ctx, input, options);
  }

  promoteLabel(
    id: string,
    input: PromoteLabelInput = {},
    options: MutationOptions = {},
  ): MergeLabelsResult {
    return labelsDomain.promoteLabel(this.ctx, id, input, options);
  }

  // -------------------------------------------------------------------------
  // Unified Data-Driven Items & External Sync
  // -------------------------------------------------------------------------

  countItems(filter: ListItemsFilter = {}): number {
    return itemsDomain.countItems(this.ctx, filter);
  }

  countItemTotals(
    filter: ListItemsFilter = {},
    options: { dateKey?: string } = {},
  ): itemsDomain.ItemStateTotals {
    return itemsDomain.countItemTotals(this.ctx, filter, options);
  }

  countHiddenCompleted(
    filter: ListItemsFilter = {},
    options: { dateKey?: string } = {},
  ): {
    count: number;
    byStatus: Record<string, number>;
  } {
    return itemsDomain.countHiddenCompleted(this.ctx, filter, options);
  }

  countItemGroups(
    filter: ListItemsFilter = {},
    options: { dateKey?: string } = {},
  ): itemsDomain.ItemStateTotals & {
    groupCounts: ItemGroupCounts;
  } {
    return itemsDomain.countItemGroups(this.ctx, filter, options);
  }

  listItems(filter: ListItemsFilter = {}): Item[] {
    return itemsDomain.listItems(this.ctx, filter);
  }

  listAllItemsForExport(options: { includeArchived?: boolean } = {}): Item[] {
    return itemsDomain.listAllItemsForExport(this.ctx, options);
  }

  listSubtasks(parentId: string): Item[] {
    return itemsDomain.listSubtasks(this.ctx, parentId);
  }

  listItemAncestors(itemId: string): ItemAncestor[] {
    return itemsDomain.listItemAncestors(this.ctx, itemId);
  }

  getSubtaskCounts(parentIds: readonly string[]): Record<string, SubtaskCount> {
    return itemsDomain.getSubtaskCounts(this.ctx, parentIds);
  }

  getActiveBlockerCounts(itemIds: readonly string[]): Record<string, number> {
    return itemsDomain.getActiveBlockerCounts(this.ctx, itemIds);
  }

  getActiveBlockingCounts(itemIds: readonly string[]): Record<string, number> {
    return itemsDomain.getActiveBlockingCounts(this.ctx, itemIds);
  }

  listBlockedByItems(item: Item): Item[] {
    return itemsDomain.listBlockedByItems(this.ctx, item);
  }

  listBlockingItems(itemId: string): Item[] {
    return itemsDomain.listBlockingItems(this.ctx, itemId);
  }

  getItem(id: string): Item | null {
    return itemsDomain.getItem(this.ctx, id);
  }

  createItem(input: CreateItemInput, options: MutationOptions = {}): Item {
    return itemsDomain.createItem(this.ctx, input, options);
  }

  createItemsPlan(
    input: CreateItemsPlanInput,
    options: MutationOptions = {},
  ): CreateItemsPlanResult {
    return itemsDomain.createItemsPlan(this.ctx, input, options);
  }

  updateItem(id: string, patch: UpdateItemInput, options: MutationOptions = {}): Item {
    return itemsDomain.updateItem(this.ctx, id, patch, options);
  }

  reorderItems(input: ReorderItemsInput, options: MutationOptions = {}): Item[] {
    return itemsDomain.reorderItems(this.ctx, input, options);
  }

  deleteItem(
    id: string,
    options: MutationOptions = {},
  ): { deleted: true; deletedCount: number; batchId: string } {
    return itemsDomain.deleteItem(this.ctx, id, options);
  }

  bulkUpdateItems(
    input: BulkUpdateItemsInput,
    options: MutationOptions = {},
  ): BulkUpdateItemsResult {
    return itemsDomain.bulkUpdateItems(this.ctx, input, options);
  }

  bulkDeleteItems(
    input: BulkDeleteItemsInput,
    options: MutationOptions = {},
  ): BulkDeleteItemsResult {
    return itemsDomain.bulkDeleteItems(this.ctx, input, options);
  }

  previewArchiveDoneItems(input: {
    spaceId: string;
    statusId: string;
    listId?: string;
    dateKey?: string;
  }): ArchiveDoneItemsPreview {
    return itemsDomain.previewArchiveDoneItems(this.ctx, input);
  }

  archiveDoneItems(
    input: ArchiveDoneItemsInput,
    options: MutationOptions = {},
  ): ArchiveDoneItemsResult {
    return itemsDomain.archiveDoneItems(this.ctx, input, options);
  }

  duplicateItem(input: DuplicateItemInput, options: MutationOptions = {}): DuplicateItemResult {
    return itemsDomain.duplicateItem(this.ctx, input, options);
  }

  assertCanSkipOccurrence(id: string): void {
    itemsDomain.getSkippableItem(this.ctx, id);
  }

  skipRecurringOccurrence(
    id: string,
    params: { expectedVersion?: number } = {},
    options: MutationOptions = {},
  ): Item {
    return itemsDomain.skipRecurringOccurrence(this.ctx, id, params, options);
  }

  upsertExternalItem(
    input: CreateItemInput & { source: "sense" | "agent"; externalRef: string },
    options: MutationOptions = {},
  ): { item: Item; action: "created" | "updated" | "skipped" } {
    return itemsDomain.upsertExternalItem(this.ctx, input, options);
  }

  getActiveExternalItem(source: "sense" | "agent", externalRef: string): Item | null {
    return itemsDomain.getActiveExternalItem(this.ctx, source, externalRef);
  }

  cancelExternalItem(
    source: "sense" | "agent",
    externalRef: string,
    options: MutationOptions = {},
  ): boolean {
    return itemsDomain.cancelExternalItem(this.ctx, source, externalRef, options);
  }

  // -------------------------------------------------------------------------
  // Pages (Markdown Docs & Dated Daily Logs)
  // -------------------------------------------------------------------------

  listPages(filter: ListPagesFilter = {}): Page[] {
    return pagesDomain.listPages(this.ctx, filter);
  }

  countPages(filter: ListPagesFilter = {}): number {
    return pagesDomain.countPages(this.ctx, filter);
  }

  listAllPagesForExport(): Page[] {
    return pagesDomain.listAllPagesForExport(this.ctx);
  }

  listAllPageRevisionsForExport(): PageRevision[] {
    return pagesDomain.listAllPageRevisionsForExport(this.ctx);
  }

  getPage(id: string): Page | null {
    return pagesDomain.getPage(this.ctx, id);
  }

  createPage(input: CreatePageInput, options: MutationOptions = {}): Page {
    return pagesDomain.createPage(this.ctx, input, options);
  }

  updatePage(id: string, patch: UpdatePageInput, options: MutationOptions = {}): Page {
    return pagesDomain.updatePage(this.ctx, id, patch, options);
  }

  updatePageWithRefactor(
    id: string,
    patch: UpdatePageInput,
    options: MutationOptions = {},
  ): pagesDomain.UpdatePageWithRefactorResult {
    return pagesDomain.updatePageWithRefactor(this.ctx, id, patch, options);
  }

  deletePage(id: string, options: MutationOptions = {}): void {
    pagesDomain.deletePage(this.ctx, id, options);
  }

  upsertDailyLog(input: UpsertDailyLogInput, options: MutationOptions = {}): Page {
    return pagesDomain.upsertDailyLog(this.ctx, input, options);
  }

  listPageRevisions(pageId: string, limit = 25): PageRevision[] {
    return pagesDomain.listPageRevisions(this.ctx, pageId, limit);
  }

  deletePageRevision(
    pageId: string,
    revisionId: string,
    options: MutationOptions = {},
  ): DeletePageRevisionResult {
    return pagesDomain.deletePageRevision(this.ctx, pageId, revisionId, options);
  }

  getPageBacklinks(
    pageId: string,
    options?: { agentSpaceScope?: AgentSpaceScope },
  ): PageBacklinksResponse {
    return pagesDomain.getPageBacklinks(this.ctx, pageId, options);
  }

  getItemBacklinks(
    itemId: string,
    options?: { agentSpaceScope?: AgentSpaceScope },
  ): ItemBacklinksResponse {
    return itemBacklinksDomain.getItemBacklinks(this.ctx, itemId, options);
  }

  getPagesGraph(query: PagesGraphQuery = {}): PagesGraphResponse {
    return pagesDomain.getPagesGraph(this.ctx, query);
  }

  // -------------------------------------------------------------------------
  // User-Authored Page Templates (`app_state` "page_templates")
  // -------------------------------------------------------------------------

  listUserPageTemplates(): UserPageTemplate[] {
    return pageTemplatesDomain.listUserPageTemplates(this.ctx);
  }

  listAllUserPageTemplatesForExport(): UserPageTemplate[] {
    return pageTemplatesDomain.listAllUserPageTemplatesForExport(this.ctx);
  }

  getUserPageTemplate(id: string): UserPageTemplate | null {
    return pageTemplatesDomain.getUserPageTemplate(this.ctx, id);
  }

  createUserPageTemplate(
    input: CreateUserPageTemplateInput,
    options: MutationOptions = {},
  ): UserPageTemplate {
    return pageTemplatesDomain.createUserPageTemplate(this.ctx, input, options);
  }

  updateUserPageTemplate(
    id: string,
    patch: UpdateUserPageTemplateInput,
    options: MutationOptions = {},
  ): UserPageTemplate {
    return pageTemplatesDomain.updateUserPageTemplate(this.ctx, id, patch, options);
  }

  deleteUserPageTemplate(id: string, options: MutationOptions = {}): boolean {
    return pageTemplatesDomain.deleteUserPageTemplate(this.ctx, id, options);
  }

  // -------------------------------------------------------------------------
  // Calm Focus Sessions (Today)
  // -------------------------------------------------------------------------

  getActiveFocusSession(): FocusSession | null {
    return focusDomain.getActiveFocusSession(this.ctx);
  }

  listFocusSessions(
    filter: {
      dateKey?: string;
      fromDateKey?: string;
      toDateKey?: string;
      itemId?: string;
      spaceId?: string | null;
      limit?: number;
    } = {},
  ): FocusSession[] {
    return focusDomain.listFocusSessions(this.ctx, filter);
  }

  getItemFocusSummary(itemId: string, limit = 10): ItemFocusSummary {
    return focusDomain.getItemFocusSummary(this.ctx, itemId, limit);
  }

  listPinnedEntries(): PinnedEntry[] {
    return pinsDomain.listHydratedPins(this.ctx);
  }

  togglePin(
    input: TogglePinInput,
    options: MutationOptions = {},
  ): { pinned: boolean; pins: PinnedEntry[] } {
    return pinsDomain.togglePin(this.ctx, input, options);
  }

  reorderPins(input: ReorderPinsInput, options: MutationOptions = {}): { pins: PinnedEntry[] } {
    return pinsDomain.reorderPins(this.ctx, input, options);
  }

  // -------------------------------------------------------------------------
  // Cross-Space Smart Views (Zero-Migration `app_state`, Human-Only Writes)
  // -------------------------------------------------------------------------

  listSmartViews(): SmartView[] {
    return smartViewsDomain.listSmartViews(this.ctx);
  }

  getSmartView(id: string): SmartView | null {
    return smartViewsDomain.getSmartView(this.ctx, id);
  }

  createSmartView(input: CreateSmartViewInput, options: MutationOptions = {}): SmartView {
    return smartViewsDomain.createSmartView(this.ctx, input, options);
  }

  updateSmartView(
    id: string,
    patch: UpdateSmartViewInput,
    options: MutationOptions = {},
  ): SmartView {
    return smartViewsDomain.updateSmartView(this.ctx, id, patch, options);
  }

  deleteSmartView(id: string, options: MutationOptions = {}): void {
    smartViewsDomain.deleteSmartView(this.ctx, id, options);
  }

  runSmartView(
    viewId: string,
    options: {
      dateKey?: string;
      sortBy?: ItemSortBy;
      sortDir?: SortDir;
      limit?: number;
      offset?: number;
      agentSpaceScope?: AgentSpaceScope;
    } = {},
  ): RunSmartViewResult {
    return smartViewsDomain.runSmartView(this.ctx, viewId, options);
  }

  listLinkedPagesForItem(itemId: string): LinkedPageSummary[] {
    const pagesMode =
      this.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";
    if (pagesMode === "disabled") return [];
    const rows = this.conn.db
      .prepare(
        `SELECT p.id, p.title, p.kind, p.space_id, p.updated_at
         FROM pages p
         LEFT JOIN spaces s ON s.id = p.space_id
         WHERE p.linked_item_id = ?
           AND p.deleted_at IS NULL
           AND (p.space_id IS NULL OR s.deleted_at IS NULL)
         ORDER BY p.updated_at DESC, p.id ASC
         LIMIT 20`,
      )
      .all(itemId) as Array<{
      id: string;
      title: string;
      kind: PageKind;
      space_id: string | null;
      updated_at: string;
    }>;
    return rows
      .filter((r) =>
        r.space_id ? this.isModuleEnabled("pages", r.space_id) : pagesMode === "enabled",
      )
      .map((r) => ({
        id: r.id,
        title: r.title,
        kind: r.kind,
        spaceId: r.space_id,
        updatedAt: r.updated_at,
      }));
  }

  hasHumanEventsInBatch(batchId: string): boolean {
    const row = this.conn.db
      .prepare("SELECT 1 FROM event_log WHERE batch_id = ? AND actor_type != 'agent' LIMIT 1")
      .get(batchId);
    return Boolean(row);
  }

  /** Lookup a non-deleted external item in an active Space by source + externalRef (used by connector reconciliation). */
  findExternalItemByRef(source: string, externalRef: string): Item | null {
    const row = this.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL} FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.source = ?
           AND i.external_ref = ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         ORDER BY i.created_at DESC LIMIT 1`,
      )
      .get(source, externalRef) as unknown as ItemRow | undefined;
    return row ? mapItemRow(row) : null;
  }

  /** List all active, non-completed, non-archived external items matching a ref prefix (unbounded by 500). */
  listActiveExternalItemsByPrefix(source: string, refPrefix: string): Item[] {
    const rows = this.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL} FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.source = ?
           AND i.external_ref LIKE ?
           AND i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         ORDER BY i.created_at ASC`,
      )
      .all(source, `${refPrefix}%`) as unknown as ItemRow[];
    return rows.map(mapItemRow);
  }

  /** List non-deleted, non-archived completed external items matching a ref prefix. */
  listCompletedExternalItemsByPrefix(source: string, refPrefix: string): Item[] {
    const rows = this.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL} FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE i.source = ?
           AND i.external_ref LIKE ?
           AND i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NOT NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         ORDER BY i.completed_at DESC`,
      )
      .all(source, `${refPrefix}%`) as unknown as ItemRow[];
    return rows.map(mapItemRow);
  }

  /** Read/write small JSON connector state in `app_state` (outside reversible item snapshots). */
  getAppStateJson<T>(key: string, fallback: T): T {
    return readAppState<T>(this.ctx, key) ?? fallback;
  }

  setAppStateJson(key: string, value: unknown): void {
    writeAppState(this.ctx, key, value);
  }

  // -------------------------------------------------------------------------
  // Item Thread Comments & Per-Item Activity Timeline (Wave 14A)
  // -------------------------------------------------------------------------

  listItemComments(
    itemId: string,
    options: { limit?: number; beforeId?: string } = {},
  ): ItemComment[] {
    return commentsDomain.listItemComments(this.ctx, itemId, options);
  }

  listAllItemCommentsForExport(): ItemComment[] {
    return commentsDomain.listAllItemCommentsForExport(this.ctx);
  }

  getItemTimeline(
    itemId: string,
    options: commentsDomain.GetItemTimelineOptions = {},
  ): ItemTimelineResponse {
    return commentsDomain.getItemTimeline(this.ctx, itemId, options);
  }

  createItemComment(input: CreateItemCommentInput, options: MutationOptions = {}): ItemComment {
    return commentsDomain.createItemComment(this.ctx, input, options);
  }

  updateItemComment(input: UpdateItemCommentInput, options: MutationOptions = {}): ItemComment {
    return commentsDomain.updateItemComment(this.ctx, input, options);
  }

  insertImportedComment(
    params: {
      id?: string;
      itemId: string;
      actorType: ActorType;
      actorId: string;
      kind: ItemCommentKind;
      body: string;
      threadId: string | null;
      createdAt?: string;
      editedAt?: string | null;
    },
    options: MutationOptions = {},
  ): ItemComment {
    return commentsDomain.insertImportedComment(this.ctx, params, options);
  }

  deleteItemComment(id: string, expectedItemId?: string, options: MutationOptions = {}): void {
    commentsDomain.deleteItemComment(this.ctx, id, expectedItemId, options);
  }

  replyToItem(input: ReplyToItemInput, options: MutationOptions = {}): ReplyToItemResult {
    return commentsDomain.replyToItem(this.ctx, input, options);
  }

  handoffItemToAgent(
    input: HandoffToAgentInput,
    options: MutationOptions = {},
  ): HandoffToAgentResult {
    return agentWorkDomain.handoffItemToAgent(this.ctx, input, options);
  }

  /** The item, if an agent can begin with it now. Otherwise an error says what is in the way. */
  getItemForAgent(itemId: string): Item {
    return agentWorkDomain.getItemForAgent(this.ctx, itemId);
  }

  startAgentWork(input: StartAgentWorkInput, options: MutationOptions = {}): StartAgentWorkResult {
    return agentWorkDomain.startAgentWork(this.ctx, input, options);
  }

  askHuman(input: AskHumanInput, options: MutationOptions = {}): Item {
    return agentWorkDomain.askHuman(this.ctx, input, options);
  }

  finishAgentWork(input: FinishAgentWorkInput, options: MutationOptions = {}): Item {
    return agentWorkDomain.finishAgentWork(this.ctx, input, options);
  }

  /** Hands back interactive/MCP agent items that have had no sign of life for 24 hours. */
  returnSilentAgentItems(): Item[] {
    return returnSilentAgentItems(this);
  }

  recordAgentItemRead(itemId: string, agentKey: string): boolean {
    return agentReadsDomain.recordAgentItemRead(this.ctx, itemId, agentKey);
  }

  getUnreadAnswerItemIds(
    itemIds: readonly string[],
    options?: { agentKey?: string; includeT3Delivered?: boolean },
  ): string[] {
    return agentReadsDomain.getUnreadAnswerItemIds(this.ctx, itemIds, options);
  }

  listAnsweredByUser(options: {
    agentKey: string;
    agentSpaceScope?: AgentSpaceScope;
    limit?: number;
  }): AnsweredByUserItem[] {
    return agentReadsDomain.listAnsweredByUser(this.ctx, options);
  }

  getLatestUserAnswerForItem(itemId: string): LatestUserAnswer | null {
    return agentReadsDomain.getLatestUserAnswerForItem(this.ctx, itemId);
  }

  listAllFocusSessionsForExport(): FocusSession[] {
    return focusDomain.listAllFocusSessionsForExport(this.ctx);
  }

  getFocusSummaryForDate(dateKey?: string): {
    sessionCount: number;
    totalMinutes: number;
    sessions: Array<{ id: string; label: string; minutes: number }>;
  } {
    this.assertModuleEnabled("today");
    return focusDomain.getFocusSummaryForDate(this.ctx, dateKey ?? this.todayDateKey());
  }

  getFocusSession(id: string): FocusSession | null {
    return focusDomain.getFocusSession(this.ctx, id);
  }

  startFocusSession(input: StartFocusSessionInput, options: MutationOptions = {}): FocusSession {
    return focusDomain.startFocusSession(this.ctx, input, options);
  }

  pauseFocusSession(id: string, options: MutationOptions = {}): FocusSession {
    return focusDomain.pauseFocusSession(this.ctx, id, options);
  }

  resumeFocusSession(id: string, options: MutationOptions = {}): FocusSession {
    return focusDomain.resumeFocusSession(this.ctx, id, options);
  }

  checkInFocusSession(id: string, options: MutationOptions = {}): FocusSession {
    return focusDomain.checkInFocusSession(this.ctx, id, options);
  }

  checkFocusSession(): FocusSession | null {
    return focusDomain.settleExpiredPausedFocusSession(this.ctx);
  }

  completeFocusSession(
    input: CompleteFocusSessionInput,
    options: MutationOptions = {},
  ): FocusSession {
    return focusDomain.completeFocusSession(this.ctx, input, options);
  }

  cancelFocusSession(id: string, options: MutationOptions = {}): FocusSession {
    return focusDomain.cancelFocusSession(this.ctx, id, options);
  }

  extendFocusSession(input: ExtendFocusSessionInput, options: MutationOptions = {}): FocusSession {
    return focusDomain.extendFocusSession(this.ctx, input, options);
  }

  deleteFocusSession(id: string, options: MutationOptions = {}): void {
    focusDomain.deleteFocusSession(this.ctx, id, options);
  }

  updateFocusSession(
    id: string,
    input: UpdateFocusSessionInput,
    options: MutationOptions = {},
  ): FocusSession {
    return focusDomain.updateFocusSession(this.ctx, id, input, options);
  }

  logManualFocusSession(
    input: LogManualFocusSessionInput,
    options: MutationOptions = {},
  ): FocusSession {
    return focusDomain.logManualFocusSession(this.ctx, input, options);
  }

  insertImportedFocusSession(
    params: Parameters<typeof focusDomain.insertImportedFocusSession>[1],
    options: MutationOptions = {},
  ): FocusSession {
    return focusDomain.insertImportedFocusSession(this.ctx, params, options);
  }

  // -------------------------------------------------------------------------
  // Calm Today Rollover & Daily Summary
  // -------------------------------------------------------------------------

  getTodaySummary(
    dateKey?: string,
    options: { agentSpaceScope?: AgentSpaceScope } = {},
  ): TodaySummary {
    return todayDomain.getTodaySummary(this.ctx, dateKey, options);
  }

  rolloverItem(input: RolloverItemInput, options: MutationOptions = {}): Item {
    return todayDomain.rolloverItem(this.ctx, input, options);
  }

  welcomeBackClear(
    input: WelcomeBackClearInput,
    options: MutationOptions = {},
  ): { batchId: string; count: number; items: Item[]; endedRepeatCount?: number } {
    return todayDomain.welcomeBackClear(this.ctx, input, options);
  }

  reorderTodayItems(input: TodayReorderItemsInput, options: MutationOptions = {}): Item[] {
    return todayDomain.reorderTodayItems(this.ctx, input, options);
  }

  getEveningDraft(dateKey?: string): EveningDraft {
    return todayDomain.getEveningDraft(this.ctx, dateKey);
  }

  getWeeklyReview(
    query?: WeeklyReviewQuery,
    options?: { agentSpaceScope?: AgentSpaceScope },
  ): WeeklyReview {
    return getWeeklyReview(this.ctx, query, options);
  }

  listOldLaterItems(
    dateKey?: string,
    options?: { agentSpaceScope?: AgentSpaceScope },
  ): WeeklyReview["later"] {
    return listOldLaterItems(this.ctx, dateKey ?? this.todayDateKey(), options);
  }

  countOldLaterItems(dateKey?: string, options?: { agentSpaceScope?: AgentSpaceScope }): number {
    return countOldLaterItems(this.ctx, dateKey ?? this.todayDateKey(), options);
  }

  countUntouchedBacklogItems(
    dateKey?: string,
    options?: { agentSpaceScope?: AgentSpaceScope },
  ): number {
    return countUntouchedBacklogItems(this.ctx, dateKey ?? this.todayDateKey(), options);
  }

  writeWeeklyPage(input: WriteWeeklyPageInput, options?: MutationOptions): WrittenWeeklyPage {
    return writeWeeklyPage(this.ctx, input, options);
  }

  writeLastWeeksPage(options?: MutationOptions): string {
    return writeLastWeeksPage(this.ctx, options);
  }

  // -------------------------------------------------------------------------
  // Habits
  // -------------------------------------------------------------------------

  getHabit(id: string): Habit | null {
    return habitsDomain.getHabit(this.ctx, id);
  }

  getHabitHistory(
    habitId: string,
    options: { days?: number; dateKey?: string } = {},
  ): HabitDayCell[] {
    return habitsDomain.getHabitHistory(this.ctx, habitId, options);
  }

  listHabitNotes(habitId: string): HabitDayCell[] {
    return habitsDomain.listHabitNotes(this.ctx, habitId);
  }

  listHabits(
    options: {
      dateKey?: string;
      spaceId?: string | null;
      includeArchived?: boolean;
      archivedOnly?: boolean;
      from?: string;
      to?: string;
    } = {},
  ): HabitWithProgress[] {
    return habitsDomain.listHabits(this.ctx, options);
  }

  listAllHabitsForExport(): Array<{
    habit: Habit;
    entries: Array<{ dateKey: string; completed: boolean; value?: number | null; note: string }>;
  }> {
    return habitsDomain.listAllHabitsForExport(this.ctx);
  }

  createHabit(input: CreateHabitInput, options: MutationOptions = {}): Habit {
    return habitsDomain.createHabit(this.ctx, input, options);
  }

  updateHabit(id: string, patch: UpdateHabitInput, options: MutationOptions = {}): Habit {
    return habitsDomain.updateHabit(this.ctx, id, patch, options);
  }

  reorderHabits(input: ReorderHabitsInput, options: MutationOptions = {}): Habit[] {
    return habitsDomain.reorderHabits(this.ctx, input, options);
  }

  setHabitsBreak(
    input: SetHabitsBreakInput,
    options: MutationOptions = {},
  ): { habits: Habit[]; batchId: string } {
    return habitsDomain.setHabitsBreak(this.ctx, input, options);
  }

  deleteHabit(id: string, options: MutationOptions = {}): void {
    habitsDomain.deleteHabit(this.ctx, id, options);
  }

  logHabit(input: LogHabitInput, options: MutationOptions = {}): HabitEntry {
    return habitsDomain.logHabit(this.ctx, input, options);
  }

  insertImportedHabitEntries(
    habitId: string,
    entries: ReadonlyArray<{
      dateKey: string;
      completed: boolean;
      value?: number | null;
      note: string;
    }>,
    options: MutationOptions = {},
  ): number {
    return habitsDomain.insertImportedHabitEntries(this.ctx, habitId, entries, options);
  }

  // -------------------------------------------------------------------------
  // Cycles
  // -------------------------------------------------------------------------

  getCycle(id: string): Cycle | null {
    return cyclesDomain.getCycle(this.ctx, id);
  }

  listCyclesWithProgress(spaceId: string): CycleWithProgress[] {
    return cyclesDomain.listCyclesWithProgress(this.ctx, spaceId);
  }

  listCycles(
    options: {
      dateKey?: string;
      includeCompleted?: boolean;
      spaceId?: string;
      includeArchivedSpaces?: boolean;
    } = {},
  ) {
    return cyclesDomain.listCycles(this.ctx, options);
  }

  listAllCyclesForExport(): Cycle[] {
    return cyclesDomain.listAllCyclesForExport(this.ctx);
  }

  createCycle(input: CreateCycleInput, options: MutationOptions = {}): Cycle {
    return cyclesDomain.createCycle(this.ctx, input, options);
  }

  updateCycle(id: string, patch: UpdateCycleInput, options: MutationOptions = {}): Cycle {
    return cyclesDomain.updateCycle(this.ctx, id, patch, options);
  }

  finishCycle(
    id: string,
    input: FinishCycleInput,
    options: MutationOptions = {},
  ): FinishCycleResult {
    return cyclesDomain.finishCycle(this.ctx, id, input, options);
  }

  deleteCycle(id: string, options: MutationOptions = {}): { deleted: true; batchId: string } {
    return cyclesDomain.deleteCycle(this.ctx, id, options);
  }

  // -------------------------------------------------------------------------
  // Agent Proposals Approval Queue
  // -------------------------------------------------------------------------

  listProposals(
    filter: {
      status?: ProposalStatus | "all";
      spaceId?: string | null;
      itemId?: string;
      pageId?: string;
      limit?: number;
    } = {},
  ): Proposal[] {
    return proposalsDomain.listProposals(this.ctx, filter);
  }

  getProposal(id: string): Proposal | null {
    return proposalsDomain.getProposal(this.ctx, id);
  }

  resolveProposalSpaceIds(
    proposal: Pick<Proposal, "spaceId" | "commandId" | "payload"> & {
      basedOnItemId?: string | null;
    },
  ): Array<string | null> {
    return proposalsDomain.resolveProposalSpaceIds(this.ctx, proposal);
  }

  createProposal(input: CreateProposalInput, options: MutationOptions = {}): Proposal {
    return proposalsDomain.createProposal(this.ctx, input, options);
  }

  submitProposal(
    input: CreateProposalInput,
    executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
    options: proposalsDomain.SubmitProposalOptions = {},
  ): proposalsDomain.SubmitProposalResult {
    return proposalsDomain.submitProposal(this.ctx, input, executor, options);
  }

  approveProposal(
    id: string,
    executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
    options: proposalsDomain.ApproveProposalOptions = {},
  ): {
    proposal: Proposal;
    result: unknown;
    batchId: string | null;
    endedRepeat?: boolean;
    endedRepeatCount?: number;
    lastOccurrence?: boolean;
    changesNote?: string;
    addedCount?: number;
    proposedCount?: number;
  } {
    return proposalsDomain.approveProposal(this.ctx, id, executor, options);
  }

  rejectProposal(id: string, reason?: string, options: MutationOptions = {}): Proposal {
    return proposalsDomain.rejectProposal(this.ctx, id, reason, options);
  }

  computeProposalDiffs(
    proposals: readonly Proposal[],
    options?: proposalsDomain.ComputeProposalDiffsOptions,
  ): Record<string, ProposalDiffSummary> {
    return proposalsDomain.computeProposalDiffs(this.ctx, proposals, options);
  }

  findHarmlessProposals(proposals: readonly Proposal[]): string[] {
    return proposalsDomain.findHarmlessProposals(this.ctx, proposals);
  }

  approveSafeProposals(
    input: ApproveSafeProposalsInput,
    executor: (proposal: Proposal, execOptions: MutationOptions) => unknown,
    options: MutationOptions = {},
  ): ApproveSafeProposalsResult {
    return proposalsDomain.approveSafeProposals(this.ctx, input, executor, options);
  }

  // -------------------------------------------------------------------------
  // Standing Orders (Human-Authored Safe Auto-Approval Rules)
  // -------------------------------------------------------------------------

  listStandingOrders(
    filter: { spaceId?: string | null; includeGlobal?: boolean } = {},
  ): StandingOrder[] {
    return standingOrdersDomain.listStandingOrders(this.ctx, filter);
  }

  getStandingOrderStats(
    orderIds: readonly string[],
    nowIso?: string,
  ): Record<string, StandingOrderStats> {
    return standingOrdersDomain.getStandingOrderStats(this.ctx, orderIds, nowIso ?? this.nowIso());
  }

  getStandingOrder(id: string): StandingOrder | null {
    return standingOrdersDomain.getStandingOrder(this.ctx, id);
  }

  createStandingOrder(
    input: CreateStandingOrderInput,
    options: MutationOptions = {},
  ): StandingOrder {
    return standingOrdersDomain.createStandingOrder(this.ctx, input, options);
  }

  updateStandingOrder(
    id: string,
    patch: UpdateStandingOrderInput,
    options: MutationOptions = {},
  ): StandingOrder {
    return standingOrdersDomain.updateStandingOrder(this.ctx, id, patch, options);
  }

  deleteStandingOrder(id: string, options: MutationOptions = {}): void {
    standingOrdersDomain.deleteStandingOrder(this.ctx, id, options);
  }

  // Module-gate-bypassing read helpers strictly for full workspace JSON export
  listAllStandingOrdersForExport(): StandingOrder[] {
    const rows = this.conn.db
      .prepare(
        `SELECT so.*
         FROM standing_orders so
         LEFT JOIN spaces sp ON sp.id = so.space_id
         WHERE so.space_id IS NULL OR sp.deleted_at IS NULL
         ORDER BY so.created_at DESC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      enabled: number;
      command_id: string;
      space_id: string | null;
      actor_id: string | null;
      max_per_hour: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      enabled: Boolean(r.enabled),
      commandId: r.command_id as StandingOrder["commandId"],
      spaceId: r.space_id,
      actorId: r.actor_id,
      maxPerHour: r.max_per_hour,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  listAllProposalsForExport(): Proposal[] {
    return proposalsDomain.listAllProposalsForExport(this.ctx);
  }

  listAllAppStateForExport(): Record<string, unknown> {
    const rows = this.conn.db.prepare("SELECT key, value_json FROM app_state").all() as Array<{
      key: string;
      value_json: string;
    }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value_json);
      } catch {
        out[r.key] = r.value_json;
      }
    }
    return out;
  }

  getRequireBrowserToken(): boolean {
    return readAppState<boolean>(this.ctx, REQUIRE_BROWSER_TOKEN_KEY) === true;
  }

  setRequireBrowserToken(require: boolean, options: MutationOptions = {}): boolean {
    if (options.actor && options.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may change browser access settings");
    }
    const next = Boolean(require);
    writeAppState(this.ctx, REQUIRE_BROWSER_TOKEN_KEY, next);
    return next;
  }

  getDailyCapacityMinutes(): number | null {
    return bootstrapDomain.readDailyCapacityMinutes(this.ctx);
  }

  setDailyCapacityMinutes(minutes: number | null, options: MutationOptions = {}): number | null {
    if (options.actor && options.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may change hours for a day");
    }
    if (minutes === null) {
      writeAppState(this.ctx, bootstrapDomain.DAILY_CAPACITY_MINUTES_KEY, null);
      return null;
    }
    if (
      typeof minutes !== "number" ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > 1440
    ) {
      throw new B4WorkError(
        "VALIDATION",
        "Daily capacity must be between 1 minute and 24 hours, or empty.",
      );
    }
    writeAppState(this.ctx, bootstrapDomain.DAILY_CAPACITY_MINUTES_KEY, minutes);
    return minutes;
  }

  getInboxSettings(): InboxSettings {
    return inboxDomain.getInboxSettings(this.ctx);
  }

  readInboxListId(): string | null {
    return inboxDomain.readInboxListId(this.ctx);
  }

  getInboxList(): { space: Space; list: SpaceList } | null {
    return inboxDomain.getInboxList(this.ctx);
  }

  isItemInIntake(
    item: Pick<
      Item,
      | "listId"
      | "parentId"
      | "scheduledFor"
      | "waitingOn"
      | "archivedAt"
      | "completedAt"
      | "statusId"
    >,
  ): boolean {
    return inboxDomain.isItemInIntake(this.ctx, item);
  }

  peekDefaultSpaceId(moduleId?: ModuleId): string | null {
    return inboxDomain.peekDefaultSpaceId(this.ctx, moduleId);
  }

  setInboxListId(listId: string | null, options: MutationOptions = {}): InboxSettings {
    return inboxDomain.setInboxListId(this.ctx, listId, options);
  }

  getVaultMirrorDir(): string | null {
    const row = this.conn.db
      .prepare("SELECT value_json FROM app_state WHERE key = 'vault_mirror_dir'")
      .get() as { value_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      return typeof parsed === "string" && parsed.trim() ? parsed.trim() : null;
    } catch {
      return null;
    }
  }

  setVaultMirrorDir(
    dir: string | null,
    options: MutationOptions & { homeDir?: string } = {},
  ): string | null {
    if (options.actor && options.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may configure the Vault Mirror path");
    }
    if (dir === null || !dir.trim()) {
      this.conn.db.prepare("DELETE FROM app_state WHERE key = 'vault_mirror_dir'").run();
      return null;
    }
    const safeDir = resolveSafeMirrorDir(dir, {
      dbPath: this.dbPath,
      homeDir: options.homeDir,
    });
    this.conn.db
      .prepare(
        `INSERT INTO app_state (key, value_json, updated_at)
         VALUES ('vault_mirror_dir', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(safeDir), this.nowIso());
    return safeDir;
  }

  getBackupOffsiteConfig(): BackupOffsiteConfig {
    const row = this.conn.db
      .prepare("SELECT value_json FROM app_state WHERE key = 'backup_offsite_config'")
      .get() as { value_json: string } | undefined;
    return parseBackupOffsiteConfig(row?.value_json ?? null);
  }

  setBackupOffsiteConfig(
    input: { dir?: string | null; autoCopy?: boolean; computerName?: string; encrypt?: boolean },
    options: MutationOptions & { homeDir?: string; skipFsValidation?: boolean } = {},
  ): BackupOffsiteConfig {
    if (options.actor && options.actor.type !== "user") {
      throw new B4WorkError(
        "FORBIDDEN",
        "Only a human user may configure the off-site backup folder",
      );
    }
    const current = this.getBackupOffsiteConfig();
    let nextDir = current.dir;
    let dirChanged = false;
    if (input.dir !== undefined) {
      if (input.dir === null || !input.dir.trim()) {
        nextDir = null;
        dirChanged = current.dir !== null;
      } else {
        const safeDir = options.skipFsValidation
          ? input.dir.trim()
          : validateBackupOffsiteSetupDir(input.dir, this.dbPath, {
              homeDir: options.homeDir,
            });
        nextDir = safeDir;
        dirChanged = current.dir !== safeDir;
      }
    }
    const nextAutoCopy = input.autoCopy !== undefined ? input.autoCopy : current.autoCopy;
    const nextEncrypt =
      nextDir === null
        ? false
        : input.encrypt !== undefined
          ? input.encrypt
          : Boolean(current.encrypt);
    const nextComputerName =
      input.computerName !== undefined
        ? validateComputerName(input.computerName)
        : (current.computerName ?? defaultComputerName());
    const next: BackupOffsiteConfig = {
      dir: nextDir,
      autoCopy: nextAutoCopy,
      computerName: nextComputerName,
      encrypt: nextEncrypt,
      lastSyncedAt: nextDir === null ? null : dirChanged ? null : current.lastSyncedAt,
      lastError: nextDir === null || dirChanged ? null : current.lastError,
      firstErrorAt: nextDir === null || dirChanged ? null : (current.firstErrorAt ?? null),
      hasCopies: nextDir === null || dirChanged ? false : (current.hasCopies ?? false),
    };
    this.conn.db
      .prepare(
        `INSERT INTO app_state (key, value_json, updated_at)
         VALUES ('backup_offsite_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), this.nowIso());
    if (nextDir === null && current.encrypt) {
      deleteBackupKeyFile(this.dbPath);
    }
    return next;
  }

  recordBackupOffsiteSync(update: {
    syncedAt?: string | null;
    error?: string | null;
    hasCopies?: boolean;
  }): BackupOffsiteConfig {
    const current = this.getBackupOffsiteConfig();
    const nextError = update.error !== undefined ? update.error : current.lastError;
    let nextFirstErrorAt = current.firstErrorAt ?? null;
    if (update.error !== undefined) {
      nextFirstErrorAt = update.error ? (current.firstErrorAt ?? this.nowIso()) : null;
    }
    const nextHasCopies =
      update.hasCopies !== undefined
        ? Boolean(current.hasCopies || update.hasCopies)
        : current.hasCopies;
    const next: BackupOffsiteConfig = {
      ...current,
      lastSyncedAt: update.syncedAt !== undefined ? update.syncedAt : current.lastSyncedAt,
      lastError: nextError,
      firstErrorAt: nextFirstErrorAt,
      ...(nextHasCopies !== undefined ? { hasCopies: nextHasCopies } : {}),
    };
    this.conn.db
      .prepare(
        `INSERT INTO app_state (key, value_json, updated_at)
         VALUES ('backup_offsite_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), this.nowIso());
    return next;
  }

  /**
   * Goes back to a backup, while the database is open. Event numbers continue from the backup's, so
   * they are lower than before: whoever follows the events has to start again.
   */
  async restoreBackup(
    backupPath: string,
    options: { backupComputerName?: string | null; password?: string } = {},
  ): Promise<BackupRestoreResult> {
    if (this.restoring) {
      throw new B4WorkError("CONFLICT", "A backup is already being restored");
    }
    this.restoring = true;
    try {
      const result = await restoreSqliteBackup({
        backupPath,
        targetDbPath: this.dbPath,
        isOpen: true,
        now: new Date(this.nowIso()),
        backupComputerName: options.backupComputerName,
        password: options.password,
      });
      this.lastNotifiedSeq = eventsDomain.getLatestEventSeq(this.ctx);
      return result;
    } finally {
      this.restoring = false;
    }
  }

  /** Notes in the restored data where it came from. */
  recordRestore(restore: LastRestore): void {
    this.conn.transaction(() => {
      this.setAppStateJson("last_restore", restore);
      this.ctx.recordEvent({
        action: "backup.restored",
        entityType: "backup",
        entityId: restore.backupFilename,
        summary: `Restored the backup ${restore.backupFilename}`,
        patchBefore: null,
        patchAfter: null,
      });
    });
  }

  getLastRestore(): LastRestore | null {
    return this.getAppStateJson<LastRestore | null>("last_restore", null);
  }

  // -------------------------------------------------------------------------
  // Search, Metrics & Scheduled Routines
  // -------------------------------------------------------------------------

  search(typed: string, options: SearchOptions = {}): SearchResult[] {
    return search(this.ctx, typed, options);
  }

  searchWithTotal(typed: string, options: SearchOptions = {}): SearchPageResult {
    return searchWithTotal(this.ctx, typed, options);
  }

  countTrashSearchMatches(typed: string, options: TrashSearchCountOptions = {}): number {
    return countTrashSearchMatches(this.ctx, typed, options);
  }

  /** What a search would say about these items and pages. Leaves out what can't be opened any more. */
  listSearchResults(ids: readonly string[]): SearchResult[] {
    return listSearchResults(this.ctx, ids);
  }

  getMetricsSummary(
    options: {
      days?: number;
      dateKey?: string;
      from?: string;
      to?: string;
      spaceId?: string | null;
      agentSpaceScope?: AgentSpaceScope;
    } = {},
  ): MetricsSummary {
    this.assertModuleEnabled("metrics");
    if (options.from || options.to) {
      const to = options.to ?? options.dateKey ?? this.todayDateKey();
      const from = options.from ?? to;
      return summarizeRange(this.ctx, {
        from,
        to,
        spaceId: options.spaceId,
        agentSpaceScope: options.agentSpaceScope,
      });
    }
    return summarizeDays(this.ctx, {
      days: options.days ?? 14,
      dateKey: options.dateKey ?? this.todayDateKey(),
      spaceId: options.spaceId,
      agentSpaceScope: options.agentSpaceScope,
    });
  }

  summarizeMetricsDays(options: {
    days: number;
    dateKey: string;
    agentSpaceScope?: AgentSpaceScope;
  }): MetricsSummary {
    return summarizeDays(this.ctx, options);
  }

  exportFocusSessionsCsv(options: {
    from: string;
    to: string;
    spaceId?: string | null;
    agentSpaceScope?: AgentSpaceScope;
  }): string {
    return exportFocusSessionsCsv(this.ctx, options);
  }

  exportCalendarIcs(options?: CalendarIcsExportOptions): string {
    return exportCalendarIcs(this.ctx, options);
  }

  getFileStorage(options: MutationOptions = {}): FileStorageSummary {
    if (options.actor && options.actor.type !== "user") {
      throw new B4WorkError("FORBIDDEN", "Only a human user can inspect file storage.");
    }
    let offsiteBackupDir: string | null = null;
    try {
      offsiteBackupDir = this.getBackupOffsiteConfig().dir;
    } catch {
      offsiteBackupDir = null;
    }
    return inspectFileStorage(this.conn.db, this.conn.dbPath, this.filesDir, {
      now: new Date(this.nowIso()),
      offsiteBackupDir,
    });
  }

  deleteUnusedFiles(options: MutationOptions = {}): CleanupUnusedFilesResult {
    return deleteUnusedFiles(this, options);
  }

  listRoutines(): ScheduledRoutine[] {
    return listScheduledRoutines(this.conn.db, this.nowIso());
  }

  listRoutineRuns(limit = 20): RoutineRun[] {
    return listRoutineRuns(this.conn.db, limit);
  }

  updateRoutine(
    id: string,
    patch: UpdateRoutineInput,
    options: MutationOptions = {},
  ): ScheduledRoutine {
    return this.conn.transaction(() => {
      const updated = updateScheduledRoutine(this.conn.db, id, patch, this.nowIso());
      this.recordRoutineAuditEvent({
        action: "routine.updated",
        routineId: id,
        summary:
          patch.enabled === undefined
            ? `Changed "${updated.name}"`
            : `Turned ${updated.enabled ? "on" : "off"} "${updated.name}"`,
        patchAfter: { enabled: updated.enabled, cadence: updated.cadence },
        options,
      });
      return updated;
    });
  }

  async runRoutine(
    id: string,
    options: {
      manual?: boolean;
      mutationOptions?: MutationOptions;
      githubRunner?: GithubQueryRunner;
      signal?: AbortSignal;
    } = {},
  ): Promise<RoutineOutcome> {
    return runScheduledRoutine(this, this.conn.db, id, options);
  }
}

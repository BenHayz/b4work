import type {
  AboutPayload,
  ActivityWindow,
  ActorType,
  AddedFile,
  AddSampleResult,
  AgentBatchSummary,
  AgentConnection,
  AgentConnections,
  ApproveProposalInput,
  ApproveSafeProposalsInput,
  ApproveSafeProposalsResult,
  ArchiveDoneItemsInput,
  ArchiveDoneItemsPreview,
  ArchiveDoneItemsResult,
  BackupEncryptionMigrationResult,
  BackupExistingCopiesAction,
  BackupInfo,
  BackupOffsiteStatus,
  BackupOffsiteSyncResult,
  BackupSource,
  BackupVerifyResult,
  BatchUndoSkippedItem,
  BootstrapActiveCycle,
  BootstrapPayload,
  BrowserAccessSettings,
  BulkDeleteItemsInput,
  BulkDeleteItemsResult,
  BulkUpdateItemsInput,
  BulkUpdateItemsResult,
  CalendarFeedTokenResponse,
  CleanupUnusedFilesResult,
  CompleteOnboardingInput,
  CreateCycleInput,
  CreateFieldDefinitionInput,
  CreateHabitInput,
  CreateItemCommentInput,
  CreateItemInput,
  CreateLabelInput,
  CreateListInput,
  CreatePageInput,
  CreateSmartViewInput,
  CreateSpaceInput,
  CreateSpaceItemTemplateInput,
  CreateStandingOrderInput,
  CreateStatusInput,
  CreateUserPageTemplateInput,
  Cycle,
  CycleWithProgress,
  DailyCapacitySettings,
  DeletedFieldDefinitionSummary,
  DeleteOlderBackupsInput,
  DeleteOlderBackupsResult,
  DeletePageRevisionResult,
  DueWindow,
  DuplicateItemInput,
  DuplicateItemResult,
  EffectiveModuleState,
  EmailCheckResult,
  EmailSetupInput,
  EmailStatus,
  EstimateFilter,
  EveningDraft,
  EventLogEntry,
  FieldDefinition,
  FileStorageSummary,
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
  ItemFocusSummary,
  ItemGroupCounts,
  ItemPriority,
  ItemSortBy,
  ItemTimelineResponse,
  ItemType,
  Label,
  LastRestore,
  LinkedPageSummary,
  ListHistoryQuery,
  LogHabitInput,
  LogManualFocusSessionInput,
  MergeLabelsInput,
  MergeLabelsResult,
  MetricsSummary,
  ModuleId,
  NotBroughtAlongFeature,
  Page,
  PageBacklinksResponse,
  PageKind,
  PageRevision,
  PageSort,
  PagesGraphQuery,
  PagesGraphResponse,
  PinnedEntry,
  PlannedWindow,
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
  SearchEntityFilter,
  SearchResult,
  SearchStatusFilter,
  SearchWaitingFilter,
  SetHabitsBreakInput,
  SetModuleConfigInput,
  SmartView,
  SortDir,
  Space,
  SpaceDeleteInfo,
  SpaceGitStatus,
  SpaceItemTemplate,
  SpaceList,
  SpaceListWithCounts,
  SpaceOverview,
  SpaceWithMeta,
  StandingOrder,
  StandingOrderStats,
  Status,
  StatusGroup,
  SubtaskCount,
  T3Delivery,
  T3Model,
  T3ProjectChoice,
  T3Status,
  T3SyncResult,
  TodayReorderItemsInput,
  TodaySummary,
  TogglePinInput,
  TrashEntityType,
  TrashEntry,
  UndoBatchPreview,
  UnencryptedOffsiteSummary,
  UpdateBrowserAccessSettingsInput,
  UpdateCycleInput,
  UpdatedWindow,
  UpdateFieldDefinitionInput,
  UpdateFirstStepsInput,
  UpdateFocusSessionInput,
  UpdateHabitInput,
  UpdateItemInput,
  UpdateLabelInput,
  UpdateListInput,
  UpdatePageInput,
  UpdateReminderSettingsInput,
  UpdateRoutineInput,
  UpdateSettingsPatch,
  UpdateSmartViewInput,
  UpdateSpaceInput,
  UpdateSpaceItemTemplateInput,
  UpdateStandingOrderInput,
  UpdateStatus,
  UpdateStatusInput,
  UpdateT3SettingsInput,
  UpdateUserPageTemplateInput,
  UpsertDailyLogInput,
  UserPageTemplate,
  VaultMirrorExportResult,
  VaultMirrorImportResult,
  WaitingOn,
  WaitingOnFilter,
  WeeklyReview,
  WeeklyReviewQuery,
  WelcomeBackClearInput,
  WorkOnItemInput,
  WorkOnItemResult,
  WorkspaceImportCommitResult,
  WorkspaceImportInput,
  WorkspaceImportPreview,
  WriteWeeklyPageInput,
  WrittenWeeklyPage,
} from "@b4work/contracts";
import { getBrowserTimeZone } from "./date.ts";
import { describeValidationError, type ValidationIssue } from "./validationError.ts";

/** A list asks for items with any of its values. An empty one, like an empty text, filters nothing. */
export interface ListItemsParams {
  /** The first characters of an ID, at least six */
  idPrefix?: string;
  spaceId?: string | null | ReadonlyArray<string | null>;
  listId?: string | null | readonly string[];
  cycleId?: string | null | readonly string[];
  labelId?: string | readonly string[];
  noLabel?: boolean;
  statusId?: readonly string[];
  statusGroup?: StatusGroup | readonly StatusGroup[];
  titleContains?: string;
  parentId?: string | null;
  topLevelOnly?: boolean;
  type?: ItemType;
  intake?: boolean;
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
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  updatedBefore?: string;
  completedFrom?: string;
  completedTo?: string;
  recentCompletedFrom?: string;
  waitingOn?: WaitingOn | "any" | "none" | readonly (WaitingOnFilter | "any")[];
  unscheduled?: boolean;
  repeating?: boolean;
  includeArchived?: boolean;
  archivedOnly?: boolean;
  includeCompleted?: boolean;
  unblockedOnly?: boolean;
  blockedOnly?: boolean;
  hasAgentRef?: boolean;
  openFirst?: boolean;
  urgentFirst?: boolean;
  sortBy?: ItemSortBy;
  sortDir?: SortDir;
  includeCounts?: boolean;
  /** Local day (YYYY-MM-DD) for relative date filters and schedule group counts. */
  date?: string;
  limit?: number;
  offset?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly issues?: readonly ValidationIssue[];

  constructor(
    message: string,
    status: number,
    code = "ERROR",
    details?: Record<string, unknown>,
    issues?: readonly ValidationIssue[],
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.issues = issues;
  }
}

/** Browsers finish a keepalive request after their window closes only up to 64 KiB. */
export const MAX_KEEPALIVE_BYTES = 60_000;
const utf8Encoder = new TextEncoder();

/**
 * Whether a serialized JSON body (or payload object to serialize) fits safely within the
 * browser's 64 KiB `fetch(..., { keepalive: true })` limit in UTF-8 bytes.
 */
export function fitsKeepaliveJson(payloadOrBody: unknown): boolean {
  const body = typeof payloadOrBody === "string" ? payloadOrBody : JSON.stringify(payloadOrBody);
  return utf8Encoder.encode(body).byteLength <= MAX_KEEPALIVE_BYTES;
}

/** Puts everything that one request changes into a batch, which can then be undone in one go. */
function batchHeaders(options?: { batchId?: string }): Record<string, string> | undefined {
  return options?.batchId ? { "X-B4Work-Batch-Id": options.batchId } : undefined;
}

export function getApiBaseUrl(): string {
  return import.meta.env.VITE_B4WORK_API_URL?.replace(/\/+$/, "") ?? "";
}

const LOGIN_PATH = "/api/auth/session";
/** How long an in-flight read or save waits for B4Work to come back (e.g. an update or slow wake). */
export const RESTART_WAIT_MS = 60_000;
const RESTART_RETRY_MS = 1_000;

let sessionRenewal: Promise<void> | null = null;
let daemonOffline = false;
let pendingRestartSaves = 0;
const pendingSaveListeners = new Set<() => void>();

function notifyPendingRestartSaves(): void {
  for (const listener of pendingSaveListeners) listener();
}

/** Number of saves currently waiting for B4Work to come back online. */
export function getPendingRestartSaves(): number {
  return pendingRestartSaves;
}

export function subscribePendingRestartSaves(listener: () => void): () => void {
  pendingSaveListeners.add(listener);
  return () => pendingSaveListeners.delete(listener);
}

/** Whether the daemon is already known to be stopped, so new requests should not wait for a restart. */
export function isDaemonOffline(): boolean {
  return daemonOffline;
}

export function markDaemonReachable(): void {
  daemonOffline = false;
}

export function markDaemonOffline(): void {
  daemonOffline = true;
}

export function resetDaemonReachabilityForTests(): void {
  daemonOffline = false;
  if (pendingRestartSaves !== 0) {
    pendingRestartSaves = 0;
    notifyPendingRestartSaves();
  }
}

const NETWORK_ERROR_RE =
  /failed to fetch|load failed|networkerror|fetch failed|network request failed/i;

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/** Whether an error means B4Work could not be reached over the network. */
export function isUnreachableError(error: unknown): boolean {
  if (error instanceof ApiError || isAbortError(error)) return false;
  return error instanceof Error && NETWORK_ERROR_RE.test(error.message);
}

/**
 * Whether a failed request means B4Work did not answer at all (network error, or an empty
 * 502/503/504 from a local proxy such as Vite when the daemon is stopped), as opposed to a
 * structured error returned by a running B4Work server.
 */
export function isNoAnswerError(error: unknown): boolean {
  if (!error) return false;
  if (!(error instanceof ApiError)) return true;
  return (
    (error.status === 502 || error.status === 503 || error.status === 504) && error.code === "ERROR"
  );
}

/** Whether a failed request was rejected because this computer's disk is full. */
export function isDiskFullApiError(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "DISK_FULL" || error.status === 507);
}

/** Turns any failed request into a plain-language message instead of browser jargon. */
export function explainError(error: unknown, fallback = "Something went wrong."): string {
  if (error instanceof ApiError) return error.message;
  if (isUnreachableError(error)) return "B4Work isn't running right now.";
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * Restarting the daemon ends every browser session. In the desktop app, the app renews its session
 * directly from `daemon.token`. Otherwise, on this machine when auto sign-in is on, the start page
 * hands out a new session so an open tab can carry on where it was; remote daemons and computers
 * with "Ask for the key in a new browser" on leave tabs at the unlock screen.
 */
export function renewSession(): Promise<void> {
  sessionRenewal ??= (async () => {
    const renewed = await window.b4workDesktop?.renewSession?.().catch(() => false);
    if (!renewed) {
      await fetch(`${getApiBaseUrl()}/`, { credentials: "include", cache: "no-store" });
    }
  })()
    .then(
      () => {},
      () => {}, // Still unreachable: the request that needed the session reports the problem
    )
    .finally(() => {
      sessionRenewal = null;
    });
  return sessionRenewal;
}

/** The daemon turns an ended session away before doing any work, so sending again is always safe. */
async function sendWithSession(path: string, init?: RequestInit): Promise<Response> {
  const send = () => fetch(`${getApiBaseUrl()}${path}`, { credentials: "include", ...init });
  const res = await send();
  if (res.status < 502 || res.status > 504) markDaemonReachable();
  if (res.status !== 401 || path === LOGIN_PATH) return res;
  await renewSession();
  const retried = await send();
  if (retried.status < 502 || retried.status > 504) markDaemonReachable();
  return retried;
}

/** Checks once whether B4Work answers right now, without waiting for a restart. */
export async function checkDaemonHealth(): Promise<boolean> {
  try {
    const res = await sendWithSession("/api/health", { cache: "no-store" });
    return res.ok || res.status === 401;
  } catch {
    return false;
  }
}

/**
 * Holds a request while the daemon restarts or wakes up, or fails quickly when already stopped.
 * In-flight saves keep waiting up to `RESTART_WAIT_MS` even after the offline bar appears at 15s,
 * so a click made just after the daemon stops isn't silently lost.
 */
async function sendOnceReachable(
  path: string,
  init?: RequestInit,
  options: { isSave?: boolean } = {},
): Promise<Response> {
  if (daemonOffline) {
    return sendWithSession(path, init);
  }
  const { isSave = false } = options;
  const giveUpAt = Date.now() + RESTART_WAIT_MS;
  let countedPendingSave = false;
  try {
    for (;;) {
      try {
        return await sendWithSession(path, init);
      } catch (err) {
        if (init?.signal?.aborted || isAbortError(err) || !isUnreachableError(err)) {
          throw err;
        }
        const timedOut = Date.now() + RESTART_RETRY_MS > giveUpAt;
        if ((!isSave && daemonOffline) || timedOut) {
          markDaemonOffline();
          throw err;
        }
        if (isSave && !countedPendingSave) {
          countedPendingSave = true;
          pendingRestartSaves += 1;
          notifyPendingRestartSaves();
        }
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, RESTART_RETRY_MS);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  } finally {
    if (countedPendingSave) {
      pendingRestartSaves = Math.max(0, pendingRestartSaves - 1);
      notifyPendingRestartSaves();
    }
  }
}

interface ApiFetchOptions {
  /**
   * Reads always wait. Set this for saves that can't take effect twice: a first try may have arrived
   * even though its answer got lost.
   */
  waitForRestart?: boolean;
}

async function apiFetch<T>(
  path: string,
  init?: RequestInit,
  options: ApiFetchOptions = {},
): Promise<T> {
  const isRead = (init?.method ?? "GET") === "GET";
  const shouldWait = isRead || Boolean(options.waitForRestart);
  const requestInit: RequestInit = {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init?.headers,
    },
  };
  const res = shouldWait
    ? await sendOnceReachable(path, requestInit, { isSave: !isRead })
    : await sendWithSession(path, requestInit);

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      details?: Record<string, unknown>;
      issues?: ValidationIssue[];
    };
    const fallback = body.error ?? `Request failed (${res.status})`;
    const message =
      body.code === "VALIDATION" || Array.isArray(body.issues)
        ? describeValidationError(fallback, body.issues)
        : fallback;
    throw new ApiError(message, res.status, body.code ?? "ERROR", body.details, body.issues);
  }
  return (await res.json()) as T;
}

export interface UndoBatchResponse {
  events: EventLogEntry[];
  undoBatchId?: string | null;
  totalCount?: number;
  undoableCount?: number;
  undoneCount?: number;
  alreadyRevertedCount?: number;
  skipped?: BatchUndoSkippedItem[];
  keptCreated?: BatchUndoSkippedItem[];
}

export type GlobalUndoRedoResult =
  | {
      status?: "undone" | "redone";
      kind: "batch" | "event";
      targetKey: string;
      summary: string;
      batchId: string | null;
      undoBatchId: string | null;
      undoEventId: string | null;
      events: EventLogEntry[];
      totalCount?: number;
      undoneCount?: number;
      alreadyRevertedCount?: number;
      skipped?: BatchUndoSkippedItem[];
      keptCreated?: BatchUndoSkippedItem[];
    }
  | {
      status: "not_undoable";
      kind: "not_undoable";
      targetKey: string;
      eventId: string;
      action: string;
      eventSummary: string;
      summary: string;
      linkPath: string;
      linkLabel: string;
      batchId: null;
      undoBatchId: null;
      undoEventId: null;
      events: EventLogEntry[];
    };

export const api = {
  loginSession: (token: string) =>
    apiFetch<{ ok: boolean }>(LOGIN_PATH, {
      method: "POST",
      body: JSON.stringify({ token }),
    }),

  getAuthSettings: () => apiFetch<BrowserAccessSettings>("/api/auth/settings"),

  updateAuthSettings: (input: UpdateBrowserAccessSettingsInput) =>
    apiFetch<BrowserAccessSettings>("/api/auth/settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  updateDailyCapacity: (dailyCapacityMinutes: number | null) =>
    apiFetch<DailyCapacitySettings>("/api/settings/daily-capacity", {
      method: "PUT",
      body: JSON.stringify({ dailyCapacityMinutes }),
    }),

  updateInboxList: (inboxListId: string | null) =>
    apiFetch<InboxSettings>("/api/settings/inbox-list", {
      method: "PUT",
      body: JSON.stringify({ inboxListId }),
    }),

  getBootstrap: (dateKey: string) => {
    const qs = new URLSearchParams({ date: dateKey });
    const tz = getBrowserTimeZone();
    if (tz) qs.set("tz", tz);
    return apiFetch<BootstrapPayload>(`/api/bootstrap?${qs}`);
  },

  completeOnboarding: (input: CompleteOnboardingInput) =>
    apiFetch<{ bootstrap: BootstrapPayload }>("/api/onboarding/complete", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateFirstSteps: (input: UpdateFirstStepsInput) =>
    apiFetch<{ firstSteps: FirstSteps | null }>("/api/onboarding/first-steps", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),

  /** Adding the same file twice keeps it once. */
  addFile: (name: string, content: Blob) =>
    apiFetch<{ file: AddedFile }>(
      `/api/files?name=${encodeURIComponent(name)}`,
      { method: "POST", headers: { "content-type": "application/octet-stream" }, body: content },
      { waitForRestart: true },
    ),

  getFileStorage: () => apiFetch<{ storage: FileStorageSummary }>("/api/files/storage"),

  cleanupUnusedFiles: () =>
    apiFetch<CleanupUnusedFilesResult>("/api/files/cleanup", {
      method: "POST",
      body: "{}",
    }),

  addSample: () => apiFetch<AddSampleResult>("/api/sample", { method: "POST", body: "{}" }),

  removeSample: () => apiFetch<RemoveSampleResult>("/api/sample", { method: "DELETE" }),

  setModule: (moduleId: ModuleId, input: SetModuleConfigInput, options?: { batchId?: string }) =>
    apiFetch<{ module: EffectiveModuleState }>(`/api/modules/${moduleId}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  applyPreset: (presetId: PresetId, options?: { batchId?: string }) =>
    apiFetch<{ presetId: PresetId; modules: EffectiveModuleState[] }>(`/api/presets/${presetId}`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  createSpace: (input: CreateSpaceInput) =>
    apiFetch<SpaceWithMeta>("/api/spaces", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateSpace: (id: string, patch: UpdateSpaceInput, options?: { batchId?: string }) => {
    const body = JSON.stringify(patch);
    return apiFetch<{ space: Space }>(
      `/api/spaces/${encodeURIComponent(id)}`,
      { method: "PATCH", headers: batchHeaders(options), body, keepalive: fitsKeepaliveJson(body) },
      { waitForRestart: true },
    );
  },

  reorderSpaces: (input: ReorderSpacesInput, options?: { batchId?: string }) =>
    apiFetch<{ spaces: Space[] }>("/api/spaces/reorder", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  getSpaceDeleteInfo: (id: string) =>
    apiFetch<SpaceDeleteInfo>(`/api/spaces/${encodeURIComponent(id)}/delete-info`),

  deleteSpace: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/spaces/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  listItemTemplates: (spaceId: string) =>
    apiFetch<{ templates: SpaceItemTemplate[] }>(
      `/api/spaces/${encodeURIComponent(spaceId)}/item-templates`,
    ),

  createItemTemplate: (input: CreateSpaceItemTemplateInput, options?: { batchId?: string }) =>
    apiFetch<{ template: SpaceItemTemplate; space: Space }>(
      `/api/spaces/${encodeURIComponent(input.spaceId)}/item-templates`,
      {
        method: "POST",
        headers: batchHeaders(options),
        body: JSON.stringify(input),
      },
    ),

  updateItemTemplate: (input: UpdateSpaceItemTemplateInput, options?: { batchId?: string }) =>
    apiFetch<{ template: SpaceItemTemplate; space: Space }>(
      `/api/spaces/${encodeURIComponent(input.spaceId)}/item-templates/${encodeURIComponent(input.templateId)}`,
      {
        method: "PATCH",
        headers: batchHeaders(options),
        body: JSON.stringify(input),
      },
    ),

  deleteItemTemplate: (spaceId: string, templateId: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean; space: Space }>(
      `/api/spaces/${encodeURIComponent(spaceId)}/item-templates/${encodeURIComponent(templateId)}`,
      {
        method: "DELETE",
        headers: batchHeaders(options),
      },
    ),

  runItemTemplate: (input: InstantiateItemTemplateInput) => {
    const { spaceId, templateId, ...body } = input;
    return apiFetch<InstantiateItemTemplateResult>(
      `/api/spaces/${encodeURIComponent(spaceId)}/item-templates/${encodeURIComponent(templateId)}/run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  createStatus: (input: CreateStatusInput, options?: { batchId?: string }) =>
    apiFetch<{ status: Status }>(`/api/spaces/${input.spaceId}/statuses`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  getSpaceRepo: (spaceId: string) =>
    apiFetch<{ repo: SpaceGitStatus }>(`/api/spaces/${encodeURIComponent(spaceId)}/repo`),

  updateStatus: (
    spaceId: string,
    id: string,
    patch: UpdateStatusInput,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ status: Status }>(`/api/spaces/${spaceId}/statuses/${id}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  /** Removes a status, and gives its items another one. */
  deleteStatus: (
    spaceId: string,
    id: string,
    fallbackStatusId: string,
    options?: { batchId?: string },
  ) =>
    apiFetch<{
      deleted: boolean;
      batchId?: string;
      affectedSavedViewCount?: number;
      affectedSavedViewNames?: string[];
    }>(
      `/api/spaces/${spaceId}/statuses/${id}?fallbackStatusId=${encodeURIComponent(fallbackStatusId)}`,
      { method: "DELETE", headers: batchHeaders(options) },
    ),

  listDeletedFieldDefinitions: (spaceId: string) =>
    apiFetch<{ deletedFields: DeletedFieldDefinitionSummary[] }>(
      `/api/spaces/${spaceId}/fields/deleted`,
    ),

  createFieldDefinition: (input: CreateFieldDefinitionInput, options?: { batchId?: string }) =>
    apiFetch<{ field: FieldDefinition }>(`/api/spaces/${input.spaceId}/fields`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateFieldDefinition: (
    spaceId: string,
    id: string,
    patch: UpdateFieldDefinitionInput,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ field: FieldDefinition }>(`/api/spaces/${spaceId}/fields/${id}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  deleteFieldDefinition: (spaceId: string, id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/spaces/${spaceId}/fields/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  listSpaceLists: (spaceId: string, params?: { includeArchived?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.includeArchived) qs.set("includeArchived", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ lists: SpaceListWithCounts[] }>(`/api/spaces/${spaceId}/lists${suffix}`);
  },

  createList: (
    spaceId: string,
    input: Omit<CreateListInput, "spaceId">,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ list: SpaceList }>(`/api/spaces/${spaceId}/lists`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateList: (id: string, patch: Omit<UpdateListInput, "id">, options?: { batchId?: string }) =>
    apiFetch<{ list: SpaceList }>(`/api/lists/${id}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  reorderLists: (
    spaceId: string,
    input: Omit<ReorderListsInput, "spaceId">,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ lists: SpaceList[] }>(`/api/spaces/${spaceId}/lists/reorder`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  deleteList: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean; affectedItems?: number; batchId?: string }>(`/api/lists/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  listCycles: (spaceId: string) =>
    apiFetch<{ cycles: CycleWithProgress[] }>(`/api/spaces/${spaceId}/cycles`),

  listAllCycles: (params?: { spaceId?: string; includeCompleted?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.spaceId) qs.set("spaceId", params.spaceId);
    if (params?.includeCompleted) qs.set("includeCompleted", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ cycles: BootstrapActiveCycle[] }>(`/api/cycles${suffix}`);
  },

  createCycle: (input: CreateCycleInput, options?: { batchId?: string }) =>
    apiFetch<{ cycle: Cycle }>(`/api/spaces/${input.spaceId}/cycles`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateCycle: (
    spaceId: string,
    id: string,
    patch: UpdateCycleInput,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ cycle: Cycle }>(`/api/spaces/${spaceId}/cycles/${id}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  /** Ends a cycle, and moves what is still open in it. */
  finishCycle: (
    spaceId: string,
    id: string,
    input: FinishCycleInput,
    options?: { batchId?: string },
  ) =>
    apiFetch<FinishCycleResult>(`/api/spaces/${spaceId}/cycles/${id}/finish`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  deleteCycle: (spaceId: string, id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean; batchId?: string }>(`/api/spaces/${spaceId}/cycles/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  listLabels: (params?: {
    spaceId?: string | null;
    includeGlobal?: boolean;
    includeCounts?: boolean;
  }) => {
    const qs = new URLSearchParams();
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.includeGlobal) qs.set("includeGlobal", "true");
    if (params?.includeCounts) qs.set("includeCounts", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ labels: Label[] }>(`/api/labels${suffix}`);
  },

  createLabel: (input: CreateLabelInput, options?: { batchId?: string }) =>
    apiFetch<{ label: Label }>("/api/labels", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateLabel: (id: string, patch: UpdateLabelInput, options?: { batchId?: string }) =>
    apiFetch<{ label: Label }>(`/api/labels/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  deleteLabel: (id: string, options?: { batchId?: string }) =>
    apiFetch<{
      deleted: boolean;
      batchId?: string;
      affectedItemCount?: number;
      affectedSavedViewCount?: number;
      affectedSavedViewNames?: string[];
    }>(`/api/labels/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  mergeLabels: (input: MergeLabelsInput, options?: { batchId?: string }) =>
    apiFetch<MergeLabelsResult>("/api/labels/merge", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  promoteLabel: (id: string, input: PromoteLabelInput = {}, options?: { batchId?: string }) =>
    apiFetch<MergeLabelsResult>(`/api/labels/${encodeURIComponent(id)}/promote`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  listItems: (params: ListItemsParams = {}) => {
    const qs = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (value === undefined || value === "") continue;
      if (!Array.isArray(value)) qs.set(name, String(value));
      else if (value.length > 0) {
        qs.set(name, value.map((entry) => (entry === null ? "null" : String(entry))).join(","));
      }
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      items: Item[];
      total: number;
      openCount?: number;
      doneCount?: number;
      canceledCount?: number;
      hiddenCompletedCount?: number;
      hiddenCompletedByStatus?: Record<string, number>;
      hasMore: boolean;
      groupCounts?: ItemGroupCounts;
      subtaskCounts: Record<string, SubtaskCount>;
      activeBlockerCounts?: Record<string, number>;
      activeBlockingCounts?: Record<string, number>;
      unreadAnswerItemIds?: string[];
    }>(`/api/items${suffix}`);
  },

  getItem: (id: string) =>
    apiFetch<{
      item: Item;
      subtasks: Item[];
      subtaskCounts?: Record<string, SubtaskCount>;
      parent: Item | null;
      ancestors?: ItemAncestor[];
      blockedBy?: Item[];
      blocking?: Item[];
      comments?: ItemComment[];
      linkedPages?: LinkedPageSummary[];
      hasT3Chat?: boolean;
    }>(`/api/items/${encodeURIComponent(id)}`),

  getItemTimeline: (
    id: string,
    options?:
      | number
      | {
          limit?: number;
          eventLimit?: number;
          commentLimit?: number;
          commentsBefore?: string;
          eventsBefore?: number;
        },
  ) => {
    const opts = typeof options === "number" ? { eventLimit: options } : (options ?? {});
    const params = new URLSearchParams();
    const eventLimit = opts.eventLimit ?? opts.limit;
    if (eventLimit !== undefined) params.set("eventLimit", String(eventLimit));
    if (opts.commentLimit !== undefined) params.set("commentLimit", String(opts.commentLimit));
    if (opts.commentsBefore) params.set("commentsBefore", opts.commentsBefore);
    if (opts.eventsBefore !== undefined) params.set("eventsBefore", String(opts.eventsBefore));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<ItemTimelineResponse>(`/api/items/${encodeURIComponent(id)}/timeline${suffix}`);
  },

  addItemComment: (
    itemId: string,
    input: Omit<CreateItemCommentInput, "itemId">,
    options?: { batchId?: string },
  ) =>
    apiFetch<{ comment: ItemComment }>(`/api/items/${encodeURIComponent(itemId)}/comments`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateItemComment: (
    itemId: string,
    commentId: string,
    input: { body: string; expectedBody?: string; expectedUpdatedAt?: string },
    options?: { batchId?: string },
  ) =>
    apiFetch<{ comment: ItemComment }>(
      `/api/items/${encodeURIComponent(itemId)}/comments/${encodeURIComponent(commentId)}`,
      {
        method: "PATCH",
        headers: batchHeaders(options),
        body: JSON.stringify(input),
      },
    ),

  deleteItemComment: (itemId: string, commentId: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(
      `/api/items/${encodeURIComponent(itemId)}/comments/${encodeURIComponent(commentId)}`,
      { method: "DELETE", headers: batchHeaders(options) },
    ),

  /** When it's for an agent in T3 Code, the answer says whether it has got there. */
  replyToItem: (itemId: string, input: Omit<ReplyToItemInput, "itemId">) =>
    apiFetch<ReplyToItemResult & { delivery?: T3Delivery }>(
      `/api/items/${encodeURIComponent(itemId)}/reply`,
      { method: "POST", body: JSON.stringify(input) },
    ),

  /** Starts an agent on the item in T3 Code, or asks in which project. */
  workOnItem: (itemId: string, input: WorkOnItemInput) =>
    apiFetch<WorkOnItemResult>(`/api/items/${encodeURIComponent(itemId)}/work`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  getT3Projects: (itemId: string) =>
    apiFetch<T3ProjectChoice>(`/api/items/${encodeURIComponent(itemId)}/work`),

  openT3Chat: (itemId: string) =>
    apiFetch<{ ok: true }>(`/api/items/${encodeURIComponent(itemId)}/open-chat`, {
      method: "POST",
      body: "{}",
    }),

  handoffItemToAgent: (
    itemId: string,
    input: Omit<HandoffToAgentInput, "itemId">,
    options?: { batchId?: string },
  ) =>
    apiFetch<HandoffToAgentResult>(`/api/items/${encodeURIComponent(itemId)}/handoff`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  createItem: (input: CreateItemInput, options?: { batchId?: string }) =>
    apiFetch<{ item: Item }>("/api/items", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateItem: (id: string, patch: UpdateItemInput, options?: { batchId?: string }) => {
    const body = JSON.stringify(patch);
    return apiFetch<{
      item: Item;
      affectedSubtasks?: number;
      movedPagesCount?: number;
      droppedLabels?: string[];
      droppedCycleName?: string;
      droppedCycles?: string[];
      detachedFromParentTitle?: string;
      archivedBecauseNoCanceledStatus?: boolean;
      endedRepeat?: boolean;
      endedRepeatCount?: number;
      openSubtaskIds?: string[];
      lastOccurrence?: boolean;
    }>(
      `/api/items/${id}`,
      {
        method: "PATCH",
        headers: batchHeaders(options),
        body,
        keepalive: fitsKeepaliveJson(body),
      },
      { waitForRestart: patch.find === undefined },
    );
  },

  reorderItems: (input: ReorderItemsInput, options?: { batchId?: string }) =>
    apiFetch<{
      items: Item[];
      affectedSubtasks?: number;
      endedRepeat?: boolean;
      endedRepeatCount?: number;
      openSubtaskIds?: string[];
      lastOccurrence?: boolean;
    }>("/api/items/reorder", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  bulkUpdateItems: (input: BulkUpdateItemsInput, options?: { batchId?: string }) =>
    apiFetch<BulkUpdateItemsResult>("/api/items/bulk", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify({ action: "update", ...input }),
    }),

  bulkDeleteItems: (input: BulkDeleteItemsInput) =>
    apiFetch<BulkDeleteItemsResult>("/api/items/bulk", {
      method: "POST",
      body: JSON.stringify({ action: "delete", ...input }),
    }),

  previewArchiveDoneItems: (
    spaceId: string,
    statusId: string,
    dateKey?: string,
    listId?: string,
  ) => {
    const qs = new URLSearchParams({ statusId });
    if (dateKey) qs.set("date", dateKey);
    if (listId) qs.set("listId", listId);
    return apiFetch<ArchiveDoneItemsPreview>(
      `/api/spaces/${encodeURIComponent(spaceId)}/archive-done/preview?${qs.toString()}`,
    );
  },

  archiveDoneItems: (
    spaceId: string,
    input: Omit<ArchiveDoneItemsInput, "spaceId">,
    options?: { batchId?: string },
  ) =>
    apiFetch<ArchiveDoneItemsResult>(`/api/spaces/${encodeURIComponent(spaceId)}/archive-done`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  deleteItem: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean; deletedCount?: number; batchId?: string }>(`/api/items/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  duplicateItem: (
    id: string,
    input?: Omit<DuplicateItemInput, "id">,
    options?: { batchId?: string },
  ) =>
    apiFetch<DuplicateItemResult>(`/api/items/${encodeURIComponent(id)}/duplicate`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input ?? {}),
    }),

  skipItemOccurrence: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ item: Item }>(`/api/items/${encodeURIComponent(id)}/skip`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  search: (
    query: string,
    opts: {
      limit?: number;
      spaceId?: string | null;
      spaceIds?: ReadonlyArray<string | null>;
      entityType?: SearchEntityFilter;
      status?: SearchStatusFilter;
      statusGroups?: readonly StatusGroup[];
      priority?: ItemPriority;
      priorities?: readonly ItemPriority[];
      waitingOn?: SearchWaitingFilter;
      waitingOnList?: readonly SearchWaitingFilter[];
      labelId?: string;
      labelIds?: readonly string[];
      noLabel?: boolean;
      planned?: readonly PlannedWindow[];
      dueWindows?: readonly DueWindow[];
      estimates?: readonly EstimateFilter[];
      createdWindow?: ActivityWindow;
      updatedWindow?: UpdatedWindow;
      completedWindow?: ActivityWindow;
      blockedState?: "all" | "blocked" | "unblocked";
      date?: string;
      includeArchived?: boolean;
    } = {},
  ) => {
    const qs = new URLSearchParams();
    qs.set("q", query);
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.spaceIds && opts.spaceIds.length > 0) {
      qs.set("spaceId", opts.spaceIds.map((id) => (id === null ? "null" : id)).join(","));
    } else if (opts.spaceId !== undefined) {
      qs.set("spaceId", opts.spaceId === null ? "null" : opts.spaceId);
    }
    if (opts.entityType && opts.entityType !== "all") qs.set("entityType", opts.entityType);
    if (opts.status && opts.status !== "all") qs.set("status", opts.status);
    if (opts.statusGroups && opts.statusGroups.length > 0) {
      qs.set("statusGroup", opts.statusGroups.join(","));
    }
    if (opts.priorities && opts.priorities.length > 0) {
      qs.set("priority", opts.priorities.join(","));
    } else if (opts.priority) {
      qs.set("priority", opts.priority);
    }
    if (opts.waitingOnList && opts.waitingOnList.length > 0) {
      qs.set("waitingOn", opts.waitingOnList.join(","));
    } else if (opts.waitingOn) {
      qs.set("waitingOn", opts.waitingOn);
    }
    const effectiveLabelIds = Array.from(
      new Set([...(opts.labelIds ?? []), ...(opts.labelId ? [opts.labelId] : [])]),
    );
    if (effectiveLabelIds.length === 1) {
      qs.set("labelId", effectiveLabelIds[0] as string);
    } else if (effectiveLabelIds.length > 1) {
      qs.set("labelIds", effectiveLabelIds.join(","));
    }
    if (opts.noLabel) qs.set("noLabel", "true");
    if (opts.planned && opts.planned.length > 0) qs.set("planned", opts.planned.join(","));
    if (opts.dueWindows && opts.dueWindows.length > 0) {
      qs.set("dueWindow", opts.dueWindows.join(","));
    }
    if (opts.estimates && opts.estimates.length > 0) qs.set("estimate", opts.estimates.join(","));
    if (opts.createdWindow && opts.createdWindow !== "any") {
      qs.set("createdWindow", opts.createdWindow);
    }
    if (opts.updatedWindow && opts.updatedWindow !== "any") {
      qs.set("updatedWindow", opts.updatedWindow);
    }
    if (opts.completedWindow && opts.completedWindow !== "any") {
      qs.set("completedWindow", opts.completedWindow);
    }
    if (opts.blockedState && opts.blockedState !== "all") {
      qs.set("blockedState", opts.blockedState);
    }
    if (opts.date) qs.set("date", opts.date);
    if (opts.includeArchived) qs.set("includeArchived", "true");
    return apiFetch<{ query: string; results: SearchResult[] }>(`/api/search?${qs.toString()}`);
  },

  /** These items and pages, in this order. Leaves out what can't be opened any more. */
  getSearchResults: (ids: readonly string[]) =>
    apiFetch<{ results: SearchResult[] }>(
      `/api/search/results?${new URLSearchParams({ ids: ids.join(",") })}`,
    ),

  getSpaceOverview: (spaceIdOrSlug: string, dateKey?: string) => {
    const qs = dateKey ? `?date=${encodeURIComponent(dateKey)}` : "";
    return apiFetch<{ overview: SpaceOverview }>(
      `/api/spaces/${encodeURIComponent(spaceIdOrSlug)}/overview${qs}`,
    );
  },

  // Today Rollover, Evening Draft & Welcome Back
  getTodaySummary: (dateKey: string) =>
    apiFetch<{ summary: TodaySummary }>(`/api/today?date=${encodeURIComponent(dateKey)}`),

  getEveningDraft: (dateKey: string) =>
    apiFetch<{ draft: EveningDraft }>(
      `/api/today/evening-draft?date=${encodeURIComponent(dateKey)}`,
    ),

  rolloverItem: (input: RolloverItemInput) =>
    apiFetch<{
      item: Item;
      affectedSubtasks?: number;
      endedRepeat?: boolean;
      endedRepeatCount?: number;
    }>("/api/today/rollover", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  welcomeBackClear: (input: WelcomeBackClearInput, options?: { batchId?: string }) =>
    apiFetch<{
      batchId: string;
      count: number;
      items: Item[];
      endedRepeatCount?: number;
    }>("/api/today/welcome-back", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  getWeeklyReview: ({ date, week, weekStart }: WeeklyReviewQuery) => {
    const qs = new URLSearchParams();
    if (date) qs.set("date", date);
    if (week) qs.set("week", week);
    if (weekStart) qs.set("weekStart", weekStart);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ review: WeeklyReview }>(`/api/weekly-review${suffix}`);
  },

  writeWeeklyPage: (input: WriteWeeklyPageInput) =>
    apiFetch<WrittenWeeklyPage>("/api/weekly-review/page", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  reorderTodayItems: (input: TodayReorderItemsInput, options?: { batchId?: string }) =>
    apiFetch<{ items: Item[] }>("/api/today/reorder", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  listSmartViews: () => apiFetch<{ smartViews: SmartView[] }>("/api/smart-views"),

  runSmartView: (
    id: string,
    params?: {
      date?: string;
      sortBy?: ItemSortBy;
      sortDir?: SortDir;
      limit?: number;
      offset?: number;
    },
  ) => {
    const qs = new URLSearchParams();
    if (params?.date) qs.set("date", params.date);
    if (params?.sortBy) qs.set("sortBy", params.sortBy);
    if (params?.sortDir) qs.set("sortDir", params.sortDir);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<RunSmartViewResult>(
      `/api/smart-views/${encodeURIComponent(id)}/items${suffix}`,
    );
  },

  createSmartView: (input: CreateSmartViewInput, options?: { batchId?: string }) =>
    apiFetch<{ smartView: SmartView }>("/api/smart-views", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updateSmartView: (id: string, patch: UpdateSmartViewInput, options?: { batchId?: string }) =>
    apiFetch<{ smartView: SmartView }>(`/api/smart-views/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  deleteSmartView: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/smart-views/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  // Habits
  listHabits: (params: {
    dateKey: string;
    spaceId?: string | null;
    includeArchived?: boolean;
    archivedOnly?: boolean;
  }) => {
    const qs = new URLSearchParams({ date: params.dateKey });
    if (params.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params.includeArchived) qs.set("includeArchived", "true");
    if (params.archivedOnly) qs.set("archivedOnly", "true");
    return apiFetch<{ habits: HabitWithProgress[] }>(`/api/habits?${qs.toString()}`);
  },

  createHabit: (input: CreateHabitInput) =>
    apiFetch<{ habit: Habit }>("/api/habits", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateHabit: (id: string, patch: UpdateHabitInput, options?: { batchId?: string }) =>
    apiFetch<{ habit: Habit }>(`/api/habits/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
      headers: batchHeaders(options),
    }),

  deleteHabit: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/habits/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  logHabit: (input: LogHabitInput, options?: { batchId?: string }) =>
    apiFetch<{ entry: HabitEntry }>(`/api/habits/${input.habitId}/log`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify({
        dateKey: input.dateKey,
        ...(input.completed !== undefined ? { completed: input.completed } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      }),
    }),

  reorderHabits: (input: ReorderHabitsInput, options?: { batchId?: string }) =>
    apiFetch<{ habits: Habit[] }>("/api/habits/reorder", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  setHabitsBreak: (input: SetHabitsBreakInput, options?: { batchId?: string }) =>
    apiFetch<{ habits: Habit[]; batchId: string }>("/api/habits/break", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  /** Each of the days up to and including `dateKey`. */
  getHabitHistory: (habitId: string, params: { days: number; dateKey: string }) =>
    apiFetch<{ days: HabitDayCell[] }>(
      `/api/habits/${encodeURIComponent(habitId)}/history?days=${params.days}&date=${params.dateKey}`,
    ),

  /** Every note written on a habit, newest first, back to the first one. */
  listHabitNotes: (habitId: string) =>
    apiFetch<{ notes: HabitDayCell[] }>(`/api/habits/${encodeURIComponent(habitId)}/notes`),

  // Pages & Daily Logs
  listPages: (params?: {
    spaceId?: string | null;
    listId?: string | null;
    kind?: PageKind;
    dateKey?: string;
    idPrefix?: string;
    linkedItemId?: string;
    q?: string;
    titleExact?: string;
    titleContains?: string;
    preferSpaceId?: string | null;
    sort?: PageSort;
    limit?: number;
    offset?: number;
    includeContent?: boolean;
  }) => {
    const qs = new URLSearchParams();
    if (params?.idPrefix) qs.set("idPrefix", params.idPrefix);
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.listId !== undefined) {
      qs.set("listId", params.listId === null ? "null" : params.listId);
    }
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.dateKey) qs.set("dateKey", params.dateKey);
    if (params?.linkedItemId) qs.set("linkedItemId", params.linkedItemId);
    if (params?.q && params.q.trim().length > 0) qs.set("q", params.q.trim());
    if (params?.titleExact && params.titleExact.trim().length > 0) {
      qs.set("titleExact", params.titleExact.trim());
    }
    if (params?.titleContains && params.titleContains.trim().length > 0) {
      qs.set("titleContains", params.titleContains.trim());
    }
    if (params?.preferSpaceId !== undefined) {
      qs.set("preferSpaceId", params.preferSpaceId === null ? "null" : params.preferSpaceId);
    }
    if (params?.sort) qs.set("sort", params.sort);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    if (params?.includeContent) qs.set("includeContent", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ pages: Page[]; total?: number; hasMore?: boolean }>(`/api/pages${suffix}`);
  },

  getPage: (id: string) => apiFetch<{ page: Page }>(`/api/pages/${encodeURIComponent(id)}`),

  getPageBacklinks: (pageId: string) =>
    apiFetch<PageBacklinksResponse>(`/api/pages/${encodeURIComponent(pageId)}/backlinks`),

  getItemBacklinks: (itemId: string) =>
    apiFetch<ItemBacklinksResponse>(`/api/items/${encodeURIComponent(itemId)}/backlinks`),

  createPage: (input: CreatePageInput, options?: { batchId?: string }) =>
    apiFetch<{ page: Page }>("/api/pages", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updatePage: (id: string, patch: UpdatePageInput, options?: { batchId?: string }) => {
    const body = JSON.stringify(patch);
    return apiFetch<{
      page: Page;
      refactoredPages?: number;
      refactoredItems?: number;
      refactoredComments?: number;
      refactoredTemplates?: number;
      refactoredInstructions?: number;
      skippedClosedSpaceLinks?: number;
      batchId?: string | null;
    }>(
      `/api/pages/${id}`,
      {
        method: "PATCH",
        headers: batchHeaders(options),
        body,
        keepalive: fitsKeepaliveJson(body),
      },
      {
        waitForRestart:
          patch.mode !== "append" && patch.mode !== "patch" && patch.find === undefined,
      },
    );
  },

  deletePage: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/pages/${id}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  upsertDailyLog: (input: UpsertDailyLogInput, options?: { batchId?: string }) => {
    const body = JSON.stringify(input);
    return apiFetch<{ page: Page }>(
      "/api/pages/daily",
      {
        method: "POST",
        headers: batchHeaders(options),
        body,
        keepalive: fitsKeepaliveJson(body),
      },
      // Without text this only opens the log, and nothing is lost if that fails right away
      {
        waitForRestart:
          input.contentMd !== undefined &&
          input.mode !== "append" &&
          input.mode !== "patch" &&
          input.find === undefined,
      },
    );
  },

  listPageRevisions: (pageId: string, limit?: number) => {
    const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
    return apiFetch<{ revisions: PageRevision[] }>(`/api/pages/${pageId}/revisions${qs}`);
  },

  deletePageRevision: (pageId: string, revisionId: string) =>
    apiFetch<DeletePageRevisionResult>(
      `/api/pages/${encodeURIComponent(pageId)}/revisions/${encodeURIComponent(revisionId)}`,
      { method: "DELETE" },
    ),

  /** `keptCount` is how many things it brought along have changed again since, and stay so. */
  undoEvent: (eventId: string) =>
    apiFetch<{ event: EventLogEntry; keptCount: number }>(`/api/events/${eventId}/undo`, {
      method: "POST",
      body: "{}",
    }),

  redactEvent: (eventId: string) =>
    apiFetch<RedactEventResult>(`/api/events/${encodeURIComponent(eventId)}/redact`, {
      method: "POST",
      body: "{}",
    }),

  /** The newest changes, mostly to find the one that was just made. */
  listEvents: (limit = 50) => apiFetch<{ events: EventLogEntry[] }>(`/api/events?limit=${limit}`),

  listHistory: (query: ListHistoryQuery = {}) => {
    const qs = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value) qs.set(name, String(value));
    }
    return apiFetch<{ entries: HistoryEntry[] }>(`/api/history?${qs.toString()}`);
  },

  listTrash: (params?: {
    entityType?: TrashEntityType;
    /** The first characters of an ID, at least six */
    idPrefix?: string;
    q?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.entityType) qs.set("entityType", params.entityType);
    if (params?.idPrefix) qs.set("idPrefix", params.idPrefix);
    if (params?.q?.trim()) qs.set("q", params.q.trim());
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ entries: TrashEntry[] }>(`/api/trash${suffix}`);
  },

  restoreTrash: (input: RestoreTrashInput, options?: { batchId?: string }) =>
    apiFetch<{ restored: RestoreTrashResult }>("/api/trash/restore", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  purgeTrash: (input: PurgeTrashInput) =>
    apiFetch<{ purged: PurgeTrashResult }>("/api/trash/purge", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  listBatches: (params?: { limit?: number; actorType?: ActorType; spaceId?: string | null }) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.actorType) qs.set("actorType", params.actorType);
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ batches: AgentBatchSummary[] }>(`/api/batches${suffix}`);
  },

  previewUndoBatch: (batchId: string) =>
    apiFetch<{ preview: UndoBatchPreview }>(
      `/api/batches/${encodeURIComponent(batchId)}/undo-preview`,
    ),

  undoBatch: (batchId: string, options?: { forceDeleteIds?: readonly string[] }) =>
    apiFetch<UndoBatchResponse>(`/api/batches/${encodeURIComponent(batchId)}/undo`, {
      method: "POST",
      body: options?.forceDeleteIds?.length
        ? JSON.stringify({ forceDeleteIds: options.forceDeleteIds })
        : "{}",
    }),

  redoBatch: (batchId: string) =>
    apiFetch<{ events: EventLogEntry[] }>(`/api/batches/${encodeURIComponent(batchId)}/redo`, {
      method: "POST",
      body: "{}",
    }),

  redoUndoBatch: (undoBatchId: string) =>
    apiFetch<{ events: EventLogEntry[] }>(
      `/api/undo-batches/${encodeURIComponent(undoBatchId)}/redo`,
      {
        method: "POST",
        body: "{}",
      },
    ),

  undoLatest: (
    options?:
      | readonly string[]
      | { skipKeys?: readonly string[]; skipEventIds?: readonly string[] },
  ) => {
    const body: { skipKeys?: readonly string[]; skipEventIds?: readonly string[] } = {};
    if (Array.isArray(options)) {
      if (options.length > 0) body.skipKeys = options;
    } else if (options && typeof options === "object") {
      const opts = options as { skipKeys?: readonly string[]; skipEventIds?: readonly string[] };
      if (opts.skipKeys?.length) body.skipKeys = opts.skipKeys;
      if (opts.skipEventIds?.length) body.skipEventIds = opts.skipEventIds;
    }
    return apiFetch<{ result: GlobalUndoRedoResult | null }>("/api/undo/latest", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  redoLatest: (skipKeys?: readonly string[]) =>
    apiFetch<{ result: GlobalUndoRedoResult | null }>("/api/redo/latest", {
      method: "POST",
      body: JSON.stringify(skipKeys && skipKeys.length > 0 ? { skipKeys } : {}),
    }),

  listBackups: () =>
    apiFetch<{ backups: BackupInfo[]; lastRestore: LastRestore | null }>("/api/backups"),

  browseBackups: (dir: string) =>
    apiFetch<{ dir: string; backups: BackupInfo[] }>("/api/backups/browse", {
      method: "POST",
      body: JSON.stringify({ dir }),
    }),

  createBackup: () =>
    apiFetch<{
      backup: BackupInfo;
      offsiteSync?: BackupOffsiteSyncResult | null;
      offsiteError?: string | null;
    }>("/api/backups", {
      method: "POST",
      body: "{}",
    }),

  verifyBackup: (
    filename: string,
    locator?: {
      source?: BackupSource;
      computerName?: string | null;
      dir?: string;
      password?: string;
    },
  ) => {
    if (locator?.password !== undefined) {
      return apiFetch<{ verification: BackupVerifyResult }>(
        `/api/backups/${encodeURIComponent(filename)}/verify`,
        {
          method: "POST",
          body: JSON.stringify(locator),
        },
      );
    }
    const qs = new URLSearchParams();
    if (locator?.source) qs.set("source", locator.source);
    if (locator?.computerName !== undefined) qs.set("computer", locator.computerName ?? "");
    if (locator?.dir) qs.set("dir", locator.dir);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{ verification: BackupVerifyResult }>(
      `/api/backups/${encodeURIComponent(filename)}/verify${suffix}`,
    );
  },

  restoreBackup: (
    filename: string,
    locator?: {
      source?: BackupSource;
      computerName?: string | null;
      dir?: string;
      password?: string;
    },
  ) =>
    apiFetch<{
      restore: LastRestore;
      counts: BackupVerifyResult["counts"];
      notBroughtAlong?: NotBroughtAlongFeature[];
    }>(`/api/backups/${encodeURIComponent(filename)}/restore`, {
      method: "POST",
      body: JSON.stringify(locator ?? {}),
    }),

  deleteBackup: (filename: string) =>
    apiFetch<{ deleted: boolean; filename: string }>(
      `/api/backups/${encodeURIComponent(filename)}`,
      { method: "DELETE" },
    ),

  deleteOlderBackups: (input: DeleteOlderBackupsInput) =>
    apiFetch<DeleteOlderBackupsResult>("/api/backups/delete-older", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  getBackupOffsite: () => apiFetch<{ offsite: BackupOffsiteStatus }>("/api/backups/offsite"),

  updateBackupOffsite: (input: {
    dir?: string | null;
    autoCopy?: boolean;
    computerName?: string;
  }) =>
    apiFetch<{ offsite: BackupOffsiteStatus }>("/api/backups/offsite", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  syncBackupOffsite: (input?: { dir?: string | null; autoCopy?: boolean; computerName?: string }) =>
    apiFetch<{ result: BackupOffsiteSyncResult; offsite: BackupOffsiteStatus }>(
      "/api/backups/offsite/sync",
      {
        method: "POST",
        body: JSON.stringify(input ?? {}),
      },
    ),

  pickBackupOffsiteFolder: (mode?: "copy" | "browse") =>
    apiFetch<{ canceled: boolean; dir: string | null }>("/api/backups/offsite/pick-folder", {
      method: "POST",
      body: JSON.stringify(mode ? { mode } : {}),
    }),

  inspectUnencryptedOffsite: (input?: { dir?: string }) =>
    apiFetch<UnencryptedOffsiteSummary>("/api/backups/offsite/encryption/inspect", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),

  enableBackupEncryption: (input: {
    password: string;
    existingCopies?: BackupExistingCopiesAction;
    dir?: string;
    computerName?: string;
    autoCopy?: boolean;
  }) =>
    apiFetch<{
      offsite: BackupOffsiteStatus;
      migration: BackupEncryptionMigrationResult | null;
      result: BackupOffsiteSyncResult | null;
    }>("/api/backups/offsite/encryption", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  disableBackupEncryption: () =>
    apiFetch<{ offsite: BackupOffsiteStatus }>("/api/backups/offsite/encryption", {
      method: "DELETE",
    }),

  // Focus timer
  getFocus: (dateKey: string) =>
    apiFetch<{
      dateKey: string;
      active: FocusSession | null;
      sessions: FocusSession[];
      todayMinutes: number;
      todaySessionsCount: number;
    }>(`/api/focus?date=${encodeURIComponent(dateKey)}`),

  listFocusSessions: (params: {
    dateKey?: string;
    from?: string;
    to?: string;
    spaceId?: string | null;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.dateKey) qs.set("date", params.dateKey);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      dateKey: string;
      active: FocusSession | null;
      sessions: FocusSession[];
      todayMinutes: number;
      todaySessionsCount: number;
    }>(`/api/focus${suffix}`);
  },

  updateFocus: (id: string, patch: UpdateFocusSessionInput, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: batchHeaders(options),
      body: JSON.stringify(patch),
    }),

  logManualFocus: (input: LogManualFocusSessionInput, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>("/api/focus/log", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  getItemFocus: (itemId: string) =>
    apiFetch<{ summary: ItemFocusSummary }>(`/api/focus/item/${encodeURIComponent(itemId)}`),

  togglePin: (input: TogglePinInput) =>
    apiFetch<{ pinned: boolean; pins: PinnedEntry[] }>("/api/pins/toggle", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  reorderPins: (input: ReorderPinsInput, options?: { batchId?: string }) =>
    apiFetch<{ pins: PinnedEntry[] }>("/api/pins/reorder", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  startFocus: (
    input: {
      itemId?: string | null;
      spaceId?: string | null;
      label?: string;
      plannedMinutes?: number | null;
    },
    options?: { batchId?: string },
  ) =>
    apiFetch<{ session: FocusSession }>("/api/focus/start", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  pauseFocus: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  resumeFocus: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}/resume`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  checkInFocus: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}/check-in`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  completeFocus: (
    id: string,
    body?: { actualMinutes?: number; note?: string },
    options?: { batchId?: string },
  ) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}/complete`, {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(body ?? {}),
    }),

  extendFocus: (id: string, addMinutes: number, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession; addedMinutes?: number }>(
      `/api/focus/${encodeURIComponent(id)}/extend`,
      {
        method: "POST",
        headers: batchHeaders(options),
        body: JSON.stringify({ addMinutes }),
      },
    ),

  cancelFocus: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ session: FocusSession }>(`/api/focus/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      headers: batchHeaders(options),
      body: "{}",
    }),

  deleteFocus: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/focus/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),

  getExportUrl: (format: "json" | "markdown") => `${getApiBaseUrl()}/api/export?format=${format}`,

  getAbout: () => apiFetch<AboutPayload>("/api/about"),

  checkForUpdates: () =>
    apiFetch<{ update: UpdateStatus }>("/api/about/check-updates", {
      method: "POST",
      body: "{}",
    }),

  installUpdate: () =>
    apiFetch<{ update: UpdateStatus }>("/api/about/install-update", {
      method: "POST",
      body: "{}",
    }),

  updateUpdateSettings: (patch: UpdateSettingsPatch) =>
    apiFetch<{ update: UpdateStatus }>("/api/about/update-settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  getAgentConnections: () => apiFetch<AgentConnections>("/api/agents/connections"),

  connectAgent: (id: string, options?: { replace?: boolean }) =>
    apiFetch<{ agent: AgentConnection }>(
      `/api/agents/connections/${encodeURIComponent(id)}${options?.replace ? "?replace=true" : ""}`,
      {
        method: "PUT",
      },
    ),

  disconnectAgent: (id: string, options?: { replace?: boolean }) =>
    apiFetch<{ agent: AgentConnection }>(
      `/api/agents/connections/${encodeURIComponent(id)}${options?.replace ? "?replace=true" : ""}`,
      {
        method: "DELETE",
      },
    ),

  // Proposals Approval Queue & Local Connectors (Senses)
  listProposals: (params?: {
    status?: ProposalStatus | "all";
    spaceId?: string | null;
    itemId?: string;
    pageId?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.itemId) qs.set("itemId", params.itemId);
    if (params?.pageId) qs.set("pageId", params.pageId);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      proposals: Proposal[];
      diffs: Record<string, ProposalDiffSummary>;
      /** Those that can be approved in one go, or allowed without asking again. */
      harmlessIds: string[];
    }>(`/api/proposals${suffix}`);
  },

  approveSafeProposals: (input: ApproveSafeProposalsInput) =>
    apiFetch<ApproveSafeProposalsResult>("/api/proposals/approve-safe", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  approveProposal: (id: string, input?: ApproveProposalInput) =>
    apiFetch<{
      proposal: Proposal;
      result: unknown;
      batchId: string | null;
      endedRepeat?: boolean;
      endedRepeatCount?: number;
      changesNote?: string;
      addedCount?: number;
      proposedCount?: number;
    }>(`/api/proposals/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),

  rejectProposal: (id: string, reason?: string) =>
    apiFetch<{ proposal: Proposal }>(`/api/proposals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),

  listStandingOrders: (params?: { spaceId?: string | null; includeGlobal?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.includeGlobal) qs.set("includeGlobal", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<{
      standingOrders: StandingOrder[];
      statsByOrderId?: Record<string, StandingOrderStats>;
    }>(`/api/standing-orders${suffix}`);
  },

  createStandingOrder: (input: CreateStandingOrderInput) =>
    apiFetch<{ standingOrder: StandingOrder }>("/api/standing-orders", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateStandingOrder: (id: string, patch: UpdateStandingOrderInput) =>
    apiFetch<{ standingOrder: StandingOrder }>(`/api/standing-orders/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteStandingOrder: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/standing-orders/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  getConnectorsStatus: () =>
    apiFetch<{
      github: { available: boolean; authenticated: boolean; detail: string };
      ics: { available: boolean; detail: string };
    }>("/api/connectors/status"),

  syncIcs: (input: {
    icsText: string;
    spaceId?: string | null;
    fromDateKey?: string;
    toDateKey?: string;
  }) =>
    apiFetch<{
      result: {
        connector: "ics";
        created: number;
        updated: number;
        skipped: number;
        removed?: number;
        unsupportedEvents?: string[];
        totalProcessed: number;
        batchId: string | null;
      };
    }>("/api/connectors/ics/sync", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  getEmail: () => apiFetch<{ email: EmailStatus }>("/api/email"),

  updateEmail: (input: EmailSetupInput) =>
    apiFetch<{ email: EmailStatus }>("/api/email", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  removeEmail: () =>
    apiFetch<{ email: EmailStatus }>("/api/email", {
      method: "DELETE",
    }),

  checkEmail: () =>
    apiFetch<{ result: EmailCheckResult; email: EmailStatus }>("/api/email/check", {
      method: "POST",
      body: "{}",
    }),

  getT3: () => apiFetch<{ t3: T3Status }>("/api/t3"),

  updateT3: (input: UpdateT3SettingsInput) =>
    apiFetch<{ t3: T3Status }>("/api/t3", { method: "PUT", body: JSON.stringify(input) }),

  /** What the last chats in T3 Code ran with. */
  listT3Models: () => apiFetch<{ models: T3Model[] }>("/api/t3/models"),

  syncT3: () => apiFetch<{ result: T3SyncResult }>("/api/t3/sync", { method: "POST", body: "{}" }),

  // Calm Metrics & Two-Way Markdown Vault Mirror
  getMetrics: (
    daysOrParams:
      | number
      | {
          days?: number;
          dateKey?: string;
          from?: string;
          to?: string;
          spaceId?: string | null;
        },
    dateKeyArg?: string,
  ) => {
    const qs = new URLSearchParams();
    if (typeof daysOrParams === "number") {
      qs.set("days", String(daysOrParams));
      if (dateKeyArg) qs.set("date", dateKeyArg);
    } else {
      if (daysOrParams.from && daysOrParams.to) {
        qs.set("from", daysOrParams.from);
        qs.set("to", daysOrParams.to);
      } else if (daysOrParams.days !== undefined) {
        qs.set("days", String(daysOrParams.days));
      }
      if (daysOrParams.dateKey) qs.set("date", daysOrParams.dateKey);
      if (daysOrParams.spaceId !== undefined) {
        qs.set("spaceId", daysOrParams.spaceId === null ? "null" : daysOrParams.spaceId);
      }
    }
    return apiFetch<{ metrics: MetricsSummary }>(`/api/metrics?${qs.toString()}`);
  },

  downloadFocusSessionsCsv: async (params: {
    from: string;
    to: string;
    spaceId?: string | null;
  }): Promise<string> => {
    const qs = new URLSearchParams({ from: params.from, to: params.to });
    if (params.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    const res = await sendWithSession(`/api/metrics/sessions.csv?${qs.toString()}`);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
    }
    return res.text();
  },

  getVaultMirrorConfig: () => apiFetch<{ dir: string | null }>("/api/mirror/config"),

  exportVaultMirror: (
    dir: string,
    options?: { overwriteDirty?: boolean; onlyFiles?: string[]; dryRun?: boolean },
  ) =>
    apiFetch<{ result: VaultMirrorExportResult }>("/api/mirror/export", {
      method: "POST",
      body: JSON.stringify({
        dir,
        ...(options?.overwriteDirty ? { overwriteDirty: true } : {}),
        ...(options?.onlyFiles ? { onlyFiles: options.onlyFiles } : {}),
        ...(options?.dryRun ? { dryRun: true } : {}),
      }),
    }),

  importVaultMirror: (
    dir: string,
    options?: {
      force?: boolean;
      onlyFiles?: string[];
      dryRun?: boolean;
      importNewPages?: boolean;
    },
  ) =>
    apiFetch<{ result: VaultMirrorImportResult }>("/api/mirror/import", {
      method: "POST",
      body: JSON.stringify({
        dir,
        ...(options?.force ? { force: true } : {}),
        ...(options?.onlyFiles ? { onlyFiles: options.onlyFiles } : {}),
        ...(options?.dryRun ? { dryRun: true } : {}),
        ...(options?.importNewPages ? { importNewPages: true } : {}),
      }),
    }),

  previewImport: (input: WorkspaceImportInput) =>
    apiFetch<{ preview: WorkspaceImportPreview }>("/api/import/preview", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  commitImport: (input: WorkspaceImportInput) =>
    apiFetch<{ result: WorkspaceImportCommitResult }>("/api/import/commit", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Outbound Read-Only Calendar Feed (.ics) & Opt-In Reminder Settings
  getReminderSettings: () => apiFetch<ReminderSettings>("/api/reminders/settings"),

  updateReminderSettings: (input: UpdateReminderSettingsInput) =>
    apiFetch<ReminderSettings>("/api/reminders/settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  getCalendarFeedToken: () => apiFetch<CalendarFeedTokenResponse>("/api/calendar/feed-token"),

  rotateCalendarFeedToken: () =>
    apiFetch<CalendarFeedTokenResponse>("/api/calendar/feed-token/rotate", {
      method: "POST",
      body: "{}",
    }),

  downloadCalendarIcs: async (params?: {
    spaceId?: string | null;
    includeCompleted?: boolean;
    includeCycles?: boolean;
    summaryOnly?: boolean;
    reminders?: boolean;
  }): Promise<string> => {
    const qs = new URLSearchParams();
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.includeCompleted) qs.set("includeCompleted", "true");
    if (params?.includeCycles === false) qs.set("includeCycles", "false");
    if (params?.summaryOnly === false) qs.set("summaryOnly", "false");
    if (params?.reminders !== undefined) qs.set("reminders", params.reminders ? "1" : "0");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await sendWithSession(`/api/calendar.ics${suffix}`);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
    }
    return res.text();
  },

  // Scheduled Local Daemon Routines
  listRoutines: () =>
    apiFetch<{ routines: ScheduledRoutine[]; runs: RoutineRun[] }>("/api/routines"),

  updateRoutine: (id: string, patch: UpdateRoutineInput) =>
    apiFetch<{ routine: ScheduledRoutine }>(`/api/routines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  runRoutine: (id: string) =>
    apiFetch<{
      routine: ScheduledRoutine;
      run: RoutineRun;
      /** Undoes everything the run changed. */
      batchId: string | null;
    }>(`/api/routines/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" }),

  // Wave 21A: Bounded Pages Knowledge Graph & User-Authored Page Templates
  getPagesGraph: (params?: PagesGraphQuery) => {
    const qs = new URLSearchParams();
    if (params?.spaceId !== undefined) {
      qs.set("spaceId", params.spaceId === null ? "null" : params.spaceId);
    }
    if (params?.focusPageId) qs.set("focusPageId", params.focusPageId);
    if (params?.depth !== undefined) qs.set("depth", String(params.depth));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return apiFetch<PagesGraphResponse>(`/api/pages/graph${suffix}`);
  },

  listPageTemplates: () => apiFetch<{ templates: UserPageTemplate[] }>("/api/page-templates"),

  createPageTemplate: (input: CreateUserPageTemplateInput, options?: { batchId?: string }) =>
    apiFetch<{ template: UserPageTemplate }>("/api/page-templates", {
      method: "POST",
      headers: batchHeaders(options),
      body: JSON.stringify(input),
    }),

  updatePageTemplate: (id: string, patch: UpdateUserPageTemplateInput) =>
    apiFetch<{ template: UserPageTemplate }>(`/api/page-templates/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deletePageTemplate: (id: string, options?: { batchId?: string }) =>
    apiFetch<{ deleted: boolean }>(`/api/page-templates/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: batchHeaders(options),
    }),
};

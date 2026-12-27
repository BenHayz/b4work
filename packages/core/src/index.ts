export { hasAgent } from "./agentWork.ts";
export { checkMorningReminder, describeAlert, evaluateMorningReminder } from "./alerts.ts";
export { returnSilentAgentItems } from "./silentAgents.ts";
export {
  LOCAL_BACKUP_FAILURE_ALERT_MS,
  OFFSITE_FAILURE_ALERT_MS,
  REQUIRE_BROWSER_TOKEN_KEY,
  browseBackupsInFolder,
  browseBackupsInFolderAsync,
  buildWorkspaceJsonExport,
  buildWorkspaceMarkdownExport,
  classifyBackupError,
  clearBackupFailure,
  createPreUpgradeBackup,
  createSqliteBackup,
  defaultComputerName,
  deleteOlderLocalBackups,
  deleteSqliteBackup,
  detectCloudBackupDestinations,
  ensureDailyBackup,
  ensureDailyBackupWithStatus,
  evaluateLocalBackupHealth,
  evaluateOffsiteBackupHealth,
  findBackup,
  getBackupOffsiteStatus,
  getBackupOffsiteStatusAsync,
  getBackupsDir,
  getLatestValidBackup,
  isBeforeUpgradeBackupFilename,
  isDamagedBackupFilename,
  isDatabaseCorruptionError,
  isPreRestoreBackupFilename,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  isValidRegularBackup,
  listBackups,
  listPartialBackupFiles,
  newBackupPath,
  parseBackupOffsiteConfig,
  prunePreRestoreBackups,
  readBackupAwareness,
  readBackupStatus,
  recordBackupFailure,
  syncBackupsToOffsiteDir,
  validateBackupOffsiteSetupDir,
  validateComputerName,
  verifyPartialBackupFile,
  verifySqliteBackup,
} from "./backup.ts";
export type {
  BackupStatusRecord,
  ExportedSpace,
  FindBackupOptions,
  LocalBackupHealth,
  OffsiteBackupHealth,
  WorkspaceJsonExport,
} from "./backup.ts";
export { B4WorkCore, DEFAULT_ACTOR, buildSafeFtsQuery } from "./b4work.ts";
export type {
  AgentAccess,
  AgentSpaceScope,
  B4WorkCoreOptions,
  ListItemsFilter,
  ListPagesFilter,
  MutationOptions,
} from "./b4work.ts";
export { escapeIcsText, exportCalendarIcs, foldIcsLine } from "./calendarExport.ts";
export type { CalendarIcsExportOptions } from "./calendarExport.ts";
export { CommandRegistry } from "./commands.ts";
export type { CommandDefinition } from "./commands.ts";
export {
  checkGithubCliStatus,
  expandIcsEventOccurrences,
  formatGithubSyncError,
  parseIcsEvents,
  syncGithubToCore,
  syncIcsToCore,
} from "./connectors.ts";
export type {
  ConnectorSyncResult,
  ExpandedIcsOccurrence,
  GithubQueryRunner,
  GithubSearchEntry,
  ParsedIcsEvent,
} from "./connectors.ts";
export { OLDER_SCHEMA_ERROR_MESSAGE, SqliteConnection } from "./db.ts";
export type { SqliteConnectionOptions } from "./db.ts";
export {
  EMAIL_CLOCK_DIFFERENCE_MS,
  addEmail,
  clearEmailProblem,
  getEmailSettings,
  getFinishedEmailThreads,
  isEmailAdded,
  isMessageIdAdded,
  markEmailThreadsFiled,
  removeEmailSettings,
  reportEmailProblem,
  returnEmailItem,
  returnSilentEmailItems,
  takeEmailAgentStarts,
  updateEmailSettings,
} from "./email.ts";
export type { ApprovedEmail, EmailAgentStart } from "./email.ts";
export { B4WorkError, isB4WorkError } from "./errors.ts";
export type { CoreErrorCode } from "./errors.ts";
export type {
  GlobalUndoNotUndoableResult,
  GlobalUndoRedoResult,
  UndoBatchOptions,
} from "./events.ts";
export {
  NON_UNDOABLE_USER_ACTIONS,
  REVERSIBLE_ACTIONS,
  isReversibleEvent,
} from "./mappers.ts";
export type { NonUndoableActionMeta } from "./mappers.ts";
export { addFile, findFile, getFilesDir, tooLarge } from "./files.ts";
export {
  defaultGitRunner,
  inspectSpaceGitRepo,
  parseGitDiffNumstatZ,
  parseGitRecentCommits,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  resolveSafeRepoPath,
} from "./gitRepo.ts";
export type { GitCommandResult, GitCommandRunner, ParsedPorcelainV2 } from "./gitRepo.ts";
export {
  MAX_B4WORK_JSON_IMPORT_BYTES,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ITEMS,
  commitWorkspaceImport,
  parseCsv,
  previewWorkspaceImport,
} from "./importer.ts";
export type { ImportLimits } from "./importer.ts";
export type { ItemUpdateEffects } from "./context.ts";
export { createItemUpdateEffects } from "./items.ts";
export { getItemChats } from "./itemChats.ts";
export { exportVaultMirror, importVaultMirror, parseMirrorMarkdown } from "./mirror.ts";
export {
  resolveSafeBackupBrowseDir,
  resolveSafeBackupCopyDir,
  resolveSafeMirrorDir,
} from "./mirrorPaths.ts";
export {
  computeNextOccurrenceDate,
  diffDateKeys,
  effectiveMonthlyAnchorDay,
  formatRepeatRuleLabel,
  nextOccurrenceForItem,
  rememberedMonthlyAnchorDay,
  shiftIsoByDays,
} from "./recurrence.ts";
export {
  MORNING_REMINDER_LAST_SENT_KEY,
  REMINDER_SETTINGS_KEY,
  getMorningReminderLastSentDate,
  getReminderSettings,
  setMorningReminderLastSentDate,
  updateReminderSettings,
} from "./reminders.ts";
export { restoreSqliteBackup } from "./restore.ts";
export { isRoutineDue } from "./routines.ts";
export type { SearchOptions } from "./search.ts";
export { parseSpaceItemTemplates } from "./spaces.ts";
export {
  countRecentAgentStarts,
  getReplyState,
  listItemsInChats,
  listWaitingReplies,
  pauseReply,
  putReplyBack,
  recordT3Start,
  refuseReply,
  resumeAllSoonReplies,
  resumeChatReplies,
  resumeInChat,
  returnFromChat,
  takeReply,
} from "./t3.ts";
export type { ItemInChat, WaitingReply } from "./t3.ts";
export { getT3Memory, getT3Settings, rememberT3, updateT3Settings } from "./t3Settings.ts";
export {
  getT3SyncPollingHints,
  getT3WaitingThreadState,
  hasItemCoveringPrUrl,
  hasOpenT3SyncCandidates,
  normalizePrUrl,
  prNumberFromUrl,
  syncT3SnapshotToCore,
} from "./t3Sync.ts";
export type {
  T3SnapshotProject,
  T3SnapshotPullRequest,
  T3SnapshotThread,
  T3SyncPollingHints,
  T3SyncSnapshot,
} from "./t3Sync.ts";
export type { T3Memory } from "./t3Settings.ts";
export {
  UPDATE_CACHE_KEY,
  UPDATE_SETTINGS_KEY,
  getUpdateCache,
  getUpdateSettings,
  saveUpdateCache,
  updateUpdateSettings,
} from "./updateSettings.ts";
export type { UpdateCheckCache } from "./updateSettings.ts";

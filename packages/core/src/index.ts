export { hasAgent } from "./agentWork.ts";
export {
  checkMorningReminder,
  checkTimedItemReminders,
  describeAlert,
  evaluateMorningReminder,
  evaluateTimedItemReminders,
  markMorningReminderSent,
  markTimedItemRemindersSent,
} from "./alerts.ts";
export type {
  AgentAccess,
  AgentSpaceScope,
  AlertListener,
  B4WorkCoreOptions,
  ListItemsFilter,
  ListPagesFilter,
  MutationOptions,
  PageUpdateEffects,
  SearchPageResult,
  TextEditEffect,
} from "./b4work.ts";
export { B4WorkCore, buildSafeFtsQuery, DEFAULT_ACTOR } from "./b4work.ts";
export type {
  BackupStatusRecord,
  ExportedSpace,
  FindBackupOptions,
  LocalBackupHealth,
  OffsiteBackupHealth,
  OffsiteBackupSyncSession,
  StartOffsiteBackupSyncOptions,
  VerifyBackupOptions,
  WorkspaceJsonExport,
} from "./backup.ts";
export {
  BACKUP_DEDUP_WINDOW_MS,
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
  disableOffsiteBackupEncryption,
  enableOffsiteBackupEncryption,
  ensureDailyBackup,
  ensureDailyBackupWithStatus,
  evaluateLocalBackupHealth,
  evaluateOffsiteBackupHealth,
  findBackup,
  getBackupOffsiteStatus,
  getBackupOffsiteStatusAsync,
  getBackupsDir,
  getLatestValidBackup,
  inspectUnencryptedOffsiteCopiesAsync,
  isBeforeUpgradeBackupFilename,
  isDamagedBackupFilename,
  isDatabaseCorruptionError,
  isDatabaseFileHeaderInvalid,
  isPreRestoreBackupFilename,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  isValidRegularBackup,
  LOCAL_BACKUP_FAILURE_ALERT_MS,
  listBackups,
  listPartialBackupFiles,
  newBackupPath,
  OFFSITE_FAILURE_ALERT_MS,
  parseBackupOffsiteConfig,
  prunePreRestoreBackups,
  REQUIRE_BROWSER_TOKEN_KEY,
  readBackupAwareness,
  readBackupStatus,
  recordBackupFailure,
  startOffsiteBackupSync,
  syncBackupsToOffsiteDir,
  validateBackupOffsiteSetupDir,
  validateBackupOffsiteSetupDirAsync,
  validateComputerName,
  verifyPartialBackupFile,
  verifySqliteBackup,
} from "./backup.ts";
export type {
  BackupCryptoFailureReason,
  BackupEncryptionKeyRecord,
  EncryptedFileHeader,
  InspectEncryptedHeaderResult,
  OffsiteWorkerEncryptionMaterial,
} from "./backupCrypto.ts";
export {
  BACKUP_KEY_FILENAME,
  BACKUP_PASSWORD_MIN_LENGTH,
  BackupCryptoError,
  computeKeyId,
  createBackupKeyRecord,
  decryptAttachmentIntoDirAsync,
  decryptBackupFileToPathSync,
  deleteBackupKeyFile,
  ENCRYPTED_ATTACHMENT_FILE_RE,
  ENCRYPTED_BACKUP_HEADER_V1_PREFIX,
  encryptAttachmentFileChunkedAtomicAsync,
  encryptBackupFileChunkedAtomicAsync,
  encryptedAttachmentFilename,
  getBackupKeyPath,
  hasBackupKeyFile,
  inspectBackupKeyFilePermissions,
  inspectEncryptedHeaderAsync,
  inspectEncryptedHeaderSync,
  isBackupCryptoError,
  keyIdsMatch,
  readBackupKeyFile,
  toWorkerEncryptionMaterial,
  validateBackupPassword,
  writeBackupKeyFile,
} from "./backupCrypto.ts";
export type { CalendarIcsExportOptions } from "./calendarExport.ts";
export {
  CALENDAR_REPEAT_HORIZON_MONTHS,
  escapeIcsText,
  exportCalendarIcs,
  foldIcsLine,
} from "./calendarExport.ts";
export type { CommandDefinition } from "./commands.ts";
export { CommandRegistry } from "./commands.ts";
export type {
  ConnectorSyncResult,
  ExpandedIcsOccurrence,
  GithubQueryRunner,
  GithubSearchEntry,
  ParsedIcsEvent,
  ParsedIcsInvitation,
} from "./connectors.ts";
export {
  checkGithubCliStatus,
  expandIcsEventOccurrences,
  formatGithubSyncError,
  parseIcsEvents,
  parseIcsInvitation,
  syncGithubToCore,
  syncIcsToCore,
} from "./connectors.ts";
export type { ItemUpdateEffects } from "./context.ts";
export {
  validateCustomFieldValue,
  validateCustomFieldValuesForDefinitions,
} from "./customFields.ts";
export type {
  ScrubSqliteStorageOptions,
  ScrubSqliteStorageResult,
  SqliteConnectionOptions,
} from "./db.ts";
export {
  OLDER_SCHEMA_ERROR_MESSAGE,
  SqliteConnection,
  SqliteTransactionAbortedError,
  scrubSqliteStorage,
  withSecureDelete,
} from "./db.ts";
export type { ApprovedEmail, EmailAgentStart } from "./email.ts";
export {
  addEmail,
  clearEmailProblem,
  EMAIL_CLOCK_DIFFERENCE_MS,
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
export type { EmailInvitation, StoredEmailMeta } from "./emailText.ts";
export {
  dropQuotedHistory,
  extractEmailAddress,
  firstMeaningfulEmailLine,
  formatInvitationLine,
  isForwardSubject,
  readItemEmailMeta,
  splitForwardedEmail,
  stripEmailSubjectPrefixes,
} from "./emailText.ts";
export type { CoreErrorCode } from "./errors.ts";
export { B4WorkError, isB4WorkError } from "./errors.ts";
export type {
  GlobalUndoNotUndoableResult,
  GlobalUndoRedoResult,
  UndoBatchOptions,
} from "./events.ts";
export type { FilesHealthReport, MissingFileReference } from "./files.ts";
export {
  addFile,
  deleteUnusedFiles,
  findFile,
  getDatabaseSizeBytes,
  getFilesDir,
  getStoredFilesTotals,
  inspectFileStorage,
  inspectFilesHealth,
  isFileReadableByAgent,
  tooLarge,
} from "./files.ts";
export type { GitCommandResult, GitCommandRunner, ParsedPorcelainV2 } from "./gitRepo.ts";
export {
  defaultGitRunner,
  inspectSpaceGitRepo,
  parseGitDiffNumstatZ,
  parseGitRecentCommits,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  resolveSafeRepoPath,
} from "./gitRepo.ts";
export type { ImportLimits } from "./importer.ts";
export {
  commitWorkspaceImport,
  MAX_B4WORK_JSON_IMPORT_BYTES,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ITEMS,
  parseCsv,
  previewWorkspaceImport,
} from "./importer.ts";
export {
  buildIntakeSql,
  ensureDefaultList,
  ensureDefaultSpace,
  ensureInboxList,
  getInboxList,
  getInboxSettings,
  INBOX_LIST_ID_KEY,
  peekDefaultSpaceId,
  readInboxListId,
  resolveDefaultListIdForSpace,
  setInboxListId,
} from "./inbox.ts";
export { getItemChats } from "./itemChats.ts";
export { createItemUpdateEffects } from "./items.ts";
export type { NonUndoableActionMeta } from "./mappers.ts";
export {
  isReversibleEvent,
  NON_UNDOABLE_USER_ACTIONS,
  REVERSIBLE_ACTIONS,
} from "./mappers.ts";
export { exportVaultMirror, importVaultMirror, parseMirrorMarkdown } from "./mirror.ts";
export type { ResolveSafeFolderOptions, ValidatedFolderResult } from "./mirrorPaths.ts";
export {
  describeFolderFsError,
  resolveSafeBackupBrowseDir,
  resolveSafeBackupCopyDir,
  resolveSafeMirrorDir,
  translateFolderFsError,
  validateMirrorExportDir,
  validateMirrorImportDir,
} from "./mirrorPaths.ts";
export type { ModuleDisabledMessageOptions } from "./modules.ts";
export { formatModuleDisabledMessage, isActiveAgentScope } from "./modules.ts";
export { OFFSITE_NOT_ANSWERING_MESSAGE } from "./offsiteCommon.ts";
export type { OffsiteStageBackupWorkerResult } from "./offsiteWorker.ts";
export type {
  BackupsDoneEvent,
  FirstBackupLandedEvent,
  OffsiteWorkerTestHooks,
} from "./offsiteWorkerClient.ts";
export {
  cancelOffsiteWorkersForDb,
  getActiveOffsiteSyncProgress,
  isOffsiteFolderHanging,
  runOffsiteStageBackupInWorker,
  setOffsiteWorkerTestHooks,
  shutdownOffsiteWorkers,
} from "./offsiteWorkerClient.ts";
export type { MarkdownToPlainTextOptions } from "./plainText.ts";
export { markdownToPlainText, toMarkdown } from "./plainText.ts";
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
  getMorningReminderLastSentDate,
  getReminderSettings,
  getTimedItemRemindersSent,
  MORNING_REMINDER_LAST_SENT_KEY,
  REMINDER_SETTINGS_KEY,
  recordTimedItemRemindersSent,
  setMorningReminderLastSentDate,
  TIMED_ITEM_REMINDERS_SENT_KEY,
  updateReminderSettings,
} from "./reminders.ts";
export { restoreSqliteBackup } from "./restore.ts";
export { isRoutineDue } from "./routines.ts";
export type { SearchOptions, TrashSearchCountOptions } from "./search.ts";
export { returnSilentAgentItems } from "./silentAgents.ts";
export { parseSpaceItemTemplates } from "./spaces.ts";
export type {
  LiveSqliteInspection,
  PrepareLiveSqliteInspectionOptions,
  SnapshotLiveSqliteOptions,
  SnapshotLiveSqliteResult,
} from "./sqliteSnapshot.ts";
export {
  isReadOnlyRecoveryError,
  prepareLiveSqliteInspection,
  snapshotLiveSqliteDatabaseSync,
} from "./sqliteSnapshot.ts";
export type {
  CopySqliteSidecarsOptions,
  Fts5TableCheckResult,
  Fts5TableName,
  Fts5VerificationResult,
  IsolatedSqliteInspection,
  PrepareIsolatedSqliteOptions,
} from "./sqliteVerify.ts";
export {
  copyRegularFileNoFollowSync,
  copySqliteSidecarsSafelySync,
  DEFAULT_MAX_SHM_SIDECAR_BYTES,
  DEFAULT_MAX_WAL_SIDECAR_BYTES,
  DEFAULT_SQLITE_COPY_THRESHOLD_BYTES,
  prepareIsolatedSqliteInspection,
  validateSqliteSidecarsSync,
  verifyFts5Tables,
} from "./sqliteVerify.ts";
export type {
  ClassifiedStorageError,
  StorageErrorContext,
  StorageErrorKind,
  StorageFsProbe,
  StorageOperation,
} from "./storageErrors.ts";
export {
  classifyStorageError,
  DISK_FULL_OPEN_MESSAGE,
  DISK_FULL_START_MESSAGE,
  DISK_FULL_WRITE_MESSAGE,
  diagnoseStartupStorageProblem,
  formatDisplayPath,
  isDiskFullError,
  isPathOwnedByOtherAccount,
} from "./storageErrors.ts";
export type { ItemInChat, WaitingReply } from "./t3.ts";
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
export type { T3Memory } from "./t3Settings.ts";
export { getT3Memory, getT3Settings, rememberT3, updateT3Settings } from "./t3Settings.ts";
export type {
  T3SnapshotProject,
  T3SnapshotPullRequest,
  T3SnapshotThread,
  T3SyncPollingHints,
  T3SyncSnapshot,
} from "./t3Sync.ts";
export {
  getT3SyncPollingHints,
  getT3WaitingThreadState,
  hasItemCoveringPrUrl,
  hasOpenT3SyncCandidates,
  normalizePrUrl,
  prNumberFromUrl,
  syncT3SnapshotToCore,
} from "./t3Sync.ts";
export type { UpdateCheckCache } from "./updateSettings.ts";
export {
  getUpdateCache,
  getUpdateSettings,
  saveUpdateCache,
  UPDATE_CACHE_KEY,
  UPDATE_SETTINGS_KEY,
  updateUpdateSettings,
} from "./updateSettings.ts";

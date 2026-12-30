import { z } from "zod";
import { AGENT_ACCESS_LEVELS, MAX_ANSWER_LEN, MAX_ANSWERS } from "./agents.ts";
import {
  INVALID_DUE_DATE_MESSAGE,
  isValidCalendarDateKey,
  isValidIanaTimeZone,
  MAX_DATE_KEY_YEAR,
  MIN_DATE_KEY_YEAR,
  normalizeDueAtToDayIso,
} from "./date.ts";
import {
  ITEM_LINK_KINDS,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINK_URL_LEN,
  MAX_ITEM_LINKS,
  validateItemLinkUrl,
} from "./itemLinks.ts";
import { isValidOrderKey, MAX_ORDER_KEY_LENGTH } from "./order.ts";
import { MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES, PAGE_TEMPLATE_ICON_IDS } from "./pageTemplates.ts";
import { INVALID_TARGET_DATE_MESSAGE } from "./projects.ts";
import { MAX_SPACE_AGENT_INSTRUCTIONS_LEN } from "./promptBuilder.ts";
import { PROPOSAL_DIFF_ACTIONS } from "./proposalSummary.ts";
import {
  MAX_REPEAT_BREAKS,
  MAX_REPEAT_COUNT,
  MAX_REPEAT_INTERVAL,
  REPEAT_FREQUENCIES,
  REPEAT_WEEKDAYS,
  validateRepeatRule,
} from "./recurrence.ts";
import { REMINDER_TIME_RE } from "./reminders.ts";
import { normalizeStartTime, parseScheduledForInput } from "./schedule.ts";
import { STANDING_ORDER_ALLOWED_COMMANDS } from "./standingOrders.ts";
import { REVIEWED_WEEKS } from "./weeklyReview.ts";

export {
  ACTIVE_CYCLE_FILTER,
  describeCycle,
  describeRecentCyclePace,
  isCycleBehind,
  itemCycleCount,
  NO_CYCLE_FILTER,
  ordinal,
} from "./cycles.ts";
export { DEFAULT_DAEMON_PORT } from "./daemon.ts";
export {
  canonicalizeIanaTimeZone,
  diffDateKeys,
  formatDuration,
  formatHumanDateKey,
  formatLastSignLabel,
  formatLocalMoment,
  formatMultiDayTitle,
  formatPlainDuration,
  formatSilentSince,
  formatSinceLabel,
  getLocalDateKey,
  getLocalTime,
  INVALID_DUE_DATE_MESSAGE,
  isGenericUtcTimeZone,
  isValidCalendarDateKey,
  isValidIanaTimeZone,
  MAX_DATE_KEY,
  MAX_DATE_KEY_YEAR,
  MIN_DATE_KEY,
  MIN_DATE_KEY_YEAR,
  type MultiDaySpan,
  mondayOf,
  multiDayPositionOn,
  multiDaySpanOf,
  type NormalizedDueAt,
  nextMondayDateKey,
  normalizeDueAtToDayIso,
  recentDateKeys,
  shiftDateKey,
  shiftDateKeyMonths,
} from "./date.ts";
export {
  DEFAULT_EMAIL_SETTINGS,
  defaultAuthServer,
  type EmailCheckResult,
  type EmailSettings,
  type EmailSetupInput,
  EmailSetupInputSchema,
  type EmailStatus,
  type SkippedEmail,
  type UpdateEmailSettingsInput,
} from "./email.ts";
export {
  canExtendFocusSession,
  computeFocusState,
  type FocusComputedState,
  type FocusTiming,
  focusActiveElapsedMs,
  focusCurrentPauseMs,
  focusExtendBaseMinutes,
  focusPausedMinutes,
  focusTotalPausedMs,
  isFocusSessionActive,
  isFocusSessionOpenEnded,
  isFocusSessionPaused,
  isPausedFocusExpired,
  MAX_FOCUS_MINUTES,
  OPEN_ENDED_CHECKIN_MINUTES,
  OPEN_ENDED_CHECKIN_MS,
  PAUSED_AUTO_END_HOURS,
  PAUSED_AUTO_END_MS,
  planFocusExtension,
} from "./focus.ts";
export {
  ACTIVITY_WINDOW_VALUES,
  ACTIVITY_WINDOWS,
  type ActivityWindow,
  activityDatesOf,
  BLOCKED_STATES,
  DUE_WINDOW_VALUES,
  DUE_WINDOWS,
  type DueWindow,
  dueDatesOf,
  ESTIMATE_FILTER_VALUES,
  ESTIMATE_FILTERS,
  type EstimateFilter,
  filterExplicitlyAsksForClosed,
  filterIncludesClosed,
  type LegacyDueWindow,
  matchesDueWindow,
  matchesEstimateFilter,
  matchesItemFilter,
  matchesPlannedWindow,
  PLANNED_WINDOW_VALUES,
  PLANNED_WINDOWS,
  type PlannedWindow,
  plannedBoundsOf,
  type ResolvedItemListQuery,
  resolveItemFilterToListQuery,
  type UnifiedItemFilter,
  UPDATED_WINDOW_VALUES,
  UPDATED_WINDOWS,
  type UpdatedWindow,
  updatedDatesOf,
  type WaitingOnQueryValue,
} from "./itemFilters.ts";
export {
  type FoundWebUrl,
  findWebUrlsInText,
  HUMAN_ITEM_LINK_SCHEMES,
  ITEM_LINK_KINDS,
  type ItemLink,
  type ItemLinkKind,
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINK_URL_LEN,
  MAX_ITEM_LINKS,
  normalizeItemLinkKey,
  readItemLinks,
  shortAddress,
  stripTrackingParams,
  trimTrailingUrlPunctuation,
  type ValidateItemLinkUrlOptions,
  validateItemLinkUrl,
} from "./itemLinks.ts";
export {
  B4WORK_ITEM_URI_RE,
  type ExtractedItemMention,
  extractItemMentions,
  formatItemMention,
  ITEM_MENTION_ID_RE,
  ITEM_MENTION_RE,
  itemMentionMatchesId,
  parseItemMentionHref,
  parseLegacyItemMentionCode,
  replaceWikiLinkWithItemMention,
  rewriteItemMentionIds,
  rewriteItemMentions,
} from "./itemMentions.ts";
export {
  isValidHexColor,
  LABEL_COLOR_PALETTE,
  normalizeLabelName,
  sanitizeLabelColor,
} from "./labels.ts";
export {
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  isValidOrderKey,
  MAX_ORDER_KEY_LENGTH,
} from "./order.ts";
export {
  computeIndentMoves,
  computeOutdentMoves,
  computeSiblingReorderMoves,
  flattenOutline,
  MAX_VISUAL_OUTLINE_DEPTH,
  type OutlineNode,
  type OutlineReorderMove,
  outlineOrderKeyOf,
  type ProjectedOutlineDrop,
  placeOutlineItemBetween,
  projectOutlineDrop,
} from "./outline.ts";
export {
  MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
  MAX_USER_PAGE_TEMPLATES,
  MAX_USER_PAGE_TEMPLATES_TOTAL_BYTES,
  PAGE_TEMPLATE_ICON_IDS,
  PAGE_TEMPLATES,
  type PageTemplateDefinition,
  type PageTemplateIcon,
  type UserPageTemplate,
} from "./pageTemplates.ts";
export {
  DEFAULT_LIST_NAME,
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeQuietProject,
  describeTargetDate,
  formatTargetDateLabel,
  INVALID_TARGET_DATE_MESSAGE,
  isOpenProjectStatus,
  isProjectKind,
  isProjectSpace,
  NO_PROJECT_FILTER,
  PROJECT_KINDS,
  PROJECT_STATUS_LABELS,
  PROJECT_STATUSES,
  PROJECT_UPCOMING_DAYS,
  type ProjectKindValue,
  type ProjectStatusValue,
  readProjectLeftAsItIsOn,
  readSpaceLeftAsItIsOn,
  readSpaceTargetDate,
  type TargetDateDescription,
} from "./projects.ts";
export {
  buildItemHandoffPrompt,
  type ItemPromptInput,
  MAX_SPACE_AGENT_INSTRUCTIONS_LEN,
  readSpaceAgentInstructions,
} from "./promptBuilder.ts";
export {
  describeProposalSummary,
  formatPlanApprovalChangesNote,
  formatProposalDiffLines,
  formatProposalDoneMessage,
  IMPLIED_FIELDS_BY_ACTION,
  type PlanApprovalEntrySnapshot,
  PROPOSAL_DIFF_ACTIONS,
  type ProposalDiffAction,
  type ProposalFullTextLike,
  type ProposalHeadline,
  type ProposalPlanItemLike,
  type ProposalPlanLike,
  type ProposalPlanSubtaskLike,
  type ProposalPresentation,
  type ProposalTextDiffLike,
} from "./proposalSummary.ts";
export {
  extractLinksFromTitle,
  formatQuickCaptureCliHelp,
  formatQuickCaptureMarkdownTable,
  type ParsedQuickCapture,
  type ParsedQuickLink,
  parseQuickCapture,
  QUICK_CAPTURE_SYNTAX,
  type QuickCaptureSyntaxEntry,
  type QuickParseLabelLike,
  type QuickParseSpaceLike,
  type QuickParseWarning,
} from "./quickParse.ts";
export {
  appendSentence,
  comingDates,
  computeNextOccurrenceDate,
  describeMonthPosition,
  effectiveMonthlyAnchorDay,
  formatBulkEndedRepeatNote,
  formatOrdinalDay,
  formatRepeatBreakRange,
  formatRepeatIntervalLabel,
  formatRepeatRuleDescription,
  formatRepeatRuleLabel,
  formatSingleEndedRepeatNote,
  isCalendarAnchoredRepeatRule,
  isKnownRepeatFrequency,
  MAX_REPEAT_BREAKS,
  MAX_REPEAT_COUNT,
  MAX_REPEAT_INTERVAL,
  type NextOccurrenceResult,
  nextOccurrenceForItem,
  REPEAT_FREQUENCIES,
  REPEAT_MONTH_WEEKS,
  REPEAT_WEEKDAYS,
  type RecurringItemLike,
  type RepeatBreak,
  type RepeatMonthWeek,
  type RepeatMonthWeekday,
  type RepeatRuleLike,
  type RepeatRuleValidationResult,
  type RepeatWeekday,
  rememberedMonthlyAnchorDay,
  shiftIsoByDays,
  validateRepeatRule,
  weekdayOfDateKey,
} from "./recurrence.ts";
export {
  DEFAULT_REMINDER_SETTINGS,
  formatIcsMorningTrigger,
  isValidReminderTime,
  parseReminderTime,
  REMINDER_TIME_RE,
  type ReminderSettings,
  type UpdateReminderSettingsInput,
} from "./reminders.ts";
export {
  isDateKey,
  nextRequestDates,
  REQUEST_FIELD_TYPES,
  type RequestFields,
  readRequestFields,
} from "./requests.ts";
export {
  daySlotForStartTime,
  formatScheduledWithTime,
  normalizeStartTime,
  type ParsedScheduledFor,
  parseScheduledForInput,
  readItemStartTime,
  reconcileScheduleAndWaiting,
  type ScheduleWaitingPatch,
  type ScheduleWaitingState,
  startTimeToMinutes,
} from "./schedule.ts";
export {
  BUILTIN_SMART_VIEW_BY_ID,
  BUILTIN_SMART_VIEWS,
  type BuiltinSmartViewDef,
  EMPTY_SMART_VIEW_FILTER,
} from "./smartViews.ts";
export {
  STANDING_ORDER_ALLOWED_COMMANDS,
  type StandingOrderCommandId,
} from "./standingOrders.ts";
export {
  applyFindReplace,
  computeLineDiff,
  DIFF_CONTEXT_LINES,
  type DiffLine,
  type DiffPart,
  extractPureAppend,
  type FindReplaceInput,
  type FindReplaceResult,
  formatLineDiffSummary,
  groupDiffParts,
  type LineDiffResult,
  type LineDiffStats,
  MAX_PROPOSAL_TEXT_DIFF_BYTES,
  type SharedParts,
  sharedParts,
} from "./textDiff.ts";
export {
  describeValidationError,
  formatValidationIssue,
  type ValidationIssue,
} from "./validationError.ts";
export {
  extractWaitingPeople,
  formatWaitingDuration,
  formatWaitingNote,
  type ParsedWaitingNote,
  parseWaitingNote,
} from "./waiting.ts";
export {
  type ActiveSlashTrigger,
  type ActiveWikiTrigger,
  type ExtractedWikiLink,
  extractMarkdownChecklists,
  extractMarkdownHeadings,
  extractMarkdownSection,
  extractWikiLinks,
  findActiveSlashTrigger,
  findActiveWikiTrigger,
  findMarkdownHeading,
  githubHeadingSlug,
  type MarkdownChecklistItem,
  type MarkdownHeading,
  normalizeWikiTarget,
  parseWikiTarget,
  rewriteWikiLinks,
  toggleMarkdownChecklistLine,
  uncheckChecklistBoxes,
} from "./wikiLinks.ts";
export { capitalize, countOf, describeCounts, formatByteSize } from "./words.ts";

export const B4WORK_VERSION = "1.8.0";

export const DateKeySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
  .refine(
    isValidCalendarDateKey,
    `Expected a valid calendar date (YYYY-MM-DD) between ${MIN_DATE_KEY_YEAR} and ${MAX_DATE_KEY_YEAR}`,
  );
export const IsoTimestampSchema = z.iso.datetime({ offset: true });
export const DueAtInputSchema = z
  .string({ error: INVALID_DUE_DATE_MESSAGE })
  .transform((raw, ctx) => {
    const normalized = normalizeDueAtToDayIso(raw);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: INVALID_DUE_DATE_MESSAGE,
      });
      return z.NEVER;
    }
    return normalized.dueAt;
  });

// ---------------------------------------------------------------------------
// Modules & Presets
// ---------------------------------------------------------------------------

export const ModuleIdSchema = z.enum([
  "today",
  "intake",
  "board",
  "custom_fields",
  "cycles",
  "calendar",
  "habits",
  "pages",
  "metrics",
  "agents",
]);
export type ModuleId = z.infer<typeof ModuleIdSchema>;

export const ModuleCategorySchema = z.enum([
  "daily",
  "planning",
  "data",
  "life",
  "knowledge",
  "ai",
]);
export type ModuleCategory = z.infer<typeof ModuleCategorySchema>;

export const ModuleScopeSchema = z.enum(["global", "both"]);
export type ModuleScope = z.infer<typeof ModuleScopeSchema>;

/**
 * - "enabled": active globally (and in Spaces unless a Space explicitly opts out)
 * - "per_space": inactive by default; active ONLY in Spaces that explicitly enable it
 * - "disabled": global kill switch (inactive everywhere, hidden from UI & MCP)
 */
export const GlobalModuleModeSchema = z.enum(["enabled", "per_space", "disabled"]);
export type GlobalModuleMode = z.infer<typeof GlobalModuleModeSchema>;

export const ModuleManifestSchema = z.object({
  id: ModuleIdSchema,
  name: z.string(),
  shortDescription: z.string(),
  description: z.string(),
  category: ModuleCategorySchema,
  scope: ModuleScopeSchema,
  icon: z.string(),
  version: z.string(),
  defaultMode: GlobalModuleModeSchema,
  dependsOn: z.array(ModuleIdSchema),
  globalNavLabel: z.string().nullable(),
  spaceViews: z.array(z.string()),
});
export type ModuleManifest = z.infer<typeof ModuleManifestSchema>;

export const PresetIdSchema = z.enum(["minimal_daily", "builder_pm", "life_os", "custom"]);
export type PresetId = z.infer<typeof PresetIdSchema>;

export const OnboardingPresetSchema = z.object({
  id: PresetIdSchema,
  name: z.string(),
  description: z.string(),
  enabledModules: z.array(ModuleIdSchema),
});
export type OnboardingPreset = z.infer<typeof OnboardingPresetSchema>;

export const ModuleConfigRecordSchema = z.object({
  moduleId: ModuleIdSchema,
  spaceId: z.string().nullable(),
  globalMode: GlobalModuleModeSchema.nullable(),
  spaceEnabled: z.boolean().nullable(),
  settings: z.record(z.string(), z.unknown()),
  updatedAt: z.string(),
});
export type ModuleConfigRecord = z.infer<typeof ModuleConfigRecordSchema>;

export const EffectiveModuleStateSchema = z.object({
  manifest: ModuleManifestSchema,
  globalMode: GlobalModuleModeSchema,
  globalEnabled: z.boolean(),
  spaceOverride: z.boolean().nullable(),
  effectiveEnabled: z.boolean(),
  settings: z.record(z.string(), z.unknown()),
});
export type EffectiveModuleState = z.infer<typeof EffectiveModuleStateSchema>;

export const SetModuleConfigInputSchema = z.object({
  globalMode: GlobalModuleModeSchema.optional(),
  enabled: z.boolean().nullable().optional(),
  spaceId: z.string().nullable().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
export type SetModuleConfigInput = z.infer<typeof SetModuleConfigInputSchema>;

// ---------------------------------------------------------------------------
// Spaces & Plane-Style Status Groups
// ---------------------------------------------------------------------------

export const SpaceTemplateSchema = z.enum(["project", "life_area", "habits", "blank"]);
export type SpaceTemplate = z.infer<typeof SpaceTemplateSchema>;

export const SpaceTemplateInfoSchema = z.object({
  id: SpaceTemplateSchema,
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  color: z.string(),
});
export type SpaceTemplateInfo = z.infer<typeof SpaceTemplateInfoSchema>;

export const StatusGroupSchema = z.enum(["backlog", "todo", "in_progress", "done", "canceled"]);
export type StatusGroup = z.infer<typeof StatusGroupSchema>;

export const StatusSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  group: StatusGroupSchema,
  name: z.string(),
  color: z.string(),
  position: z.number().int(),
  isDefault: z.boolean(),
});
export type Status = z.infer<typeof StatusSchema>;

export const CreateStatusInputSchema = z.object({
  spaceId: z.string().min(1),
  group: StatusGroupSchema,
  name: z.string().trim().min(1).max(48),
  color: z.string().trim().min(1).max(32).optional(),
  isDefault: z.boolean().optional(),
});
export type CreateStatusInput = z.infer<typeof CreateStatusInputSchema>;

export const UpdateStatusInputSchema = z.object({
  name: z.string().trim().min(1).max(48).optional(),
  group: StatusGroupSchema.optional(),
  color: z.string().trim().min(1).max(32).optional(),
  /** Its new place in the list, counted from 0. */
  position: z.number().int().min(0).optional(),
  isDefault: z.boolean().optional(),
});
export type UpdateStatusInput = z.infer<typeof UpdateStatusInputSchema>;

// ---------------------------------------------------------------------------
// Data-Driven Custom Field Definitions (Per Space)
// ---------------------------------------------------------------------------

export const FieldTypeSchema = z.enum([
  "text",
  "number",
  "select",
  "date",
  "checkbox",
  "url",
  "rating",
]);
export type FieldType = z.infer<typeof FieldTypeSchema>;

export const FieldKeySchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, "Key must start with a letter and use lowercase/digits/_");

export const FieldDefinitionSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  key: FieldKeySchema,
  label: z.string(),
  type: FieldTypeSchema,
  options: z.array(z.string()),
  position: z.number().int(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FieldDefinition = z.infer<typeof FieldDefinitionSchema>;

export const DeletedFieldDefinitionSummarySchema = z.object({
  id: z.string(),
  key: FieldKeySchema,
  label: z.string(),
  type: FieldTypeSchema,
  itemCount: z.number().int().min(0),
});
export type DeletedFieldDefinitionSummary = z.infer<typeof DeletedFieldDefinitionSummarySchema>;

export const CreateFieldDefinitionInputSchema = z.object({
  spaceId: z.string().min(1),
  key: FieldKeySchema.optional(),
  label: z.string().trim().min(1).max(60),
  type: FieldTypeSchema,
  options: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
});
export type CreateFieldDefinitionInput = z.infer<typeof CreateFieldDefinitionInputSchema>;

export const UpdateFieldDefinitionInputSchema = z.object({
  label: z.string().trim().min(1).max(60).optional(),
  options: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  /** Its new place in the list, counted from 0. */
  position: z.number().int().min(0).optional(),
});
export type UpdateFieldDefinitionInput = z.infer<typeof UpdateFieldDefinitionInputSchema>;

export const CompleteOnboardingInputSchema = z.object({
  presetId: PresetIdSchema.optional(),
  seedStarterSpaces: z.boolean().optional(),
  addSample: z.boolean().optional(),
  autoCheckUpdates: z.boolean().optional(),
});
export type CompleteOnboardingInput = z.infer<typeof CompleteOnboardingInputSchema>;

/** What Today suggests to try first in a new workspace. */
export const FirstStepIdSchema = z.enum([
  "add_item",
  "complete_item",
  "open_space",
  "write_page",
  "connect_agent",
  "open_settings",
]);
export type FirstStepId = z.infer<typeof FirstStepIdSchema>;

export const FirstStepsSchema = z.object({
  hidden: z.boolean(),
  /** Empty while hidden. */
  steps: z.array(z.object({ id: FirstStepIdSchema, done: z.boolean() })),
});
export type FirstSteps = z.infer<typeof FirstStepsSchema>;

export const UpdateFirstStepsInputSchema = z
  .object({
    hidden: z.boolean().optional(),
    /** Opening a page changes nothing in the workspace, so the app says when it happened. */
    opened: FirstStepIdSchema.extract(["open_space", "open_settings"]).optional(),
  })
  .strict();
export type UpdateFirstStepsInput = z.infer<typeof UpdateFirstStepsInputSchema>;

/** The sample project, as long as something of it is left. */
export const SampleStateSchema = z.object({
  /** Null when its Space was deleted, and only other things of the sample are left. */
  spaceId: z.string().nullable(),
});
export type SampleState = z.infer<typeof SampleStateSchema>;

export interface AddSampleResult {
  batchId: string;
  spaceSlug: string;
}

export interface KeptSampleEntry {
  id: string;
  type: "item" | "page" | "habit";
  title: string;
}

export interface RemoveSampleResult {
  batchId: string;
  /** The Space stays when it holds something the user added or changed. */
  keptSpaceName: string | null;
  /** Sample examples that a person or an agent changed, so they stayed. */
  kept: KeptSampleEntry[];
  /** How many sample records were removed. */
  removedCount: number;
}

export const SpaceSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  icon: z.string(),
  color: z.string(),
  template: SpaceTemplateSchema,
  repoPath: z.string().nullable(),
  position: z.number().int().min(0),
  settings: z.record(z.string(), z.unknown()),
  version: z.number().int(),
  archivedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Space = z.infer<typeof SpaceSchema>;

export const ExplicitEntityIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const SpaceAgentInstructionsSchema = z
  .string()
  .refine((s) => !s.includes("\0"), "Instructions for agents can only hold text")
  .refine(
    (s) => s.replace(/\r\n?/g, "\n").trim().length <= MAX_SPACE_AGENT_INSTRUCTIONS_LEN,
    "Instructions for agents can have at most 4,000 letters",
  );

export const CreateSpaceStatusInputSchema = z.object({
  name: z.string().trim().min(1).max(48),
  group: StatusGroupSchema,
  color: z.string().trim().min(1).max(32).optional(),
  isDefault: z.boolean().optional(),
});
export type CreateSpaceStatusInput = z.infer<typeof CreateSpaceStatusInputSchema>;

export const CreateSpaceFieldInputSchema = z.object({
  label: z.string().trim().min(1).max(60),
  type: FieldTypeSchema,
  options: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
});
export type CreateSpaceFieldInput = z.infer<typeof CreateSpaceFieldInputSchema>;

export const CreateSpaceLabelInputSchema = z.object({
  name: z.string().trim().min(1).max(48),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Expected hex color (#rrggbb)")
    .optional(),
});
export type CreateSpaceLabelInput = z.infer<typeof CreateSpaceLabelInputSchema>;

export const CreateSpaceTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(20_000).optional(),
  priority: z.enum(["none", "low", "medium", "high", "urgent"]).optional(),
  labelNames: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
  subtasks: z.array(z.string().trim().min(1).max(240)).max(25).optional(),
});
export type CreateSpaceTemplateInput = z.infer<typeof CreateSpaceTemplateInputSchema>;

export const CreateSpaceInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  icon: z.string().max(32).optional(),
  color: z.string().max(32).optional(),
  template: SpaceTemplateSchema.optional(),
  repoPath: z.string().trim().min(1).nullable().optional(),
  targetDate: DateKeySchema.nullable().optional(),
  statuses: z.array(CreateSpaceStatusInputSchema).min(1).max(20).optional(),
  fields: z.array(CreateSpaceFieldInputSchema).max(30).optional(),
  labels: z.array(CreateSpaceLabelInputSchema).max(50).optional(),
  templates: z.array(CreateSpaceTemplateInputSchema).max(30).optional(),
  instructions: SpaceAgentInstructionsSchema.optional(),
});
export type CreateSpaceInput = z.infer<typeof CreateSpaceInputSchema>;

// ---------------------------------------------------------------------------
// Colored Labels (Global or Space-Scoped Tags)
// ---------------------------------------------------------------------------

export const LabelSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  name: z.string(),
  color: z.string(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  totalCount: z.number().int().min(0).optional(),
  openCount: z.number().int().min(0).optional(),
});
export type Label = z.infer<typeof LabelSchema>;

export const CreateLabelInputSchema = z.object({
  spaceId: z.string().min(1).nullable().optional(),
  name: z.string().trim().min(1).max(48),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Expected hex color (#rrggbb)")
    .optional(),
});
export type CreateLabelInput = z.infer<typeof CreateLabelInputSchema>;

export const UpdateLabelInputSchema = z.object({
  name: z.string().trim().min(1).max(48).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Expected hex color (#rrggbb)")
    .optional(),
});
export type UpdateLabelInput = z.infer<typeof UpdateLabelInputSchema>;

export const MergeLabelsInputSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1).max(100),
  targetId: z.string().min(1),
  name: z.string().trim().min(1).max(48).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Expected hex color (#rrggbb)")
    .optional(),
  makeGlobal: z.boolean().optional(),
});
export type MergeLabelsInput = z.infer<typeof MergeLabelsInputSchema>;

export const PromoteLabelInputSchema = z.object({
  name: z.string().trim().min(1).max(48).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Expected hex color (#rrggbb)")
    .optional(),
  mergeMatching: z.boolean().optional(),
});
export type PromoteLabelInput = z.infer<typeof PromoteLabelInputSchema>;

export const MergeLabelsResultSchema = z.object({
  label: LabelSchema,
  mergedIds: z.array(z.string()),
  updatedItemCount: z.number().int().min(0),
  updatedSavedViewCount: z.number().int().min(0),
  updatedSmartViewCount: z.number().int().min(0),
  batchId: z.string(),
});
export type MergeLabelsResult = z.infer<typeof MergeLabelsResultSchema>;

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function createSafeRecordSchema(label: string) {
  return z
    .unknown()
    .superRefine((raw, ctx) => {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        ctx.addIssue({
          code: "custom",
          message: `Expected object for ${label}`,
        });
        return;
      }
      for (const key of Object.keys(raw as Record<string, unknown>)) {
        if (FORBIDDEN_RECORD_KEYS.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: `Forbidden ${label} key: ${key}`,
          });
        }
      }
    })
    .pipe(z.record(z.string(), z.unknown()));
}

/** Only the settings to change. A setting with the value null is removed. */
export const SubtaskStatusesModeSchema = z.enum(["plain", "space"]);

export const SpaceSettingsPatchSchema = createSafeRecordSchema("settings").superRefine(
  (val, ctx) => {
    if (Object.hasOwn(val, "agentInstructions")) {
      const raw = val.agentInstructions;
      if (raw !== null && raw !== undefined) {
        const parsed = SpaceAgentInstructionsSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            path: ["agentInstructions"],
            message: parsed.error.issues[0]?.message ?? "Invalid agentInstructions",
          });
        }
      }
    }
    if (Object.hasOwn(val, "targetDate")) {
      const raw = val.targetDate;
      if (raw !== null && raw !== undefined) {
        const parsed = DateKeySchema.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            path: ["targetDate"],
            message: INVALID_TARGET_DATE_MESSAGE,
          });
        }
      }
    }
    if (Object.hasOwn(val, "leftAsItIsOn")) {
      const raw = val.leftAsItIsOn;
      if (raw !== null && raw !== undefined) {
        const parsed = DateKeySchema.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            path: ["leftAsItIsOn"],
            message: "Expected YYYY-MM-DD",
          });
        }
      }
    }
    if (Object.hasOwn(val, "subtaskStatuses")) {
      const raw = val.subtaskStatuses;
      if (raw !== null && raw !== undefined) {
        const parsed = SubtaskStatusesModeSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            path: ["subtaskStatuses"],
            message: 'Expected "plain" or "space"',
          });
        }
      }
    }
  },
);

/** Which custom fields hold a repeating request's dates (`Space.settings.requests`). */
export const RequestFieldsSchema = z
  .object({
    arrived: FieldKeySchema,
    leadDays: FieldKeySchema.optional(),
    target: FieldKeySchema.optional(),
    lastArrived: FieldKeySchema.optional(),
  })
  .strict()
  .refine((fields) => {
    const keys = Object.values(fields).filter(Boolean);
    return new Set(keys).size === keys.length;
  }, "Each request date needs its own field");

export const UpdateSpaceInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(500).optional(),
  icon: z.string().max(32).optional(),
  color: z.string().max(32).optional(),
  repoPath: z.string().trim().min(1).nullable().optional(),
  targetDate: DateKeySchema.nullable().optional(),
  archivedAt: IsoTimestampSchema.nullable().optional(),
  settings: SpaceSettingsPatchSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type UpdateSpaceInput = z.infer<typeof UpdateSpaceInputSchema>;

export const ReorderSpacesInputSchema = z.object({
  spaceIds: z.array(z.string().min(1)).min(1).max(500),
  movedSpaceId: z.string().min(1).optional(),
});
export type ReorderSpacesInput = z.infer<typeof ReorderSpacesInputSchema>;

// ---------------------------------------------------------------------------
// Typed External Reference Links on Items (`item.meta.links`, Wave 21B)
// ---------------------------------------------------------------------------

export const ItemLinkKindSchema = z.enum(ITEM_LINK_KINDS);

export const ItemLinkSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    url: z
      .string()
      .superRefine((val, ctx) => {
        const check = validateItemLinkUrl(val, { allowAppSchemes: true });
        if (!check.ok) {
          ctx.addIssue({ code: "custom", message: check.error });
        }
      })
      .transform((val) => val.trim()),
    title: z
      .string()
      .trim()
      .max(MAX_ITEM_LINK_TITLE_LEN)
      .refine((s) => {
        for (let i = 0; i < s.length; i += 1) {
          const code = s.charCodeAt(i);
          if (code < 32 || code === 127) return false;
        }
        return true;
      }, "Link title cannot contain control characters")
      .optional(),
    kind: ItemLinkKindSchema,
  })
  .strict();

export const ItemLinkInputSchema = z
  .object({
    url: z
      .string()
      .superRefine((val, ctx) => {
        const check = validateItemLinkUrl(val);
        if (!check.ok) {
          ctx.addIssue({ code: "custom", message: check.error });
        }
      })
      .transform((val) => val.trim()),
    title: z
      .string()
      .trim()
      .max(MAX_ITEM_LINK_TITLE_LEN)
      .refine((s) => {
        for (let i = 0; i < s.length; i += 1) {
          const code = s.charCodeAt(i);
          if (code < 32 || code === 127) return false;
        }
        return true;
      }, "Link title cannot contain control characters")
      .optional(),
    kind: ItemLinkKindSchema.optional(),
  })
  .strict();
export type ItemLinkInput = z.infer<typeof ItemLinkInputSchema>;

export const ItemLinksArraySchema = z
  .array(ItemLinkSchema)
  .max(MAX_ITEM_LINKS)
  .refine(
    (links) => new Set(links.map((l) => l.id)).size === links.length,
    "Duplicate link IDs are not allowed",
  );

export const ItemMetaSchema = createSafeRecordSchema("meta").superRefine((val, ctx) => {
  if (Object.hasOwn(val, "links") && val.links !== undefined && val.links !== null) {
    const parsed = ItemLinksArraySchema.safeParse(val.links);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: ["links", ...issue.path],
          message: issue.message,
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Unified Data-Driven Items
// ---------------------------------------------------------------------------

export const ItemTypeSchema = z.enum(["task", "intake", "goal", "habit"]);
export type ItemType = z.infer<typeof ItemTypeSchema>;

export const ItemPrioritySchema = z.enum(["none", "low", "medium", "high", "urgent"]);
export type ItemPriority = z.infer<typeof ItemPrioritySchema>;

export const ItemSourceSchema = z.enum(["user", "agent", "sense"]);
export type ItemSource = z.infer<typeof ItemSourceSchema>;

export const WaitingOnSchema = z.enum(["me", "agent", "other", "date"]);
export type WaitingOn = z.infer<typeof WaitingOnSchema>;

/** Filters can also ask for items that wait on nobody. */
export const WaitingOnFilterSchema = z.union([WaitingOnSchema, z.literal("none")]);
export type WaitingOnFilter = z.infer<typeof WaitingOnFilterSchema>;

export const RepeatFrequencySchema = z.enum(REPEAT_FREQUENCIES);
export type RepeatFrequency = z.infer<typeof RepeatFrequencySchema>;

export const RepeatFromSchema = z.enum(["scheduled", "completion"]);
export type RepeatFrom = z.infer<typeof RepeatFromSchema>;

export const RepeatWeekdaySchema = z.enum(REPEAT_WEEKDAYS);

export const RepeatMonthWeekSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(-1),
]);

export const RepeatMonthWeekdaySchema = z.object({
  week: RepeatMonthWeekSchema,
  weekday: RepeatWeekdaySchema,
});

export const RepeatBreakSchema = z
  .object({
    from: DateKeySchema,
    to: DateKeySchema,
  })
  .refine((brk) => brk.from <= brk.to, {
    message: "A repeat break's end date must be on or after its start date.",
  });

const RepeatRuleBaseSchema = z.object({
  frequency: RepeatFrequencySchema,
  interval: z.number().int().min(1).max(MAX_REPEAT_INTERVAL).default(1),
  from: RepeatFromSchema.default("scheduled"),
  weekdays: z.array(RepeatWeekdaySchema).min(1).max(7).optional(),
  monthWeekday: RepeatMonthWeekdaySchema.optional(),
  monthLastDay: z.boolean().optional(),
  until: DateKeySchema.optional(),
  count: z.number().int().min(1).max(MAX_REPEAT_COUNT).optional(),
  breaks: z.array(RepeatBreakSchema).max(MAX_REPEAT_BREAKS).optional(),
});

export const RepeatRuleSchema = RepeatRuleBaseSchema.transform((raw, ctx) => {
  const checked = validateRepeatRule(raw);
  if (!checked.ok) {
    ctx.addIssue({
      code: "custom",
      message: checked.error,
    });
    return z.NEVER;
  }
  return checked.value;
});
export type RepeatRule = z.infer<typeof RepeatRuleSchema>;

export const SubtaskCountSchema = z.object({
  total: z.number().int().min(0),
  completed: z.number().int().min(0),
});
export type SubtaskCount = z.infer<typeof SubtaskCountSchema>;

export const ItemAncestorSchema = z.object({
  id: z.string(),
  title: z.string(),
});
export type ItemAncestor = z.infer<typeof ItemAncestorSchema>;

export const DaySlotSchema = z.enum(["morning", "afternoon", "evening"]);
export type DaySlot = z.infer<typeof DaySlotSchema>;

export const StartTimeInputSchema = z
  .string()
  .refine((val) => normalizeStartTime(val) !== null, "Use a 24-hour time such as 14:30");

export const ScheduledForInputSchema = z
  .string()
  .refine(
    (val) => parseScheduledForInput(val) !== null,
    "Use a date such as 2026-12-30, or a date and time such as 2026-12-30T14:30",
  );

export const EstimatedMinutesSchema = z.number().int().min(1).max(480);

export const ItemSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  type: ItemTypeSchema,
  title: z.string(),
  description: z.string(),
  statusId: z.string().nullable(),
  priority: ItemPrioritySchema,
  waitingOn: WaitingOnSchema.nullable(),
  waitingNote: z.string().nullable(),
  agentRef: z.string().nullable(),
  repeatRule: RepeatRuleSchema.nullable(),
  projectId: z.string().nullable().optional(),
  cycleId: z.string().nullable(),
  labelIds: z.array(z.string()),
  blockedByIds: z.array(z.string()),
  scheduledFor: DateKeySchema.nullable(),
  dueAt: IsoTimestampSchema.nullable(),
  estimatedMinutes: EstimatedMinutesSchema.nullable(),
  daySlot: DaySlotSchema.nullable(),
  parentId: z.string().nullable(),
  parentTitle: z.string().nullable().optional(),
  position: z.string(),
  siblingPosition: z.string().nullable().optional(),
  fields: z.record(z.string(), z.unknown()),
  meta: z.record(z.string(), z.unknown()),
  source: ItemSourceSchema,
  externalRef: z.string().nullable(),
  version: z.number().int(),
  completedAt: IsoTimestampSchema.nullable(),
  archivedAt: IsoTimestampSchema.nullable(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Item = z.infer<typeof ItemSchema>;

export const OrderKeySchema = z
  .string()
  .min(1)
  .max(MAX_ORDER_KEY_LENGTH, `Order key cannot exceed ${MAX_ORDER_KEY_LENGTH} characters`)
  .regex(/^[0-9A-Za-z]+$/, "Order key must use only digits and letters")
  .refine(isValidOrderKey, "Invalid order key");

export const CreateItemInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  spaceId: z.string().nullable().optional(),
  type: ItemTypeSchema.optional(),
  title: z.string().trim().min(1).max(240),
  description: z.string().optional(),
  statusId: z.string().nullable().optional(),
  priority: ItemPrioritySchema.optional(),
  waitingOn: WaitingOnSchema.nullable().optional(),
  waitingNote: z.string().max(500).nullable().optional(),
  agentRef: z.string().max(500).nullable().optional(),
  repeatRule: RepeatRuleSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
  cycleId: z.string().nullable().optional(),
  labelIds: z.array(z.string().min(1)).max(20).optional(),
  blockedByIds: z.array(z.string().min(1)).max(20).optional(),
  scheduledFor: ScheduledForInputSchema.nullable().optional(),
  startTime: StartTimeInputSchema.nullable().optional(),
  dueAt: DueAtInputSchema.nullable().optional(),
  estimatedMinutes: EstimatedMinutesSchema.nullable().optional(),
  daySlot: DaySlotSchema.nullable().optional(),
  parentId: z.string().nullable().optional(),
  position: OrderKeySchema.optional(),
  siblingPosition: OrderKeySchema.nullable().optional(),
  fields: createSafeRecordSchema("fields").optional(),
  meta: ItemMetaSchema.optional(),
  source: ItemSourceSchema.optional(),
  externalRef: z.string().max(255).nullable().optional(),
});
export type CreateItemInput = z.infer<typeof CreateItemInputSchema>;

export const MAX_PLAN_ITEMS = 200;
export const MAX_DIRECT_AGENT_PLAN_ITEMS = 25;

export const PlanKeySchema = z.string().trim().min(1).max(64);

export const PlanSubtaskInputSchema = z.object({
  key: PlanKeySchema,
  title: z.string().trim().min(1).max(240),
  description: z.string().optional(),
  statusId: z.string().nullable().optional(),
  priority: ItemPrioritySchema.optional(),
  waitingOn: WaitingOnSchema.nullable().optional(),
  waitingNote: z.string().max(500).nullable().optional(),
  agentRef: z.string().max(500).nullable().optional(),
  repeatRule: RepeatRuleSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
  cycleId: z.string().nullable().optional(),
  labelIds: z.array(z.string().min(1)).max(20).optional(),
  blockedByIds: z.array(z.string().min(1)).max(20).optional(),
  blockedByKeys: z.array(PlanKeySchema).max(20).optional(),
  scheduledFor: ScheduledForInputSchema.nullable().optional(),
  startTime: StartTimeInputSchema.nullable().optional(),
  dueAt: DueAtInputSchema.nullable().optional(),
  estimatedMinutes: EstimatedMinutesSchema.nullable().optional(),
  daySlot: DaySlotSchema.nullable().optional(),
  fields: createSafeRecordSchema("fields").optional(),
  meta: ItemMetaSchema.optional(),
});
export type PlanSubtaskInput = z.infer<typeof PlanSubtaskInputSchema>;

export const PlanItemInputSchema = PlanSubtaskInputSchema.extend({
  spaceId: z.string().nullable().optional(),
  type: ItemTypeSchema.optional(),
  parentId: z.string().nullable().optional(),
  subtasks: z.array(PlanSubtaskInputSchema).max(MAX_PLAN_ITEMS).optional(),
});
export type PlanItemInput = z.infer<typeof PlanItemInputSchema>;

export const CreateItemsPlanInputSchema = z
  .object({
    items: z.array(PlanItemInputSchema).min(1).max(MAX_PLAN_ITEMS),
  })
  .superRefine((val, ctx) => {
    const seenKeys = new Set<string>();
    let total = 0;
    for (let i = 0; i < val.items.length; i += 1) {
      const item = val.items[i];
      if (!item) continue;
      total += 1;
      if (seenKeys.has(item.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["items", i, "key"],
          message: `Duplicate plan key "${item.key}"`,
        });
      }
      seenKeys.add(item.key);
      for (let j = 0; j < (item.subtasks?.length ?? 0); j += 1) {
        const sub = item.subtasks?.[j];
        if (!sub) continue;
        total += 1;
        if (seenKeys.has(sub.key)) {
          ctx.addIssue({
            code: "custom",
            path: ["items", i, "subtasks", j, "key"],
            message: `Duplicate plan key "${sub.key}"`,
          });
        }
        seenKeys.add(sub.key);
      }
    }
    if (total > MAX_PLAN_ITEMS) {
      ctx.addIssue({
        code: "custom",
        path: ["items"],
        message: `A plan can have at most ${MAX_PLAN_ITEMS} items including subtasks (got ${total})`,
      });
    }
  });
export type CreateItemsPlanInput = z.infer<typeof CreateItemsPlanInputSchema>;

export interface CreateItemsPlanResult {
  items: Item[];
  subtasks: Item[];
  totalCount: number;
  batchId: string;
  createdByKey: Record<string, string>;
}

export const PlanItemEditSchema = z.object({
  key: PlanKeySchema,
  included: z.boolean().optional(),
  title: z.string().trim().min(1).max(240).optional(),
  scheduledFor: DateKeySchema.nullable().optional(),
});
export type PlanItemEdit = z.infer<typeof PlanItemEditSchema>;

export const ApproveProposalInputSchema = z.object({
  planEdits: z.array(PlanItemEditSchema).max(MAX_PLAN_ITEMS).optional(),
});
export type ApproveProposalInput = z.infer<typeof ApproveProposalInputSchema>;

export const UpdateItemInputSchema = z.object({
  spaceId: z.string().nullable().optional(),
  type: ItemTypeSchema.optional(),
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().optional(),
  find: z.string().min(1).optional(),
  replaceWith: z.string().optional(),
  everywhere: z.boolean().optional(),
  statusId: z.string().nullable().optional(),
  priority: ItemPrioritySchema.optional(),
  waitingOn: WaitingOnSchema.nullable().optional(),
  waitingNote: z.string().max(500).nullable().optional(),
  agentRef: z.string().max(500).nullable().optional(),
  repeatRule: RepeatRuleSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
  cycleId: z.string().nullable().optional(),
  labelIds: z.array(z.string().min(1)).max(20).optional(),
  addLabelIds: z.array(z.string().min(1)).max(20).optional(),
  removeLabelIds: z.array(z.string().min(1)).max(20).optional(),
  blockedByIds: z.array(z.string().min(1)).max(20).optional(),
  scheduledFor: ScheduledForInputSchema.nullable().optional(),
  startTime: StartTimeInputSchema.nullable().optional(),
  dueAt: DueAtInputSchema.nullable().optional(),
  estimatedMinutes: EstimatedMinutesSchema.nullable().optional(),
  daySlot: DaySlotSchema.nullable().optional(),
  parentId: z.string().nullable().optional(),
  position: OrderKeySchema.optional(),
  siblingPosition: OrderKeySchema.nullable().optional(),
  /** Merged per-key into existing custom fields; setting a key to null removes it. */
  fields: createSafeRecordSchema("fields").optional(),
  meta: ItemMetaSchema.optional(),
  addLinks: z.array(ItemLinkInputSchema).max(MAX_ITEM_LINKS).optional(),
  removeLinkUrls: z
    .array(z.string().trim().min(1).max(MAX_ITEM_LINK_URL_LEN))
    .max(MAX_ITEM_LINKS)
    .optional(),
  clearLinks: z.boolean().optional(),
  completedAt: IsoTimestampSchema.nullable().optional(),
  archivedAt: IsoTimestampSchema.nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type UpdateItemInput = z.infer<typeof UpdateItemInputSchema>;

export const ReorderItemsInputSchema = z.object({
  spaceId: z.string().nullable().optional(),
  moves: z
    .array(
      z
        .object({
          id: z.string().min(1),
          parentId: z.string().min(1).nullable().optional(),
          statusId: z.string().nullable().optional(),
          position: OrderKeySchema.optional(),
          siblingPosition: OrderKeySchema.optional(),
        })
        .refine(
          (move) =>
            move.position !== undefined ||
            move.siblingPosition !== undefined ||
            move.parentId !== undefined,
          "Each move must specify position, siblingPosition, or parentId",
        ),
    )
    .min(1)
    .max(200),
});
export type ReorderItemsInput = z.infer<typeof ReorderItemsInputSchema>;

export const BulkUpdateItemPatchSchema = z
  .object({
    spaceId: z.string().nullable().optional(),
    parentId: z.string().nullable().optional(),
    statusId: z.string().nullable().optional(),
    priority: ItemPrioritySchema.optional(),
    waitingOn: WaitingOnSchema.nullable().optional(),
    waitingNote: z.string().max(500).nullable().optional(),
    projectId: z.string().nullable().optional(),
    cycleId: z.string().nullable().optional(),
    addLabelIds: z.array(z.string().min(1)).max(20).optional(),
    removeLabelIds: z.array(z.string().min(1)).max(20).optional(),
    scheduledFor: ScheduledForInputSchema.nullable().optional(),
    startTime: StartTimeInputSchema.nullable().optional(),
    dueAt: DueAtInputSchema.nullable().optional(),
    estimatedMinutes: EstimatedMinutesSchema.nullable().optional(),
    daySlot: DaySlotSchema.nullable().optional(),
    completedAt: IsoTimestampSchema.nullable().optional(),
    archivedAt: IsoTimestampSchema.nullable().optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Bulk update patch must specify at least one field",
  });
export type BulkUpdateItemPatch = z.infer<typeof BulkUpdateItemPatchSchema>;

export const BulkUpdateItemsInputSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  patch: BulkUpdateItemPatchSchema,
  spaceId: z.string().nullable().optional(),
});
export type BulkUpdateItemsInput = z.infer<typeof BulkUpdateItemsInputSchema>;

export const BulkDeleteItemsInputSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  spaceId: z.string().nullable().optional(),
});
export type BulkDeleteItemsInput = z.infer<typeof BulkDeleteItemsInputSchema>;

export const BulkItemsRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update"),
    ids: z.array(z.string().min(1)).min(1).max(200),
    patch: BulkUpdateItemPatchSchema,
    spaceId: z.string().nullable().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    ids: z.array(z.string().min(1)).min(1).max(200),
    spaceId: z.string().nullable().optional(),
  }),
]);
export type BulkItemsRequest = z.infer<typeof BulkItemsRequestSchema>;

export const BulkUpdateItemsResultSchema = z.object({
  batchId: z.string(),
  updatedCount: z.number().int().min(0),
  affectedSubtasks: z.number().int().min(0).optional(),
  movedPagesCount: z.number().int().min(0).optional(),
  droppedLabels: z.array(z.string()).optional(),
  droppedCycles: z.array(z.string()).optional(),
  droppedProjects: z.array(z.string()).optional(),
  detachedParents: z.array(z.string()).optional(),
  archivedCanceledCount: z.number().int().min(0).optional(),
  endedRepeatCount: z.number().int().min(0).optional(),
  openSubtaskIds: z.array(z.string()).optional(),
});
export type BulkUpdateItemsResult = z.infer<typeof BulkUpdateItemsResultSchema>;

export const BulkDeleteItemsResultSchema = z.object({
  batchId: z.string(),
  deletedCount: z.number().int().min(0),
});
export type BulkDeleteItemsResult = z.infer<typeof BulkDeleteItemsResultSchema>;

export const ArchiveDoneAgeSchema = z.enum(["week", "month", "three_months", "all"]);
export type ArchiveDoneAge = z.infer<typeof ArchiveDoneAgeSchema>;

export const ArchiveDoneItemsInputSchema = z.object({
  spaceId: z.string().min(1),
  statusId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  olderThan: ArchiveDoneAgeSchema,
  dateKey: DateKeySchema.optional(),
});
export type ArchiveDoneItemsInput = z.infer<typeof ArchiveDoneItemsInputSchema>;

export const ArchiveDoneItemsPreviewSchema = z.object({
  spaceId: z.string(),
  statusId: z.string(),
  statusName: z.string(),
  projectId: z.string().nullable().optional(),
  dateKey: DateKeySchema,
  counts: z.object({
    week: z.number().int().min(0),
    month: z.number().int().min(0),
    three_months: z.number().int().min(0),
    all: z.number().int().min(0),
  }),
  cutoffs: z.object({
    week: DateKeySchema,
    month: DateKeySchema,
    three_months: DateKeySchema,
  }),
  hasMarkdownFolder: z.boolean(),
});
export type ArchiveDoneItemsPreview = z.infer<typeof ArchiveDoneItemsPreviewSchema>;

export const ArchiveDoneItemsResultSchema = z.object({
  batchId: z.string(),
  archivedCount: z.number().int().min(0),
  affectedSubtasks: z.number().int().min(0).optional(),
});
export type ArchiveDoneItemsResult = z.infer<typeof ArchiveDoneItemsResultSchema>;

// ---------------------------------------------------------------------------
// Reusable Space Item Templates (with Atomic Subtask Checklists)
// ---------------------------------------------------------------------------

export const MAX_SPACE_ITEM_TEMPLATES = 20;
export const MAX_TEMPLATE_SUBTASKS = 25;

export const SpaceItemTemplateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(20_000).default(""),
  priority: ItemPrioritySchema.default("none"),
  labelIds: z.array(z.string().min(1)).max(20).default([]),
  subtasks: z.array(z.string().trim().min(1).max(240)).max(MAX_TEMPLATE_SUBTASKS).default([]),
});
export type SpaceItemTemplate = z.infer<typeof SpaceItemTemplateSchema>;

export const SpaceItemTemplatesArraySchema = z
  .array(SpaceItemTemplateSchema)
  .max(MAX_SPACE_ITEM_TEMPLATES)
  .refine(
    (list) => new Set(list.map((t) => t.id)).size === list.length,
    "Space item template IDs must be unique within a Space",
  );

export const CreateSpaceItemTemplateInputSchema = z.object({
  spaceId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(20_000).optional(),
  priority: ItemPrioritySchema.optional(),
  labelIds: z.array(z.string().min(1)).max(20).optional(),
  subtasks: z.array(z.string().trim().min(1).max(240)).max(MAX_TEMPLATE_SUBTASKS).optional(),
});
export type CreateSpaceItemTemplateInput = z.infer<typeof CreateSpaceItemTemplateInputSchema>;

export const UpdateSpaceItemTemplateInputSchema = z.object({
  spaceId: z.string().min(1),
  templateId: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().max(20_000).optional(),
  priority: ItemPrioritySchema.optional(),
  labelIds: z.array(z.string().min(1)).max(20).optional(),
  subtasks: z.array(z.string().trim().min(1).max(240)).max(MAX_TEMPLATE_SUBTASKS).optional(),
});
export type UpdateSpaceItemTemplateInput = z.infer<typeof UpdateSpaceItemTemplateInputSchema>;

export const DeleteSpaceItemTemplateInputSchema = z.object({
  spaceId: z.string().min(1),
  templateId: z.string().min(1),
});
export type DeleteSpaceItemTemplateInput = z.infer<typeof DeleteSpaceItemTemplateInputSchema>;

export const InstantiateItemTemplateInputSchema = z.object({
  spaceId: z.string().min(1),
  templateId: z.string().min(1),
  title: z.string().trim().min(1).max(240).optional(),
  statusId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  cycleId: z.string().nullable().optional(),
  scheduledFor: ScheduledForInputSchema.nullable().optional(),
  dueAt: DueAtInputSchema.nullable().optional(),
  waitingOn: WaitingOnSchema.nullable().optional(),
  waitingNote: z.string().max(500).nullable().optional(),
});
export type InstantiateItemTemplateInput = z.infer<typeof InstantiateItemTemplateInputSchema>;

export const InstantiateItemTemplateResultSchema = z.object({
  item: ItemSchema,
  subtasks: z.array(ItemSchema),
  batchId: z.string(),
  skippedLabelIds: z.array(z.string()),
});
export type InstantiateItemTemplateResult = z.infer<typeof InstantiateItemTemplateResultSchema>;

export const MAX_DUPLICATE_SUBTASKS = 25;

export const DuplicateItemInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1).max(240).optional(),
  includeSubtasks: z.boolean().default(true),
  scheduledFor: ScheduledForInputSchema.nullable().optional(),
});
export type DuplicateItemInput = z.infer<typeof DuplicateItemInputSchema>;

export const DuplicateItemResultSchema = z.object({
  item: ItemSchema,
  subtasks: z.array(ItemSchema),
  batchId: z.string(),
  truncatedSubtaskCount: z.number().int().min(0),
});
export type DuplicateItemResult = z.infer<typeof DuplicateItemResultSchema>;

// ---------------------------------------------------------------------------
// Pages (Docs & Dated Daily Logs)
// ---------------------------------------------------------------------------

export const PageKindSchema = z.enum(["doc", "daily_log"]);
export type PageKind = z.infer<typeof PageKindSchema>;

export const PageSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  kind: PageKindSchema,
  dateKey: DateKeySchema.nullable(),
  title: z.string(),
  contentMd: z.string(),
  linkedItemId: z.string().nullable(),
  version: z.number().int(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Page = z.infer<typeof PageSchema>;

export const CreatePageInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  spaceId: z.string().nullable().optional(),
  kind: PageKindSchema.optional(),
  dateKey: DateKeySchema.nullable().optional(),
  title: z.string().trim().min(1).max(200),
  contentMd: z.string().optional(),
  linkedItemId: z.string().nullable().optional(),
});
export type CreatePageInput = z.infer<typeof CreatePageInputSchema>;

export const UpdatePageInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  contentMd: z.string().optional(),
  mode: z.enum(["replace", "append", "patch"]).optional(),
  find: z.string().min(1).optional(),
  replaceWith: z.string().optional(),
  everywhere: z.boolean().optional(),
  spaceId: z.string().nullable().optional(),
  linkedItemId: z.string().nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
  refactorWikiLinks: z.boolean().optional(),
  /** Set by the editor while someone types: these saves share an entry in the page's history. */
  autosave: z.boolean().optional(),
});
export type UpdatePageInput = z.infer<typeof UpdatePageInputSchema>;

export const SkipOccurrenceInputSchema = z.object({
  id: z.string().min(1),
  expectedVersion: z.number().int().positive().optional(),
});
export type SkipOccurrenceInput = z.infer<typeof SkipOccurrenceInputSchema>;

export const UpsertDailyLogInputSchema = z.object({
  dateKey: DateKeySchema,
  spaceId: z.string().nullable().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  /** Omit to open an existing daily log without overwriting its saved content. */
  contentMd: z.string().optional(),
  /** "append" safely appends below existing content instead of replacing it (required for Standing Order auto-approval). */
  mode: z.enum(["replace", "append", "patch"]).optional(),
  find: z.string().min(1).optional(),
  replaceWith: z.string().optional(),
  everywhere: z.boolean().optional(),
  /** 0: only if there is no log for this day yet. */
  expectedVersion: z.number().int().nonnegative().optional(),
  /** As in `UpdatePageInputSchema`. */
  autosave: z.boolean().optional(),
});
export type UpsertDailyLogInput = z.infer<typeof UpsertDailyLogInputSchema>;

export const PageRevisionSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  version: z.number().int(),
  title: z.string(),
  contentMd: z.string(),
  actorType: z.enum(["user", "agent", "system"]),
  actorId: z.string(),
  createdAt: z.string(),
});
export type PageRevision = z.infer<typeof PageRevisionSchema>;

// ---------------------------------------------------------------------------
// Today Rollover & Daily Summary
// ---------------------------------------------------------------------------

export const RolloverActionSchema = z.enum(["today", "tomorrow", "later", "drop"]);
export type RolloverAction = z.infer<typeof RolloverActionSchema>;

export const RolloverItemInputSchema = z.object({
  id: z.string().min(1),
  action: RolloverActionSchema,
  dateKey: DateKeySchema.optional(),
});
export type RolloverItemInput = z.infer<typeof RolloverItemInputSchema>;

export const WelcomeBackActionSchema = z.enum(["keep_today", "park_later", "drop_all"]);
export type WelcomeBackAction = z.infer<typeof WelcomeBackActionSchema>;

export const WelcomeBackClearInputSchema = z.object({
  action: WelcomeBackActionSchema,
  dateKey: DateKeySchema.optional(),
  itemIds: z.array(z.string().min(1)).max(200).optional(),
});
export type WelcomeBackClearInput = z.infer<typeof WelcomeBackClearInputSchema>;

export const TodayReorderItemsInputSchema = z.object({
  dateKey: DateKeySchema.optional(),
  moves: z
    .array(
      z.object({
        id: z.string().min(1),
        position: OrderKeySchema,
        /** For an item that also goes to another time of the day. */
        daySlot: DaySlotSchema.nullable().optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type TodayReorderItemsInput = z.infer<typeof TodayReorderItemsInputSchema>;

export const AnsweredByUserKindSchema = z.enum(["answer", "changes", "approved"]);
export type AnsweredByUserKind = z.infer<typeof AnsweredByUserKindSchema>;

export const AnsweredByUserItemSchema = z.object({
  itemId: z.string(),
  title: z.string(),
  spaceId: z.string().nullable(),
  kind: AnsweredByUserKindSchema,
  question: z.string().nullable(),
  answer: z.string(),
  answeredAt: z.string(),
});
export type AnsweredByUserItem = z.infer<typeof AnsweredByUserItemSchema>;

export const LatestUserAnswerSchema = z.object({
  commentId: z.string(),
  kind: AnsweredByUserKindSchema,
  question: z.string().nullable(),
  answer: z.string(),
  answeredAt: z.string(),
});
export type LatestUserAnswer = z.infer<typeof LatestUserAnswerSchema>;

export const UpcomingProjectTargetSchema = z.object({
  spaceId: z.string(),
  spaceName: z.string(),
  spaceSlug: z.string(),
  spaceColor: z.string(),
  projectId: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  projectSlug: z.string().nullable().optional(),
  projectColor: z.string().nullable().optional(),
  projectStatus: z.enum(["planned", "active", "paused", "done", "canceled"]).nullable().optional(),
  targetDate: DateKeySchema,
  doneItems: z.number().int().min(0),
  totalItems: z.number().int().min(0),
  openItems: z.number().int().min(0),
  dueAfterTargetCount: z.number().int().min(0),
});
export type UpcomingProjectTarget = z.infer<typeof UpcomingProjectTargetSchema>;

export const TodaySummarySchema = z.object({
  dateKey: DateKeySchema,
  needsMeItems: z.array(ItemSchema),
  needsMeTotal: z.number().int().min(0).optional(),
  dueItems: z.array(ItemSchema).optional(),
  dueTotal: z.number().int().min(0).optional(),
  overdueCount: z.number().int().min(0).optional(),
  rolloverItems: z.array(ItemSchema),
  rolloverTotal: z.number().int().min(0).optional(),
  scheduledItems: z.array(ItemSchema),
  scheduledTotal: z.number().int().min(0).optional(),
  scheduledOpenTotal: z.number().int().min(0).optional(),
  scheduledDoneTotal: z.number().int().min(0).optional(),
  waitingOnAgentItems: z.array(ItemSchema),
  waitingOnAgentTotal: z.number().int().min(0).optional(),
  unreadAnswerItemIds: z.array(z.string()).optional(),
  laterCount: z.number().int(),
  upcomingProjects: z.array(UpcomingProjectTargetSchema).optional(),
  activeBlockerCounts: z.record(z.string(), z.number().int().min(0)).optional(),
  activeBlockingCounts: z.record(z.string(), z.number().int().min(0)).optional(),
  subtaskCounts: z.record(z.string(), SubtaskCountSchema).optional(),
});
export type TodaySummary = z.infer<typeof TodaySummarySchema>;

export const FocusSessionStatusSchema = z.enum(["running", "paused", "completed", "canceled"]);
export type FocusSessionStatus = z.infer<typeof FocusSessionStatusSchema>;

export const FocusSessionSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  itemId: z.string().nullable(),
  label: z.string(),
  plannedMinutes: z.number().int().min(1).max(240).nullable(),
  actualMinutes: z.number().int().min(0),
  status: FocusSessionStatusSchema,
  dateKey: DateKeySchema,
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  pausedMs: z.number().int().min(0),
  checkedInAt: z.string().nullable(),
  note: z.string(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FocusSession = z.infer<typeof FocusSessionSchema>;

export const StartFocusSessionInputSchema = z.object({
  itemId: z.string().min(1).nullable().optional(),
  spaceId: z.string().min(1).nullable().optional(),
  label: z.string().trim().max(200).optional(),
  plannedMinutes: z.number().int().min(1).max(240).nullable().default(25),
});
export type StartFocusSessionInput = z.infer<typeof StartFocusSessionInputSchema>;

export const CompleteFocusSessionInputSchema = z.object({
  id: z.string().min(1),
  actualMinutes: z.number().int().min(1).max(240).optional(),
  note: z.string().max(500).optional(),
});
export type CompleteFocusSessionInput = z.infer<typeof CompleteFocusSessionInputSchema>;

export const LogManualFocusSessionInputSchema = z.object({
  itemId: z.string().min(1).nullable().optional(),
  spaceId: z.string().min(1).nullable().optional(),
  label: z.string().trim().max(200).optional(),
  actualMinutes: z.number().int().min(1).max(240),
  dateKey: DateKeySchema.optional(),
  note: z.string().max(500).optional(),
});
export type LogManualFocusSessionInput = z.infer<typeof LogManualFocusSessionInputSchema>;

export const UpdateFocusSessionInputSchema = z.object({
  actualMinutes: z.number().int().min(1).max(240).optional(),
  dateKey: DateKeySchema.optional(),
  itemId: z.string().min(1).nullable().optional(),
  spaceId: z.string().min(1).nullable().optional(),
  label: z.string().trim().max(200).optional(),
  note: z.string().max(500).optional(),
});
export type UpdateFocusSessionInput = z.infer<typeof UpdateFocusSessionInputSchema>;

export const ItemFocusSummarySchema = z.object({
  itemId: z.string(),
  totalMinutes: z.number().int().min(0),
  completedCount: z.number().int().min(0),
  sessions: z.array(FocusSessionSchema),
});
export type ItemFocusSummary = z.infer<typeof ItemFocusSummarySchema>;

export const EveningDraftSchema = z.object({
  dateKey: DateKeySchema,
  completedItems: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      spaceName: z.string().nullable(),
    }),
  ),
  completedHabits: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
    }),
  ),
  agentHighlights: z.array(
    z.object({
      actorId: z.string(),
      summary: z.string(),
    }),
  ),
  carryingForward: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
    }),
  ),
  focusSummary: z.object({
    sessionCount: z.number().int().min(0),
    totalMinutes: z.number().int().min(0),
    sessions: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        minutes: z.number().int().min(0),
      }),
    ),
  }),
  draftMd: z.string(),
});
export type EveningDraft = z.infer<typeof EveningDraftSchema>;

// ---------------------------------------------------------------------------
// Habits. What counts is the week, so missing a day is fine.
// ---------------------------------------------------------------------------

export const HabitTargetHistoryEntrySchema = z.object({
  fromWeek: DateKeySchema.nullable(),
  targetPerWeek: z.number().int().min(1).max(7),
});
export type HabitTargetHistoryEntry = z.infer<typeof HabitTargetHistoryEntrySchema>;

export const HabitBreakSchema = z
  .object({
    from: DateKeySchema,
    to: DateKeySchema.nullable(),
  })
  .refine((b) => b.to === null || b.to >= b.from, {
    message: "Break end date must be on or after its start date",
  });
export type HabitBreak = z.infer<typeof HabitBreakSchema>;

export const MIN_HABIT_DAILY_TARGET = 0.01;
export const HabitDailyTargetSchema = z
  .number()
  .min(MIN_HABIT_DAILY_TARGET, "Daily amount must be at least 0.01")
  .max(1_000_000);
export const HabitEntryValueSchema = z.number().nonnegative().max(1_000_000);
export const HabitUnitSchema = z.string().trim().max(32);

export const HabitSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  targetPerWeek: z.number().int().min(1).max(7),
  targetHistory: z.array(HabitTargetHistoryEntrySchema).default([]),
  position: z.string().default(""),
  breaks: z.array(HabitBreakSchema).default([]),
  dailyTarget: HabitDailyTargetSchema.nullable().default(null),
  unit: HabitUnitSchema.default(""),
  color: z.string(),
  archivedAt: IsoTimestampSchema.nullable(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Habit = z.infer<typeof HabitSchema>;

export const HabitEntrySchema = z.object({
  id: z.string(),
  habitId: z.string(),
  dateKey: DateKeySchema,
  completed: z.boolean(),
  value: HabitEntryValueSchema.nullable().default(null),
  note: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HabitEntry = z.infer<typeof HabitEntrySchema>;

export const HabitDayCellSchema = z.object({
  dateKey: DateKeySchema,
  completed: z.boolean(),
  value: HabitEntryValueSchema.nullable().optional(),
  note: z.string().optional(),
  onBreak: z.boolean().optional(),
});
export type HabitDayCell = z.infer<typeof HabitDayCellSchema>;

/** A habit, and how it is going. A week is from Monday to Sunday. */
export const HabitWithProgressSchema = z.object({
  habit: HabitSchema,
  completedToday: z.boolean(),
  /** On how many days of this week it was done. */
  completedThisWeek: z.number().int(),
  /** Effective days needed this week (accounting for first-week share and breaks). */
  targetThisWeek: z.number().int().min(0).max(7).optional(),
  /** How many days can still go by without it this week. Null once that no longer matters. */
  daysToSpare: z.number().int().nullable(),
  /** Weeks that met the goal. This one only counts once it does. */
  weeksInARow: z.number().int(),
  mostWeeksInARow: z.number().int(),
  totalCompletions: z.number().int(),
  /** True when the target date falls inside an active break on this habit. */
  onBreak: z.boolean().optional(),
  /** Active break covering the target date, if any. */
  activeBreak: HabitBreakSchema.nullable().optional(),
  /** Numeric amount logged on the target day (present for numeric habits). */
  valueToday: HabitEntryValueSchema.optional(),
  /** Sum of numeric amounts logged this week up to the target day. */
  totalThisWeek: HabitEntryValueSchema.optional(),
  /** Sum of numeric amounts logged in the previous Monday–Sunday week. */
  totalLastWeek: HabitEntryValueSchema.optional(),
  /** All-time sum of numeric amounts logged up to the target day. */
  totalValue: HabitEntryValueSchema.optional(),
  /** The last two weeks, with today at the end. */
  recentDays: z.array(HabitDayCellSchema),
  /** Logged days within an explicitly requested `[from, to]` range (completed, valued, or with a note). */
  rangeDays: z.array(HabitDayCellSchema).optional(),
});
export type HabitWithProgress = z.infer<typeof HabitWithProgressSchema>;

export const MAX_HABIT_HISTORY_DAYS = 371; // A year of whole weeks

export const HabitHistoryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(MAX_HABIT_HISTORY_DAYS).optional(),
  date: DateKeySchema.optional(),
});

export const CreateHabitInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  spaceId: z.string().nullable().optional(),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(400).optional(),
  targetPerWeek: z.number().int().min(1).max(7).optional(),
  targetHistory: z.array(HabitTargetHistoryEntrySchema).max(520).optional(),
  position: OrderKeySchema.optional(),
  breaks: z.array(HabitBreakSchema).max(200).optional(),
  dailyTarget: HabitDailyTargetSchema.nullable().optional(),
  unit: HabitUnitSchema.optional(),
  color: z.string().trim().min(1).max(32).optional(),
});
export type CreateHabitInput = z.infer<typeof CreateHabitInputSchema>;

export const UpdateHabitInputSchema = z.object({
  spaceId: z.string().nullable().optional(),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
  targetPerWeek: z.number().int().min(1).max(7).optional(),
  position: OrderKeySchema.optional(),
  breaks: z.array(HabitBreakSchema).max(200).optional(),
  dailyTarget: HabitDailyTargetSchema.nullable().optional(),
  unit: HabitUnitSchema.optional(),
  color: z.string().trim().min(1).max(32).optional(),
  archivedAt: IsoTimestampSchema.nullable().optional(),
});
export type UpdateHabitInput = z.infer<typeof UpdateHabitInputSchema>;

export const ReorderHabitsInputSchema = z.object({
  spaceId: z.string().nullable().optional(),
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate habit IDs are not allowed"),
});
export type ReorderHabitsInput = z.infer<typeof ReorderHabitsInputSchema>;

export const SetHabitsBreakInputSchema = z
  .object({
    habitIds: z.array(z.string().min(1)).min(1).max(500).optional(),
    spaceId: z.string().nullable().optional(),
    action: z.enum(["start", "end"]),
    from: DateKeySchema.optional(),
    to: DateKeySchema.nullable().optional(),
  })
  .refine((v) => !v.from || !v.to || v.to >= v.from, {
    message: "Break end date must be on or after its start date",
  });
export type SetHabitsBreakInput = z.infer<typeof SetHabitsBreakInputSchema>;

export const LogHabitInputSchema = z
  .object({
    habitId: z.string().min(1),
    dateKey: DateKeySchema,
    /** Optional list of dates (up to 31) to log together in one undoable batch. */
    dateKeys: z.array(DateKeySchema).min(1).max(31).optional(),
    completed: z.boolean().optional(),
    value: HabitEntryValueSchema.nullable().optional(),
    note: z.string().max(300).optional(),
  })
  .refine(
    (v) => v.completed !== undefined || v.value !== undefined || v.note !== undefined,
    "Provide completed, value, or note",
  );
export type LogHabitInput = z.infer<typeof LogHabitInputSchema>;

export const ListHabitsQuerySchema = z.object({
  date: DateKeySchema.optional(),
  spaceId: z.string().optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  archivedOnly: z.enum(["true", "false"]).optional(),
  from: DateKeySchema.optional(),
  to: DateKeySchema.optional(),
});

// ---------------------------------------------------------------------------
// Append-Only Event Log (Patch-Based Undo/Redo) & Proposals
// ---------------------------------------------------------------------------

export const ActorTypeSchema = z.enum(["user", "agent", "system"]);
export type ActorType = z.infer<typeof ActorTypeSchema>;

export const ActorSchema = z.object({
  type: ActorTypeSchema,
  id: z.string(),
});
export type Actor = z.infer<typeof ActorSchema>;

/**
 * How `patchBefore` and `patchAfter` hold a page's text: only the part that changed, with a hash of
 * the whole text to tell whether it changed again since. Older events hold the whole text.
 */
export interface TextEdit {
  /** Where `text` starts in the whole text. */
  at: number;
  text: string;
  /** SHA-256 of the whole text, in hex. */
  sha256: string;
}

export const EventLogEntrySchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  batchId: z.string().nullable(),
  actorType: ActorTypeSchema,
  actorId: z.string(),
  threadId: z.string().nullable(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  summary: z.string(),
  patchBefore: z.record(z.string(), z.unknown()).nullable(),
  patchAfter: z.record(z.string(), z.unknown()).nullable(),
  undoesSeq: z.number().int().nullable(),
  isUndone: z.boolean(),
  undoable: z.boolean(),
  /** True when a human permanently erased this entry's stored text/details from history. */
  redacted: z.boolean().optional(),
  schemaVersion: z.number().int(),
  createdAt: z.string(),
});
export type EventLogEntry = z.infer<typeof EventLogEntrySchema>;

/** What a change does to one field, in words. */
export const FieldChangeSchema = z.object({
  field: z.string(),
  label: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});
export type FieldChange = z.infer<typeof FieldChangeSchema>;

/** A change as the History page shows it. */
export const HistoryEntrySchema = EventLogEntrySchema.omit({
  patchBefore: true,
  patchAfter: true,
}).extend({
  /** Empty when the summary says it all, as it does for something new. */
  changes: z.array(FieldChangeSchema),
  /** Parent item title when this entry is about a subtask. */
  parentTitle: z.string().nullable().optional(),
  /** Whether the underlying event still holds stored patch details that can be removed from history. */
  hasDetails: z.boolean().optional(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const SlimEventNotificationSchema = z.object({
  seq: z.number().int(),
  id: z.string(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  summary: z.string(),
  actorType: ActorTypeSchema,
  createdAt: z.string(),
});
export type SlimEventNotification = z.infer<typeof SlimEventNotificationSchema>;

/** Something that people should hear about right away, whatever they are doing. */
export interface Alert {
  id: string;
  /** What it is about, such as "item:" and an ID. A newer one takes the place of this one. */
  topic: string;
  title: string;
  text: string;
  /** Null for a request or morning summary, which opens another page instead of one item. */
  itemId: string | null;
  spaceId: string | null;
  /** Optional app route to open on click when there is no specific item (e.g. "/today"). */
  route?: "/today" | "/agents";
}

export const ProposalStatusSchema = z.enum([
  "pending",
  "approved",
  "executed",
  "rejected",
  "failed",
  "expired",
]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const CreateProposalInputSchema = z.object({
  spaceId: z.string().nullable().optional(),
  threadId: z.string().max(120).nullable().optional(),
  kind: z.string().trim().min(1).max(64).default("command"),
  commandId: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  payload: z.record(z.string(), z.unknown()).default({}),
  requestedBy: z.string().trim().min(1).max(80).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).nullable().optional(),
  tainted: z.boolean().optional(),
  basedOnItemId: z.string().trim().min(1).max(120).nullable().optional(),
});
export type CreateProposalInput = z.infer<typeof CreateProposalInputSchema>;

export const ProposalSchema = z.object({
  id: z.string(),
  spaceId: z.string().nullable(),
  threadId: z.string().nullable(),
  kind: z.string(),
  commandId: z.string(),
  title: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: ProposalStatusSchema,
  requestedBy: z.string(),
  resolvedBy: z.string().nullable(),
  idempotencyKey: z.string().nullable(),
  tainted: z.boolean(),
  basedOnItemId: z.string().nullable().optional(),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

export const ProposalAffectedItemSchema = z.object({
  id: z.string(),
  /** Null when the item no longer exists, in which case approving the proposal fails. */
  title: z.string().nullable(),
  /** Where the item sits and when it is planned, e.g. "Work · In Progress · scheduled today". */
  context: z.string().nullable(),
});
export type ProposalAffectedItem = z.infer<typeof ProposalAffectedItemSchema>;

/** The items a proposal reaches beyond a single named target. */
export const ProposalAffectedSchema = z.object({
  /** What approving does to them, e.g. "Deletes 2 items and 3 subtasks". */
  label: z.string(),
  /** How many items are reached. Can be more than `items` lists. */
  total: z.number().int().min(0),
  items: z.array(ProposalAffectedItemSchema),
});
export type ProposalAffected = z.infer<typeof ProposalAffectedSchema>;

export const ProposalDiffActionSchema = z.enum(PROPOSAL_DIFF_ACTIONS);

export const ProposalTextDiffSchema = z.object({
  field: z.string(),
  label: z.string(),
  summary: z.string(),
  before: z.string(),
  after: z.string(),
  truncated: z.boolean().optional(),
});
export type ProposalTextDiff = z.infer<typeof ProposalTextDiffSchema>;

export const ProposalBasedOnSchema = z.object({
  itemId: z.string(),
  /** Null when the source item no longer exists. */
  title: z.string().nullable(),
  /** Sender display or address when the source item came from email. */
  sender: z.string().nullable().optional(),
  /** Short plain-text excerpt of what the source item or email says. */
  snippet: z.string().nullable().optional(),
});
export type ProposalBasedOn = z.infer<typeof ProposalBasedOnSchema>;

export const ProposalFullTextSchema = z.object({
  field: z.string(),
  label: z.string(),
  caption: z.string().optional(),
  text: z.string(),
});
export type ProposalFullText = z.infer<typeof ProposalFullTextSchema>;

export const ProposalPlanSubtaskSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  priority: z.string().nullable(),
  scheduledFor: z.string().nullable(),
  dueOn: z.string().nullable(),
  blockedByKeys: z.array(z.string()),
  existingBlockedByTitles: z.array(z.string()),
});
export type ProposalPlanSubtask = z.infer<typeof ProposalPlanSubtaskSchema>;

export const ProposalPlanItemSchema = z.object({
  key: z.string(),
  title: z.string(),
  spaceName: z.string().nullable(),
  statusName: z.string().nullable(),
  description: z.string().nullable().optional(),
  priority: z.string().nullable(),
  scheduledFor: z.string().nullable(),
  dueOn: z.string().nullable(),
  blockedByKeys: z.array(z.string()),
  existingBlockedByTitles: z.array(z.string()),
  subtasks: z.array(ProposalPlanSubtaskSchema),
});
export type ProposalPlanItem = z.infer<typeof ProposalPlanItemSchema>;

export const ProposalPlanSchema = z.object({
  spaceName: z.string().nullable(),
  totalItems: z.number().int().min(0),
  items: z.array(ProposalPlanItemSchema),
});
export type ProposalPlan = z.infer<typeof ProposalPlanSchema>;

export const ProposalDiffSummarySchema = z.object({
  entityType: z.enum([
    "item",
    "page",
    "space",
    "project",
    "status",
    "template",
    "label",
    "cycle",
    "habit",
    "field",
    "workspace",
  ]),
  entityId: z.string().nullable(),
  /** Null with an `entityId` means the target no longer exists. */
  entityTitle: z.string().nullable(),
  /** Optional scope qualification for the headline, e.g. "in Band" or "in all Spaces". */
  entityScope: z.string().nullable().optional(),
  action: ProposalDiffActionSchema,
  fields: z.array(FieldChangeSchema),
  affected: ProposalAffectedSchema.optional(),
  notes: z.array(z.string()).optional(),
  /** Full before/after text diffs for human approval cards (omitted from agent responses). */
  textDiffs: z.array(ProposalTextDiffSchema).optional(),
  /** Full unclipped text blocks shown plainly on human approval cards (such as Space agent instructions). */
  fullTexts: z.array(ProposalFullTextSchema).optional(),
  /** Ordered editable plan preview for `items.create_plan` proposals. */
  plan: ProposalPlanSchema.optional(),
  /** Source item (such as an email) that prompted the proposal (omitted from agent responses). */
  basedOn: ProposalBasedOnSchema.optional(),
  /** True when the target changed since the agent read it (expectedVersion mismatch). */
  stale: z.boolean().optional(),
});
export type ProposalDiffSummary = z.infer<typeof ProposalDiffSummarySchema>;

export const ApproveSafeProposalsInputSchema = z.object({
  proposalIds: z.array(z.string().min(1)).min(1).max(50),
  spaceId: z.string().nullable().optional(),
});
export type ApproveSafeProposalsInput = z.infer<typeof ApproveSafeProposalsInputSchema>;

export const ApproveSafeProposalsResultSchema = z.object({
  batchId: z.string().nullable(),
  executed: z.array(ProposalSchema),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  failed: z.array(z.object({ id: z.string(), error: z.string() })),
});
export type ApproveSafeProposalsResult = z.infer<typeof ApproveSafeProposalsResultSchema>;

// ---------------------------------------------------------------------------
// Standing Orders (Safe Human-Authored Auto-Approval Rules for Agent Proposals)
// ---------------------------------------------------------------------------

export const StandingOrderCommandIdSchema = z.enum(STANDING_ORDER_ALLOWED_COMMANDS);

export const StandingOrderSchema = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  commandId: StandingOrderCommandIdSchema,
  spaceId: z.string().nullable(),
  actorId: z.string().nullable(),
  maxPerHour: z.number().int().min(1).max(200),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StandingOrder = z.infer<typeof StandingOrderSchema>;

export const StandingOrderStatsSchema = z.object({
  lastHourCount: z.number().int().min(0),
  last24hCount: z.number().int().min(0),
  totalApproved: z.number().int().min(0),
  lastTriggeredAt: z.string().nullable(),
});
export type StandingOrderStats = z.infer<typeof StandingOrderStatsSchema>;

export const CreateStandingOrderInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  commandId: StandingOrderCommandIdSchema,
  spaceId: z.string().trim().min(1).nullable().optional(),
  actorId: z.string().trim().min(1).max(80).nullable().optional(),
  maxPerHour: z.number().int().min(1).max(200).default(20),
  enabled: z.boolean().default(true),
});
export type CreateStandingOrderInput = z.infer<typeof CreateStandingOrderInputSchema>;

export const UpdateStandingOrderInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  commandId: StandingOrderCommandIdSchema.optional(),
  spaceId: z.string().trim().min(1).nullable().optional(),
  actorId: z.string().trim().min(1).max(80).nullable().optional(),
  maxPerHour: z.number().int().min(1).max(200).optional(),
});
export type UpdateStandingOrderInput = z.infer<typeof UpdateStandingOrderInputSchema>;

// ---------------------------------------------------------------------------
// Unified Command Registry Descriptors
// ---------------------------------------------------------------------------

export const CommandOwnerSchema = z.union([z.literal("core"), ModuleIdSchema]);
export type CommandOwner = z.infer<typeof CommandOwnerSchema>;

export const CommandDescriptorSchema = z.object({
  id: z.string(),
  owner: CommandOwnerSchema,
  title: z.string(),
  description: z.string(),
  mutation: z.boolean(),
  undoable: z.boolean(),
});
export type CommandDescriptor = z.infer<typeof CommandDescriptorSchema>;

// ---------------------------------------------------------------------------
// Query Parameter & Search / Bootstrap Payloads
// ---------------------------------------------------------------------------

export const BatchUndoSkippedItemSchema = z.object({
  id: z.string(),
  entityType: z.string(),
  title: z.string(),
  reason: z.string(),
  spaceId: z.string().nullable().optional(),
  fields: z.array(z.string()).optional(),
  partiallyReverted: z.boolean().optional(),
});
export type BatchUndoSkippedItem = z.infer<typeof BatchUndoSkippedItemSchema>;

export const UndoBatchPreviewSchema = z.object({
  batchId: z.string(),
  totalCount: z.number().int().min(0),
  undoableCount: z.number().int().min(0),
  alreadyRevertedCount: z.number().int().min(0),
  skipped: z.array(BatchUndoSkippedItemSchema),
  keptCreated: z.array(BatchUndoSkippedItemSchema),
});
export type UndoBatchPreview = z.infer<typeof UndoBatchPreviewSchema>;

export const UndoBatchResultSchema = UndoBatchPreviewSchema.extend({
  undoBatchId: z.string().nullable(),
  undoneCount: z.number().int().min(0),
  events: z.array(EventLogEntrySchema),
});
export type UndoBatchResult = z.infer<typeof UndoBatchResultSchema>;

export const BatchCommentSummarySchema = z.object({
  commentId: z.string(),
  itemId: z.string(),
  itemTitle: z.string(),
  body: z.string(),
});
export type BatchCommentSummary = z.infer<typeof BatchCommentSummarySchema>;

export const BatchEventEntrySchema = EventLogEntrySchema.extend({
  /** Human-readable field diffs (same as History). */
  changes: z.array(FieldChangeSchema).optional(),
  /** Parent item title when this entry is about a subtask. */
  parentTitle: z.string().nullable().optional(),
  /** Live Space ID for entities like pages so clicking opens them in the right Space. */
  spaceId: z.string().nullable().optional(),
  /** Active undo event ID when this change is currently undone, enabling single-change Redo. */
  undoEventId: z.string().nullable().optional(),
});
export type BatchEventEntry = z.infer<typeof BatchEventEntrySchema>;

export const AgentBatchSummarySchema = z.object({
  batchId: z.string(),
  actorType: ActorTypeSchema,
  actorId: z.string(),
  threadId: z.string().nullable(),
  eventCount: z.number().int(),
  undoableCount: z.number().int(),
  redoableCount: z.number().int(),
  isFullyUndone: z.boolean(),
  summary: z.string(),
  firstCreatedAt: z.string(),
  lastCreatedAt: z.string(),
  events: z.array(BatchEventEntrySchema),
  /** True when `events` was capped to keep large batch lists responsive (full list is in History). */
  eventsTruncated: z.boolean().optional(),
  undoPreview: UndoBatchPreviewSchema.optional(),
  /** Comments written by an agent on items it finished in the same batch, shown under What agents did. */
  comments: z.array(BatchCommentSummarySchema).optional(),
});
export type AgentBatchSummary = z.infer<typeof AgentBatchSummarySchema>;

export const BackupInvalidReasonSchema = z.enum(["empty", "invalid"]);
export type BackupInvalidReason = z.infer<typeof BackupInvalidReasonSchema>;

export const BackupSourceSchema = z.enum(["local", "offsite", "folder"]);
export type BackupSource = z.infer<typeof BackupSourceSchema>;

export const NotBroughtAlongFeatureSchema = z.enum(["email", "t3", "mirror", "backup_copies"]);
export type NotBroughtAlongFeature = z.infer<typeof NotBroughtAlongFeatureSchema>;

export const BackupInfoSchema = z.object({
  filename: z.string(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
  /** True when the backup file is password-encrypted (off-site encrypted copy). */
  encrypted: z.boolean().optional(),
  /** Set when the file is 0 bytes or does not have a valid SQLite 3 (or encrypted backup) header. */
  invalidReason: BackupInvalidReasonSchema.optional(),
  /** Subfolder name identifying which computer wrote this backup copy, when inside a computer folder. */
  computerName: z.string().nullable().optional(),
  /** Where this backup lives: local backups folder, configured copies folder, or a browsed folder. */
  source: BackupSourceSchema.optional(),
  /** Unique identifier distinguishing backups that share a filename across computers or folders. */
  locationKey: z.string().optional(),
});
export type BackupInfo = z.infer<typeof BackupInfoSchema>;

/** What copies may still hold data after a permanent delete or history redaction. */
export const BackupAwarenessSchema = z.object({
  localBackups: z.array(BackupInfoSchema),
  offsiteBackupDir: z.string().nullable(),
});
export type BackupAwareness = z.infer<typeof BackupAwarenessSchema>;

export const DeleteOlderBackupsInputSchema = z
  .object({
    filenames: z.array(z.string().min(1).max(120)).min(1).max(500).optional(),
    beforeIso: IsoTimestampSchema.optional(),
    createFreshBackup: z.boolean().optional(),
  })
  .strict()
  .refine((val) => val.filenames !== undefined || val.beforeIso !== undefined, {
    message: "Provide filenames or beforeIso to select earlier local backups",
  });
export type DeleteOlderBackupsInput = z.infer<typeof DeleteOlderBackupsInputSchema>;

export const DeleteOlderBackupsResultSchema = z.object({
  deletedFilenames: z.array(z.string()),
  deletedCount: z.number().int().min(0),
  freshBackup: BackupInfoSchema.nullable(),
  remainingBackups: z.array(BackupInfoSchema),
});
export type DeleteOlderBackupsResult = z.infer<typeof DeleteOlderBackupsResultSchema>;

/** Set once the data has been replaced by a backup. */
export const LastRestoreSchema = z.object({
  at: z.string(),
  backupFilename: z.string(),
  /** Subfolder name of the computer the backup came from, if any. */
  backupComputerName: z.string().nullable().optional(),
  /** The backup holding the data from just before. Null when there was none. */
  safetyCopyFilename: z.string().nullable(),
  /** How many files beside the backup could not be read */
  failedFiles: z.number().int().min(0).optional(),
  /** Computer-local features set up in the backup that aren't set up on this computer yet. */
  notBroughtAlong: z.array(NotBroughtAlongFeatureSchema).optional(),
});
export type LastRestore = z.infer<typeof LastRestoreSchema>;

export const BrowseBackupsInputSchema = z.object({
  dir: z.string().trim().min(1).max(500),
});
export type BrowseBackupsInput = z.infer<typeof BrowseBackupsInputSchema>;

export const RestoreBackupInputSchema = z.object({
  source: BackupSourceSchema.optional(),
  computerName: z.string().max(128).nullable().optional(),
  dir: z.string().trim().max(500).optional(),
  password: z.string().min(1).max(1024).optional(),
});
export type RestoreBackupInput = z.infer<typeof RestoreBackupInputSchema>;

export const VerifyBackupInputSchema = z.object({
  source: BackupSourceSchema.optional(),
  computerName: z.string().max(128).nullable().optional(),
  dir: z.string().trim().max(500).optional(),
  password: z.string().min(1).max(1024).optional(),
});
export type VerifyBackupInput = z.infer<typeof VerifyBackupInputSchema>;

export const BackupExistingCopiesActionSchema = z.enum(["encrypt", "delete", "leave"]);
export type BackupExistingCopiesAction = z.infer<typeof BackupExistingCopiesActionSchema>;

export const EnableBackupEncryptionInputSchema = z.object({
  password: z.string().min(8).max(1024),
  existingCopies: BackupExistingCopiesActionSchema.optional(),
  dir: z.string().trim().min(1).max(500).optional(),
  computerName: z.string().trim().min(1).max(64).optional(),
  autoCopy: z.boolean().optional(),
});
export type EnableBackupEncryptionInput = z.infer<typeof EnableBackupEncryptionInputSchema>;

export const InspectUnencryptedOffsiteInputSchema = z.object({
  dir: z.string().trim().min(1).max(500).optional(),
});
export type InspectUnencryptedOffsiteInput = z.infer<typeof InspectUnencryptedOffsiteInputSchema>;

export const UnencryptedOffsiteSummarySchema = z.object({
  unencryptedBackups: z.number().int().min(0),
  unencryptedFiles: z.number().int().min(0),
});
export type UnencryptedOffsiteSummary = z.infer<typeof UnencryptedOffsiteSummarySchema>;

export const BackupEncryptionMigrationResultSchema = z.object({
  encryptedBackups: z.number().int().min(0),
  encryptedFiles: z.number().int().min(0),
  deletedBackups: z.number().int().min(0),
  deletedFiles: z.number().int().min(0),
  failed: z.array(
    z.object({
      filename: z.string(),
      error: z.string(),
    }),
  ),
});
export type BackupEncryptionMigrationResult = z.infer<typeof BackupEncryptionMigrationResultSchema>;

export const BackupDestinationKindSchema = z.enum([
  "google_drive",
  "onedrive",
  "icloud",
  "dropbox",
  "custom",
]);
export type BackupDestinationKind = z.infer<typeof BackupDestinationKindSchema>;

export const DetectedBackupDestinationSchema = z.object({
  id: z.string(),
  kind: BackupDestinationKindSchema,
  label: z.string(),
  path: z.string(),
  available: z.boolean(),
});
export type DetectedBackupDestination = z.infer<typeof DetectedBackupDestinationSchema>;

export const BackupOffsiteConfigSchema = z.object({
  dir: z.string().nullable(),
  autoCopy: z.boolean(),
  computerName: z.string().optional(),
  /** Whether copies written to the off-site folder are password-encrypted (off by default). */
  encrypt: z.boolean().optional(),
  lastSyncedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  firstErrorAt: z.string().nullable().optional(),
  hasCopies: z.boolean().optional(),
});
export type BackupOffsiteConfig = z.infer<typeof BackupOffsiteConfigSchema>;

export const UpdateBackupOffsiteConfigInputSchema = z.object({
  dir: z.string().trim().max(500).nullable().optional(),
  autoCopy: z.boolean().optional(),
  computerName: z.string().trim().min(1).max(64).optional(),
});
export type UpdateBackupOffsiteConfigInput = z.infer<typeof UpdateBackupOffsiteConfigInputSchema>;

export const BackupOffsiteSyncFailureSchema = z.object({
  filename: z.string(),
  error: z.string(),
});

export const BackupOffsiteCopyProgressSchema = z.object({
  phase: z.enum(["preparing", "backups", "files"]),
  copiedBackups: z.number().int().min(0),
  totalBackups: z.number().int().min(0),
  copiedFiles: z.number().int().min(0),
  totalFiles: z.number().int().min(0),
});
export type BackupOffsiteCopyProgress = z.infer<typeof BackupOffsiteCopyProgressSchema>;

export const BackupOffsiteSyncResultSchema = z.object({
  targetDir: z.string(),
  copied: z.array(z.string()),
  skipped: z.array(z.string()),
  /** Pictures and other files that belong to texts */
  copiedFiles: z.number().int().min(0),
  failed: z.array(BackupOffsiteSyncFailureSchema),
  syncedAt: z.string(),
  createdFolder: z.boolean().optional(),
  /** True when backups landed and attached files continue copying in the background. */
  filesInProgress: z.boolean().optional(),
  /** Live progress snapshot when files continue copying in the background. */
  copyProgress: BackupOffsiteCopyProgressSchema.nullable().optional(),
});
export type BackupOffsiteSyncResult = z.infer<typeof BackupOffsiteSyncResultSchema>;

export const BackupOffsiteStatusSchema = z.object({
  config: BackupOffsiteConfigSchema,
  destinations: z.array(DetectedBackupDestinationSchema),
  syncedFilenames: z.array(z.string()),
  /** Backups in that folder which this computer doesn't have, such as those from another computer. */
  onlyOffsite: z.array(BackupInfoSchema),
  totalLocalCount: z.number().int().min(0),
  syncedCount: z.number().int().min(0),
  /** Pictures and other files that belong to texts, and how many of them are in that folder too */
  totalFiles: z.number().int().min(0),
  totalFilesBytes: z.number().int().min(0).optional(),
  syncedFiles: z.number().int().min(0),
  destinationAccessible: z.boolean(),
  canPickFolder: z.boolean(),
  /** Live reason when the folder isn't accessible or isn't answering right now. */
  statusError: z.string().nullable().optional(),
  /** True when attached file presence could not be verified, so missing file counts must not be shown. */
  filesCountUnknown: z.boolean().optional(),
  /** Live progress when a copy into this folder is currently running. */
  copyProgress: BackupOffsiteCopyProgressSchema.nullable().optional(),
  /** True when the local private 0600 `backup.key` file is present and valid on this computer. */
  encryptionKeyPresent: z.boolean().optional(),
});
export type BackupOffsiteStatus = z.infer<typeof BackupOffsiteStatusSchema>;

// ---------------------------------------------------------------------------
// Lists & Projects inside Spaces (Space -> List [promotable to Project] -> Item -> Subtask)
// ---------------------------------------------------------------------------

export const ProjectKindSchema = z.enum(["list", "project"]);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

export const ProjectStatusSchema = z.enum(["planned", "active", "paused", "done", "canceled"]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectSettingsPatchSchema = createSafeRecordSchema("settings").superRefine(
  (val, ctx) => {
    if (Object.hasOwn(val, "leftAsItIsOn")) {
      const raw = val.leftAsItIsOn;
      if (raw !== null && raw !== undefined) {
        const parsed = DateKeySchema.safeParse(raw);
        if (!parsed.success) {
          ctx.addIssue({
            code: "custom",
            path: ["leftAsItIsOn"],
            message: "Expected YYYY-MM-DD",
          });
        }
      }
    }
  },
);

export const ProjectSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  color: z.string(),
  kind: ProjectKindSchema,
  status: ProjectStatusSchema,
  targetDate: DateKeySchema.nullable(),
  position: z.string(),
  settings: z.record(z.string(), z.unknown()),
  version: z.number().int(),
  archivedAt: IsoTimestampSchema.nullable(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectWithProgressSchema = z.object({
  project: ProjectSchema,
  openItems: z.number().int().min(0),
  doneItems: z.number().int().min(0),
  totalItems: z.number().int().min(0),
  inProgressItems: z.number().int().min(0),
  dueAfterTargetCount: z.number().int().min(0).optional(),
});
export type ProjectWithProgress = z.infer<typeof ProjectWithProgressSchema>;

export const CreateProjectInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  spaceId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(2000).optional(),
  color: z.string().trim().min(1).max(32).optional(),
  kind: ProjectKindSchema.optional(),
  status: ProjectStatusSchema.optional(),
  targetDate: DateKeySchema.nullable().optional(),
  position: OrderKeySchema.optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

export const UpdateProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(2000).optional(),
  color: z.string().trim().min(1).max(32).optional(),
  kind: ProjectKindSchema.optional(),
  status: ProjectStatusSchema.optional(),
  targetDate: DateKeySchema.nullable().optional(),
  position: OrderKeySchema.optional(),
  archivedAt: IsoTimestampSchema.nullable().optional(),
  settings: ProjectSettingsPatchSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

export const DeleteProjectInputSchema = z.object({
  id: z.string().min(1),
});
export type DeleteProjectInput = z.infer<typeof DeleteProjectInputSchema>;

export const ReorderProjectsInputSchema = z.object({
  spaceId: z.string().min(1),
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(500)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate project IDs are not allowed"),
});
export type ReorderProjectsInput = z.infer<typeof ReorderProjectsInputSchema>;

export const BootstrapSpaceProjectSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  color: z.string(),
  kind: ProjectKindSchema,
  status: ProjectStatusSchema,
  targetDate: DateKeySchema.nullable(),
  position: z.string(),
  version: z.number().int(),
  archivedAt: IsoTimestampSchema.nullable(),
  openItems: z.number().int().min(0),
  doneItems: z.number().int().min(0),
  totalItems: z.number().int().min(0),
  inProgressItems: z.number().int().min(0),
});
export type BootstrapSpaceProject = z.infer<typeof BootstrapSpaceProjectSchema>;

/** What is saved. Only "completed" counts from then on: until someone finishes it, the dates decide. */
export const SavedCycleStatusSchema = z.enum(["upcoming", "active", "completed"]);
/** Where a cycle is today. "overdue": its time is up, items in it are open, and nobody finished it. */
export const CycleStatusSchema = z.enum([...SavedCycleStatusSchema.options, "overdue"]);
export type CycleStatus = z.infer<typeof CycleStatusSchema>;

export const CycleFinishedSummarySchema = z.object({
  totalItems: z.number().int().min(0),
  completedItems: z.number().int().min(0),
  canceledItems: z.number().int().min(0).default(0),
  movedItems: z.number().int().min(0).default(0),
  movedToCycleId: z.string().nullable().default(null),
  movedToCycleName: z.string().nullable().default(null),
  tookOut: z.boolean().optional(),
  addedAfterStart: z.number().int().min(0).optional(),
  finishedAt: IsoTimestampSchema,
});
export type CycleFinishedSummary = z.infer<typeof CycleFinishedSummarySchema>;

export const CycleSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  name: z.string(),
  description: z.string(),
  startDate: DateKeySchema,
  endDate: DateKeySchema,
  status: CycleStatusSchema,
  finishedSummary: CycleFinishedSummarySchema.nullable().optional(),
  deletedAt: IsoTimestampSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Cycle = z.infer<typeof CycleSchema>;

export const CycleWithProgressSchema = z.object({
  cycle: CycleSchema,
  totalItems: z.number().int().min(0),
  completedItems: z.number().int().min(0),
  inProgressItems: z.number().int().min(0),
  percentComplete: z.number().int().min(0).max(100),
  canceledItems: z.number().int().min(0).optional(),
  remainingMinutes: z.number().int().min(0).optional(),
  unestimatedOpenItems: z.number().int().min(0).optional(),
  addedAfterStart: z.number().int().min(0).optional(),
});
export type CycleWithProgress = z.infer<typeof CycleWithProgressSchema>;

export const CreateCycleInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  spaceId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  startDate: DateKeySchema,
  endDate: DateKeySchema,
  status: SavedCycleStatusSchema.optional(),
  finishedSummary: CycleFinishedSummarySchema.nullable().optional(),
});
export type CreateCycleInput = z.infer<typeof CreateCycleInputSchema>;

export const UpdateCycleInputSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  startDate: DateKeySchema.optional(),
  endDate: DateKeySchema.optional(),
  status: SavedCycleStatusSchema.optional(),
  finishedSummary: CycleFinishedSummarySchema.nullable().optional(),
});
export type UpdateCycleInput = z.infer<typeof UpdateCycleInputSchema>;

export const FinishCycleInputSchema = z.object({
  /** Where the items go that are still open: another cycle, or none. Left out, they stay in it. */
  moveOpenItemsTo: z.string().min(1).nullable().optional(),
});
export type FinishCycleInput = z.infer<typeof FinishCycleInputSchema>;

export interface FinishCycleResult {
  cycle: Cycle;
  movedItems: number;
  batchId: string;
}

export const ItemIdPrefixSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f-]{6,36}$/, "Expected 6-36 hex/hyphen UUID prefix characters");

/** A query parameter such as "high,urgent": any of the values will do. */
function commaList<T extends z.ZodType>(value: T, max: number) {
  return z
    .string()
    .transform(
      (raw): z.input<T>[] =>
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as z.input<T>[],
    )
    .pipe(z.array(value).min(1).max(max));
}

export const ItemSortBySchema = z.enum([
  "title",
  "status",
  "priority",
  "waitingOn",
  "scheduledFor",
  "dueAt",
  "updatedAt",
]);
export type ItemSortBy = z.infer<typeof ItemSortBySchema>;

export const SortDirSchema = z.enum(["asc", "desc"]);
export type SortDir = z.infer<typeof SortDirSchema>;

export const ItemGroupCountsSchema = z.object({
  status: z.record(z.string(), z.number().int().min(0)),
  priority: z.record(z.string(), z.number().int().min(0)),
  waitingOn: z.record(z.string(), z.number().int().min(0)),
  schedule: z.record(z.string(), z.number().int().min(0)),
  cycle: z.record(z.string(), z.number().int().min(0)).optional(),
  project: z.record(z.string(), z.number().int().min(0)).optional(),
});
export type ItemGroupCounts = z.infer<typeof ItemGroupCountsSchema>;

export const PlannedWindowSchema = z.enum([
  "none",
  "today_or_before",
  "this_week",
  "after_this_week",
]);
export const DueWindowSchema = z.enum([
  "overdue",
  "today",
  "next_7d",
  "next_30d",
  "has_due",
  "none",
]);
export const EstimateFilterSchema = z.enum(["up_to_15m", "up_to_60m", "none"]);
export const ActivityWindowSchema = z.enum(["any", "today", "last_7d", "last_30d"]);
export const UpdatedWindowSchema = z.enum(["any", "today", "last_7d", "last_30d", "not_30d"]);

export const ListItemsQuerySchema = z.object({
  idPrefix: ItemIdPrefixSchema.optional(),
  spaceId: commaList(z.string(), 100).optional(),
  projectId: commaList(z.string().min(1), 100).optional(),
  cycleId: commaList(z.string().min(1), 100).optional(),
  labelId: commaList(z.string(), 100).optional(),
  noLabel: z.enum(["true", "false"]).optional(),
  statusId: commaList(z.string(), 100).optional(),
  statusGroup: commaList(StatusGroupSchema, 5).optional(),
  parentId: z.string().optional(),
  topLevelOnly: z.enum(["true", "false"]).optional(),
  type: ItemTypeSchema.optional(),
  excludeType: ItemTypeSchema.optional(),
  priority: commaList(ItemPrioritySchema, 5).optional(),
  titleContains: z.string().max(200).optional(),
  scheduledFor: DateKeySchema.optional(),
  scheduledFrom: DateKeySchema.optional(),
  scheduledTo: DateKeySchema.optional(),
  planned: commaList(PlannedWindowSchema, 4).optional(),
  dueWindow: commaList(DueWindowSchema, 6).optional(),
  dueBefore: DateKeySchema.optional(),
  dueAfter: DateKeySchema.optional(),
  estimate: commaList(EstimateFilterSchema, 3).optional(),
  createdFrom: DateKeySchema.optional(),
  createdTo: DateKeySchema.optional(),
  updatedFrom: DateKeySchema.optional(),
  updatedTo: DateKeySchema.optional(),
  updatedBefore: DateKeySchema.optional(),
  completedFrom: DateKeySchema.optional(),
  completedTo: DateKeySchema.optional(),
  /** Local day (YYYY-MM-DD): keeps open items and completed items finished on or after this day. */
  recentCompletedFrom: DateKeySchema.optional(),
  waitingOn: commaList(z.union([WaitingOnFilterSchema, z.literal("any")]), 6).optional(),
  unscheduled: z.enum(["true", "false"]).optional(),
  repeating: z.enum(["true", "false"]).optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  archivedOnly: z.enum(["true", "false"]).optional(),
  includeCompleted: z.enum(["true", "false"]).optional(),
  unblockedOnly: z.enum(["true", "false"]).optional(),
  blockedOnly: z.enum(["true", "false"]).optional(),
  hasAgentRef: z.enum(["true", "false"]).optional(),
  openFirst: z.enum(["true", "false"]).optional(),
  urgentFirst: z.enum(["true", "false"]).optional(),
  sortBy: ItemSortBySchema.optional(),
  sortDir: SortDirSchema.optional(),
  includeCounts: z.enum(["true", "false"]).optional(),
  /** Local day (YYYY-MM-DD) used for schedule/due windows and schedule group counts. */
  date: DateKeySchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const PageSortSchema = z.enum(["updated", "created", "title"]);
export type PageSort = z.infer<typeof PageSortSchema>;

export const ListPagesQuerySchema = z.object({
  idPrefix: ItemIdPrefixSchema.optional(),
  spaceId: z.string().optional(),
  kind: PageKindSchema.optional(),
  dateKey: DateKeySchema.optional(),
  linkedItemId: z.string().optional(),
  q: z.string().max(200).optional(),
  titleExact: z.string().max(200).optional(),
  titleContains: z.string().max(200).optional(),
  preferSpaceId: z.string().optional(),
  sort: PageSortSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const OutgoingWikiLinkSchema = z.object({
  target: z.string(),
  alias: z.string().nullable(),
  pageId: z.string().nullable(),
  spaceId: z.string().nullable(),
  resolvedTitle: z.string().nullable(),
});
export type OutgoingWikiLink = z.infer<typeof OutgoingWikiLinkSchema>;

export const PageBacklinkSchema = z.object({
  entityType: z.enum(["page", "item"]),
  id: z.string(),
  title: z.string(),
  spaceId: z.string().nullable(),
  kind: PageKindSchema.optional(),
  dateKey: DateKeySchema.nullable().optional(),
  completed: z.boolean().optional(),
  snippet: z.string(),
  updatedAt: z.string(),
});
export type PageBacklink = z.infer<typeof PageBacklinkSchema>;

export const PageBacklinksResponseSchema = z.object({
  outgoing: z.array(OutgoingWikiLinkSchema),
  backlinks: z.array(PageBacklinkSchema),
});
export type PageBacklinksResponse = z.infer<typeof PageBacklinksResponseSchema>;

export const ItemBacklinkSchema = PageBacklinkSchema;
export type ItemBacklink = PageBacklink;

export const ItemBacklinksResponseSchema = z.object({
  backlinks: z.array(ItemBacklinkSchema),
});
export type ItemBacklinksResponse = z.infer<typeof ItemBacklinksResponseSchema>;

export const ListEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  afterSeq: z.coerce.number().int().min(0).optional(),
  actorType: ActorTypeSchema.optional(),
  entityType: z.string().trim().min(1).max(40).optional(),
  threadId: z.string().trim().min(1).max(120).optional(),
  batchId: z.string().trim().min(1).max(120).optional(),
  q: z.string().trim().max(120).optional(),
});

/** Newest first. */
export const ListHistoryQuerySchema = ListEventsQuerySchema.omit({ afterSeq: true }).extend({
  /** Only what happened before this one. */
  beforeSeq: z.coerce.number().int().min(1).optional(),
});
export type ListHistoryQuery = z.infer<typeof ListHistoryQuerySchema>;

export const SearchQuerySchema = z.object({
  q: z.string().max(200).default(""),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(10_000).optional(),
  spaceId: commaList(z.string(), 100).optional(),
  projectId: commaList(z.string().min(1), 100).optional(),
  entityType: z.enum(["all", "item", "page", "habit"]).optional(),
  status: z.enum(["all", "open", "done"]).optional(),
  statusGroup: commaList(StatusGroupSchema, 5).optional(),
  priority: commaList(ItemPrioritySchema, 5).optional(),
  waitingOn: commaList(z.union([WaitingOnFilterSchema, z.literal("any")]), 6).optional(),
  labelId: commaList(z.string(), 100).optional(),
  labelIds: commaList(z.string(), 100).optional(),
  noLabel: z.enum(["true", "false"]).optional(),
  planned: commaList(PlannedWindowSchema, 4).optional(),
  dueWindow: commaList(DueWindowSchema, 6).optional(),
  estimate: commaList(EstimateFilterSchema, 3).optional(),
  createdWindow: ActivityWindowSchema.optional(),
  updatedWindow: UpdatedWindowSchema.optional(),
  completedWindow: ActivityWindowSchema.optional(),
  blockedState: z.enum(["all", "blocked", "unblocked"]).optional(),
  date: DateKeySchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  archivedLast: z.enum(["true", "false"]).optional(),
  includeTrashCount: z.enum(["true", "false"]).optional(),
});

/** Asks for what a search would say about certain items and pages. */
export const SearchResultsQuerySchema = z.object({
  /** With commas between them. */
  ids: z
    .string()
    .transform((ids) => ids.split(","))
    .pipe(z.array(z.string().min(1).max(64)).max(50)),
});

export const TimeZoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => value === value.trim() && isValidIanaTimeZone(value), {
    message: "Must be a valid IANA time zone",
  });

export const BootstrapQuerySchema = z.object({
  date: DateKeySchema.optional(),
  tz: TimeZoneSchema.optional(),
});

export const SearchResultSchema = z.object({
  entityType: z.enum(["item", "page", "habit"]),
  id: z.string(),
  title: z.string(),
  /** The words around what was found, without Markdown. Empty when the title says it all. */
  snippet: z.string(),
  spaceId: z.string().nullable(),
  parentId: z.string().nullable().optional(),
  parentTitle: z.string().nullable().optional(),
  matchSource: z.enum(["item", "comment", "habit_note"]).optional(),
  /** When a search matched a habit's daily note, the date of that note so clicking opens that day. */
  dateKey: DateKeySchema.nullable().optional(),
  completed: z.boolean().optional(),
  archived: z.boolean().optional(),
  spaceArchived: z.boolean().optional(),
  priority: ItemPrioritySchema.optional(),
  waitingOn: WaitingOnSchema.nullable().optional(),
  scheduledFor: DateKeySchema.nullable().optional(),
  dueAt: IsoTimestampSchema.nullable().optional(),
  pageKind: PageKindSchema.optional(),
  updatedAt: z.string().optional(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const SpaceWithMetaSchema = z.object({
  space: SpaceSchema,
  hasRepo: z.boolean().optional(),
  statuses: z.array(StatusSchema),
  modules: z.array(EffectiveModuleStateSchema),
  fieldDefinitions: z.array(FieldDefinitionSchema),
  /** Active and archived Projects belonging to this Space. */
  projects: z.array(BootstrapSpaceProjectSchema).optional(),
  /** Open ones, without subtasks, as in the list of the Space. */
  itemCount: z.number().int(),
  /** Completed top-level items (including archived completions, excluding canceled). */
  doneItemCount: z.number().int().min(0).optional(),
});
export type SpaceWithMeta = z.infer<typeof SpaceWithMetaSchema>;
export type BootstrapSpaceEntry = SpaceWithMeta;

export const PinEntityTypeSchema = z.enum(["item", "page", "smart_view"]);
export type PinEntityType = z.infer<typeof PinEntityTypeSchema>;

export const TogglePinInputSchema = z.object({
  entityType: PinEntityTypeSchema,
  id: z.string().min(1),
});
export type TogglePinInput = z.infer<typeof TogglePinInputSchema>;

export const PinnedEntrySchema = z.discriminatedUnion("entityType", [
  z.object({
    entityType: z.literal("item"),
    id: z.string(),
    title: z.string(),
    spaceId: z.string().nullable(),
    spaceSlug: z.string().nullable(),
    spaceColor: z.string().nullable(),
    parentTitle: z.string().nullable().optional(),
    completed: z.boolean(),
    pinnedAt: z.string(),
  }),
  z.object({
    entityType: z.literal("page"),
    id: z.string(),
    title: z.string(),
    spaceId: z.string().nullable(),
    spaceSlug: z.string().nullable(),
    spaceColor: z.string().nullable(),
    kind: PageKindSchema,
    pinnedAt: z.string(),
  }),
  z.object({
    entityType: z.literal("smart_view"),
    id: z.string(),
    title: z.string(),
    icon: z.string(),
    color: z.string().nullable(),
    isBuiltin: z.boolean(),
    pinnedAt: z.string(),
  }),
]);
export type PinnedEntry = z.infer<typeof PinnedEntrySchema>;

export const TableSortKeySchema = z.enum([
  "title",
  "status",
  "priority",
  "waitingOn",
  "scheduledFor",
  "dueAt",
]);
export type TableSortKey = z.infer<typeof TableSortKeySchema>;

export const SmartViewDueWindowSchema = z.enum([
  "any",
  "overdue",
  "today",
  "next_7d",
  "next_30d",
  "has_due",
  "none",
]);
export type SmartViewDueWindow = z.infer<typeof SmartViewDueWindowSchema>;

export const BlockedStateSchema = z.enum(["all", "blocked", "unblocked"]);
export type BlockedState = z.infer<typeof BlockedStateSchema>;

export const SmartViewGroupBySchema = z.enum([
  "none",
  "person",
  "space",
  "priority",
  "waitingOn",
  "due",
]);
export type SmartViewGroupBy = z.infer<typeof SmartViewGroupBySchema>;

export const SmartViewSortBySchema = z.enum([
  "priority",
  "dueAt",
  "scheduledFor",
  "title",
  "updatedAt",
]);
export type SmartViewSortBy = z.infer<typeof SmartViewSortBySchema>;

/**
 * Views saved before a filter could have several values have one value each, or "all". Before there
 * was a filter for blocked items, they could only be hidden. Before multi-choice Due windows, there
 * was a single `dueWindow`.
 */
function upgradeSavedView(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const {
    statusFilter,
    priorityFilter,
    waitingFilter,
    labelFilter,
    hideBlocked,
    dueWindow,
    ...view
  } = raw as Record<string, unknown>;
  const toList = (value: unknown) =>
    typeof value === "string" && value !== "" && value !== "all" ? [value] : [];
  const upgradedDueWindows =
    view.dueWindows !== undefined
      ? view.dueWindows
      : typeof dueWindow === "string" && dueWindow !== "" && dueWindow !== "any"
        ? [dueWindow]
        : [];
  return {
    statusIds: toList(statusFilter),
    priorities: toList(priorityFilter),
    waitingOn: toList(waitingFilter),
    labelIds: toList(labelFilter),
    blockedState: hideBlocked === true ? "unblocked" : "all",
    ...view,
    dueWindows: upgradedDueWindows,
  };
}

const FilterIdsSchema = z.array(z.string().min(1).max(64)).max(100);

export const MAX_SPACE_SAVED_VIEWS = 20;

/** The filters and the order of a Space's items, under a name. An empty list filters nothing. */
export const SpaceSavedViewSchema = z.preprocess(
  upgradeSavedView,
  z.object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(60),
    filterText: z.string().max(200).default(""),
    statusIds: FilterIdsSchema.default([]),
    statusGroups: z.array(StatusGroupSchema).max(5).default([]),
    priorities: z.array(ItemPrioritySchema).max(5).default([]),
    waitingOn: z.array(WaitingOnFilterSchema).max(5).default([]),
    labelIds: FilterIdsSchema.default([]),
    noLabel: z.boolean().default(false),
    projectIds: FilterIdsSchema.default([]),
    cycleIds: FilterIdsSchema.default([]),
    planned: z.array(PlannedWindowSchema).max(4).default([]),
    dueWindows: z.array(DueWindowSchema).max(6).default([]),
    estimates: z.array(EstimateFilterSchema).max(3).default([]),
    createdWindow: ActivityWindowSchema.default("any"),
    updatedWindow: UpdatedWindowSchema.default("any"),
    completedWindow: ActivityWindowSchema.default("any"),
    blockedState: BlockedStateSchema.default("all"),
    showCompleted: z.boolean().default(true),
    sortKey: TableSortKeySchema.catch("status"),
    sortAsc: z.boolean().default(true),
  }),
);
export type SpaceSavedView = z.infer<typeof SpaceSavedViewSchema>;

export const SpaceSavedViewsArraySchema = z
  .array(SpaceSavedViewSchema)
  .max(MAX_SPACE_SAVED_VIEWS)
  .superRefine((list, ctx) => {
    const seenIds = new Set<string>();
    const seenNames = new Map<string, string>();
    for (let i = 0; i < list.length; i += 1) {
      const view = list[i];
      if (!view) continue;
      if (seenIds.has(view.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: "Space saved view IDs must be unique within a Space",
        });
      } else {
        seenIds.add(view.id);
      }
      const normName = view.name.trim().toLowerCase();
      const existingName = seenNames.get(normName);
      if (existingName !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [i, "name"],
          message: `There is already a view “${existingName}”`,
        });
      } else {
        seenNames.set(normName, view.name.trim());
      }
    }
  });

export function readSavedViews(settings: Record<string, unknown>): SpaceSavedView[] {
  if (!Array.isArray(settings.savedViews)) return [];
  const seenIds = new Set<string>();
  const views: SpaceSavedView[] = [];
  for (const raw of settings.savedViews) {
    const view = SpaceSavedViewSchema.safeParse(raw);
    if (!view.success || seenIds.has(view.data.id)) continue;
    seenIds.add(view.data.id);
    views.push(view.data);
    if (views.length >= MAX_SPACE_SAVED_VIEWS) break;
  }
  return views;
}

/**
 * Upgrades pre-#98 Smart View filters (`spaceId`, `labelId`, single `waitingOn`, single `dueWindow`,
 * `unscheduled: true`) into the unified multi-value filter shape when read or undone.
 */
function upgradeSmartViewFilter(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const { spaceId, labelId, waitingOn, dueWindow, unscheduled, ...rest } = raw as Record<
    string,
    unknown
  >;

  const spaceIds =
    rest.spaceIds !== undefined ? rest.spaceIds : spaceId !== undefined ? [spaceId] : [];
  const labelIds =
    rest.labelIds !== undefined
      ? rest.labelIds
      : typeof labelId === "string" && labelId.length > 0
        ? [labelId]
        : [];
  const waitingOnList = Array.isArray(waitingOn)
    ? waitingOn
    : typeof waitingOn === "string" && waitingOn.length > 0
      ? [waitingOn]
      : [];
  const dueWindows =
    rest.dueWindows !== undefined
      ? rest.dueWindows
      : typeof dueWindow === "string" && dueWindow !== "" && dueWindow !== "any"
        ? [dueWindow]
        : [];
  const planned = rest.planned !== undefined ? rest.planned : unscheduled === true ? ["none"] : [];

  return {
    ...rest,
    spaceIds,
    labelIds,
    waitingOn: waitingOnList,
    dueWindows,
    planned,
    ...(unscheduled === false ? { unscheduled: false } : {}),
  };
}

export const SmartViewFilterSchema = z.preprocess(
  upgradeSmartViewFilter,
  z.object({
    spaceIds: z.array(z.string().min(1).nullable()).max(100).default([]),
    projectIds: FilterIdsSchema.optional(),
    statusGroups: z.array(StatusGroupSchema).max(5).default([]),
    priorities: z.array(ItemPrioritySchema).max(5).default([]),
    waitingOn: z
      .array(z.union([WaitingOnFilterSchema, z.literal("any")]))
      .max(6)
      .default([]),
    labelIds: FilterIdsSchema.default([]),
    noLabel: z.boolean().default(false),
    planned: z.array(PlannedWindowSchema).max(4).default([]),
    dueWindows: z.array(DueWindowSchema).max(6).default([]),
    dueBefore: DateKeySchema.optional(),
    dueAfter: DateKeySchema.optional(),
    estimates: z.array(EstimateFilterSchema).max(3).default([]),
    createdWindow: ActivityWindowSchema.default("any"),
    updatedWindow: UpdatedWindowSchema.default("any"),
    completedWindow: ActivityWindowSchema.default("any"),
    untouchedDays: z.number().int().min(1).max(3650).optional(),
    unscheduled: z.boolean().optional(),
    hasAgentRef: z.boolean().optional(),
    blockedState: BlockedStateSchema.default("all"),
    includeCompleted: z.boolean().default(false),
  }),
);
export type SmartViewFilter = z.infer<typeof SmartViewFilterSchema>;
export type SmartViewFilterInput = Partial<Omit<SmartViewFilter, "waitingOn">> & {
  waitingOn?: SmartViewFilter["waitingOn"] | WaitingOnFilter | "any";
  /** Legacy single-value fields upgraded automatically when read or parsed. */
  spaceId?: string | null;
  labelId?: string;
  dueWindow?: SmartViewDueWindow;
};

export const SmartViewSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  icon: z.string().trim().min(1).max(32).default("filter"),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6366f1"),
  filter: SmartViewFilterSchema,
  groupBy: SmartViewGroupBySchema.default("none"),
  sortBy: SmartViewSortBySchema.nullable().default(null),
  sortDir: SortDirSchema.default("asc"),
  missingSpace: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SmartView = z.infer<typeof SmartViewSchema>;

export const CreateSmartViewInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  icon: z.string().trim().min(1).max(32).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  filter: SmartViewFilterSchema,
  groupBy: SmartViewGroupBySchema.optional(),
  sortBy: SmartViewSortBySchema.nullable().optional(),
  sortDir: SortDirSchema.optional(),
});
export interface CreateSmartViewInput {
  name: string;
  icon?: string;
  color?: string;
  filter: SmartViewFilterInput;
  groupBy?: SmartViewGroupBy;
  sortBy?: SmartViewSortBy | null;
  sortDir?: SortDir;
}

export const UpdateSmartViewInputSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  icon: z.string().trim().min(1).max(32).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  filter: SmartViewFilterSchema.optional(),
  groupBy: SmartViewGroupBySchema.optional(),
  sortBy: SmartViewSortBySchema.nullable().optional(),
  sortDir: SortDirSchema.optional(),
});
export interface UpdateSmartViewInput {
  name?: string;
  icon?: string;
  color?: string;
  filter?: SmartViewFilterInput;
  groupBy?: SmartViewGroupBy;
  sortBy?: SmartViewSortBy | null;
  sortDir?: SortDir;
}

export const CalendarFeedTokenResponseSchema = z.object({
  token: z.string().min(32),
  feedPath: z.literal("/api/calendar.ics"),
  summaryOnlyDefault: z.literal(true),
});
export type CalendarFeedTokenResponse = z.infer<typeof CalendarFeedTokenResponseSchema>;

export const ReminderTimeSchema = z
  .string()
  .regex(REMINDER_TIME_RE, "Use a 24-hour time such as 09:00");

export const ReminderSettingsSchema = z.object({
  morningReminderEnabled: z.boolean(),
  morningReminderTime: ReminderTimeSchema,
  calendarFeedReminders: z.boolean(),
  timedItemReminderEnabled: z.boolean(),
});

export const UpdateReminderSettingsInputSchema = z
  .object({
    morningReminderEnabled: z.boolean().optional(),
    morningReminderTime: ReminderTimeSchema.optional(),
    calendarFeedReminders: z.boolean().optional(),
    timedItemReminderEnabled: z.boolean().optional(),
  })
  .strict();

export const CalendarIcsQuerySchema = z.object({
  spaceId: z.string().optional(),
  includeCompleted: z.enum(["true", "false"]).optional(),
  includeCycles: z.enum(["true", "false"]).optional(),
  summaryOnly: z.enum(["true", "false"]).optional(),
  reminders: z.enum(["1", "0", "true", "false"]).optional(),
});
export type CalendarIcsQuery = z.infer<typeof CalendarIcsQuerySchema>;

export const BootstrapActiveCycleSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  spaceName: z.string(),
  spaceSlug: z.string(),
  spaceColor: z.string(),
  name: z.string(),
  status: CycleStatusSchema,
  startDate: DateKeySchema,
  endDate: DateKeySchema,
  completedItems: z.number().int(),
  totalItems: z.number().int(),
  inProgressItems: z.number().int(),
  percentComplete: z.number().int(),
  canceledItems: z.number().int().optional(),
  remainingMinutes: z.number().int().optional(),
  unestimatedOpenItems: z.number().int().optional(),
  addedAfterStart: z.number().int().optional(),
  finishedSummary: CycleFinishedSummarySchema.nullable().optional(),
});
export type BootstrapActiveCycle = z.infer<typeof BootstrapActiveCycleSchema>;

export const BootstrapPayloadSchema = z.object({
  version: z.string(),
  isFirstRun: z.boolean(),
  todayDateKey: DateKeySchema,
  modules: z.array(EffectiveModuleStateSchema),
  presets: z.array(OnboardingPresetSchema),
  spaceTemplates: z.array(SpaceTemplateInfoSchema),
  activeCommands: z.array(CommandDescriptorSchema),
  spaces: z.array(SpaceWithMetaSchema),
  labels: z.array(LabelSchema),
  pins: z.array(PinnedEntrySchema),
  smartViews: z.array(SmartViewSchema).optional(),
  activeCycles: z.array(BootstrapActiveCycleSchema).optional(),
  recentEvents: z.array(EventLogEntrySchema),
  activeFocusSession: FocusSessionSchema.nullable(),
  /** Null in a workspace from before there were first steps. */
  firstSteps: FirstStepsSchema.nullable().optional(),
  sample: SampleStateSchema.nullable().optional(),
  /** Null unless people can start agents in T3 Code. */
  t3: z
    .object({
      /** Open items with a chat there. */
      chatItemIds: z.array(z.string()),
      /** Spaces with a project there, as far as B4Work can tell without asking T3 Code. */
      spaceIds: z.array(z.string()),
      /** Open items with a reply still waiting to reach T3 Code. */
      waitingReplyItemIds: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  /** Set when local backups have failed for more than a day, or immediately when the database is damaged. */
  backupProblem: z
    .object({
      since: IsoTimestampSchema.nullable(),
      message: z.string(),
      corrupt: z.boolean(),
      lastGoodBackup: z
        .object({
          filename: z.string(),
          createdAt: z.string(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  /** Set when off-site backup copies have failed for more than a day. */
  backupCopyProblem: z
    .object({
      since: IsoTimestampSchema.nullable(),
      message: z.string(),
    })
    .nullable()
    .optional(),
  /** Set when GitHub sync has failed for more than a day. */
  githubSyncProblem: z
    .object({
      since: IsoTimestampSchema.nullable(),
      message: z.string(),
    })
    .nullable()
    .optional(),
  /** Human-only: whether new browsers on this computer must enter the key once. Omitted for agents. */
  requireBrowserToken: z.boolean().optional(),
  /** Human-only: opt-in morning reminder and calendar feed deadline alarm settings. Omitted for agents. */
  reminderSettings: ReminderSettingsSchema.optional(),
  /** Optional planned daily capacity in minutes (e.g. 360 for 6h), or null when unset. */
  dailyCapacityMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  /** Agent-only: unread user answers, change requests, and recent Looks good approvals. */
  answeredByUser: z.array(AnsweredByUserItemSchema).optional(),
  /** Agent-only: describes partial visibility and outside-of-Space access without naming closed Spaces. */
  agentScope: z
    .object({
      allowsGlobal: z.boolean(),
      closedSpaceCount: z.number().int().min(0),
      globalLevel: z.enum(AGENT_ACCESS_LEVELS),
    })
    .optional(),
  counts: z.object({
    intake: z.number().int(),
    today: z.number().int(),
    todayAttention: z.number().int(),
    needsMe: z.number().int(),
    waitingOnAgents: z.number().int(),
    pendingProposals: z.number().int(),
    later: z.number().int(),
    laterStale: z.number().int().optional(),
    untouchedBacklog: z.number().int().optional(),
    openItems: z.number().int(),
    pages: z.number().int(),
  }),
});
export type BootstrapPayload = z.infer<typeof BootstrapPayloadSchema>;

// ---------------------------------------------------------------------------
// Calm Metrics & Two-Way Markdown Vault Mirror
// ---------------------------------------------------------------------------

const CountSchema = z.number().int().min(0);

export const MetricsTotalsSchema = z.object({
  itemsDone: CountSchema,
  /** How many of them an agent finished. */
  itemsDoneByAgents: CountSchema,
  focusMinutes: CountSchema,
  focusSessions: CountSchema,
});
export type MetricsTotals = z.infer<typeof MetricsTotalsSchema>;

export const MetricsDaySchema = MetricsTotalsSchema.extend({
  dateKey: DateKeySchema,
  /** How many habits were done. */
  habitsDone: CountSchema,
});
export type MetricsDay = z.infer<typeof MetricsDaySchema>;

export const MetricsSpaceSchema = MetricsTotalsSchema.extend({
  /** Null for everything that is in no Space. */
  space: SpaceSchema.pick({ id: true, name: true, slug: true, color: true })
    .extend({ archivedAt: z.string().nullable().optional() })
    .nullable(),
});
export type MetricsSpace = z.infer<typeof MetricsSpaceSchema>;

export const MetricsHabitSchema = z.object({
  id: z.string(),
  title: z.string(),
  color: z.string(),
  spaceId: z.string().nullable().optional(),
  daysDone: CountSchema,
  /** What its goal comes to, for the days since it began. */
  daysPlanned: CountSchema,
});
export type MetricsHabit = z.infer<typeof MetricsHabitSchema>;

export const DoneItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  spaceId: z.string().nullable(),
  parentTitle: z.string().nullable().optional(),
  /** The day it was finished. */
  dateKey: DateKeySchema,
  /** Null when no agent finished it. */
  agentId: z.string().nullable(),
});
export type DoneItem = z.infer<typeof DoneItemSchema>;

export const MetricsFocusItemSchema = z.object({
  /** Null when sessions weren't linked to a specific item (grouped by Space and label). */
  itemId: z.string().nullable(),
  title: z.string(),
  spaceId: z.string().nullable(),
  parentTitle: z.string().nullable().optional(),
  minutes: CountSchema,
  sessions: CountSchema,
});
export type MetricsFocusItem = z.infer<typeof MetricsFocusItemSchema>;

/** What got done in a number of days. */
export const MetricsSummarySchema = z.object({
  /** Every one of the days, the last one at the end. */
  days: z.array(MetricsDaySchema),
  total: MetricsTotalsSchema,
  /** The preceding period of comparison. */
  before: MetricsTotalsSchema,
  /** Only those where something got done. */
  spaces: z.array(MetricsSpaceSchema),
  habits: z.array(MetricsHabitSchema),
  /** What was finished, the latest first. Long lists end after a few hundred. */
  doneItems: z.array(DoneItemSchema),
  /** Focus time grouped by item (longest first). */
  focusByItem: z.array(MetricsFocusItemSchema).optional(),
  /** Finished items with an estimate and focus time. Null when there are none. */
  estimates: z
    .object({ items: CountSchema, estimatedMinutes: CountSchema, focusMinutes: CountSchema })
    .nullable(),
});
export type MetricsSummary = z.infer<typeof MetricsSummarySchema>;

/** An item that someone started or that is with someone else, and that nothing has happened to. */
export const StuckItemSchema = z.object({ item: ItemSchema, lastChange: z.string() });
export type StuckItem = z.infer<typeof StuckItemSchema>;

/** An item put off to Later that has waited four weeks or more for a fresh look. */
export const LaterReviewItemSchema = z.object({
  item: ItemSchema,
  /** When the item was put off to Later (ISO timestamp or date key fallback). */
  since: z.string(),
});
export type LaterReviewItem = z.infer<typeof LaterReviewItemSchema>;

/** A project Space or Space Project that has open items, nothing in progress, nothing planned, and no recent activity. */
export const QuietProjectSchema = z.object({
  spaceId: z.string(),
  spaceName: z.string(),
  spaceSlug: z.string(),
  spaceColor: z.string(),
  projectId: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  projectSlug: z.string().nullable().optional(),
  projectColor: z.string().nullable().optional(),
  projectStatus: ProjectStatusSchema.nullable().optional(),
  openItems: CountSchema,
  doneItems: CountSchema,
  totalItems: CountSchema,
  targetDate: DateKeySchema.nullable(),
  lastDoneAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
});
export type QuietProject = z.infer<typeof QuietProjectSchema>;

/** One row in the all-projects overview across Spaces (either a Space Project or a project Space). */
export const ProjectSummarySchema = z.object({
  space: SpaceSchema.pick({
    id: true,
    slug: true,
    name: true,
    description: true,
    color: true,
    template: true,
  }),
  project: ProjectSchema.pick({
    id: true,
    slug: true,
    name: true,
    description: true,
    color: true,
    status: true,
  })
    .nullable()
    .optional(),
  isProject: z.boolean(),
  targetDate: DateKeySchema.nullable(),
  openItems: CountSchema,
  doneItems: CountSchema,
  totalItems: CountSchema,
  inProgressItems: CountSchema,
  doneLast7Days: CountSchema,
  nextDue: z
    .object({
      itemId: z.string(),
      title: z.string(),
      dueAt: IsoTimestampSchema,
      parentTitle: z.string().nullable().optional(),
    })
    .nullable(),
  overdueCount: CountSchema,
  dueAfterTargetCount: CountSchema,
  lastActivityAt: z.string().nullable(),
  lastDoneAt: z.string().nullable(),
  hasPlannedWork: z.boolean(),
  isQuiet: z.boolean(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const ProjectsOverviewResponseSchema = z.object({
  dateKey: DateKeySchema,
  projects: z.array(ProjectSummarySchema),
});
export type ProjectsOverviewResponse = z.infer<typeof ProjectsOverviewResponseSchema>;

export const WeeklyReviewSchema = z.object({
  /** The first and the last day of the week. */
  from: DateKeySchema,
  to: DateKeySchema,
  /** What got done in these days, counted as on the Metrics page. */
  done: MetricsSummarySchema,

  // Everything else is about now, whatever the week is
  needsMe: z.array(ItemSchema),
  needsMeTotal: CountSchema.optional(),
  /** Some of the items in Intake, and how many there are. */
  intake: z.object({ items: z.array(ItemSchema), total: CountSchema }),
  stuck: z.object({ items: z.array(StuckItemSchema), total: z.number() }),
  /** Project Spaces with open work that have stood still for at least a week. */
  quietProjects: z.array(QuietProjectSchema),
  /** Up to 5 oldest open, unscheduled items put off to Later 28+ days ago, and the true total. */
  later: z.object({ items: z.array(LaterReviewItemSchema), total: CountSchema }),
  /** Open items in Backlog or Todo (not in Later) that haven't changed for 90+ days. */
  untouchedBacklogCount: CountSchema,
  /** What is overdue, or due in the next 7 days, unless it is in one of the lists above. */
  dueSoon: z.array(ItemSchema),
  dueSoonTotal: CountSchema.optional(),
  activeBlockerCounts: z.record(z.string(), CountSchema),
  cycles: z.array(BootstrapActiveCycleSchema),

  /** The page about the week, when there is one. */
  page: z.object({ id: z.string(), title: z.string() }).nullable(),
});
export type WeeklyReview = z.infer<typeof WeeklyReviewSchema>;

export const WeeklyReviewQuerySchema = z.object({
  /** The day it is where someone reads the review. */
  date: DateKeySchema.optional(),
  week: z.enum(REVIEWED_WEEKS).default("this"),
  /** Any day in a specific week to review (overrides `week` with that Monday–Sunday week). */
  weekStart: DateKeySchema.optional(),
});
export type WeeklyReviewQuery = z.input<typeof WeeklyReviewQuerySchema>;

export const WriteWeeklyPageInputSchema = WeeklyReviewQuerySchema.extend({
  notes: z.string().max(4000).optional(),
});
export type WriteWeeklyPageInput = z.input<typeof WriteWeeklyPageInputSchema>;

/** Which page it is, and what became of it. */
export interface WrittenWeeklyPage {
  page: Page;
  outcome: "created" | "updated" | "unchanged";
}

export interface VaultMirrorExportResult {
  targetDir: string;
  pagesWritten: number;
  itemsWritten: number;
  /** Pictures and other files of texts that the folder didn't have yet */
  filesCopied: number;
  totalFiles: number;
  preservedDirtyFiles: string[];
  skippedForeignFiles: string[];
  removedStaleFiles: string[];
  /** Old paths replaced when a page or item was renamed or moved (not deleted or archived) */
  renamedFiles?: string[];
  /** Files in the folder belonging to pages that this B4Work doesn't have */
  unknownPageFiles?: string[];
  /** Files in the folder belonging to items that this B4Work doesn't have */
  unknownItemFiles?: string[];
  dryRun?: boolean;
}

export interface VaultMirrorConflict {
  file: string;
  id: string;
  entityType: "page" | "item";
  reason: string;
}

export interface VaultMirrorImportResult {
  sourceDir: string;
  batchId: string | null;
  pagesUpdated: number;
  pagesCreated?: number;
  itemsUpdated: number;
  /** Pictures and other files of texts that B4Work didn't have yet */
  filesAdded: number;
  unchanged: number;
  skipped: number;
  conflicts: VaultMirrorConflict[];
  /** Files in the folder belonging to pages that this B4Work doesn't have */
  unknownPageFiles?: string[];
  /** Files in the folder belonging to items that this B4Work doesn't have */
  unknownItemFiles?: string[];
  warnings?: string[];
  dryRun?: boolean;
}

// ---------------------------------------------------------------------------
// Local Scheduled Daemon Routines
// ---------------------------------------------------------------------------

export const RoutineKindSchema = z.enum(["daily_backup", "weekly_review_page", "github_sync"]);
export type RoutineKind = z.infer<typeof RoutineKindSchema>;

export const RoutineCadenceSchema = z.enum(["hourly", "daily", "weekly"]);
export type RoutineCadence = z.infer<typeof RoutineCadenceSchema>;

export const ScheduledRoutineSchema = z.object({
  id: z.string(),
  kind: RoutineKindSchema,
  name: z.string(),
  description: z.string(),
  cadence: RoutineCadenceSchema,
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  lastRunAt: z.string().nullable(),
  lastStatus: z.enum(["ok", "error"]).nullable(),
  lastSummary: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ScheduledRoutine = z.infer<typeof ScheduledRoutineSchema>;

export const UpdateRoutineInputSchema = z.object({
  enabled: z.boolean().optional(),
  cadence: RoutineCadenceSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateRoutineInput = z.infer<typeof UpdateRoutineInputSchema>;

export const RoutineRunSchema = z.object({
  id: z.string(),
  routineId: z.string(),
  status: z.enum(["ok", "error"]),
  summary: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

export interface BackupVerifyResult {
  ok: boolean;
  filePath: string;
  sizeBytes: number;
  /** True when the backup file is password-encrypted. */
  encrypted?: boolean;
  /** True when verifying this encrypted backup needs the user's password. */
  passwordRequired?: boolean;
  /** True when a supplied password did not match this encrypted backup. */
  wrongPassword?: boolean;
  integrityOk: boolean;
  foreignKeysOk: boolean;
  fts5Ok: boolean;
  /** True when >200 MiB read-only fallback ran read-only FTS5 validation and skipped deep FTS5 checksums. */
  fts5DeepCheckSkipped?: boolean;
  schemaValid: boolean;
  counts: {
    spaces: number;
    projects?: number;
    items: number;
    pages: number;
    habits: number;
    cycles: number;
    standingOrders: number;
    focusSessions: number;
    itemComments?: number;
    events: number;
  };
  errors: string[];
}

export interface BackupRestoreResult {
  restoredFrom: string;
  targetDbPath: string;
  preRestoreBackupPath: string | null;
  counts: BackupVerifyResult["counts"];
  /** Files that came with the backup, and those that could not be read */
  copiedFiles: number;
  failedFiles: number;
  /** Computer-local features set up in the backup that aren't set up on this computer yet. */
  notBroughtAlong: NotBroughtAlongFeature[];
}

// ---------------------------------------------------------------------------
// Local Git Worktree & Repo Awareness (Read-Only Space Integration)
// ---------------------------------------------------------------------------

export const SpaceGitCommitSchema = z.object({
  hash: z.string(),
  shortHash: z.string(),
  subject: z.string(),
  authorName: z.string(),
  authoredAt: z.string(),
});
export type SpaceGitCommit = z.infer<typeof SpaceGitCommitSchema>;

export const SpaceGitWorktreeSchema = z.object({
  name: z.string(),
  displayPath: z.string(),
  branch: z.string().nullable(),
  headShort: z.string().nullable(),
  isMain: z.boolean(),
  isCurrent: z.boolean(),
  isBare: z.boolean(),
  isDetached: z.boolean(),
  isLocked: z.boolean(),
  isPrunable: z.boolean(),
});
export type SpaceGitWorktree = z.infer<typeof SpaceGitWorktreeSchema>;

export const SpaceGitChangedFileSchema = z.object({
  path: z.string(),
  status: z.enum(["staged", "modified", "untracked", "conflicted", "renamed"]),
});
export type SpaceGitChangedFile = z.infer<typeof SpaceGitChangedFileSchema>;

export const SpaceGitDiffStatFileSchema = z.object({
  path: z.string(),
  insertions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  binary: z.boolean(),
});
export type SpaceGitDiffStatFile = z.infer<typeof SpaceGitDiffStatFileSchema>;

export const SpaceGitDiffBucketSchema = z.object({
  filesChanged: z.number().int().min(0),
  insertions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  files: z.array(SpaceGitDiffStatFileSchema),
});
export type SpaceGitDiffBucket = z.infer<typeof SpaceGitDiffBucketSchema>;

export const SpaceGitDiffSummarySchema = z.object({
  staged: SpaceGitDiffBucketSchema,
  unstaged: SpaceGitDiffBucketSchema,
  totalInsertions: z.number().int().min(0),
  totalDeletions: z.number().int().min(0),
});
export type SpaceGitDiffSummary = z.infer<typeof SpaceGitDiffSummarySchema>;

export const SpaceGitStatusSchema = z.object({
  configured: z.boolean(),
  available: z.boolean(),
  repoName: z.string().nullable(),
  branch: z.string().nullable(),
  headShort: z.string().nullable(),
  detached: z.boolean(),
  unborn: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  stagedCount: z.number().int().min(0),
  unstagedCount: z.number().int().min(0),
  untrackedCount: z.number().int().min(0),
  conflictedCount: z.number().int().min(0),
  dirty: z.boolean(),
  changedFiles: z.array(SpaceGitChangedFileSchema),
  totalChangedFiles: z.number().int().min(0),
  diffSummary: SpaceGitDiffSummarySchema.nullable().optional(),
  worktrees: z.array(SpaceGitWorktreeSchema),
  recentCommits: z.array(SpaceGitCommitSchema),
  error: z.string().nullable(),
  checkedAt: z.string(),
});
export type SpaceGitStatus = z.infer<typeof SpaceGitStatusSchema>;

// ---------------------------------------------------------------------------
// Universal Local Importer (Linear / Todoist / Plane / Generic CSV, Trello JSON, B4Work JSON)
// ---------------------------------------------------------------------------

export const DetectedImportFormatSchema = z.enum([
  "linear_csv",
  "todoist_csv",
  "plane_csv",
  "generic_csv",
  "trello_json",
  "b4work_json",
]);
export type DetectedImportFormat = z.infer<typeof DetectedImportFormatSchema>;

export const ImportFormatSchema = z.union([z.literal("auto"), DetectedImportFormatSchema]);
export type ImportFormat = z.infer<typeof ImportFormatSchema>;

export const WorkspaceImportInputSchema = z.object({
  format: ImportFormatSchema.default("auto"),
  content: z.string().min(1).max(105_000_000),
  targetSpaceId: z.string().nullable().optional(),
  createSpaceName: z.string().trim().min(1).max(80).optional(),
});
export type WorkspaceImportInput = z.infer<typeof WorkspaceImportInputSchema>;

export const WorkspaceImportSpaceDestinationSchema = z.object({
  sourceName: z.string(),
  targetSpaceId: z.string().nullable(),
  targetName: z.string(),
  status: z.enum(["existing", "new"]),
  matchedBy: z.enum(["id", "name", "target"]).optional(),
  itemCount: z.number().int().min(0),
  pageCount: z.number().int().min(0).optional(),
  habitCount: z.number().int().min(0).optional(),
});
export type WorkspaceImportSpaceDestination = z.infer<typeof WorkspaceImportSpaceDestinationSchema>;

export const WorkspaceImportPreviewItemSchema = z.object({
  title: z.string(),
  priority: ItemPrioritySchema,
  statusHint: z.string().nullable(),
  scheduledFor: DateKeySchema.nullable(),
  dueAt: z.string().nullable(),
  completed: z.boolean(),
  labels: z.array(z.string()),
  isSubtask: z.boolean(),
});
export type WorkspaceImportPreviewItem = z.infer<typeof WorkspaceImportPreviewItemSchema>;

export const WorkspaceImportPreviewSchema = z.object({
  detectedFormat: DetectedImportFormatSchema,
  counts: z.object({
    spacesToCreate: z.number().int().min(0),
    labelsToCreate: z.number().int().min(0),
    fieldDefinitions: z.number().int().min(0).optional(),
    projects: z.number().int().min(0).optional(),
    cycles: z.number().int().min(0).optional(),
    items: z.number().int().min(0),
    subtasks: z.number().int().min(0),
    pages: z.number().int().min(0),
    pageTemplates: z.number().int().min(0).optional(),
    habits: z.number().int().min(0),
    habitEntries: z.number().int().min(0).optional(),
    focusSessions: z.number().int().min(0).optional(),
    comments: z.number().int().min(0).optional(),
    skipped: z.number().int().min(0),
  }),
  inFile: z
    .object({
      spaces: z.number().int().min(0),
      labels: z.number().int().min(0),
      fieldDefinitions: z.number().int().min(0).optional(),
      cycles: z.number().int().min(0).optional(),
      items: z.number().int().min(0),
      pages: z.number().int().min(0),
      pageTemplates: z.number().int().min(0).optional(),
      habits: z.number().int().min(0),
      habitEntries: z.number().int().min(0).optional(),
      focusSessions: z.number().int().min(0).optional(),
      comments: z.number().int().min(0).optional(),
    })
    .optional(),
  alreadyPresent: z
    .object({
      items: z.number().int().min(0),
      pages: z.number().int().min(0),
      habits: z.number().int().min(0),
      habitEntries: z.number().int().min(0).optional(),
      focusSessions: z.number().int().min(0).optional(),
      comments: z.number().int().min(0).optional(),
    })
    .optional(),
  inTrash: z
    .object({
      items: z.number().int().min(0),
      pages: z.number().int().min(0),
      habits: z.number().int().min(0),
      spaces: z.number().int().min(0).optional(),
    })
    .optional(),
  spaceDestinations: z.array(WorkspaceImportSpaceDestinationSchema).optional(),
  truncated: z.boolean().optional(),
  unresolvedItemMentions: z.number().int().min(0).optional(),
  dueTimesNormalized: z.number().int().min(0).optional(),
  undatedCompletedCount: z.number().int().min(0).optional(),
  skippedSummary: z.string().optional(),
  suggestedSpaceName: z.string().optional(),
  spaceNames: z.array(z.string()),
  labelNames: z.array(z.string()),
  fieldNames: z.array(z.string()).optional(),
  sampleItems: z.array(WorkspaceImportPreviewItemSchema),
  warnings: z.array(z.string()),
});
export type WorkspaceImportPreview = z.infer<typeof WorkspaceImportPreviewSchema>;

export const WorkspaceImportCommitResultSchema = z.object({
  detectedFormat: DetectedImportFormatSchema,
  batchId: z.string(),
  created: z.object({
    spaces: z.number().int().min(0),
    labels: z.number().int().min(0),
    fieldDefinitions: z.number().int().min(0).optional(),
    projects: z.number().int().min(0).optional(),
    cycles: z.number().int().min(0).optional(),
    items: z.number().int().min(0),
    subtasks: z.number().int().min(0),
    pages: z.number().int().min(0),
    pageTemplates: z.number().int().min(0).optional(),
    habits: z.number().int().min(0),
    habitEntries: z.number().int().min(0).optional(),
    focusSessions: z.number().int().min(0).optional(),
    comments: z.number().int().min(0).optional(),
  }),
  skipped: z.number().int().min(0),
  truncated: z.boolean().optional(),
  warnings: z.array(z.string()),
});
export type WorkspaceImportCommitResult = z.infer<typeof WorkspaceImportCommitResultSchema>;

// ---------------------------------------------------------------------------
// Item Thread Comments & Per-Item Activity Timeline (v0.7 Wave 14A)
// ---------------------------------------------------------------------------

export const ItemCommentKindSchema = z.enum(["note", "question", "answer", "handoff", "approved"]);
export type ItemCommentKind = z.infer<typeof ItemCommentKindSchema>;

export const ItemCommentSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  actorType: ActorTypeSchema,
  actorId: z.string(),
  kind: ItemCommentKindSchema,
  body: z.string(),
  threadId: z.string().nullable(),
  deletedAt: IsoTimestampSchema.nullable(),
  editedAt: IsoTimestampSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ItemComment = z.infer<typeof ItemCommentSchema>;

export const CreateItemCommentInputSchema = z.object({
  id: ExplicitEntityIdSchema.optional(),
  itemId: z.string().min(1),
  body: z.string().trim().min(1).max(4000),
  kind: ItemCommentKindSchema.default("note"),
});
export type CreateItemCommentInput = z.infer<typeof CreateItemCommentInputSchema>;

export const UpdateItemCommentInputSchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1).optional(),
  body: z.string().trim().min(1).max(4000),
  expectedBody: z.string().optional(),
  expectedUpdatedAt: z.string().min(1).optional(),
});
export type UpdateItemCommentInput = z.infer<typeof UpdateItemCommentInputSchema>;

export const DeleteItemCommentInputSchema = z.object({
  id: z.string().min(1),
  itemId: z.string().min(1).optional(),
});
export type DeleteItemCommentInput = z.infer<typeof DeleteItemCommentInputSchema>;

export const ReplyHandbackModeSchema = z.enum(["agent", "clear", "complete"]);
export type ReplyHandbackMode = z.infer<typeof ReplyHandbackModeSchema>;

export const ReplyToItemInputSchema = z.object({
  itemId: z.string().min(1),
  body: z.string().trim().min(1).max(4000),
  handback: ReplyHandbackModeSchema.default("agent"),
  kind: z.enum(["answer", "approved"]).optional(),
  /** When answering one of several open agent questions, the ID of that question. */
  questionId: z.string().trim().min(1).max(64).optional(),
  waitingNote: z.string().trim().max(500).nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
  /** Gives the user a few seconds to take it back before an agent in T3 Code gets it. */
  letsUndo: z.boolean().optional(),
});
export type ReplyToItemInput = z.infer<typeof ReplyToItemInputSchema>;

export const ReplyToItemResultSchema = z.object({
  item: ItemSchema,
  comment: ItemCommentSchema,
  batchId: z.string(),
  openSubtaskIds: z.array(z.string()).optional(),
  remainingQuestions: z.number().int().positive().optional(),
});
export type ReplyToItemResult = z.infer<typeof ReplyToItemResultSchema>;

export const ItemTimelineEntrySchema = z.discriminatedUnion("entryType", [
  z.object({
    entryType: z.literal("comment"),
    id: z.string(),
    createdAt: z.string(),
    actorType: ActorTypeSchema,
    actorId: z.string(),
    threadId: z.string().nullable(),
    comment: ItemCommentSchema,
  }),
  z.object({
    entryType: z.literal("event"),
    id: z.string(),
    seq: z.number().int(),
    createdAt: z.string(),
    actorType: ActorTypeSchema,
    actorId: z.string(),
    batchId: z.string().nullable(),
    threadId: z.string().nullable(),
    action: z.string(),
    summary: z.string(),
    changes: z.array(FieldChangeSchema),
    isUndone: z.boolean(),
    undoable: z.boolean(),
    redacted: z.boolean().optional(),
    hasDetails: z.boolean().optional(),
  }),
]);
export type ItemTimelineEntry = z.infer<typeof ItemTimelineEntrySchema>;

export const ItemTimelineResponseSchema = z.object({
  itemId: z.string(),
  comments: z.array(ItemCommentSchema),
  entries: z.array(ItemTimelineEntrySchema),
  commentCount: z.number().int().min(0),
  hasMoreComments: z.boolean().optional(),
  eventCount: z.number().int().min(0),
  hasMoreEvents: z.boolean(),
});
export type ItemTimelineResponse = z.infer<typeof ItemTimelineResponseSchema>;

// ---------------------------------------------------------------------------
// Wave 21A (v1.4.0): User-Authored Page Templates & Bounded Knowledge Graph
// ---------------------------------------------------------------------------

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

export const PageTemplateIconSchema = z.enum(PAGE_TEMPLATE_ICON_IDS);

export const UserPageTemplateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).default(""),
  icon: PageTemplateIconSchema.default("file-text"),
  contentMd: z
    .string()
    .refine(
      (s) => utf8ByteLength(s) <= MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
      `Template content must be at most ${MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES} bytes`,
    ),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreateUserPageTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).optional(),
  icon: PageTemplateIconSchema.optional(),
  contentMd: z
    .string()
    .refine(
      (s) => utf8ByteLength(s) <= MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
      `Template content must be at most ${MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES} bytes`,
    ),
});
export type CreateUserPageTemplateInput = z.infer<typeof CreateUserPageTemplateInputSchema>;

export const UpdateUserPageTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(240).optional(),
  icon: PageTemplateIconSchema.optional(),
  contentMd: z
    .string()
    .refine(
      (s) => utf8ByteLength(s) <= MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
      `Template content must be at most ${MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES} bytes`,
    )
    .optional(),
});
export type UpdateUserPageTemplateInput = z.infer<typeof UpdateUserPageTemplateInputSchema>;

export const PagesGraphQuerySchema = z.object({
  spaceId: z.string().min(1).nullable().optional(),
  focusPageId: z.string().min(1).optional(),
  depth: z.union([z.literal(1), z.literal(2)]).optional(),
});
export type PagesGraphQuery = z.infer<typeof PagesGraphQuerySchema>;

export const PagesGraphNodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  spaceColor: z.string().nullable(),
  kind: PageKindSchema,
  degree: z.number().int().min(0),
  isOrphan: z.boolean(),
});
export type PagesGraphNode = z.infer<typeof PagesGraphNodeSchema>;

export const PagesGraphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
});
export type PagesGraphEdge = z.infer<typeof PagesGraphEdgeSchema>;

export const PagesGraphResponseSchema = z.object({
  nodes: z.array(PagesGraphNodeSchema),
  edges: z.array(PagesGraphEdgeSchema),
  truncated: z.boolean(),
  totalNodes: z.number().int().min(0),
});
export type PagesGraphResponse = z.infer<typeof PagesGraphResponseSchema>;

// ---------------------------------------------------------------------------
// Wave 22A (v1.5.0): Focus Extend & Recently Deleted (Trash)
// ---------------------------------------------------------------------------

export const ExtendFocusSessionInputSchema = z.object({
  id: z.string().min(1),
  addMinutes: z.number().int().min(1).max(120),
});
export type ExtendFocusSessionInput = z.infer<typeof ExtendFocusSessionInputSchema>;

export const TrashEntityTypeSchema = z.enum(["item", "page", "space", "project", "habit", "cycle"]);
export type TrashEntityType = z.infer<typeof TrashEntityTypeSchema>;

export const TrashEntrySchema = z.object({
  entityType: TrashEntityTypeSchema,
  id: z.string(),
  title: z.string(),
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  spaceColor: z.string().nullable(),
  parentSpaceDeleted: z.boolean(),
  parentId: z.string().nullable().optional(),
  parentTitle: z.string().nullable().optional(),
  parentDeleted: z.boolean().optional(),
  deletedAt: z.string(),
  meta: z.string().nullable(),
});
export type TrashEntry = z.infer<typeof TrashEntrySchema>;

export const ListTrashQuerySchema = z.object({
  entityType: TrashEntityTypeSchema.optional(),
  idPrefix: ItemIdPrefixSchema.optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListTrashQuery = z.infer<typeof ListTrashQuerySchema>;

export const RestoreTrashInputSchema = z.object({
  entityType: TrashEntityTypeSchema,
  id: z.string().min(1),
  includeParent: z.boolean().optional(),
});
export type RestoreTrashInput = z.infer<typeof RestoreTrashInputSchema>;

export const RestoreTrashResultSchema = z.object({
  entityType: TrashEntityTypeSchema,
  id: z.string(),
  title: z.string(),
  warnings: z.array(z.string()),
  restoredSubtaskCount: z.number().int().min(0).optional(),
  relinkedItemCount: z.number().int().min(0).optional(),
  batchId: z.string().optional(),
});
export type RestoreTrashResult = z.infer<typeof RestoreTrashResultSchema>;

export const PurgeTrashInputSchema = z
  .object({
    entityType: TrashEntityTypeSchema,
    id: z.string().min(1),
  })
  .strict();
export type PurgeTrashInput = z.infer<typeof PurgeTrashInputSchema>;

export const PurgeTrashResultSchema = BackupAwarenessSchema.extend({
  entityType: TrashEntityTypeSchema,
  id: z.string(),
  title: z.string(),
  purgedSubtaskCount: z.number().int().min(0).optional(),
  deletedFiles: z.array(z.string()),
});
export type PurgeTrashResult = z.infer<typeof PurgeTrashResultSchema>;

export const RedactEventResultSchema = BackupAwarenessSchema.extend({
  event: EventLogEntrySchema,
  deletedFiles: z.array(z.string()),
});
export type RedactEventResult = z.infer<typeof RedactEventResultSchema>;

export const DeletePageRevisionResultSchema = BackupAwarenessSchema.extend({
  deleted: z.literal(true),
  pageId: z.string(),
  revisionId: z.string(),
  deletedFiles: z.array(z.string()),
});
export type DeletePageRevisionResult = z.infer<typeof DeletePageRevisionResultSchema>;

// ---------------------------------------------------------------------------
// Wave 23 (v1.6.0): Structured Search, Space Overview & Full-Loop Agent Handoff
// ---------------------------------------------------------------------------

export * from "./agentConnections.ts";
export * from "./agents.ts";
export * from "./files.ts";
export * from "./searchQuery.ts";
export type { SmartViewListQueryParams } from "./smartViews.ts";
export { normalizeSmartViewFilter, resolveSmartViewFilterToListQuery } from "./smartViews.ts";
export * from "./t3.ts";
export { cleanLine, cleanText, stripTerminalControlChars } from "./text.ts";

export const LinkedPageSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: PageKindSchema,
  spaceId: z.string().nullable(),
  updatedAt: z.string(),
});
export type LinkedPageSummary = z.infer<typeof LinkedPageSummarySchema>;

export const SpaceExternalLinkedPagesGroupSchema = z.object({
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  pageCount: CountSchema,
  itemCount: CountSchema,
});
export type SpaceExternalLinkedPagesGroup = z.infer<typeof SpaceExternalLinkedPagesGroupSchema>;

export const SpaceDeleteInfoSchema = z.object({
  externalLinkedPages: z.array(SpaceExternalLinkedPagesGroupSchema),
  completedItemsCount: CountSchema.optional(),
  focusMinutes: CountSchema.optional(),
});
export type SpaceDeleteInfo = z.infer<typeof SpaceDeleteInfoSchema>;

/** What is going on in a Space, for its overview, the command line and agents. */
export const SpaceOverviewSchema = z.object({
  dateKey: DateKeySchema,
  /** Without the folder on this computer, which is nobody else's business. */
  space: SpaceSchema,
  hasRepo: z.boolean(),
  /** Optional target day for project Spaces, or null when unset / non-project. */
  targetDate: DateKeySchema.nullable(),
  /** Top-level progress (completed items still count after archiving; canceled items excluded). */
  progress: z.object({
    done: CountSchema,
    total: CountSchema,
  }),
  /** Open items (including subtasks) due strictly after `targetDate`. Always 0 without one. */
  dueAfterTargetCount: CountSchema,
  /** First open items due strictly after `targetDate`, earliest due date first. */
  dueAfterTargetItems: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      dueAt: IsoTimestampSchema,
      parentTitle: z.string().nullable().optional(),
    }),
  ),
  statuses: z.array(
    StatusSchema.pick({ id: true, name: true, group: true, color: true }).extend({
      items: CountSchema,
    }),
  ),
  /** How many items the list of the Space shows with each of these filters. */
  open: z.object({
    total: CountSchema,
    overdue: CountSchema,
    dueNext7Days: CountSchema,
    blocked: CountSchema,
    withAgents: CountSchema,
    withOthers: CountSchema,
    later: CountSchema,
  }),
  needsMe: z.array(ItemSchema),
  needsMeTotal: CountSchema.optional(),
  /** What agents want to do, and wait for. */
  approvalsWaiting: CountSchema,
  /** What someone could start with, the most important first. */
  upNext: z.array(ItemSchema),
  subtaskCounts: z.record(z.string(), SubtaskCountSchema),
  activeBlockerCounts: z.record(z.string(), CountSchema),
  activeBlockingCounts: z.record(z.string(), CountSchema),
  last7Days: MetricsSummarySchema.pick({ total: true, doneItems: true }),
  /** Active projects belonging to this Space. */
  projects: z.array(ProjectWithProgressSchema).optional(),
  /** All but the finished ones. */
  cycles: z.array(CycleWithProgressSchema),
  pages: z.array(LinkedPageSummarySchema),
  pagesTotal: CountSchema.optional(),
  habits: z.array(HabitWithProgressSchema),
  agentInstructions: z.string().nullable(),
  templates: z.array(SpaceItemTemplateSchema),
});
export type SpaceOverview = z.infer<typeof SpaceOverviewSchema>;

export const HandoffToAgentInputSchema = z.object({
  itemId: z.string().min(1),
  instructions: z.string().trim().min(1).max(4000),
  agentRef: z.string().trim().max(500).nullable().optional(),
  moveToInProgress: z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type HandoffToAgentInput = z.infer<typeof HandoffToAgentInputSchema>;

export const HandoffToAgentResultSchema = z.object({
  item: ItemSchema,
  comment: ItemCommentSchema,
  batchId: z.string(),
});
export type HandoffToAgentResult = z.infer<typeof HandoffToAgentResultSchema>;

export const StartAgentWorkInputSchema = z.object({
  itemId: z.string().min(1),
  note: z.string().trim().max(4000).optional(),
  agentRef: z.string().trim().max(500).nullable().optional(),
  moveToInProgress: z.boolean().optional(),
  takeover: z.boolean().optional(),
  allowBlocked: z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
});
export type StartAgentWorkInput = z.infer<typeof StartAgentWorkInputSchema>;

export const StartAgentWorkResultSchema = z.object({
  item: ItemSchema,
  comment: ItemCommentSchema,
  batchId: z.string(),
  statusChanged: z.boolean(),
  spaceInstructions: z.string().nullable(),
  openBlockers: z.array(z.object({ id: z.string(), title: z.string() })),
});
export type StartAgentWorkResult = z.infer<typeof StartAgentWorkResultSchema>;

/** Shorter than a comment, because it is added to one below a short text. */
const AgentDetailsSchema = z.string().trim().max(3400).optional();

const AgentLinkInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  title: z.string().trim().max(120).optional(),
  kind: ItemLinkKindSchema.optional(),
});

export const AskHumanInputSchema = z
  .object({
    itemId: z.string().min(1).optional(),
    title: z.string().trim().min(1).max(240).optional(),
    spaceId: z.string().nullable().optional(),
    priority: ItemPrioritySchema.optional(),
    question: z.string().trim().min(1).max(500),
    details: AgentDetailsSchema,
    /** To pick from, as `readSuggestedAnswers` reads them. */
    answers: z.array(z.string().trim().min(1).max(MAX_ANSWER_LEN)).max(MAX_ANSWERS).optional(),
    addLinks: z.array(AgentLinkInputSchema).max(10).optional(),
    agentRef: z.string().trim().max(500).nullable().optional(),
  })
  .refine((v) => Boolean(v.itemId || v.title), {
    message: "Either itemId or title is required",
  });
export type AskHumanInput = z.infer<typeof AskHumanInputSchema>;

export const FinishAgentWorkInputSchema = z.object({
  itemId: z.string().min(1),
  summary: z.string().trim().min(1).max(500),
  details: AgentDetailsSchema,
  needsReview: z.boolean().optional(),
  agentRef: z.string().trim().max(500).nullable().optional(),
  addLinks: z.array(AgentLinkInputSchema).max(10).optional(),
});
export type FinishAgentWorkInput = z.infer<typeof FinishAgentWorkInputSchema>;

export const BrowserAccessSettingsSchema = z.object({
  requireBrowserToken: z.boolean(),
  /** Full path to the private `daemon.token` file (never its contents), or null when not file-backed. */
  tokenPath: z.string().nullable(),
  /** True when `B4WORK_TOKEN` env var supplies the key instead of `daemon.token`. */
  tokenFromEnv: z.boolean(),
  /** False when bound to a non-loopback network host, where new browsers always ask for the key. */
  autoCookieAllowed: z.boolean(),
});
export type BrowserAccessSettings = z.infer<typeof BrowserAccessSettingsSchema>;

export const UpdateBrowserAccessSettingsInputSchema = z
  .object({
    requireBrowserToken: z.boolean(),
  })
  .strict();
export type UpdateBrowserAccessSettingsInput = z.infer<
  typeof UpdateBrowserAccessSettingsInputSchema
>;

export const DailyCapacityMinutesSchema = z.number().int().min(1).max(1440);

export const UpdateDailyCapacityInputSchema = z
  .object({
    dailyCapacityMinutes: DailyCapacityMinutesSchema.nullable(),
  })
  .strict();
export type UpdateDailyCapacityInput = z.infer<typeof UpdateDailyCapacityInputSchema>;

export const DailyCapacitySettingsSchema = z.object({
  dailyCapacityMinutes: DailyCapacityMinutesSchema.nullable(),
});
export type DailyCapacitySettings = z.infer<typeof DailyCapacitySettingsSchema>;

export const AuthHandoffResponseSchema = z.object({
  code: z.string().min(1),
  expiresAt: IsoTimestampSchema,
});
export type AuthHandoffResponse = z.infer<typeof AuthHandoffResponseSchema>;

export const RunSmartViewQuerySchema = z.object({
  date: DateKeySchema.optional(),
  sortBy: ItemSortBySchema.optional(),
  sortDir: SortDirSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(10_000).optional(),
});
export type RunSmartViewQuery = z.infer<typeof RunSmartViewQuerySchema>;

export type {
  AboutPayload,
  ChangelogEntry,
  UpdateCheckState,
  UpdateInstallPhase,
  UpdateInstallState,
  UpdateSettings,
  UpdateSettingsPatch,
  UpdateStatus,
} from "./updates.ts";
export {
  DEFAULT_UPDATE_SETTINGS,
  IDLE_UPDATE_INSTALL_STATE,
  isNewerVersion,
  normalizeGithubRepo,
  parseChangelog,
  parseSemver,
} from "./updates.ts";

export const RunSmartViewResultSchema = z.object({
  viewId: z.string(),
  name: z.string(),
  builtin: z.boolean(),
  missingSpace: z.boolean(),
  items: z.array(ItemSchema),
  total: z.number().int().min(0),
  hasMore: z.boolean(),
  subtaskCounts: z.record(z.string(), SubtaskCountSchema),
  activeBlockerCounts: z.record(z.string(), z.number().int().min(0)),
  activeBlockingCounts: z.record(z.string(), z.number().int().min(0)).optional(),
});
export type RunSmartViewResult = z.infer<typeof RunSmartViewResultSchema>;

import { randomUUID } from "node:crypto";
import {
  type ActorType,
  type CreateCycleInput,
  type CycleFinishedSummary,
  CycleFinishedSummarySchema,
  cleanLine,
  cleanText,
  type DaySlot,
  DEFAULT_LIST_NAME,
  type DetectedImportFormat,
  FieldKeySchema,
  type FieldType,
  FieldTypeSchema,
  type HabitBreak,
  type HabitTargetHistoryEntry,
  type ItemCommentKind,
  type ItemLink,
  ItemLinkKindSchema,
  type ItemPriority,
  inferItemLinkKind,
  isProjectSpace,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINKS,
  MAX_SPACE_AGENT_INSTRUCTIONS_LEN,
  MAX_SPACE_SAVED_VIEWS,
  MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
  MAX_USER_PAGE_TEMPLATES,
  type ModuleConfigRecord,
  type ModuleId,
  normalizeDueAtToDayIso,
  normalizeStartTime,
  OrderKeySchema,
  PAGE_TEMPLATE_ICON_IDS,
  type PageTemplateIcon,
  type ProjectKind,
  ProjectKindSchema,
  type ProjectStatus,
  ProjectStatusSchema,
  parseScheduledForInput,
  REQUEST_FIELD_TYPES,
  type RepeatRule,
  RepeatRuleSchema,
  type RequestFields,
  RequestFieldsSchema,
  readSavedViews,
  readSpaceAgentInstructions,
  readSpaceTargetDate,
  SavedCycleStatusSchema,
  type SmartView,
  type SmartViewFilter,
  SmartViewFilterSchema,
  type Space,
  type SpaceItemTemplate,
  SpaceItemTemplateSchema,
  type SpaceSavedView,
  type SpaceTemplate,
  type Status,
  type StatusGroup,
  StatusGroupSchema,
  shiftDateKey,
  validateItemLinkUrl,
  type WaitingOn,
  type WorkspaceImportCommitResult,
  type WorkspaceImportInput,
  type WorkspaceImportPreview,
  type WorkspaceImportSpaceDestination,
} from "@b4work/contracts";
import { ACTIVE_CYCLE_FILTER, NO_CYCLE_FILTER } from "@b4work/contracts/cycles";
import {
  normalizeHabitBreaks,
  normalizeHabitTargetHistory,
  roundHabitValue,
} from "@b4work/contracts/habits";
import { extractItemMentions, rewriteItemMentionIds } from "@b4work/contracts/itemMentions";
import {
  isValidHexColor,
  LABEL_COLOR_PALETTE,
  normalizeLabelName,
  sanitizeLabelColor,
} from "@b4work/contracts/labels";
import { isOpenGroup, statusKind, subtaskStatusName } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import { resolveEffectiveModules, SPACE_TEMPLATES } from "@b4work/modules";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import { B4WorkError } from "./errors.ts";
import { isValidExplicitEntityId } from "./ids.ts";
import { isStashedFieldKey, randomFieldKey, toIdRange } from "./mappers.ts";
import { MAX_SMART_VIEWS } from "./smartViews.ts";
import { allocateFreeFieldKey, type InitialSpaceStatusSpec } from "./spaces.ts";

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MiB (third-party formats)
export const MAX_B4WORK_JSON_IMPORT_BYTES = 100 * 1024 * 1024; // 100 MiB (B4Work JSON export)
export const MAX_IMPORT_ITEMS = 500;
export const MAX_IMPORT_LABELS = 100;
export const MAX_IMPORT_PAGES = 200;
export const MAX_IMPORT_HABITS = 100;
export const MAX_IMPORT_HABIT_ENTRIES_PER_HABIT = 730;
export const MAX_IMPORT_CYCLES = 100;
export const MAX_IMPORT_FOCUS_SESSIONS = 500;
export const MAX_IMPORT_SPACES = 20;
export const MAX_IMPORT_COMMENTS = 1000;

export interface ImportLimits {
  maxSpaces?: number;
  maxItems?: number;
  maxLabels?: number;
  maxPages?: number;
  maxHabits?: number;
  maxHabitEntriesPerHabit?: number;
  maxCycles?: number;
  maxFocusSessions?: number;
  maxComments?: number;
  maxDescriptionLength?: number;
  maxPageContentLength?: number;
  maxFieldValueLength?: number;
  maxFieldDefsPerSpace?: number;
}

interface ResolvedImportLimits {
  maxSpaces: number;
  maxItems: number;
  maxLabels: number;
  maxPages: number;
  maxHabits: number;
  maxHabitEntriesPerHabit: number;
  maxCycles: number;
  maxFocusSessions: number;
  maxComments: number;
  maxDescriptionLength: number;
  maxPageContentLength: number;
  maxFieldValueLength: number;
  maxFieldDefsPerSpace: number;
}

function resolveImportLimits(
  format: DetectedImportFormat,
  override?: ImportLimits,
): ResolvedImportLimits {
  if (format === "b4work_json") {
    return {
      maxSpaces: override?.maxSpaces ?? Number.POSITIVE_INFINITY,
      maxItems: override?.maxItems ?? Number.POSITIVE_INFINITY,
      maxLabels: override?.maxLabels ?? Number.POSITIVE_INFINITY,
      maxPages: override?.maxPages ?? Number.POSITIVE_INFINITY,
      maxHabits: override?.maxHabits ?? Number.POSITIVE_INFINITY,
      maxHabitEntriesPerHabit: override?.maxHabitEntriesPerHabit ?? Number.POSITIVE_INFINITY,
      maxCycles: override?.maxCycles ?? Number.POSITIVE_INFINITY,
      maxFocusSessions: override?.maxFocusSessions ?? Number.POSITIVE_INFINITY,
      maxComments: override?.maxComments ?? Number.POSITIVE_INFINITY,
      maxDescriptionLength: override?.maxDescriptionLength ?? Number.POSITIVE_INFINITY,
      maxPageContentLength: override?.maxPageContentLength ?? Number.POSITIVE_INFINITY,
      maxFieldValueLength: override?.maxFieldValueLength ?? Number.POSITIVE_INFINITY,
      maxFieldDefsPerSpace: override?.maxFieldDefsPerSpace ?? Number.POSITIVE_INFINITY,
    };
  }
  return {
    maxSpaces: override?.maxSpaces ?? MAX_IMPORT_SPACES,
    maxItems: override?.maxItems ?? MAX_IMPORT_ITEMS,
    maxLabels: override?.maxLabels ?? MAX_IMPORT_LABELS,
    maxPages: override?.maxPages ?? MAX_IMPORT_PAGES,
    maxHabits: override?.maxHabits ?? MAX_IMPORT_HABITS,
    maxHabitEntriesPerHabit:
      override?.maxHabitEntriesPerHabit ?? MAX_IMPORT_HABIT_ENTRIES_PER_HABIT,
    maxCycles: override?.maxCycles ?? MAX_IMPORT_CYCLES,
    maxFocusSessions: override?.maxFocusSessions ?? MAX_IMPORT_FOCUS_SESSIONS,
    maxComments: override?.maxComments ?? MAX_IMPORT_COMMENTS,
    maxDescriptionLength: override?.maxDescriptionLength ?? 20_000,
    maxPageContentLength: override?.maxPageContentLength ?? 200_000,
    maxFieldValueLength: override?.maxFieldValueLength ?? 2000,
    maxFieldDefsPerSpace: override?.maxFieldDefsPerSpace ?? 25,
  };
}

const COUNT_FORMATTER = new Intl.NumberFormat("en-US");
const LIST_FORMATTER = new Intl.ListFormat("en");

function fmtNum(n: number): string {
  return COUNT_FORMATTER.format(n);
}

function fmtCountOf(n: number, noun: string): string {
  return `${fmtNum(n)} ${noun}${n === 1 ? "" : "s"}`;
}

function wasWere(n: number): string {
  return n === 1 ? "was" : "were";
}

function describeFormattedCounts(
  entries: ReadonlyArray<readonly [count: number | undefined, noun: string]>,
): string {
  const parts = entries.flatMap(([count, noun]) => (count ? [fmtCountOf(count, noun)] : []));
  return LIST_FORMATTER.format(parts);
}

function formatLeftOutWarning(
  count: number,
  noun: string,
  limit?: number,
  scope = "per import",
): string {
  const base = `${fmtCountOf(count, noun)} ${wasWere(count)} left out`;
  if (limit !== undefined && Number.isFinite(limit)) {
    return `${base} (limit is ${fmtNum(limit)} ${scope}).`;
  }
  return `${base}.`;
}

function formatSkippedBySpaceWarning(
  counts: {
    items: number;
    pages: number;
    habits: number;
    cycles: number;
    focusSessions: number;
    comments: number;
  },
  reason: "skipped" | "missing",
): string | null {
  const total =
    counts.items +
    counts.pages +
    counts.habits +
    counts.cycles +
    counts.focusSessions +
    counts.comments;
  if (total === 0) return null;
  const parts = describeFormattedCounts([
    [counts.items, "item"],
    [counts.pages, "page"],
    [counts.habits, "habit"],
    [counts.cycles, "cycle"],
    [counts.focusSessions, "focus session"],
    [counts.comments, "comment"],
  ]);
  const verb = wasWere(total);
  const pronoun = total === 1 ? "its" : "their";
  const tail =
    reason === "skipped"
      ? `because ${pronoun} Space was skipped.`
      : `because ${pronoun} Space is not in the file.`;
  return `${parts} ${verb} left out ${tail}`;
}

function formatInTrashWarning(
  inTrash: { spaces: number; items: number; pages: number; habits: number },
  isPreview: boolean,
): string | null {
  const total = inTrash.spaces + inTrash.items + inTrash.pages + inTrash.habits;
  if (total === 0) return null;
  const breakdown = describeFormattedCounts([
    [inTrash.spaces, "Space"],
    [inTrash.items, "item"],
    [inTrash.pages, "page"],
    [inTrash.habits, "habit"],
  ]);
  const verb = total === 1 ? "is" : "are";
  const tail = isPreview ? "and will stay in the Trash." : "and stayed in the Trash.";
  return `${fmtNum(total)} ${verb} in the Trash here (${breakdown}) ${tail}`;
}

function sliceToLimit(raw: string, maxLength: number): string {
  return Number.isFinite(maxLength) ? raw.slice(0, maxLength) : raw;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TRELLO_COLOR_HEX: Record<string, string> = {
  green: "#10b981",
  green_dark: "#059669",
  green_light: "#34d399",
  yellow: "#eab308",
  yellow_dark: "#ca8a04",
  yellow_light: "#facc15",
  orange: "#f97316",
  orange_dark: "#ea580c",
  orange_light: "#fb923c",
  red: "#ef4444",
  red_dark: "#dc2626",
  red_light: "#f87171",
  purple: "#8b5cf6",
  purple_dark: "#7c3aed",
  purple_light: "#a78bfa",
  blue: "#3b82f6",
  blue_dark: "#2563eb",
  blue_light: "#60a5fa",
  sky: "#06b6d4",
  sky_dark: "#0891b2",
  sky_light: "#22d3ee",
  lime: "#84cc16",
  lime_dark: "#65a30d",
  lime_light: "#a3e635",
  pink: "#ec4899",
  pink_dark: "#db2777",
  pink_light: "#f472b6",
  black: "#64748b",
  black_dark: "#475569",
  black_light: "#94a3b8",
};

function resolveTrelloColorHex(rawColor: unknown): string | undefined {
  if (typeof rawColor !== "string") return undefined;
  const norm = rawColor.trim().toLowerCase();
  if (!norm) return undefined;
  const exact = TRELLO_COLOR_HEX[norm];
  if (exact) return exact;
  const base = norm.replace(/_(?:dark|light)$/, "");
  return TRELLO_COLOR_HEX[base];
}

interface PlannedFieldDef {
  key: string;
  label: string;
  type: FieldType;
  options: string[];
  position: number;
}

interface PlannedCycle {
  refKey: string;
  originalId?: string;
  spaceRefKey: string | null;
  name: string;
  description: string;
  startDate: string;
  endDate: string;
  status: CreateCycleInput["status"];
  finishedSummary?: CycleFinishedSummary | null;
}

interface PlannedFocusSession {
  originalId?: string;
  spaceRefKey: string | null;
  itemRefKey: string | null;
  label: string;
  plannedMinutes: number | null;
  actualMinutes: number;
  pausedMs: number;
  status: "completed" | "canceled";
  dateKey: string;
  startedAt: string;
  endedAt: string | null;
  note: string;
  createdAt?: string;
}

interface PlannedSavedView {
  view: SpaceSavedView;
  /** What it filters by, looked up by name because the ids are new in this workspace. */
  statuses: Array<{ name: string; group: StatusGroup } | undefined>;
  labelRefKeys: Array<string | undefined>;
  projectRefKeys: Array<string | undefined>;
  cycleRefKeys: Array<string | undefined>;
}

interface PlannedSpace {
  refKey: string;
  originalId?: string;
  name: string;
  slugHint?: string;
  description: string;
  icon?: string;
  color: string;
  template: SpaceTemplate;
  targetDate?: string;
  position?: number;
  archivedAt?: string | null;
  agentInstructions?: string;
  requests?: RequestFields;
  rawItemTemplates?: unknown[];
  savedViews?: PlannedSavedView[];
  fieldDefinitions?: PlannedFieldDef[];
  initialStatuses?: InitialSpaceStatusSpec[];
}

interface PlannedLabel {
  refKey: string;
  name: string;
  color: string;
  spaceRefKey: string | null;
}

interface PlannedProject {
  refKey: string;
  originalId?: string;
  spaceRefKey: string | null;
  name: string;
  description: string;
  color?: string;
  kind?: ProjectKind;
  status?: ProjectStatus;
  targetDate?: string | null;
  position?: string;
  archivedAt?: string | null;
}

interface PlannedItem {
  refKey: string;
  originalId?: string;
  parentRefKey: string | null;
  spaceRefKey: string | null;
  /** Original Space ref in the file (`bh_sp_<oldId>`), kept even when importing into another target Space. */
  sourceSpaceKey?: string | null;
  projectRefKey?: string | null;
  cycleRefKey?: string | null;
  /** Preserved B4Work item type (`task`, `intake`, or `goal`) when present in B4Work JSON. */
  itemType?: "task" | "intake" | "goal";
  title: string;
  description: string;
  statusName: string | null;
  statusGroup: StatusGroup | null;
  priority: ItemPriority;
  scheduledFor: string | null;
  /** Inclusive multi-day end date (`meta.endDate >= scheduledFor`). */
  endDate?: string | null;
  startTime?: string | null;
  /** Optional end clock time (`meta.endTime`, 24-hour `HH:MM`) for multi-day timed items. */
  endTime?: string | null;
  dueAt: string | null;
  dueHadTimeOfDay?: boolean;
  estimatedMinutes?: number | null;
  daySlot?: DaySlot | null;
  siblingPosition?: string | null;
  completedAt: string | null;
  /** True when an imported item is marked done without a completion date (excluded from Metrics). */
  undatedCompletion?: boolean;
  archivedAt: string | null;
  repeatRule: RepeatRule | null;
  /** Remembered day-of-month anchor (`1..31`) for clamped monthly/yearly repeats. */
  recurrenceAnchorDay?: number;
  /** Next request date (`YYYY-MM-DD`) stored in `meta.requestOn`. */
  requestOn?: string;
  /** Reference (`bh_it_<oldId>`) for `meta.recurrenceSeriesId` when present in the file. */
  recurrenceSeriesRefKey?: string;
  /** Preserved valid explicit ID for `meta.recurrenceSeriesId` when the original root isn't in the file. */
  recurrenceSeriesRawId?: string;
  /** Reference (`bh_it_<oldId>`) for `meta.spawnedFromItemId` when present in the file. */
  spawnedFromRefKey?: string;
  fields: Record<string, unknown>;
  links?: ItemLink[];
  waitingOn: WaitingOn | null;
  waitingNote: string | null;
  labelRefKeys: string[];
  blockedByRefKeys?: string[];
  createdAt?: string;
}

interface PlannedPage {
  originalId?: string;
  spaceRefKey: string | null;
  linkedItemRefKey?: string | null;
  kind: "doc" | "daily_log";
  title: string;
  contentMd: string;
  dateKey: string | null;
}

interface PlannedHabit {
  originalId?: string;
  spaceRefKey: string | null;
  title: string;
  description?: string;
  targetPerWeek: number;
  targetHistory?: HabitTargetHistoryEntry[];
  breaks?: HabitBreak[];
  dailyTarget?: number | null;
  unit?: string;
  color: string;
  entries?: Array<{ dateKey: string; completed: boolean; value?: number | null; note: string }>;
}

interface PlannedComment {
  originalId?: string;
  itemRefKey: string;
  actorType: ActorType;
  actorId: string;
  kind: ItemCommentKind;
  body: string;
  threadId: string | null;
  createdAt?: string;
  editedAt?: string | null;
}

interface PlannedSmartView {
  name: string;
  icon: string;
  color: string;
  spaceRefKeys: Array<string | null>;
  labelRefKeys: string[];
  projectRefKeys: string[];
  groupBy?: SmartView["groupBy"];
  sortBy?: SmartView["sortBy"];
  sortDir?: SmartView["sortDir"];
  filter: Omit<SmartViewFilter, "spaceIds" | "labelIds" | "projectIds">;
}

interface PlannedPageTemplate {
  name: string;
  description: string;
  icon: PageTemplateIcon;
  contentMd: string;
}

interface PlanInFileCounts {
  spaces: number;
  projects?: number;
  labels: number;
  fieldDefinitions: number;
  cycles: number;
  items: number;
  pages: number;
  pageTemplates: number;
  habits: number;
  habitEntries: number;
  focusSessions: number;
  comments: number;
}

interface NormalizedImportPlan {
  detectedFormat: DetectedImportFormat;
  spaces: PlannedSpace[];
  /** Custom field definitions per original file Space key (`bh_sp_<oldId>`), also kept when targeting another Space. */
  sourceFieldDefsBySpaceKey?: Map<string, PlannedFieldDef[]>;
  projects?: PlannedProject[];
  labels: PlannedLabel[];
  cycles?: PlannedCycle[];
  items: PlannedItem[];
  pages: PlannedPage[];
  pageTemplates?: PlannedPageTemplate[];
  habits: PlannedHabit[];
  focusSessions?: PlannedFocusSession[];
  comments?: PlannedComment[];
  smartViews?: PlannedSmartView[];
  inFile: PlanInFileCounts;
  truncated: boolean;
  skipped: number;
  skippedSummary?: string;
  suggestedSpaceName?: string;
  /** Data-loss / limit truncation / skipped-Space warnings ordered first. */
  lossWarnings: string[];
  warnings: string[];
}

/** Safe JSON parser that strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`). */
function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) return undefined;
      return value;
    });
  } catch {
    throw new B4WorkError(
      "VALIDATION",
      "This file isn't valid JSON. Export it again and try once more.",
    );
  }
}

/**
 * Neutralizes spreadsheet formula injection (e.g. `=CMD|...`, `=HYPERLINK(...)`, `\t=SUM(...)`)
 * and strips C0/C1 controls, bidi overrides, and invisible characters while preserving benign
 * human text like `@alex review PR`, `-10C weather`, or `+1 vote`.
 */
function sanitizeImportedCell(raw: string): string {
  const cleaned = cleanText(raw).trim();
  if (/^[\t\r]*=(?:[A-Za-z_][A-Za-z0-9_.]*\(|cmd\||HYPERLINK\b)/i.test(cleaned)) {
    return cleaned.replace(/^[\t\r]*=/, "").trim();
  }
  if (/^[\t\r]*[+@=-]cmd\|/i.test(cleaned)) {
    return cleaned.replace(/^[\t\r]*[+@=-]/, "").trim();
  }
  return cleaned;
}

function sanitizeImportedLine(raw: string): string {
  return cleanLine(sanitizeImportedCell(raw));
}

function pickPaletteColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return LABEL_COLOR_PALETTE[hash % LABEL_COLOR_PALETTE.length] ?? "#6366f1";
}

/**
 * Full RFC 4180 CSV parser supporting UTF-8 BOM, CRLF/LF, quoted fields, embedded newlines,
 * and `""` escaped double-quotes.
 */
export function parseCsv(rawInput: string): string[][] {
  const input = rawInput.startsWith("\uFEFF") ? rawInput.slice(1) : rawInput;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let currentRowNumber = 1;
  let quoteStartRow = 1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") currentRowNumber += 1;
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      quoteStartRow = currentRowNumber;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      currentRowNumber += 1;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      currentRowNumber += 1;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new B4WorkError(
      "VALIDATION",
      `Malformed CSV: unclosed quote starting on row ${quoteStartRow}`,
    );
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function formatValidDateKey(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Strict, timezone-independent date-key parser. Rejects impossible calendar dates (2026-02-31,
 * 2026-13-45) and vague natural language ("tomorrow at 5", "jan 15") rather than guessing year 2001!
 */
function extractDateKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. ISO date (`YYYY-MM-DD`) or strict ISO-8601 / space-separated datetime (`YYYY-MM-DD[T ]HH:mm...`)
  //    Never silently accept malformed timestamps like `2026-12-25T25:00:00Z` or `2026-12-25Tgarbage`!
  if (/^\d{4}-\d{2}-\d{2}[T\s]/i.test(trimmed)) {
    const normalized = normalizeDueAtToDayIso(trimmed);
    if (normalized) return normalized.dueAt.slice(0, 10);
    // Also allow `YYYY-MM-DD HH:mm AM/PM` with validated 12h clock
    const ampm = trimmed.match(
      /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([aApP][mM])$/,
    );
    if (ampm) {
      const h = Number(ampm[4]);
      const min = Number(ampm[5]);
      const sec = ampm[6] !== undefined ? Number(ampm[6]) : 0;
      if (h >= 1 && h <= 12 && min <= 59 && sec <= 59) {
        return formatValidDateKey(Number(ampm[1]), Number(ampm[2]), Number(ampm[3]));
      }
    }
    return null;
  }
  const isoDateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDateOnly) {
    return formatValidDateKey(
      Number(isoDateOnly[1]),
      Number(isoDateOnly[2]),
      Number(isoDateOnly[3]),
    );
  }

  // 2. YYYY/M/D
  const ymdSlash = trimmed.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:$|\s)/);
  if (ymdSlash) {
    return formatValidDateKey(Number(ymdSlash[1]), Number(ymdSlash[2]), Number(ymdSlash[3]));
  }

  // 3. M/D/YYYY (US CSV export format — parsed directly as calendar components, never local->UTC!)
  const mdySlash = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/);
  if (mdySlash) {
    return formatValidDateKey(Number(mdySlash[3]), Number(mdySlash[1]), Number(mdySlash[2]));
  }

  // 4. Explicit month name WITH 4-digit year ("Dec 25, 2026" or "25 Dec 2026")
  const mdyNamed = trimmed.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})(?:$|\s)/);
  if (mdyNamed) {
    const mon = MONTH_NAME_MAP[(mdyNamed[1] ?? "").toLowerCase()];
    if (mon) return formatValidDateKey(Number(mdyNamed[3]), mon, Number(mdyNamed[2]));
  }
  const dmyNamed = trimmed.match(/^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})(?:$|\s)/);
  if (dmyNamed) {
    const mon = MONTH_NAME_MAP[(dmyNamed[2] ?? "").toLowerCase()];
    if (mon) return formatValidDateKey(Number(dmyNamed[3]), mon, Number(dmyNamed[1]));
  }

  // 5. JS / Linear Date.toString() format ("Mon Jan 04 2027 00:00:00 GMT+0000 (Coordinated Universal Time)")
  const jsDateMatch = trimmed.match(
    /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})(?:$|\s)/i,
  );
  if (jsDateMatch) {
    const mon = MONTH_NAME_MAP[(jsDateMatch[1] ?? "").toLowerCase()];
    if (mon) return formatValidDateKey(Number(jsDateMatch[3]), mon, Number(jsDateMatch[2]));
  }

  return null;
}

/**
 * Strictly validates ISO-8601 and SQL/CSV datetime timestamps while supporting optional seconds,
 * up to 9 fractional digits, space separators, `UTC` suffix, `±HHMM` / `±HH:MM` offsets, or
 * bare local datetimes (interpreted in this computer's local time zone, never UTC).
 * Rejects out-of-range dates/times like T25:00:00Z.
 */
function parseStrictIsoTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const jsTsMatch = trimmed.match(
    /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+([A-Za-z]+)\s+(\d{1,2})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+GMT([+-]\d{4})(?:\s*\([^)]*\))?$/i,
  );
  if (jsTsMatch) {
    const mon = MONTH_NAME_MAP[(jsTsMatch[1] ?? "").toLowerCase()];
    const year = Number(jsTsMatch[3]);
    const day = Number(jsTsMatch[2]);
    const h = Number(jsTsMatch[4]);
    const min = Number(jsTsMatch[5]);
    const sec = Number(jsTsMatch[6]);
    const off = jsTsMatch[7] ?? "+0000";
    const offH = Number(off.slice(1, 3));
    const offM = Number(off.slice(3, 5));
    const dk = mon ? formatValidDateKey(year, mon, day) : null;
    if (dk && h <= 23 && min <= 59 && sec <= 59 && offH <= 23 && offM <= 59) {
      const parsed = new Date(
        `${dk}T${jsTsMatch[4]}:${jsTsMatch[5]}:${jsTsMatch[6]}${off.slice(0, 3)}:${off.slice(3, 5)}`,
      );
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
    return null;
  }

  // Accept ISO `T` (2-digit hour) or whitespace `\s+` (1-2 digit hour, e.g. `2026-12-25 9:00` or `2026-12-25  09:00`)
  const m = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2})|\s+(\d{1,2})):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:\s*(Z|UTC|[+-]\d{2}:?\d{2}))?$/i,
  );
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dk = formatValidDateKey(year, month, day);
  if (!dk) return null;
  const h = Number(m[4] ?? m[5]);
  const min = Number(m[6]);
  const sec = m[7] !== undefined ? Number(m[7]) : 0;
  if (h > 23 || min > 59 || sec > 59) return null;

  const ms = m[8] ? Number(m[8].slice(0, 3).padEnd(3, "0")) : 0;
  if (!m[9]) {
    const local = new Date(year, month - 1, day, h, min, sec, ms);
    if (Number.isNaN(local.getTime())) return null;
    return local.toISOString();
  }

  const hh = String(h).padStart(2, "0");
  const mm = String(min).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  const frac = m[8] ? `.${m[8].slice(0, 3).padEnd(3, "0")}` : "";

  let tzSuffix = "Z";
  const rawTz = m[9].toUpperCase();
  if (rawTz === "Z" || rawTz === "UTC") {
    tzSuffix = "Z";
  } else {
    const sign = rawTz[0];
    const digits = rawTz.slice(1).replace(":", "");
    const offH = Number(digits.slice(0, 2));
    const offM = Number(digits.slice(2, 4));
    if (offH > 23 || offM > 59) return null;
    tzSuffix = `${sign}${digits.slice(0, 2)}:${digits.slice(2, 4)}`;
  }

  const parsed = new Date(`${dk}T${hh}:${mm}:${ss}${frac}${tzSuffix}`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function parseCsvCompletedTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const strictTs = parseStrictIsoTimestamp(trimmed);
  if (strictTs) return strictTs;

  const ampm = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([aApP][mM])$/,
  );
  if (ampm) {
    const year = Number(ampm[1]);
    const month = Number(ampm[2]);
    const day = Number(ampm[3]);
    const h12 = Number(ampm[4]);
    const min = Number(ampm[5]);
    const sec = ampm[6] !== undefined ? Number(ampm[6]) : 0;
    const isPm = (ampm[7] ?? "").toLowerCase() === "pm";
    if (formatValidDateKey(year, month, day) && h12 >= 1 && h12 <= 12 && min <= 59 && sec <= 59) {
      const h24 = (h12 % 12) + (isPm ? 12 : 0);
      const local = new Date(year, month - 1, day, h24, min, sec, 0);
      if (!Number.isNaN(local.getTime())) return local.toISOString();
    }
    return null;
  }

  const dk = extractDateKey(trimmed);
  if (!dk) return null;
  const [year = 0, month = 1, day = 1] = dk.split("-").map(Number);
  const localNoon = new Date(year, month - 1, day, 12, 0, 0, 0);
  return Number.isNaN(localNoon.getTime()) ? null : localNoon.toISOString();
}

function toDueIso(raw: string | null | undefined): { dueAt: string; hadTimeOfDay: boolean } | null {
  if (!raw) return null;
  const normalized = normalizeDueAtToDayIso(raw);
  if (normalized) return normalized;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const ampm = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([aApP][mM])$/,
  );
  if (ampm) {
    const h = Number(ampm[4]);
    const min = Number(ampm[5]);
    const sec = ampm[6] !== undefined ? Number(ampm[6]) : 0;
    if (h >= 1 && h <= 12 && min <= 59 && sec <= 59) {
      const dk = formatValidDateKey(Number(ampm[1]), Number(ampm[2]), Number(ampm[3]));
      if (dk) return { dueAt: `${dk}T23:59:59.000Z`, hadTimeOfDay: true };
    }
    return null;
  }

  const dk = extractDateKey(trimmed);
  if (!dk) return null;
  return {
    dueAt: `${dk}T23:59:59.000Z`,
    hadTimeOfDay: /\s+\d{1,2}:\d{2}/.test(trimmed),
  };
}

const TODOIST_WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  weds: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function hourToDaySlot(hour24: number): DaySlot {
  if (hour24 < 12) return "morning";
  if (hour24 < 17) return "afternoon";
  return "evening";
}

function extractDaySlotFromExplicitDate(raw: string): DaySlot | null {
  const trimmed = raw.trim();
  const ampm = trimmed.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::\d{2})?\s*([aApP][mM])(?:\s|$)/);
  if (ampm) {
    const h12 = Number(ampm[1]);
    const min = Number(ampm[2]);
    if (h12 >= 1 && h12 <= 12 && min <= 59) {
      const h24 = (h12 % 12) + ((ampm[3] ?? "").toLowerCase() === "pm" ? 12 : 0);
      return hourToDaySlot(h24);
    }
    return null;
  }
  const isoTz = trimmed.match(
    /^\d{4}-\d{2}-\d{2}[T\s](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d{1,9})?)?\s*(Z|UTC)$/i,
  );
  if (isoTz) {
    const parsed = parseStrictIsoTimestamp(trimmed);
    if (parsed) {
      return hourToDaySlot(new Date(parsed).getHours());
    }
    return null;
  }
  const h24Match = trimmed.match(/(?:[T\s])(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*[+-]\d{2}:?\d{2})?$/);
  if (h24Match) {
    const h = Number(h24Match[1]);
    const min = Number(h24Match[2]);
    if (h >= 0 && h <= 23 && min <= 59) {
      return hourToDaySlot(h);
    }
  }
  return null;
}

function stripTodoistTimeClause(raw: string): {
  text: string;
  daySlot: DaySlot | null;
  invalidTime: boolean;
} {
  // Match `at 11:00`, `@ 13:00`, `at 3pm`, `@ 9:30 am`, or trailing `11:00` / `3pm`
  const explicitAt = raw.match(/(?:^|\s)(?:at|@)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?=\s|$)/i);
  if (explicitAt && explicitAt.index !== undefined) {
    const hRaw = Number(explicitAt[1]);
    const min = explicitAt[2] !== undefined ? Number(explicitAt[2]) : 0;
    const meridiem = explicitAt[3]?.toLowerCase();
    if (meridiem) {
      if (hRaw < 1 || hRaw > 12 || min > 59) return { text: raw, daySlot: null, invalidTime: true };
      const h24 = (hRaw % 12) + (meridiem === "pm" ? 12 : 0);
      const rest =
        `${raw.slice(0, explicitAt.index)} ${raw.slice(explicitAt.index + explicitAt[0].length)}`
          .replace(/\s+/g, " ")
          .trim();
      return { text: rest, daySlot: hourToDaySlot(h24), invalidTime: false };
    }
    if (explicitAt[2] === undefined) {
      return { text: raw, daySlot: null, invalidTime: true };
    }
    if (hRaw > 23 || min > 59) return { text: raw, daySlot: null, invalidTime: true };
    const rest =
      `${raw.slice(0, explicitAt.index)} ${raw.slice(explicitAt.index + explicitAt[0].length)}`
        .replace(/\s+/g, " ")
        .trim();
    return { text: rest, daySlot: hourToDaySlot(hRaw), invalidTime: false };
  }

  const trailingTime = raw.match(/\s+(\d{1,2}):(\d{2})(?:\s*(am|pm))?$/i);
  if (trailingTime && trailingTime.index !== undefined) {
    const hRaw = Number(trailingTime[1]);
    const min = Number(trailingTime[2]);
    const meridiem = trailingTime[3]?.toLowerCase();
    if (meridiem) {
      if (hRaw < 1 || hRaw > 12 || min > 59) return { text: raw, daySlot: null, invalidTime: true };
      const h24 = (hRaw % 12) + (meridiem === "pm" ? 12 : 0);
      return {
        text: raw.slice(0, trailingTime.index).trim(),
        daySlot: hourToDaySlot(h24),
        invalidTime: false,
      };
    }
    if (hRaw > 23 || min > 59) return { text: raw, daySlot: null, invalidTime: true };
    return {
      text: raw.slice(0, trailingTime.index).trim(),
      daySlot: hourToDaySlot(hRaw),
      invalidTime: false,
    };
  }

  const trailingAmPm = raw.match(/\s+(\d{1,2})\s*(am|pm)$/i);
  if (trailingAmPm && trailingAmPm.index !== undefined) {
    const hRaw = Number(trailingAmPm[1]);
    const meridiem = (trailingAmPm[2] ?? "").toLowerCase();
    if (hRaw < 1 || hRaw > 12) return { text: raw, daySlot: null, invalidTime: true };
    const h24 = (hRaw % 12) + (meridiem === "pm" ? 12 : 0);
    return {
      text: raw.slice(0, trailingAmPm.index).trim(),
      daySlot: hourToDaySlot(h24),
      invalidTime: false,
    };
  }

  return { text: raw, daySlot: null, invalidTime: false };
}

function dateKeyDow(dateKey: string): number {
  const [y = 2026, m = 1, d = 1] = dateKey.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

function nextWeekdayOnOrAfter(todayKey: string, targetDow: number): string {
  const delta = (targetDow - dateKeyDow(todayKey) + 7) % 7;
  return shiftDateKey(todayKey, delta);
}

function nextWeekdayStrictlyAfter(todayKey: string, targetDow: number): string {
  const delta = (targetDow - dateKeyDow(todayKey) + 7) % 7 || 7;
  return shiftDateKey(todayKey, delta);
}

function nextWorkdayOnOrAfter(todayKey: string): string {
  const dow = dateKeyDow(todayKey);
  if (dow === 6) return shiftDateKey(todayKey, 2);
  if (dow === 0) return shiftDateKey(todayKey, 1);
  return todayKey;
}

function nextMonthDayOnOrAfter(todayKey: string, dayNum: number): string | null {
  if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
  const [y = 2026, m = 1] = todayKey.split("-").map(Number);
  const daysThisMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const thisMonthKey = formatValidDateKey(y, m, Math.min(dayNum, daysThisMonth));
  if (thisMonthKey && thisMonthKey >= todayKey) return thisMonthKey;
  const nextMonth0 = m % 12;
  const nextYear = m === 12 ? y + 1 : y;
  const daysNextMonth = new Date(Date.UTC(nextYear, nextMonth0 + 1, 0)).getUTCDate();
  return formatValidDateKey(nextYear, nextMonth0 + 1, Math.min(dayNum, daysNextMonth));
}

function nextMonthAndDayOnOrAfter(todayKey: string, month1: number, dayNum: number): string | null {
  const [startYear = 2026] = todayKey.split("-").map(Number);
  for (let offset = 0; offset <= 8; offset += 1) {
    const dk = formatValidDateKey(startYear + offset, month1, dayNum);
    if (dk && dk >= todayKey) return dk;
  }
  return null;
}

function parseTodoistWordDateOnly(expr: string, todayKey: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;
  const explicit = extractDateKey(trimmed);
  if (explicit) return explicit;

  const lower = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (lower === "today" || lower === "tod") return todayKey;
  if (lower === "tomorrow" || lower === "tom" || lower === "tmrw") {
    return shiftDateKey(todayKey, 1);
  }
  if (lower === "yesterday") return shiftDateKey(todayKey, -1);
  if (lower === "next week") {
    return nextWeekdayStrictlyAfter(todayKey, 1);
  }
  const nextDowMatch = lower.match(/^next\s+([a-z]+)$/);
  if (nextDowMatch) {
    const dow = TODOIST_WEEKDAY_MAP[nextDowMatch[1] ?? ""];
    if (dow !== undefined) return nextWeekdayStrictlyAfter(todayKey, dow);
  }
  const bareDow = TODOIST_WEEKDAY_MAP[lower];
  if (bareDow !== undefined) return nextWeekdayOnOrAfter(todayKey, bareDow);

  const mdyNoYear = lower.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/);
  if (mdyNoYear) {
    const mon = MONTH_NAME_MAP[mdyNoYear[1] ?? ""];
    if (mon) return nextMonthAndDayOnOrAfter(todayKey, mon, Number(mdyNoYear[2]));
  }
  const dmyNoYear = lower.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)$/);
  if (dmyNoYear) {
    const mon = MONTH_NAME_MAP[dmyNoYear[2] ?? ""];
    if (mon) return nextMonthAndDayOnOrAfter(todayKey, mon, Number(dmyNoYear[1]));
  }
  return null;
}

function parseTodoistDate(
  raw: string,
  todayKey: string,
): {
  scheduledFor: string | null;
  repeatRule: RepeatRule | null;
  daySlot: DaySlot | null;
  parsed: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
  }

  // 1. Standard explicit date/datetime (`2027-01-05`, `2027-01-08 09:30`, `5 Jan 2027`, `Jan 5 2027`)
  const explicitKey = extractDateKey(trimmed);
  if (explicitKey) {
    return {
      scheduledFor: explicitKey,
      repeatRule: null,
      daySlot: extractDaySlotFromExplicitDate(trimmed),
      parsed: true,
    };
  }

  // 2. Strip optional Todoist time-of-day clause (`today at 11:00`, `every month @ 13:00`)
  const { text: stripped, daySlot, invalidTime } = stripTodoistTimeClause(trimmed);
  if (invalidTime || !stripped) {
    return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
  }

  // Handle optional `starting <date>` suffix on repeating rules
  let ruleBody = stripped;
  let explicitStartDate: string | null = null;
  const startingMatch = stripped.match(/^(.*?)\s+starting\s+(.+)$/i);
  if (startingMatch) {
    ruleBody = (startingMatch[1] ?? "").trim();
    explicitStartDate = parseTodoistWordDateOnly((startingMatch[2] ?? "").trim(), todayKey);
    if (!explicitStartDate) {
      return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
    }
  }

  const lower = ruleBody.toLowerCase().replace(/\s+/g, " ");

  // 3. Repeating rules
  if (lower === "daily") {
    return {
      scheduledFor: explicitStartDate ?? todayKey,
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      daySlot,
      parsed: true,
    };
  }
  if (lower === "weekdays" || lower === "workdays") {
    return {
      scheduledFor: explicitStartDate ?? nextWorkdayOnOrAfter(todayKey),
      repeatRule: { frequency: "weekdays", interval: 1, from: "scheduled" },
      daySlot,
      parsed: true,
    };
  }
  if (lower === "weekly") {
    return {
      scheduledFor: explicitStartDate ?? todayKey,
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      daySlot,
      parsed: true,
    };
  }
  if (lower === "monthly") {
    return {
      scheduledFor: explicitStartDate ?? todayKey,
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      daySlot,
      parsed: true,
    };
  }
  if (lower === "yearly" || lower === "annually") {
    return {
      scheduledFor: explicitStartDate ?? todayKey,
      repeatRule: { frequency: "monthly", interval: 12, from: "scheduled" },
      daySlot,
      parsed: true,
    };
  }

  const everyPrefix = lower.match(/^ev(?:ery)?(!?)\s+(.+)$/);
  if (everyPrefix) {
    const from: RepeatRule["from"] = everyPrefix[1] === "!" ? "completion" : "scheduled";
    const rest = (everyPrefix[2] ?? "").trim();

    if (rest === "day") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "daily", interval: 1, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "other day") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "daily", interval: 2, from },
        daySlot,
        parsed: true,
      };
    }
    if (
      rest === "weekday" ||
      rest === "workday" ||
      rest === "work day" ||
      rest === "mon-fri" ||
      rest === "monday to friday"
    ) {
      return {
        scheduledFor: explicitStartDate ?? nextWorkdayOnOrAfter(todayKey),
        repeatRule: { frequency: "weekdays", interval: 1, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "week") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "weekly", interval: 1, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "other week") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "weekly", interval: 2, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "month") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "monthly", interval: 1, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "other month") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "monthly", interval: 2, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "year") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "monthly", interval: 12, from },
        daySlot,
        parsed: true,
      };
    }
    if (rest === "other year") {
      return {
        scheduledFor: explicitStartDate ?? todayKey,
        repeatRule: { frequency: "monthly", interval: 24, from },
        daySlot,
        parsed: true,
      };
    }

    const everyDow = TODOIST_WEEKDAY_MAP[rest];
    if (everyDow !== undefined) {
      return {
        scheduledFor: explicitStartDate ?? nextWeekdayOnOrAfter(todayKey, everyDow),
        repeatRule: { frequency: "weekly", interval: 1, from },
        daySlot,
        parsed: true,
      };
    }

    const otherDowMatch = rest.match(/^other\s+([a-z]+)$/);
    if (otherDowMatch) {
      const dow = TODOIST_WEEKDAY_MAP[otherDowMatch[1] ?? ""];
      if (dow !== undefined) {
        return {
          scheduledFor: explicitStartDate ?? nextWeekdayOnOrAfter(todayKey, dow),
          repeatRule: { frequency: "weekly", interval: 2, from },
          daySlot,
          parsed: true,
        };
      }
    }

    const everyNUnit = rest.match(/^(\d+)\s+(days?|weekdays?|workdays?|weeks?|months?|years?)$/);
    if (everyNUnit) {
      const n = Number(everyNUnit[1]);
      const unit = everyNUnit[2] ?? "";
      if (Number.isInteger(n) && n >= 1) {
        if (unit.startsWith("day") && n <= 365) {
          return {
            scheduledFor: explicitStartDate ?? todayKey,
            repeatRule: { frequency: "daily", interval: n, from },
            daySlot,
            parsed: true,
          };
        }
        if ((unit.startsWith("weekday") || unit.startsWith("workday")) && n <= 365) {
          return {
            scheduledFor: explicitStartDate ?? nextWorkdayOnOrAfter(todayKey),
            repeatRule: { frequency: "weekdays", interval: n, from },
            daySlot,
            parsed: true,
          };
        }
        if (unit.startsWith("week") && n <= 365) {
          return {
            scheduledFor: explicitStartDate ?? todayKey,
            repeatRule: { frequency: "weekly", interval: n, from },
            daySlot,
            parsed: true,
          };
        }
        if (unit.startsWith("month") && n <= 365) {
          return {
            scheduledFor: explicitStartDate ?? todayKey,
            repeatRule: { frequency: "monthly", interval: n, from },
            daySlot,
            parsed: true,
          };
        }
        if (unit.startsWith("year") && n * 12 <= 365) {
          return {
            scheduledFor: explicitStartDate ?? todayKey,
            repeatRule: { frequency: "monthly", interval: n * 12, from },
            daySlot,
            parsed: true,
          };
        }
      }
      return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
    }

    const monthDayMatch = rest.match(
      /^(?:month\s+(?:on\s+(?:the\s+)?)?)?(\d{1,2})(?:st|nd|rd|th)?$/,
    );
    if (monthDayMatch) {
      const targetDay = nextMonthDayOnOrAfter(todayKey, Number(monthDayMatch[1]));
      if (targetDay) {
        return {
          scheduledFor: explicitStartDate ?? targetDay,
          repeatRule: { frequency: "monthly", interval: 1, from },
          daySlot,
          parsed: true,
        };
      }
    }

    const everyMonthDayNamed = rest.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/);
    if (everyMonthDayNamed) {
      const mon = MONTH_NAME_MAP[everyMonthDayNamed[1] ?? ""];
      if (mon) {
        const targetDay = nextMonthAndDayOnOrAfter(todayKey, mon, Number(everyMonthDayNamed[2]));
        if (targetDay) {
          return {
            scheduledFor: explicitStartDate ?? targetDay,
            repeatRule: { frequency: "monthly", interval: 12, from },
            daySlot,
            parsed: true,
          };
        }
      }
    }

    const everyDayMonthNamed = rest.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)$/);
    if (everyDayMonthNamed) {
      const mon = MONTH_NAME_MAP[everyDayMonthNamed[2] ?? ""];
      if (mon) {
        const targetDay = nextMonthAndDayOnOrAfter(todayKey, mon, Number(everyDayMonthNamed[1]));
        if (targetDay) {
          return {
            scheduledFor: explicitStartDate ?? targetDay,
            repeatRule: { frequency: "monthly", interval: 12, from },
            daySlot,
            parsed: true,
          };
        }
      }
    }

    // Anything else starting with `every` (e.g. "every 3rd Friday", "every Mon, Wed") is NOT guessed!
    return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
  }

  // 4. Non-repeating word dates (`today at 11:00`, `tomorrow`, `next Friday`, `Jan 5`)
  if (explicitStartDate) {
    return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
  }
  const wordDate = parseTodoistWordDateOnly(stripped, todayKey);
  if (wordDate) {
    return { scheduledFor: wordDate, repeatRule: null, daySlot, parsed: true };
  }

  return { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
}

function parseTodoistDuration(
  rawDuration: string,
  rawUnit: string,
): { minutes: number | null; warningReason?: string; rawLabel: string } {
  const dur = rawDuration.trim();
  const unit = rawUnit.trim();
  if (!dur) return { minutes: null, rawLabel: "" };
  const rawLabel = unit ? `${dur} ${unit}` : dur;

  const lowerDur = dur.toLowerCase();
  let minutes: number | null = null;

  const hm = lowerDur.match(/^(\d+)\s*h\s*(\d{1,2})\s*m$/);
  if (hm) {
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (m <= 59) minutes = h * 60 + m;
  } else {
    const inline = lowerDur.match(
      /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/,
    );
    if (inline) {
      const n = Number(inline[1]);
      const u = inline[2] ?? "";
      if (Number.isFinite(n) && n > 0) {
        if (u.startsWith("h")) minutes = Math.round(n * 60);
        else if (u.startsWith("d")) minutes = Math.round(n * 480);
        else minutes = Math.round(n);
      }
    } else if (/^\d+(?:\.\d+)?$/.test(lowerDur)) {
      const n = Number(lowerDur);
      const u = unit.toLowerCase();
      if (Number.isFinite(n) && n > 0) {
        if (!u || u === "m" || u === "min" || u === "mins" || u === "minute" || u === "minutes") {
          minutes = Math.round(n);
        } else if (u === "h" || u === "hr" || u === "hrs" || u === "hour" || u === "hours") {
          minutes = Math.round(n * 60);
        } else if (u === "d" || u === "day" || u === "days") {
          minutes = Math.round(n * 480);
        }
      }
    }
  }

  if (minutes === null || minutes < 1) {
    return {
      minutes: null,
      warningReason: "isn't a length of time B4Work can use",
      rawLabel,
    };
  }
  if (minutes > 480) {
    return {
      minutes: null,
      warningReason: "is longer than 8 hours",
      rawLabel,
    };
  }
  return { minutes, rawLabel };
}

function mapPriority(raw: string | null | undefined, todoistInverted = false): ItemPriority {
  if (!raw) return "none";
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === "0" || norm === "none" || norm === "no priority") return "none";
  if (todoistInverted) {
    // Todoist CSV: 1 = P1 Urgent, 2 = P2 High, 3 = P3 Medium, 4 = P4 default (calm "none")
    if (norm === "1" || norm === "p1") return "urgent";
    if (norm === "2" || norm === "p2") return "high";
    if (norm === "3" || norm === "p3") return "medium";
    if (norm === "4" || norm === "p4") return "none";
  }
  if (norm === "urgent" || norm === "p1" || norm === "critical" || norm === "highest") {
    return "urgent";
  }
  if (norm === "high" || norm === "p2") return "high";
  if (norm === "medium" || norm === "med" || norm === "normal" || norm === "p3") return "medium";
  if (norm === "low" || norm === "p4" || norm === "lowest") return "low";
  return "none";
}

const EXACT_STATUS_GROUP: Record<string, StatusGroup> = {
  done: "done",
  completed: "done",
  complete: "done",
  closed: "done",
  shipped: "done",
  resolved: "done",
  finished: "done",
  merged: "done",
  canceled: "canceled",
  cancelled: "canceled",
  duplicate: "canceled",
  "won't do": "canceled",
  "wont do": "canceled",
  dropped: "canceled",
  "in progress": "in_progress",
  doing: "in_progress",
  "in review": "in_progress",
  "under review": "in_progress",
  "code review": "in_progress",
  review: "in_progress",
  active: "in_progress",
  started: "in_progress",
  working: "in_progress",
  backlog: "backlog",
  triage: "backlog",
  icebox: "backlog",
  inactive: "backlog",
  later: "backlog",
  someday: "backlog",
  todo: "todo",
  "to do": "todo",
  "to be done": "todo",
  open: "todo",
  ready: "todo",
  planned: "todo",
  queued: "todo",
  pending: "todo",
  unstarted: "todo",
  "not started": "todo",
  incomplete: "todo",
  "not done": "todo",
  "not completed": "todo",
  "not complete": "todo",
  unresolved: "todo",
};

function isExactKnownStatusName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!norm) return false;
  if (norm in EXACT_STATUS_GROUP) return true;
  const withoutEmoji = norm
    .replace(/^(?:[\s✅✔✓🎉🚀]|☑️)+|(?:[\s!✅✔✓🎉🚀]|☑️)+$/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return Boolean(withoutEmoji && withoutEmoji !== norm && withoutEmoji in EXACT_STATUS_GROUP);
}

function mapStatusGroup(raw: string | null | undefined): StatusGroup | null {
  if (!raw) return null;
  // Normalize underscores and hyphens to spaces so `not_done`, `Not-done`, `NOT_STARTED`,
  // `Un-resolved`, etc. are always matched accurately!
  const norm = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!norm) return null;
  const exact = EXACT_STATUS_GROUP[norm];
  if (exact) return exact;

  // Allow common decorative celebration emojis around exact status words and trailing `!`
  // (e.g. "✅ Done", "Done ✅", "Done!") while NEVER stripping leading `!` (`!Done`) or `?` (`Done?`)!
  const withoutEmoji = norm
    .replace(/^(?:[\s✅✔✓🎉🚀]|☑️)+|(?:[\s!✅✔✓🎉🚀]|☑️)+$/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (withoutEmoji && withoutEmoji !== norm && EXACT_STATUS_GROUP[withoutEmoji]) {
    return EXACT_STATUS_GROUP[withoutEmoji];
  }

  // Negated, future, or partial progress labels MUST stay open — never mark them done/in_progress!
  if (
    /^(?:not|never|un|non|no|almost|nearly|partially|partly|half|waiting|need|needs|to be|isn't|isnt|wasn't|wasnt|aren't|arent|0%)\b/.test(
      norm,
    ) ||
    /^in(?:complete|active)\b/.test(norm) ||
    /\b(?:not|never|to be|waiting|almost|partially|partly|0%)\s+(?:done|completed?|resolved|started|finished|closed)\b/.test(
      norm,
    )
  ) {
    return norm.includes("inactive") || norm.includes("backlog") ? "backlog" : "todo";
  }

  // Strictly anchored sets — anything ambiguous (e.g. "Cancel subscriptions", "Duplicate keys to fix",
  // "Dropped calls bug", "Complete (0%)", "Done (almost)") stays open!
  if (/^(?:cancel(?:ed|led)?|duplicate|won'?t do|dropped)$/.test(withoutEmoji || norm)) {
    return "canceled";
  }
  if (/^(?:done|completed?|closed|shipped|resolved|finished)$/.test(withoutEmoji || norm)) {
    return "done";
  }
  if (
    /^(?:in progress|doing|in review|under review|code review|actively working|working on)\b/.test(
      norm,
    )
  ) {
    return "in_progress";
  }
  if (/^(?:backlog|triage|icebox|someday|later|inactive)\b/.test(norm)) {
    return "backlog";
  }
  if (/^(?:todo|to do|open|ready|planned|next up|queued|pending)\b/.test(norm)) {
    return "todo";
  }
  return null;
}

function parseLabelListCell(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;|]/)
    .map((s) => sanitizeImportedLine(s).replace(/^#/, "").trim())
    .filter((s) => s.length > 0 && s.length <= 40);
}

function normalizeHeaderKey(h: string): string {
  return h
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
}

function detectFormat(
  rawContent: string,
  requested: WorkspaceImportInput["format"],
): { format: DetectedImportFormat; jsonObj?: unknown; csvRows?: string[][] } {
  const trimmed = rawContent.trim();
  if (!trimmed) {
    throw new B4WorkError("VALIDATION", "This file is empty. Choose a file with items to import.");
  }

  const wantsJson =
    requested === "trello_json" ||
    requested === "b4work_json" ||
    (requested === "auto" && (trimmed.startsWith("{") || trimmed.startsWith("[")));

  if (wantsJson) {
    const parsed = safeJsonParse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new B4WorkError(
        "VALIDATION",
        "This JSON file doesn't have the right structure for a B4Work or Trello import.",
      );
    }
    const obj = parsed as Record<string, unknown>;
    if (requested === "b4work_json") return { format: "b4work_json", jsonObj: obj };
    if (requested === "trello_json") return { format: "trello_json", jsonObj: obj };
    if (
      (typeof obj.schemaVersion === "number" || typeof obj.b4workVersion === "string") &&
      Array.isArray(obj.items)
    ) {
      return { format: "b4work_json", jsonObj: obj };
    }
    if (Array.isArray(obj.cards) && Array.isArray(obj.lists)) {
      return { format: "trello_json", jsonObj: obj };
    }
    throw new B4WorkError(
      "VALIDATION",
      "Could not detect JSON format. Supported JSON formats: Trello board JSON and B4Work JSON export.",
    );
  }

  const csvRows = parseCsv(rawContent);
  if (csvRows.length < 2) {
    throw new B4WorkError(
      "VALIDATION",
      "This CSV file needs a header row and at least one row of items.",
    );
  }
  const headers = new Set((csvRows[0] ?? []).map(normalizeHeaderKey));

  if (requested !== "auto") {
    return { format: requested, csvRows };
  }

  if (headers.has("type") && headers.has("content") && headers.has("indent")) {
    return { format: "todoist_csv", csvRows };
  }
  const hasLinearId =
    headers.has("identifier") ||
    (headers.has("id") &&
      (headers.has("team") ||
        headers.has("cycle_name") ||
        headers.has("cycle_number") ||
        headers.has("parent_issue") ||
        headers.has("project") ||
        headers.has("estimate") ||
        headers.has("priority") ||
        headers.has("labels") ||
        headers.has("canceled") ||
        headers.has("archived") ||
        headers.has("due_date") ||
        headers.has("completed")));
  if (hasLinearId && headers.has("title") && (headers.has("status") || headers.has("state"))) {
    return { format: "linear_csv", csvRows };
  }
  if (
    headers.has("sequence_id") ||
    (headers.has("name") &&
      headers.has("state") &&
      headers.has("priority") &&
      !headers.has("identifier") &&
      !headers.has("id"))
  ) {
    return { format: "plane_csv", csvRows };
  }
  const titleCandidates = ["title", "name", "task", "summary", "subject", "content", "item"];
  if (titleCandidates.some((k) => headers.has(k))) {
    return { format: "generic_csv", csvRows };
  }
  throw new B4WorkError(
    "VALIDATION",
    "Could not detect a title column in CSV (expected Title, Name, Task, Summary, or Content).",
  );
}

function buildRowReader(headerRow: string[]) {
  const indexMap = new Map<string, number>();
  headerRow.forEach((h, idx) => {
    const key = normalizeHeaderKey(h);
    if (!indexMap.has(key)) indexMap.set(key, idx);
  });
  return (row: string[], ...candidates: string[]): string => {
    for (const c of candidates) {
      const idx = indexMap.get(c);
      if (idx !== undefined) {
        const val = row[idx];
        if (val !== undefined && val.trim() !== "") {
          return sanitizeImportedCell(val);
        }
      }
    }
    return "";
  };
}

function registerPlannedLabel(
  labelMap: Map<string, PlannedLabel>,
  labelsOut: PlannedLabel[],
  name: string,
  spaceRefKey: string | null,
  color?: string,
  maxLabels = MAX_IMPORT_LABELS,
): { refKey: string | null; truncated: boolean; seenNew: boolean } {
  const cleanName = sanitizeImportedLine(name).slice(0, 48);
  if (!cleanName) return { refKey: null, truncated: false, seenNew: false };
  const scopeKey = `${spaceRefKey ?? "__global__"}::${normalizeLabelName(cleanName)}`;
  const existing = labelMap.get(scopeKey);
  if (existing) return { refKey: existing.refKey, truncated: false, seenNew: false };
  if (labelsOut.length >= maxLabels) return { refKey: null, truncated: true, seenNew: true };
  const refKey = `lbl_${labelsOut.length + 1}`;
  const planned: PlannedLabel = {
    refKey,
    name: cleanName,
    color: sanitizeLabelColor(color ?? pickPaletteColor(cleanName)),
    spaceRefKey,
  };
  labelMap.set(scopeKey, planned);
  labelsOut.push(planned);
  return { refKey, truncated: false, seenNew: true };
}

function emptyInFileCounts(): PlanInFileCounts {
  return {
    spaces: 0,
    labels: 0,
    fieldDefinitions: 0,
    cycles: 0,
    items: 0,
    pages: 0,
    pageTemplates: 0,
    habits: 0,
    habitEntries: 0,
    focusSessions: 0,
    comments: 0,
  };
}

const STATUS_GROUP_ORDER: Record<StatusGroup, number> = {
  backlog: 0,
  todo: 1,
  in_progress: 2,
  done: 3,
  canceled: 4,
};

interface CustomCsvStatusEvidence {
  name: string;
  totalRows: number;
  completedRows: number;
  canceledRows: number;
}

function inferCustomCsvStatusGroup(evidence: CustomCsvStatusEvidence): StatusGroup {
  if (evidence.totalRows > 0 && evidence.completedRows === evidence.totalRows) {
    return "done";
  }
  if (evidence.totalRows > 0 && evidence.canceledRows === evidence.totalRows) {
    return "canceled";
  }
  return mapStatusGroup(evidence.name) ?? "todo";
}

function parseLinearOrPlaneOrGenericCsv(
  format: "linear_csv" | "plane_csv" | "generic_csv",
  csvRows: string[][],
  explicitTargetSpaceId: string | null | undefined,
  createSpaceName: string | undefined,
  nowIso: string,
  limits: ResolvedImportLimits,
): NormalizedImportPlan {
  const header = csvRows[0] ?? [];
  const get = buildRowReader(header);
  const lossWarnings: string[] = [];
  const warnings: string[] = [];
  const spaces: PlannedSpace[] = [];
  const spaceByLowerName = new Map<string, PlannedSpace>();
  const skippedTeamLowerNames = new Set<string>();
  const seenTitledTeams = new Set<string>();
  let truncatedSpaces = 0;
  const skippedBySkippedSpace = {
    items: 0,
    pages: 0,
    habits: 0,
    cycles: 0,
    focusSessions: 0,
    comments: 0,
  };
  const skippedSpaceIdentifiers = new Set<string>();
  const labelMap = new Map<string, PlannedLabel>();
  const droppedLabelKeys = new Set<string>();
  const labels: PlannedLabel[] = [];
  const cycles: PlannedCycle[] = [];
  const cycleByKey = new Map<string, PlannedCycle>();
  let truncatedCycles = 0;
  let cyclesWithoutSpace = 0;
  const cyclesMissingDates = new Set<string>();
  const items: PlannedItem[] = [];
  const inFile = emptyInFileCounts();
  let skipped = 0;
  let truncatedItems = 0;

  const cleanCreateSpaceName = createSpaceName ? sanitizeImportedLine(createSpaceName) : "";
  let fixedSpaceRefKey: string | null = null;
  if (cleanCreateSpaceName && explicitTargetSpaceId === undefined) {
    fixedSpaceRefKey = "new_space";
    const sp: PlannedSpace = {
      refKey: fixedSpaceRefKey,
      name: cleanCreateSpaceName.slice(0, 80),
      description: `Imported from ${format === "linear_csv" ? "Linear" : format === "plane_csv" ? "Plane" : "CSV"}`,
      color: "#6366f1",
      template: "project",
    };
    spaces.push(sp);
    spaceByLowerName.set(sp.name.trim().toLowerCase(), sp);
    inFile.spaces = 1;
  }

  // Track unique Linear Team names across the file (for UI suggestedSpaceName)
  const observedTeams = new Map<string, string>();
  if (format === "linear_csv") {
    for (let r = 1; r < csvRows.length; r += 1) {
      const team = cleanLine(get(csvRows[r] ?? [], "team")).slice(0, 80);
      if (team && !observedTeams.has(team.toLowerCase())) {
        observedTeams.set(team.toLowerCase(), team);
      }
    }
  }
  const suggestedSpaceName =
    format === "linear_csv" && observedTeams.size === 1
      ? Array.from(observedTeams.values())[0]
      : undefined;

  // Pass 1: collect candidate rows, enforce Space & item limits, and track truncated Linear Teams
  interface CsvCandidateRow {
    row: string[];
    refKey: string;
    identifierLower: string;
    parentIdentifierLower: string;
    title: string;
    rowSpaceRefKey: string | null;
    parentRefKey: string | null;
  }
  const candidates: CsvCandidateRow[] = [];

  for (let r = 1; r < csvRows.length; r += 1) {
    const row = csvRows[r] ?? [];
    const rawTitle = cleanLine(
      get(row, "title", "name", "task", "summary", "subject", "content", "item"),
    );
    if (!rawTitle) {
      skipped += 1;
      continue;
    }
    inFile.items += 1;

    const identifier = get(row, "identifier", "id", "sequence_id", "key");
    const identifierLower = identifier ? identifier.toLowerCase() : "";
    const parentIdent = get(row, "parent_issue", "parent", "parent_id");
    const parentIdentifierLower = parentIdent ? parentIdent.toLowerCase() : "";
    const title =
      format === "linear_csv" &&
      identifier &&
      !rawTitle.toLowerCase().startsWith(identifier.toLowerCase())
        ? `${identifier} ${rawTitle}`.slice(0, 240)
        : rawTitle.slice(0, 240);

    // Resolve per-row Space: explicit targetSpaceId / createSpaceName wins; else Linear `Team` becomes a Space
    let rowSpaceRefKey: string | null = fixedSpaceRefKey;
    let inTruncatedTeam = false;
    if (format === "linear_csv" && explicitTargetSpaceId === undefined && !fixedSpaceRefKey) {
      const teamName = cleanLine(get(row, "team")).slice(0, 80);
      if (teamName) {
        const lowerTeam = teamName.toLowerCase();
        seenTitledTeams.add(lowerTeam);
        const existingTeamSpace = spaceByLowerName.get(lowerTeam);
        if (existingTeamSpace) {
          rowSpaceRefKey = existingTeamSpace.refKey;
        } else if (skippedTeamLowerNames.has(lowerTeam)) {
          inTruncatedTeam = true;
        } else if (spaces.length >= limits.maxSpaces) {
          skippedTeamLowerNames.add(lowerTeam);
          truncatedSpaces += 1;
          skipped += 1;
          inTruncatedTeam = true;
        } else if (candidates.length < limits.maxItems) {
          const teamSpace: PlannedSpace = {
            refKey: `lin_sp_${spaces.length + 1}`,
            name: teamName,
            description: "Imported from Linear",
            color: "#6366f1",
            template: "project",
          };
          spaces.push(teamSpace);
          spaceByLowerName.set(lowerTeam, teamSpace);
          rowSpaceRefKey = teamSpace.refKey;
        }
      }
    }

    if (inTruncatedTeam) {
      if (identifierLower) skippedSpaceIdentifiers.add(identifierLower);
      skippedBySkippedSpace.items += 1;
      skipped += 1;
      continue;
    }

    if (candidates.length >= limits.maxItems) {
      truncatedItems += 1;
      skipped += 1;
      continue;
    }

    candidates.push({
      row,
      refKey: `item_${r}`,
      identifierLower,
      parentIdentifierLower,
      title,
      rowSpaceRefKey,
      parentRefKey: null,
    });
  }

  if (format === "linear_csv" && explicitTargetSpaceId === undefined && !fixedSpaceRefKey) {
    inFile.spaces = seenTitledTeams.size;
  }

  // Pass 2a: transitively skip any subtask whose parent belonged to a truncated Linear Team
  if (skippedSpaceIdentifiers.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        const cand = candidates[i];
        if (!cand) continue;
        if (cand.parentIdentifierLower && skippedSpaceIdentifiers.has(cand.parentIdentifierLower)) {
          if (cand.identifierLower) skippedSpaceIdentifiers.add(cand.identifierLower);
          candidates.splice(i, 1);
          skippedBySkippedSpace.items += 1;
          skipped += 1;
          changed = true;
        }
      }
    }
  }

  // Pass 2b: link parent_issue references, break any cycles safely, and order parents before subtasks
  const candidateByRef = new Map<string, CsvCandidateRow>();
  const identifierToRefKey = new Map<string, string>();
  for (const cand of candidates) {
    candidateByRef.set(cand.refKey, cand);
    if (cand.identifierLower) {
      identifierToRefKey.set(cand.identifierLower, cand.refKey);
    }
  }
  for (const cand of candidates) {
    if (cand.parentIdentifierLower) {
      const parentRef = identifierToRefKey.get(cand.parentIdentifierLower);
      if (parentRef && parentRef !== cand.refKey) {
        cand.parentRefKey = parentRef;
      }
    }
  }

  const orderedCandidates: CsvCandidateRow[] = [];
  const visitState = new Map<string, "visiting" | "done">();
  const visitCandidate = (cand: CsvCandidateRow) => {
    const st = visitState.get(cand.refKey);
    if (st === "done") return;
    if (st === "visiting") {
      warnings.push(`Broke cyclic parent reference on "${cand.title}".`);
      cand.parentRefKey = null;
      return;
    }
    visitState.set(cand.refKey, "visiting");
    if (cand.parentRefKey) {
      const parent = candidateByRef.get(cand.parentRefKey);
      if (parent && parent.refKey !== cand.refKey) {
        if (visitState.get(parent.refKey) === "visiting") {
          warnings.push(`Broke cyclic parent reference on "${cand.title}".`);
          cand.parentRefKey = null;
        } else {
          visitCandidate(parent);
        }
      } else {
        cand.parentRefKey = null;
      }
    }
    visitState.set(cand.refKey, "done");
    orderedCandidates.push(cand);
  };
  for (const cand of candidates) visitCandidate(cand);

  // Pass 2c: propagate parent rowSpaceRefKey transitively to descendants BEFORE registering
  // statuses, labels, cycles, and Estimate custom fields so cross-Team subtasks keep all metadata!
  for (const cand of orderedCandidates) {
    if (cand.parentRefKey) {
      const parent = candidateByRef.get(cand.parentRefKey);
      if (parent) {
        cand.rowSpaceRefKey = parent.rowSpaceRefKey;
      }
    }
  }

  // Track unknown custom states (with row evidence) per planned Space so new Spaces preserve them
  const unknownStatesBySpaceRef = new Map<string, Map<string, CustomCsvStatusEvidence>>();
  const spacesWithEstimate = new Set<string>();
  let noSpaceEstimateCount = 0;
  let hasAnyEstimate = false;

  // Track populated Linear columns that B4Work leaves out so preview honestly reports them
  const leftOutColumnCounts = new Map<string, number>();
  const bumpLeftOut = (label: string) => {
    leftOutColumnCounts.set(label, (leftOutColumnCounts.get(label) ?? 0) + 1);
  };

  // Pass 3: parse row fields and register metadata in each row's final inherited Space
  for (const cand of orderedCandidates) {
    const { row, refKey, title, rowSpaceRefKey, parentRefKey } = cand;

    const description = sliceToLimit(
      get(row, "description", "notes", "body", "details"),
      limits.maxDescriptionLength,
    );
    const statusRaw = get(row, "status", "state", "stage", "column");
    const cleanStatusName = cleanLine(statusRaw).slice(0, 48);
    const rawStatusGroup = mapStatusGroup(cleanStatusName);

    const priority = mapPriority(get(row, "priority"), false);
    const rawSched = get(row, "scheduled_for", "scheduled", "start_date", "date");
    const scheduledFor = extractDateKey(rawSched);
    if (rawSched && !scheduledFor) {
      warnings.push(`"${title}" gets no day, because "${rawSched}" isn't a date.`);
    }
    const rawDue = get(row, "due_date", "due_at", "due", "target_date");
    const dueRes = toDueIso(rawDue);
    const dueAt = dueRes?.dueAt ?? null;
    if (rawDue && !dueAt) {
      warnings.push(`"${title}" gets no deadline, because "${rawDue}" isn't a date.`);
    }

    const completedRaw = get(row, "completed", "completed_at", "done");
    const completedBoolTrue = /^(true|yes|1|done|completed)$/i.test(completedRaw);
    const completedBoolFalse = /^(false|no|0)$/i.test(completedRaw);
    const completedIso =
      completedBoolTrue || completedBoolFalse ? null : parseCsvCompletedTimestamp(completedRaw);
    if (completedRaw && !completedBoolTrue && !completedBoolFalse && !completedIso) {
      warnings.push(`"${title}" stays open, because "${completedRaw}" isn't a completion date.`);
    }

    const canceledRaw = get(row, "canceled", "canceled_at", "cancelled", "cancelled_at");
    const canceledBoolTrue = /^(true|yes|1|canceled|cancelled)$/i.test(canceledRaw);
    const canceledBoolFalse = /^(false|no|0)$/i.test(canceledRaw);
    const canceledIso =
      canceledBoolTrue || canceledBoolFalse ? null : parseCsvCompletedTimestamp(canceledRaw);
    if (canceledRaw && !canceledBoolTrue && !canceledBoolFalse && !canceledIso) {
      warnings.push(`"${title}" wasn't marked canceled, because "${canceledRaw}" isn't a date.`);
    }
    const isCanceledByColumn = canceledBoolTrue || Boolean(canceledIso);

    const isExplicitlyDone =
      rawStatusGroup === "done" || completedBoolTrue || Boolean(completedIso);
    const isCanceled =
      rawStatusGroup === "canceled" ||
      (isCanceledByColumn &&
        rawStatusGroup !== "done" &&
        (!isExplicitlyDone ||
          (Boolean(canceledIso) &&
            Boolean(completedIso) &&
            (canceledIso ?? "") >= (completedIso ?? ""))));
    const isCompleted = !isCanceled && isExplicitlyDone;
    const statusGroup: StatusGroup | null = isCanceled
      ? "canceled"
      : isCompleted
        ? "done"
        : rawStatusGroup;
    const completedAt = isCompleted ? (completedIso ?? nowIso) : null;
    const undatedCompletion = isCompleted && !completedIso;

    if (cleanStatusName && !isExactKnownStatusName(cleanStatusName) && rowSpaceRefKey) {
      let byName = unknownStatesBySpaceRef.get(rowSpaceRefKey);
      if (!byName) {
        byName = new Map<string, CustomCsvStatusEvidence>();
        unknownStatesBySpaceRef.set(rowSpaceRefKey, byName);
      }
      const lowerName = cleanStatusName.toLowerCase();
      let evidence = byName.get(lowerName);
      if (!evidence) {
        evidence = {
          name: cleanStatusName,
          totalRows: 0,
          completedRows: 0,
          canceledRows: 0,
        };
        byName.set(lowerName, evidence);
      }
      evidence.totalRows += 1;
      if (isCompleted) evidence.completedRows += 1;
      if (isCanceled) evidence.canceledRows += 1;
    }

    // Archived issues (Linear `Archived` column or generic `archived_at`)
    const archivedRaw = get(row, "archived", "archived_at");
    let archivedAt: string | null = null;
    if (archivedRaw) {
      if (/^(true|yes|1)$/i.test(archivedRaw)) {
        archivedAt = nowIso;
      } else if (!/^(false|no|0)$/i.test(archivedRaw)) {
        const parsedArch = parseCsvCompletedTimestamp(archivedRaw);
        if (parsedArch) {
          archivedAt = parsedArch;
        } else {
          warnings.push(`"${title}" wasn't archived, because "${archivedRaw}" isn't a date.`);
        }
      }
    }

    // Labels + Linear/Plane `Project` as a label
    const labelNames = parseLabelListCell(get(row, "labels", "label", "tags", "tag"));
    if (format === "linear_csv" || format === "plane_csv") {
      const projectName = sanitizeImportedLine(get(row, "project")).slice(0, 48);
      if (
        projectName &&
        !labelNames.some((ln) => normalizeLabelName(ln) === normalizeLabelName(projectName))
      ) {
        labelNames.push(projectName);
      }
    }
    const labelRefKeys: string[] = [];
    for (const ln of labelNames) {
      if (labelRefKeys.length >= 20) {
        warnings.push(`Truncated labels on "${title}" to 20 maximum.`);
        break;
      }
      const reg = registerPlannedLabel(
        labelMap,
        labels,
        ln,
        rowSpaceRefKey,
        undefined,
        limits.maxLabels,
      );
      if (reg.truncated) {
        droppedLabelKeys.add(`${rowSpaceRefKey ?? "__global__"}::${normalizeLabelName(ln)}`);
      }
      if (reg.refKey && !labelRefKeys.includes(reg.refKey)) labelRefKeys.push(reg.refKey);
    }

    // Linear cycles (`Cycle Name` / `Cycle Number`, `Cycle Start`, `Cycle End`)
    let cycleRefKey: string | null = null;
    if (format === "linear_csv") {
      const cycleNameRaw = cleanLine(get(row, "cycle_name"));
      const cycleNumRaw = cleanLine(get(row, "cycle_number"));
      const cycleName = (cycleNameRaw || (cycleNumRaw ? `Cycle ${cycleNumRaw}` : "")).slice(0, 100);
      if (cycleName) {
        const startDate = extractDateKey(get(row, "cycle_start", "cycle_start_date"));
        const endDate = extractDateKey(get(row, "cycle_end", "cycle_end_date"));
        if (!startDate || !endDate || startDate > endDate) {
          cyclesMissingDates.add(cycleName);
        } else if (
          explicitTargetSpaceId === null ||
          (explicitTargetSpaceId === undefined && !rowSpaceRefKey)
        ) {
          cyclesWithoutSpace += 1;
        } else {
          const dedupKey = `${rowSpaceRefKey ?? "__target__"}::${cycleName.toLowerCase()}::${startDate}::${endDate}`;
          let existingCycle = cycleByKey.get(dedupKey);
          if (!existingCycle) {
            inFile.cycles += 1;
            if (cycles.length < limits.maxCycles) {
              existingCycle = {
                refKey: `lin_cyc_${cycles.length + 1}`,
                spaceRefKey: rowSpaceRefKey,
                name: cycleName,
                description: "",
                startDate,
                endDate,
                status: undefined,
              };
              cycles.push(existingCycle);
              cycleByKey.set(dedupKey, existingCycle);
            } else {
              truncatedCycles += 1;
            }
          }
          if (existingCycle) cycleRefKey = existingCycle.refKey;
        }
      }
    }

    // Linear Estimate (story points -> Space custom number field "Estimate")
    const fields: Record<string, unknown> = {};
    let itemSourceSpaceKey: string | null | undefined;
    if (format === "linear_csv") {
      const rawEstimate = get(row, "estimate");
      if (rawEstimate) {
        const num = Number(rawEstimate);
        if (Number.isFinite(num)) {
          fields.estimate = num;
          hasAnyEstimate = true;
          const srcKey = rowSpaceRefKey ?? "lin_csv_src";
          itemSourceSpaceKey = srcKey;
          if (rowSpaceRefKey) {
            spacesWithEstimate.add(rowSpaceRefKey);
          } else if (explicitTargetSpaceId === undefined) {
            noSpaceEstimateCount += 1;
          }
        } else {
          warnings.push(`"${title}" gets no estimate, because "${rawEstimate}" isn't a number.`);
        }
      }

      if (get(row, "created", "created_at")) bumpLeftOut("Created dates");
      if (get(row, "assignee")) bumpLeftOut("Assignee");
      if (get(row, "creator")) bumpLeftOut("Creator");
      if (get(row, "updated", "updated_at")) bumpLeftOut("Updated dates");
      if (get(row, "started", "started_at")) bumpLeftOut("Started dates");
      if (get(row, "triaged")) bumpLeftOut("Triaged dates");
    }

    items.push({
      refKey,
      parentRefKey,
      spaceRefKey: rowSpaceRefKey,
      ...(itemSourceSpaceKey ? { sourceSpaceKey: itemSourceSpaceKey } : {}),
      ...(cycleRefKey ? { cycleRefKey } : {}),
      title,
      description,
      statusName: cleanStatusName || null,
      statusGroup,
      priority,
      scheduledFor,
      dueAt,
      ...(dueRes?.hadTimeOfDay ? { dueHadTimeOfDay: true } : {}),
      completedAt,
      ...(undatedCompletion ? { undatedCompletion: true } : {}),
      archivedAt,
      repeatRule: null,
      fields,
      waitingOn: null,
      waitingNote: null,
      labelRefKeys,
    });
  }

  // Attach unknown custom states (with inferred groups) & Estimate field definition to newly planned Spaces
  const estimateFieldDef: PlannedFieldDef = {
    key: "estimate",
    label: "Estimate",
    type: "number",
    options: [],
    position: 0,
  };
  const sourceFieldDefsBySpaceKey = new Map<string, PlannedFieldDef[]>();
  for (const sp of spaces) {
    const unknowns = unknownStatesBySpaceRef.get(sp.refKey);
    if (unknowns && unknowns.size > 0) {
      const baseStatuses: InitialSpaceStatusSpec[] = SPACE_TEMPLATES.project.statuses.map((st) => ({
        group: st.group,
        name: st.name,
        color: st.color,
        isDefault: Boolean(st.isDefault),
      }));
      let addedCustom = false;
      for (const evidence of unknowns.values()) {
        if (baseStatuses.some((st) => st.name.toLowerCase() === evidence.name.toLowerCase())) {
          continue;
        }
        const group = inferCustomCsvStatusGroup(evidence);
        const targetOrder = STATUS_GROUP_ORDER[group];
        let insertAt = baseStatuses.length;
        for (let i = baseStatuses.length - 1; i >= 0; i -= 1) {
          const st = baseStatuses[i];
          if (st && STATUS_GROUP_ORDER[st.group] <= targetOrder) {
            insertAt = i + 1;
            break;
          }
        }
        baseStatuses.splice(insertAt, 0, {
          group,
          name: evidence.name,
          color: statusKind(group).color,
        });
        addedCustom = true;
      }
      if (addedCustom) {
        sp.initialStatuses = baseStatuses;
      }
    }
    if (spacesWithEstimate.has(sp.refKey)) {
      sp.fieldDefinitions = [estimateFieldDef];
      sourceFieldDefsBySpaceKey.set(sp.refKey, [estimateFieldDef]);
      inFile.fieldDefinitions += 1;
    }
  }
  if (hasAnyEstimate && explicitTargetSpaceId !== undefined) {
    sourceFieldDefsBySpaceKey.set("lin_csv_src", [estimateFieldDef]);
    if (inFile.fieldDefinitions === 0) inFile.fieldDefinitions = 1;
  }
  if (noSpaceEstimateCount > 0) {
    warnings.push(
      `${countOf(noSpaceEstimateCount, "value")} of “Estimate”: items without a Space can't have custom fields`,
    );
  }
  if (cyclesMissingDates.size > 0) {
    const names = Array.from(cyclesMissingDates).slice(0, 4).join(", ");
    warnings.push(
      cyclesMissingDates.size === 1
        ? `Cycle "${names}" was left out because it has no start and end dates.`
        : `${fmtCountOf(cyclesMissingDates.size, "cycle")} were left out because they have no start and end dates (${names}).`,
    );
  }
  if (cyclesWithoutSpace > 0) {
    warnings.push(
      "Cycles from the file need a Space and were left out. Choose a Space to keep them.",
    );
  }
  if (leftOutColumnCounts.size > 0) {
    const parts = Array.from(leftOutColumnCounts.entries()).map(
      ([colLabel, cnt]) => `${colLabel} (${fmtCountOf(cnt, "item")})`,
    );
    warnings.push(`Left out from the file: ${parts.join(", ")}.`);
  }

  inFile.labels = labels.length + droppedLabelKeys.size;
  if (truncatedSpaces > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedSpaces, "Space", limits.maxSpaces));
  }
  const skippedSpaceWarning = formatSkippedBySpaceWarning(skippedBySkippedSpace, "skipped");
  if (skippedSpaceWarning) lossWarnings.push(skippedSpaceWarning);
  if (truncatedItems > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedItems, "item", limits.maxItems));
  }
  if (droppedLabelKeys.size > 0) {
    lossWarnings.push(formatLeftOutWarning(droppedLabelKeys.size, "label", limits.maxLabels));
  }
  if (truncatedCycles > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedCycles, "cycle", limits.maxCycles));
  }

  return {
    detectedFormat: format,
    spaces,
    ...(sourceFieldDefsBySpaceKey.size > 0 ? { sourceFieldDefsBySpaceKey } : {}),
    labels,
    ...(cycles.length > 0 ? { cycles } : {}),
    items,
    pages: [],
    habits: [],
    inFile,
    truncated: lossWarnings.length > 0,
    skipped,
    ...(suggestedSpaceName ? { suggestedSpaceName } : {}),
    lossWarnings,
    warnings,
  };
}

function parseTodoistCsv(
  csvRows: string[][],
  spaceRefKey: string | null,
  todayKey: string,
  limits: ResolvedImportLimits,
): NormalizedImportPlan {
  const header = csvRows[0] ?? [];
  const get = buildRowReader(header);
  const lossWarnings: string[] = [];
  const warnings: string[] = [];
  const labelMap = new Map<string, PlannedLabel>();
  const droppedLabelKeys = new Set<string>();
  const labels: PlannedLabel[] = [];
  const items: PlannedItem[] = [];
  const comments: PlannedComment[] = [];
  const inFile = emptyInFileCounts();
  let skipped = 0;
  let truncatedItems = 0;
  let truncatedComments = 0;

  let currentSection = "";
  const indentStack: Array<{ indent: number; refKey: string }> = [];
  let lastTask: PlannedItem | null = null;

  for (let r = 1; r < csvRows.length; r += 1) {
    const row = csvRows[r] ?? [];
    const rowType = get(row, "type").toLowerCase();
    const content = get(row, "content");

    if (rowType === "section") {
      currentSection = cleanLine(content);
      indentStack.length = 0;
      lastTask = null;
      continue;
    }
    if (rowType === "note") {
      if (lastTask && content) {
        inFile.comments += 1;
        if (comments.length < limits.maxComments) {
          const rawAuthor = get(row, "author");
          const authorName = cleanLine(rawAuthor.replace(/\s*\(\d+\)\s*$/, "")).slice(0, 64);
          const rawNoteDate = get(row, "date");
          const noteCreatedAt = rawNoteDate
            ? (parseCsvCompletedTimestamp(rawNoteDate) ?? undefined)
            : undefined;
          comments.push({
            itemRefKey: lastTask.refKey,
            actorType: "user",
            actorId: authorName || "import",
            kind: "note",
            body: sliceToLimit(content, 4000),
            threadId: null,
            ...(noteCreatedAt ? { createdAt: noteCreatedAt } : {}),
            editedAt: null,
          });
        } else {
          truncatedComments += 1;
          skipped += 1;
        }
      }
      continue;
    }
    if (rowType === "meta") {
      continue;
    }
    if (rowType && rowType !== "task") {
      skipped += 1;
      continue;
    }
    if (!content) {
      skipped += 1;
      continue;
    }
    inFile.items += 1;
    if (items.length >= limits.maxItems) {
      truncatedItems += 1;
      skipped += 1;
      lastTask = null;
      continue;
    }

    // Extract inline @labels from Todoist content up to the next space (full Unicode support,
    // leaving email addresses like alex@example.com and "Lunch @ noon" untouched!)
    const labelRefKeys: string[] = [];
    const cleanedTitle = cleanLine(
      content.replace(/(?:^|\s)@([^\s@]+)(?=\s|$)/g, (_m, tag: string) => {
        const reg = registerPlannedLabel(
          labelMap,
          labels,
          tag,
          spaceRefKey,
          undefined,
          limits.maxLabels,
        );
        if (reg.truncated) {
          droppedLabelKeys.add(`${spaceRefKey ?? "__global__"}::${normalizeLabelName(tag)}`);
        }
        if (reg.refKey && !labelRefKeys.includes(reg.refKey)) labelRefKeys.push(reg.refKey);
        return "";
      }),
    ).slice(0, 240);

    for (const ln of parseLabelListCell(get(row, "labels", "tags"))) {
      const reg = registerPlannedLabel(
        labelMap,
        labels,
        ln,
        spaceRefKey,
        undefined,
        limits.maxLabels,
      );
      if (reg.truncated) {
        droppedLabelKeys.add(`${spaceRefKey ?? "__global__"}::${normalizeLabelName(ln)}`);
      }
      if (reg.refKey && !labelRefKeys.includes(reg.refKey)) labelRefKeys.push(reg.refKey);
    }

    const indent = Math.max(1, Number.parseInt(get(row, "indent") || "1", 10) || 1);
    while (indentStack.length > 0 && (indentStack[indentStack.length - 1]?.indent ?? 0) >= indent) {
      indentStack.pop();
    }
    const parentRefKey =
      indentStack.length > 0 ? (indentStack[indentStack.length - 1]?.refKey ?? null) : null;

    const itemTitle = cleanedTitle || cleanLine(content).slice(0, 240);
    const descriptionParts: string[] = [];
    const rawDesc = get(row, "description");
    if (currentSection) descriptionParts.push(`Section: ${currentSection}`);
    if (rawDesc) descriptionParts.push(rawDesc);

    const rawTodoistDate = get(row, "date");
    const parsedDate = rawTodoistDate
      ? parseTodoistDate(rawTodoistDate, todayKey)
      : { scheduledFor: null, repeatRule: null, daySlot: null, parsed: false };
    if (rawTodoistDate && !parsedDate.parsed) {
      descriptionParts.push(`Date in Todoist: ${rawTodoistDate}`);
      warnings.push(`"${itemTitle}" gets no day, because "${rawTodoistDate}" isn't a date.`);
    }

    // DEADLINE column -> item dueAt
    const rawDeadline = get(row, "deadline", "deadline_date");
    const deadlineRes = rawDeadline ? toDueIso(rawDeadline) : null;
    if (rawDeadline && !deadlineRes) {
      descriptionParts.push(`Deadline in Todoist: ${rawDeadline}`);
      warnings.push(`"${itemTitle}" gets no deadline, because "${rawDeadline}" isn't a date.`);
    }

    // DURATION + optional DURATION_UNIT -> estimatedMinutes
    const rawDuration = get(row, "duration");
    const rawDurationUnit = get(row, "duration_unit");
    const parsedDuration = parseTodoistDuration(rawDuration, rawDurationUnit);
    if (rawDuration && parsedDuration.minutes === null && parsedDuration.warningReason) {
      descriptionParts.push(`Duration in Todoist: ${parsedDuration.rawLabel}`);
      warnings.push(
        `"${itemTitle}" gets no estimate, because "${parsedDuration.rawLabel}" ${parsedDuration.warningReason}.`,
      );
    }

    const cappedTodoistLabels = labelRefKeys.slice(0, 20);
    if (labelRefKeys.length > 20) {
      warnings.push(`Truncated labels on "${itemTitle}" to 20 maximum.`);
    }

    const refKey = `td_${r}`;
    const planned: PlannedItem = {
      refKey,
      parentRefKey,
      spaceRefKey,
      title: itemTitle,
      description: sliceToLimit(descriptionParts.join("\n\n"), limits.maxDescriptionLength),
      statusName: null,
      statusGroup: null,
      priority: mapPriority(get(row, "priority"), true),
      scheduledFor: parsedDate.scheduledFor,
      dueAt: deadlineRes?.dueAt ?? null,
      ...(deadlineRes?.hadTimeOfDay ? { dueHadTimeOfDay: true } : {}),
      estimatedMinutes: parsedDuration.minutes,
      daySlot: parsedDate.daySlot,
      completedAt: null,
      archivedAt: null,
      repeatRule: parsedDate.repeatRule,
      fields: {},
      waitingOn: null,
      waitingNote: null,
      labelRefKeys: cappedTodoistLabels,
    };

    items.push(planned);
    indentStack.push({ indent, refKey });
    lastTask = planned;
  }

  inFile.labels = labels.length + droppedLabelKeys.size;
  if (truncatedItems > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedItems, "item", limits.maxItems));
  }
  if (droppedLabelKeys.size > 0) {
    lossWarnings.push(formatLeftOutWarning(droppedLabelKeys.size, "label", limits.maxLabels));
  }
  if (truncatedComments > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedComments, "comment", limits.maxComments));
  }

  return {
    detectedFormat: "todoist_csv",
    spaces: [],
    labels,
    items,
    pages: [],
    habits: [],
    ...(comments.length > 0 ? { comments } : {}),
    inFile,
    truncated: truncatedItems > 0 || droppedLabelKeys.size > 0 || truncatedComments > 0,
    skipped,
    lossWarnings,
    warnings,
  };
}

function numericPos(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function parseTrelloJson(
  obj: Record<string, unknown>,
  explicitTargetSpaceId: string | null | undefined,
  createSpaceName: string | undefined,
  existingTargetStatuses: readonly Status[] | null,
  nowIso: string,
  limits: ResolvedImportLimits,
): NormalizedImportPlan {
  const lossWarnings: string[] = [];
  const warnings: string[] = [];
  const spaces: PlannedSpace[] = [];
  const labels: PlannedLabel[] = [];
  const items: PlannedItem[] = [];
  const comments: PlannedComment[] = [];
  const inFile = emptyInFileCounts();
  let skipped = 0;
  let skippedArchivedCards = 0;
  let skippedOther = 0;
  let truncatedItems = 0;
  let truncatedComments = 0;

  let spaceRefKey: string | null = null;
  let plannedBoardSpace: PlannedSpace | null = null;
  if (explicitTargetSpaceId === undefined) {
    const boardName =
      (createSpaceName ? sanitizeImportedLine(createSpaceName) : "") ||
      (typeof obj.name === "string" && obj.name.trim()
        ? sanitizeImportedLine(obj.name)
        : "Trello Board");
    spaceRefKey = "trello_space";
    plannedBoardSpace = {
      refKey: spaceRefKey,
      name: boardName.slice(0, 80),
      description: typeof obj.desc === "string" ? sanitizeImportedCell(obj.desc).slice(0, 500) : "",
      color: "#3b82f6",
      template: "project",
    };
    spaces.push(plannedBoardSpace);
    inFile.spaces = 1;
  }

  interface ParsedTrelloList {
    id: string;
    name: string;
    closed: boolean;
    pos: number;
    index: number;
  }
  const listById = new Map<string, ParsedTrelloList>();
  const openLists: ParsedTrelloList[] = [];
  if (Array.isArray(obj.lists)) {
    for (let idx = 0; idx < obj.lists.length; idx += 1) {
      const rawList = obj.lists[idx];
      if (!rawList || typeof rawList !== "object") continue;
      const l = rawList as Record<string, unknown>;
      if (typeof l.id === "string" && typeof l.name === "string") {
        const entry: ParsedTrelloList = {
          id: l.id,
          name: sanitizeImportedLine(l.name),
          closed: Boolean(l.closed),
          pos: numericPos(l.pos, idx + 1),
          index: idx,
        };
        listById.set(l.id, entry);
        if (!entry.closed && entry.name) openLists.push(entry);
      }
    }
  }
  openLists.sort((a, b) => a.pos - b.pos || a.index - b.index);
  const listOrderById = new Map(openLists.map((l, idx) => [l.id, idx]));

  // Index board label definitions (only labels actually referenced by imported cards will be added!)
  const trelloLabelDefsById = new Map<string, { name: string; colorHex?: string }>();
  if (Array.isArray(obj.labels)) {
    for (const rawLabel of obj.labels) {
      if (!rawLabel || typeof rawLabel !== "object") continue;
      const lbl = rawLabel as Record<string, unknown>;
      const id = typeof lbl.id === "string" ? lbl.id : "";
      const rawName =
        typeof lbl.name === "string" && lbl.name.trim()
          ? lbl.name.trim()
          : typeof lbl.color === "string" && lbl.color.trim()
            ? lbl.color.trim()
            : "";
      if (!id || !rawName) continue;
      trelloLabelDefsById.set(id, {
        name: rawName,
        colorHex: resolveTrelloColorHex(lbl.color),
      });
    }
  }

  // Group Trello checklists by cardId, preserving checklist order (`pos`), item order (`pos`), names, and due dates
  interface ParsedTrelloCheckItem {
    name: string;
    completed: boolean;
    dueRaw: string;
    checklistName: string;
    pos: number;
    index: number;
  }
  interface ParsedTrelloChecklist {
    name: string;
    pos: number;
    index: number;
    items: ParsedTrelloCheckItem[];
  }
  const checklistsByCard = new Map<string, ParsedTrelloChecklist[]>();
  if (Array.isArray(obj.checklists)) {
    for (let clIdx = 0; clIdx < obj.checklists.length; clIdx += 1) {
      const rawCl = obj.checklists[clIdx];
      if (!rawCl || typeof rawCl !== "object") continue;
      const cl = rawCl as Record<string, unknown>;
      const cardId = typeof cl.idCard === "string" ? cl.idCard : "";
      if (!cardId || !Array.isArray(cl.checkItems)) continue;
      const checklistName =
        typeof cl.name === "string" ? sanitizeImportedLine(cl.name).slice(0, 100) : "";
      const itemsInList: ParsedTrelloCheckItem[] = [];
      for (let ciIdx = 0; ciIdx < cl.checkItems.length; ciIdx += 1) {
        const rawCi = cl.checkItems[ciIdx];
        if (!rawCi || typeof rawCi !== "object") continue;
        const ci = rawCi as Record<string, unknown>;
        const name = typeof ci.name === "string" ? sanitizeImportedLine(ci.name) : "";
        if (!name) continue;
        itemsInList.push({
          name: name.slice(0, 240),
          completed: ci.state === "complete",
          dueRaw: typeof ci.due === "string" ? ci.due.trim() : "",
          checklistName,
          pos: numericPos(ci.pos, ciIdx + 1),
          index: ciIdx,
        });
      }
      itemsInList.sort((a, b) => a.pos - b.pos || a.index - b.index);
      const bucket = checklistsByCard.get(cardId) ?? [];
      bucket.push({
        name: checklistName,
        pos: numericPos(cl.pos, clIdx + 1),
        index: clIdx,
        items: itemsInList,
      });
      checklistsByCard.set(cardId, bucket);
    }
    for (const bucket of checklistsByCard.values()) {
      bucket.sort((a, b) => a.pos - b.pos || a.index - b.index);
    }
  }

  // Group Trello `commentCard` actions by cardId in chronological order
  interface ParsedTrelloComment {
    text: string;
    createdAt?: string;
    author: string;
    index: number;
  }
  const commentsByCard = new Map<string, ParsedTrelloComment[]>();
  if (Array.isArray(obj.actions)) {
    for (let idx = 0; idx < obj.actions.length; idx += 1) {
      const rawAct = obj.actions[idx];
      if (!rawAct || typeof rawAct !== "object") continue;
      const act = rawAct as Record<string, unknown>;
      if (act.type !== "commentCard") continue;
      const data =
        act.data && typeof act.data === "object" ? (act.data as Record<string, unknown>) : null;
      const cardObj =
        data?.card && typeof data.card === "object" ? (data.card as Record<string, unknown>) : null;
      const cardId = typeof cardObj?.id === "string" ? cardObj.id : "";
      const text = typeof data?.text === "string" ? cleanText(data.text).trim() : "";
      if (!cardId || !text) continue;
      const createdAt =
        typeof act.date === "string" ? (parseStrictIsoTimestamp(act.date) ?? undefined) : undefined;
      const creator =
        act.memberCreator && typeof act.memberCreator === "object"
          ? (act.memberCreator as Record<string, unknown>)
          : null;
      const authorRaw =
        typeof creator?.fullName === "string" && creator.fullName.trim()
          ? creator.fullName
          : typeof creator?.username === "string" && creator.username.trim()
            ? creator.username
            : "import";
      const bucket = commentsByCard.get(cardId) ?? [];
      bucket.push({
        text: sliceToLimit(text, 4000),
        createdAt,
        author: sanitizeImportedLine(authorRaw).slice(0, 64) || "import",
        index: idx,
      });
      commentsByCard.set(cardId, bucket);
    }
    for (const bucket of commentsByCard.values()) {
      bucket.sort((a, b) => {
        if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
          return a.createdAt < b.createdAt ? -1 : 1;
        }
        return a.index - b.index;
      });
    }
  }

  // Filter & sort open cards by list order and Trello `pos` ascending
  const rawCards = Array.isArray(obj.cards) ? obj.cards : [];
  const activeCards: Array<{
    card: Record<string, unknown>;
    listInfo: ParsedTrelloList | undefined;
    listOrder: number;
    pos: number;
    index: number;
  }> = [];

  for (let i = 0; i < rawCards.length; i += 1) {
    const rawCard = rawCards[i];
    if (!rawCard || typeof rawCard !== "object") {
      skipped += 1;
      skippedOther += 1;
      continue;
    }
    const card = rawCard as Record<string, unknown>;
    if (card.closed === true) {
      skipped += 1;
      skippedArchivedCards += 1;
      continue;
    }
    const listId = typeof card.idList === "string" ? card.idList : "";
    const listInfo = listId ? listById.get(listId) : undefined;
    if (listInfo?.closed) {
      skipped += 1;
      skippedArchivedCards += 1;
      continue;
    }
    const title =
      typeof card.name === "string" ? sanitizeImportedLine(card.name).slice(0, 240) : "";
    if (!title) {
      skipped += 1;
      skippedOther += 1;
      continue;
    }
    activeCards.push({
      card,
      listInfo,
      listOrder: listInfo
        ? (listOrderById.get(listInfo.id) ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER,
      pos: numericPos(card.pos, i + 1),
      index: i,
    });
  }
  activeCards.sort((a, b) => a.listOrder - b.listOrder || a.pos - b.pos || a.index - b.index);

  const labelMap = new Map<string, PlannedLabel>();
  const droppedLabelKeys = new Set<string>();
  const trelloLabelIdToRef = new Map<string, string>();
  let anyCompletedItem = false;
  let anyCanceledItem = false;

  const ensureTrelloLabel = (id: string, name: string, colorHex?: string): string | null => {
    const existingRef = id ? trelloLabelIdToRef.get(id) : undefined;
    if (existingRef) return existingRef;
    const reg = registerPlannedLabel(
      labelMap,
      labels,
      name,
      spaceRefKey,
      colorHex,
      limits.maxLabels,
    );
    if (reg.truncated) {
      droppedLabelKeys.add(`${spaceRefKey ?? "__global__"}::${normalizeLabelName(name)}`);
    }
    if (reg.refKey && id) trelloLabelIdToRef.set(id, reg.refKey);
    return reg.refKey;
  };

  for (let i = 0; i < activeCards.length; i += 1) {
    const entry = activeCards[i];
    if (!entry) continue;
    const { card, listInfo } = entry;
    const title = sanitizeImportedLine(String(card.name ?? "")).slice(0, 240);
    const cardId = typeof card.id === "string" ? card.id : "";
    const cardChecklists = cardId ? (checklistsByCard.get(cardId) ?? []) : [];
    const showChecklistNames =
      cardChecklists.length > 1 ||
      cardChecklists.some((cl) => cl.name && cl.name.toLowerCase() !== "checklist");
    const checkItems = cardChecklists.flatMap((cl) => cl.items);

    inFile.items += 1 + checkItems.length;
    if (items.length >= limits.maxItems) {
      truncatedItems += 1 + checkItems.length;
      skipped += 1 + checkItems.length;
      continue;
    }

    const labelRefKeys: string[] = [];
    if (Array.isArray(card.idLabels)) {
      for (const lid of card.idLabels) {
        if (typeof lid !== "string") continue;
        const def = trelloLabelDefsById.get(lid);
        if (!def) continue;
        const ref = ensureTrelloLabel(lid, def.name, def.colorHex);
        if (ref && !labelRefKeys.includes(ref)) labelRefKeys.push(ref);
      }
    }
    if (Array.isArray(card.labels)) {
      for (const rawInlineLbl of card.labels) {
        if (!rawInlineLbl || typeof rawInlineLbl !== "object") continue;
        const il = rawInlineLbl as Record<string, unknown>;
        const lid = typeof il.id === "string" ? il.id : "";
        const rawName =
          typeof il.name === "string" && il.name.trim()
            ? il.name.trim()
            : typeof il.color === "string" && il.color.trim()
              ? il.color.trim()
              : "";
        if (!rawName) continue;
        const ref = ensureTrelloLabel(lid, rawName, resolveTrelloColorHex(il.color));
        if (ref && !labelRefKeys.includes(ref)) labelRefKeys.push(ref);
      }
    }

    const listName = listInfo?.name ?? null;
    const listGroup = mapStatusGroup(listName);
    const isCardDone = card.dueComplete === true || listGroup === "done";
    const statusName = card.dueComplete === true && listGroup !== "done" ? null : listName;
    const statusGroup: StatusGroup | null = isCardDone ? "done" : listGroup;
    if (isCardDone) anyCompletedItem = true;
    if (statusGroup === "canceled") anyCanceledItem = true;

    // When importing into an existing Space that lacks a status for this Trello list (and the list
    // isn't a recognized status keyword), keep the list name as a label so nothing is lost.
    if (
      existingTargetStatuses !== null &&
      listName &&
      !isExactKnownStatusName(listName) &&
      !isCardDone &&
      !existingTargetStatuses.some(
        (s) => s.name.trim().toLowerCase() === listName.trim().toLowerCase(),
      )
    ) {
      const reg = registerPlannedLabel(
        labelMap,
        labels,
        listName,
        spaceRefKey,
        undefined,
        limits.maxLabels,
      );
      if (reg.truncated) {
        droppedLabelKeys.add(`${spaceRefKey ?? "__global__"}::${normalizeLabelName(listName)}`);
      }
      if (reg.refKey && !labelRefKeys.includes(reg.refKey)) labelRefKeys.push(reg.refKey);
    }

    // Start date (`start`) -> planned day (`scheduledFor`)
    const rawCardStart = typeof card.start === "string" ? card.start.trim() : "";
    const startRes = rawCardStart ? toDueIso(rawCardStart) : null;
    const scheduledFor = startRes ? startRes.dueAt.slice(0, 10) : null;
    if (rawCardStart && !scheduledFor) {
      warnings.push(`"${title}" gets no day, because "${rawCardStart}" isn't a date.`);
    }

    // Due date (`due`) -> deadline (`dueAt`)
    const rawCardDue = typeof card.due === "string" ? card.due.trim() : "";
    const dueRes = rawCardDue ? toDueIso(rawCardDue) : null;
    const dueAt = dueRes?.dueAt ?? null;
    if (rawCardDue && !dueAt) {
      warnings.push(`"${title}" gets no deadline, because "${rawCardDue}" isn't a date.`);
    }

    // Completion date: use `dateLastActivity` when present; otherwise mark undatedCompletion
    const rawLastActivity =
      typeof card.dateLastActivity === "string" ? card.dateLastActivity.trim() : "";
    const lastActivityIso = rawLastActivity ? parseStrictIsoTimestamp(rawLastActivity) : null;
    const completedAt = isCardDone ? (lastActivityIso ?? nowIso) : null;
    const undatedCompletion = isCardDone && !lastActivityIso;

    // Card attachments -> item links (`http:` / `https:` only)
    const cardLinks: ItemLink[] = [];
    const seenLinkUrls = new Set<string>();
    let droppedExtraLinks = 0;
    if (Array.isArray(card.attachments)) {
      for (const rawAtt of card.attachments) {
        if (!rawAtt || typeof rawAtt !== "object") continue;
        const att = rawAtt as Record<string, unknown>;
        const urlCheck = validateItemLinkUrl(att.url);
        if (!urlCheck.ok) continue;
        const normUrl = urlCheck.url.toLowerCase();
        if (seenLinkUrls.has(normUrl)) continue;
        if (cardLinks.length >= MAX_ITEM_LINKS) {
          droppedExtraLinks += 1;
          continue;
        }
        seenLinkUrls.add(normUrl);
        const rawAttName =
          typeof att.name === "string" ? cleanLine(att.name).slice(0, MAX_ITEM_LINK_TITLE_LEN) : "";
        const linkTitle = rawAttName && rawAttName !== urlCheck.url ? rawAttName : undefined;
        cardLinks.push({
          id: randomUUID(),
          url: urlCheck.url,
          ...(linkTitle ? { title: linkTitle } : {}),
          kind: inferItemLinkKind(urlCheck.url),
        });
      }
    }
    if (droppedExtraLinks > 0) {
      warnings.push(
        `Truncated links on "${title}" to ${MAX_ITEM_LINKS} maximum (${fmtCountOf(droppedExtraLinks, "link")} left out).`,
      );
    }

    const cardRefKey = `tc_${i}`;
    items.push({
      refKey: cardRefKey,
      parentRefKey: null,
      spaceRefKey,
      title,
      description:
        typeof card.desc === "string"
          ? sliceToLimit(cleanText(card.desc), limits.maxDescriptionLength)
          : "",
      statusName,
      statusGroup,
      priority: "none",
      scheduledFor,
      dueAt,
      ...(dueRes?.hadTimeOfDay ? { dueHadTimeOfDay: true } : {}),
      completedAt,
      ...(undatedCompletion ? { undatedCompletion: true } : {}),
      archivedAt: null,
      repeatRule: null,
      fields: {},
      ...(cardLinks.length > 0 ? { links: cardLinks } : {}),
      waitingOn: null,
      waitingNote: null,
      labelRefKeys: labelRefKeys.slice(0, 20),
    });

    // Attach Trello card comments
    const cardComments = cardId ? (commentsByCard.get(cardId) ?? []) : [];
    for (const cmt of cardComments) {
      inFile.comments += 1;
      if (comments.length < limits.maxComments) {
        comments.push({
          itemRefKey: cardRefKey,
          actorType: "user",
          actorId: cmt.author,
          kind: "note",
          body: cmt.text,
          threadId: null,
          ...(cmt.createdAt ? { createdAt: cmt.createdAt } : {}),
          editedAt: null,
        });
      } else {
        truncatedComments += 1;
        skipped += 1;
      }
    }

    for (let ci = 0; ci < checkItems.length; ci += 1) {
      if (items.length >= limits.maxItems) {
        const remainingSubs = checkItems.length - ci;
        truncatedItems += remainingSubs;
        skipped += remainingSubs;
        break;
      }
      const sub = checkItems[ci];
      if (!sub) continue;
      const subDueRes = sub.dueRaw ? toDueIso(sub.dueRaw) : null;
      if (sub.dueRaw && !subDueRes) {
        warnings.push(`"${sub.name}" gets no deadline, because "${sub.dueRaw}" isn't a date.`);
      }
      if (sub.completed) anyCompletedItem = true;
      const subCompletedAt = sub.completed ? (lastActivityIso ?? nowIso) : null;
      const subUndatedCompletion = sub.completed && !lastActivityIso;
      items.push({
        refKey: `${cardRefKey}_sub_${ci}`,
        parentRefKey: cardRefKey,
        spaceRefKey,
        title: sub.name,
        description:
          showChecklistNames && sub.checklistName ? `Checklist: ${sub.checklistName}` : "",
        statusName: sub.completed ? "Done" : null,
        statusGroup: sub.completed ? "done" : null,
        priority: "none",
        scheduledFor: null,
        dueAt: subDueRes?.dueAt ?? null,
        ...(subDueRes?.hadTimeOfDay ? { dueHadTimeOfDay: true } : {}),
        completedAt: subCompletedAt,
        ...(subUndatedCompletion ? { undatedCompletion: true } : {}),
        archivedAt: null,
        repeatRule: null,
        fields: {},
        waitingOn: null,
        waitingNote: null,
        labelRefKeys: [],
      });
    }
  }

  // For a brand-new Space, turn every open Trello list into a Space status in exact board order!
  if (plannedBoardSpace && existingTargetStatuses === null && openLists.length > 0) {
    const initialStatuses: InitialSpaceStatusSpec[] = [];
    const seenStatusNames = new Set<string>();
    for (const list of openLists) {
      const lower = list.name.trim().toLowerCase();
      if (!lower || seenStatusNames.has(lower)) continue;
      seenStatusNames.add(lower);
      const group: StatusGroup = mapStatusGroup(list.name) ?? "todo";
      initialStatuses.push({
        group,
        name: list.name.slice(0, 50),
        color: statusKind(group).color,
      });
    }
    if (!initialStatuses.some((st) => isOpenGroup(st.group))) {
      initialStatuses.unshift({
        group: "todo",
        name: "To do",
        color: statusKind("todo").color,
        isDefault: true,
      });
    }
    const firstOpen = initialStatuses.find((st) => isOpenGroup(st.group));
    if (firstOpen) firstOpen.isDefault = true;
    if (anyCompletedItem && !initialStatuses.some((st) => st.group === "done")) {
      initialStatuses.push({
        group: "done",
        name: "Done",
        color: statusKind("done").color,
      });
    }
    if (anyCanceledItem && !initialStatuses.some((st) => st.group === "canceled")) {
      initialStatuses.push({
        group: "canceled",
        name: "Canceled",
        color: statusKind("canceled").color,
      });
    }
    plannedBoardSpace.initialStatuses = initialStatuses;
  }

  // Describe specifically what was skipped (e.g., "2 archived cards", not "2 rows")
  let skippedSummary: string | undefined;
  if (
    skippedArchivedCards > 0 &&
    skippedOther === 0 &&
    truncatedItems === 0 &&
    truncatedComments === 0
  ) {
    skippedSummary = countOf(skippedArchivedCards, "archived card");
  } else if (skippedArchivedCards > 0) {
    const otherCount = skipped - skippedArchivedCards;
    skippedSummary =
      otherCount > 0
        ? `${countOf(skippedArchivedCards, "archived card")} and ${countOf(otherCount, "other entry")}`
        : countOf(skippedArchivedCards, "archived card");
  }

  inFile.labels = labels.length + droppedLabelKeys.size;
  if (truncatedItems > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedItems, "item", limits.maxItems));
  }
  if (droppedLabelKeys.size > 0) {
    lossWarnings.push(formatLeftOutWarning(droppedLabelKeys.size, "label", limits.maxLabels));
  }
  if (truncatedComments > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedComments, "comment", limits.maxComments));
  }

  return {
    detectedFormat: "trello_json",
    spaces,
    labels,
    items,
    pages: [],
    habits: [],
    ...(comments.length > 0 ? { comments } : {}),
    inFile,
    truncated: truncatedItems > 0 || droppedLabelKeys.size > 0 || truncatedComments > 0,
    skipped,
    ...(skippedSummary ? { skippedSummary } : {}),
    lossWarnings,
    warnings,
  };
}

function parseB4WorkJson(
  obj: Record<string, unknown>,
  explicitTargetSpaceId: string | null | undefined,
  limits: ResolvedImportLimits,
): NormalizedImportPlan {
  const lossWarnings: string[] = [];
  const warnings: string[] = [];
  const spaces: PlannedSpace[] = [];
  const labels: PlannedLabel[] = [];
  const items: PlannedItem[] = [];
  const pages: PlannedPage[] = [];
  const habits: PlannedHabit[] = [];
  const inFile = emptyInFileCounts();
  let skipped = 0;

  let truncatedSpaces = 0;
  let truncatedCycles = 0;
  let truncatedItems = 0;
  let truncatedPages = 0;
  let truncatedHabits = 0;
  let truncatedHabitEntries = 0;
  let truncatedFocusSessions = 0;
  let truncatedComments = 0;

  const skippedBySkippedSpace = {
    items: 0,
    pages: 0,
    habits: 0,
    cycles: 0,
    focusSessions: 0,
    comments: 0,
  };
  const skippedByMissingSpace = {
    items: 0,
    pages: 0,
    habits: 0,
    cycles: 0,
    focusSessions: 0,
    comments: 0,
  };

  const validTemplates = new Set<SpaceTemplate>(["project", "life_area", "habits", "blank"]);
  const oldSpaceIdToRef = new Map<string, string>();
  const skippedSpaceIds = new Set<string>();
  const seenSpaceOriginalIds = new Set<string>();
  const oldStatusIdToInfo = new Map<string, { name: string; group: StatusGroup }>();
  const fieldKeyRemapBySpaceRef = new Map<string, Map<string, string>>();
  const sourceFieldDefsBySpaceKey = new Map<string, PlannedFieldDef[]>();

  const parseFieldDefsForSpace = (refKey: string, rawList: unknown): PlannedFieldDef[] => {
    const parsedDefs: PlannedFieldDef[] = [];
    const seenFieldKeys = new Set<string>();
    if (!Array.isArray(rawList)) return parsedDefs;
    for (const rawFd of rawList) {
      if (!rawFd || typeof rawFd !== "object") continue;
      const fd = rawFd as Record<string, unknown>;
      if (fd.deletedAt) continue;
      const label = typeof fd.label === "string" ? sanitizeImportedLine(fd.label).slice(0, 60) : "";
      const rawKey = typeof fd.key === "string" ? fd.key : label;
      let normKey = rawKey
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "");
      if (!normKey) {
        normKey = randomFieldKey();
      } else if (!/^[a-z]/.test(normKey)) {
        normKey = `f_${normKey}`;
      }
      normKey = normKey.slice(0, 40).replace(/_+$/, "");
      if (normKey && seenFieldKeys.has(normKey)) {
        let suffix = 2;
        let candidate = "";
        while (suffix <= 99) {
          const tail = `_${suffix}`;
          candidate = `${normKey.slice(0, 40 - tail.length).replace(/_+$/, "")}${tail}`;
          if (!seenFieldKeys.has(candidate)) break;
          suffix += 1;
        }
        normKey = candidate;
      }
      const keyParsed = FieldKeySchema.safeParse(normKey);
      const parsedType = FieldTypeSchema.safeParse(fd.type);
      if (
        !keyParsed.success ||
        !label ||
        !parsedType.success ||
        seenFieldKeys.has(keyParsed.data)
      ) {
        continue;
      }
      seenFieldKeys.add(keyParsed.data);
      if (typeof fd.key === "string" && fd.key !== keyParsed.data) {
        let remap = fieldKeyRemapBySpaceRef.get(refKey);
        if (!remap) {
          remap = new Map<string, string>();
          fieldKeyRemapBySpaceRef.set(refKey, remap);
        }
        remap.set(fd.key, keyParsed.data);
      }
      const options = Array.isArray(fd.options)
        ? fd.options
            .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
            .map((o) => sanitizeImportedLine(o).slice(0, 60))
            .slice(0, 50)
        : [];
      const position =
        typeof fd.position === "number" && Number.isFinite(fd.position)
          ? Math.max(0, Math.round(fd.position))
          : parsedDefs.length;
      parsedDefs.push({
        key: keyParsed.data,
        label,
        type: parsedType.data,
        options,
        position,
      });
      inFile.fieldDefinitions += 1;
      if (parsedDefs.length >= limits.maxFieldDefsPerSpace) break;
    }
    if (parsedDefs.length > 0) {
      sourceFieldDefsBySpaceKey.set(refKey, parsedDefs);
    }
    return parsedDefs;
  };

  const registerStatusesForSpace = (rawList: unknown): InitialSpaceStatusSpec[] | undefined => {
    if (!Array.isArray(rawList)) return undefined;
    const indexed: Array<{
      idx: number;
      position: number;
      name: string;
      group: StatusGroup;
      color: string;
      isDefault: boolean;
    }> = [];

    for (let idx = 0; idx < rawList.length; idx += 1) {
      const st = rawList[idx];
      if (!st || typeof st !== "object") continue;
      const s = st as Record<string, unknown>;
      if (typeof s.name !== "string" || typeof s.group !== "string") continue;
      const cleanName = sanitizeImportedLine(s.name).slice(0, 48);
      if (!cleanName) continue;
      const parsedGroup = StatusGroupSchema.safeParse(s.group);
      const grp: StatusGroup = parsedGroup.success
        ? parsedGroup.data
        : (mapStatusGroup(s.group) ?? "todo");
      const id = typeof s.id === "string" ? s.id.trim() : "";
      if (id) {
        oldStatusIdToInfo.set(id, { name: cleanName, group: grp });
      }
      const position =
        typeof s.position === "number" && Number.isFinite(s.position) ? s.position : idx;
      const color =
        typeof s.color === "string" && isValidHexColor(s.color)
          ? s.color.trim().toLowerCase()
          : statusKind(grp).color;
      indexed.push({
        idx,
        position,
        name: cleanName,
        group: grp,
        color,
        isDefault: s.isDefault === true && isOpenGroup(grp),
      });
    }

    if (indexed.length === 0) return undefined;
    indexed.sort((a, b) => a.position - b.position || a.idx - b.idx);

    const seenNames = new Set<string>();
    const specs: InitialSpaceStatusSpec[] = [];
    for (const entry of indexed) {
      const normName = entry.name.toLowerCase();
      if (seenNames.has(normName)) continue;
      seenNames.add(normName);
      specs.push({
        group: entry.group,
        name: entry.name,
        color: entry.color,
        isDefault: entry.isDefault,
      });
    }

    if (specs.length === 0) return undefined;
    if (!specs.some((st) => isOpenGroup(st.group))) {
      specs.unshift({
        group: "todo",
        name: "To do",
        color: statusKind("todo").color,
        isDefault: true,
      });
    }
    const explicitDefaultIdx = specs.findIndex((st) => st.isDefault && isOpenGroup(st.group));
    const effectiveDefaultIdx =
      explicitDefaultIdx !== -1
        ? explicitDefaultIdx
        : specs.findIndex((st) => st.group === "todo") !== -1
          ? specs.findIndex((st) => st.group === "todo")
          : specs.findIndex((st) => isOpenGroup(st.group));
    return specs.map((st, i) => ({ ...st, isDefault: i === effectiveDefaultIdx }));
  };

  if (Array.isArray(obj.spaces)) {
    for (const rawEntry of obj.spaces) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const spObj =
        entry.space && typeof entry.space === "object"
          ? (entry.space as Record<string, unknown>)
          : entry;
      if (spObj.deletedAt) continue;
      const oldId = typeof spObj.id === "string" ? spObj.id.trim() : "";
      const name =
        typeof spObj.name === "string" ? sanitizeImportedLine(spObj.name).slice(0, 80) : "";
      if (!oldId || !name) continue;
      const refKey = `bh_sp_${oldId}`;

      // Register status ID -> { name, group } BEFORE explicitTargetSpaceId short-circuit so
      // importing into a chosen Space (or No Space) preserves Backlog/In Progress/custom/Canceled states!
      const initialStatuses = registerStatusesForSpace(entry.statuses);

      if (explicitTargetSpaceId !== undefined) {
        parseFieldDefsForSpace(refKey, entry.fieldDefinitions);
        continue;
      }

      inFile.spaces += 1;
      if (spaces.length >= limits.maxSpaces) {
        skippedSpaceIds.add(oldId);
        truncatedSpaces += 1;
        skipped += 1;
        continue;
      }
      oldSpaceIdToRef.set(oldId, refKey);
      const originalId =
        isValidExplicitEntityId(oldId) && !seenSpaceOriginalIds.has(oldId) ? oldId : undefined;
      if (originalId) seenSpaceOriginalIds.add(originalId);

      const tpl =
        typeof spObj.template === "string" && validTemplates.has(spObj.template as SpaceTemplate)
          ? (spObj.template as SpaceTemplate)
          : "project";
      const rawSettings =
        spObj.settings && typeof spObj.settings === "object"
          ? (spObj.settings as Record<string, unknown>)
          : null;
      const fieldDefinitions = parseFieldDefsForSpace(refKey, entry.fieldDefinitions);
      let agentInstructions: string | undefined;
      if (typeof rawSettings?.agentInstructions === "string") {
        const cleanedInstr = cleanText(rawSettings.agentInstructions).trim();
        if (cleanedInstr.length > MAX_SPACE_AGENT_INSTRUCTIONS_LEN) {
          warnings.push(
            `Truncated agentInstructions on Space "${name}" to ${MAX_SPACE_AGENT_INSTRUCTIONS_LEN} chars.`,
          );
          agentInstructions = cleanedInstr.slice(0, MAX_SPACE_AGENT_INSTRUCTIONS_LEN);
        } else if (cleanedInstr.length > 0) {
          agentInstructions = cleanedInstr;
        }
      }
      const spaceRemap = fieldKeyRemapBySpaceRef.get(refKey);
      const normalizedRawRequests =
        rawSettings?.requests &&
        typeof rawSettings.requests === "object" &&
        !Array.isArray(rawSettings.requests) &&
        spaceRemap
          ? Object.fromEntries(
              Object.entries(rawSettings.requests as Record<string, unknown>).map(([rk, rv]) => [
                rk,
                typeof rv === "string" ? (spaceRemap.get(rv) ?? rv) : rv,
              ]),
            )
          : rawSettings?.requests;
      const requests = RequestFieldsSchema.safeParse(normalizedRawRequests);
      const savedViews = readSavedViews(rawSettings ?? {});
      if (
        Array.isArray(rawSettings?.savedViews) &&
        savedViews.length < rawSettings.savedViews.length
      ) {
        const skippedViews = rawSettings.savedViews.length - savedViews.length;
        warnings.push(
          skippedViews === 1
            ? `Skipped invalid saved view in Space "${name}".`
            : `Skipped ${skippedViews} invalid saved views in Space "${name}".`,
        );
      }

      const icon =
        typeof spObj.icon === "string" && spObj.icon.trim()
          ? sanitizeImportedLine(spObj.icon).slice(0, 32)
          : undefined;
      const targetDate =
        tpl === "project" ? (readSpaceTargetDate(rawSettings ?? {}) ?? undefined) : undefined;
      const position =
        typeof spObj.position === "number" &&
        Number.isInteger(spObj.position) &&
        spObj.position >= 0
          ? spObj.position
          : spaces.length;
      const archivedAt =
        typeof spObj.archivedAt === "string" && !Number.isNaN(Date.parse(spObj.archivedAt))
          ? spObj.archivedAt
          : null;

      spaces.push({
        refKey,
        ...(originalId ? { originalId } : {}),
        name,
        slugHint: typeof spObj.slug === "string" ? spObj.slug : undefined,
        description:
          typeof spObj.description === "string" ? cleanText(spObj.description).slice(0, 500) : "",
        ...(icon ? { icon } : {}),
        color: typeof spObj.color === "string" ? sanitizeLabelColor(spObj.color) : "#6366f1",
        template: tpl,
        ...(targetDate ? { targetDate } : {}),
        position,
        ...(archivedAt ? { archivedAt } : {}),
        ...(agentInstructions ? { agentInstructions } : {}),
        ...(requests.success ? { requests: requests.data } : {}),
        rawItemTemplates: Array.isArray(rawSettings?.itemTemplates)
          ? rawSettings.itemTemplates
          : undefined,
        savedViews: savedViews.map((view) => ({
          view,
          statuses: [],
          labelRefKeys: [],
          projectRefKeys: [],
          cycleRefKeys: [],
        })),
        ...(fieldDefinitions.length > 0 ? { fieldDefinitions } : {}),
        ...(initialStatuses && initialStatuses.length > 0 ? { initialStatuses } : {}),
      });
    }
    spaces.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  }

  type SpaceRefResolution =
    { ok: true; spaceRefKey: string | null } | { ok: false; reason: "skipped" | "missing" };

  const resolveSpaceRef = (oldSpaceId: unknown): SpaceRefResolution => {
    if (explicitTargetSpaceId !== undefined) return { ok: true, spaceRefKey: null }; // overridden at commit time!
    if (oldSpaceId === null || oldSpaceId === undefined) return { ok: true, spaceRefKey: null };
    if (typeof oldSpaceId === "string") {
      const trimmed = oldSpaceId.trim();
      if (!trimmed) return { ok: true, spaceRefKey: null };
      const ref = oldSpaceIdToRef.get(trimmed);
      if (ref) return { ok: true, spaceRefKey: ref };
      return { ok: false, reason: skippedSpaceIds.has(trimmed) ? "skipped" : "missing" };
    }
    return { ok: true, spaceRefKey: null };
  };

  // Labels
  const labelMap = new Map<string, PlannedLabel>();
  const droppedLabelKeys = new Set<string>();
  const oldLabelIdToRef = new Map<string, string>();
  if (Array.isArray(obj.labels)) {
    for (const rawLbl of obj.labels) {
      if (!rawLbl || typeof rawLbl !== "object") continue;
      const lbl = rawLbl as Record<string, unknown>;
      if (lbl.deletedAt) continue;
      const oldId = typeof lbl.id === "string" ? lbl.id : "";
      const name = typeof lbl.name === "string" ? lbl.name : "";
      const color = typeof lbl.color === "string" ? lbl.color : undefined;
      const spaceRes = resolveSpaceRef(lbl.spaceId);
      if (!spaceRes.ok) {
        skipped += 1;
        continue;
      }
      const reg = registerPlannedLabel(
        labelMap,
        labels,
        name,
        spaceRes.spaceRefKey,
        color,
        limits.maxLabels,
      );
      if (reg.truncated) {
        droppedLabelKeys.add(
          `${spaceRes.spaceRefKey ?? "__global__"}::${normalizeLabelName(name)}`,
        );
      }
      if (reg.refKey && oldId) oldLabelIdToRef.set(oldId, reg.refKey);
    }
  }
  inFile.labels = labels.length + droppedLabelKeys.size;

  // Remap exported Space settings (`itemTemplates` and `savedViews`) using oldLabelIdToRef -> labelRefKey
  // so commitWorkspaceImport can restore them with the newly created/matched label IDs!
  for (const sp of spaces) {
    if (sp.rawItemTemplates) {
      sp.rawItemTemplates = sp.rawItemTemplates.map((rawTpl) => {
        if (!rawTpl || typeof rawTpl !== "object") return rawTpl;
        const tplObj = rawTpl as Record<string, unknown>;
        const oldIds = Array.isArray(tplObj.labelIds) ? tplObj.labelIds : [];
        const labelRefKeys = oldIds
          .filter((id): id is string => typeof id === "string")
          .map((id) => oldLabelIdToRef.get(id))
          .filter((rk): rk is string => Boolean(rk));
        return { ...tplObj, _labelRefKeys: labelRefKeys };
      });
    }
    for (const planned of sp.savedViews ?? []) {
      planned.statuses = planned.view.statusIds.map((id) => oldStatusIdToInfo.get(id));
      planned.labelRefKeys = planned.view.labelIds.map((id) => oldLabelIdToRef.get(id));
    }
  }

  // Space Projects (core:28 lossless JSON v2)
  const projects: PlannedProject[] = [];
  const oldProjectIdToRef = new Map<string, string>();
  const seenProjectOriginalIds = new Set<string>();
  if (Array.isArray(obj.projects)) {
    for (const rawProj of obj.projects) {
      if (!rawProj || typeof rawProj !== "object") continue;
      const p = rawProj as Record<string, unknown>;
      if (p.deletedAt) continue;
      const oldId = typeof p.id === "string" && p.id.trim() ? p.id.trim() : "";
      const name = typeof p.name === "string" ? sanitizeImportedLine(p.name).slice(0, 100) : "";
      if (!name) {
        skipped += 1;
        continue;
      }
      inFile.projects = (inFile.projects ?? 0) + 1;
      const spaceRes = resolveSpaceRef(p.spaceId);
      if (!spaceRes.ok) {
        skipped += 1;
        continue;
      }
      if (explicitTargetSpaceId === undefined && !spaceRes.spaceRefKey) {
        warnings.push(`Skipped project "${name}": referenced Space is not in the import.`);
        skipped += 1;
        continue;
      }
      if (explicitTargetSpaceId === null) {
        warnings.push(`Skipped project "${name}": projects require a Space.`);
        skipped += 1;
        continue;
      }
      const refKey = `bh_proj_${oldId || projects.length}`;
      if (oldId) oldProjectIdToRef.set(oldId, refKey);
      const originalId =
        oldId && isValidExplicitEntityId(oldId) && !seenProjectOriginalIds.has(oldId)
          ? oldId
          : undefined;
      if (originalId) seenProjectOriginalIds.add(originalId);
      const targetDate = extractDateKey(typeof p.targetDate === "string" ? p.targetDate : null);
      const parsedKind = ProjectKindSchema.safeParse(p.kind);
      const parsedStatus = ProjectStatusSchema.safeParse(p.status);
      const rawArchived = typeof p.archivedAt === "string" ? p.archivedAt.trim() : "";
      const archivedAt = rawArchived ? parseStrictIsoTimestamp(rawArchived) : null;
      const position =
        typeof p.position === "string" && OrderKeySchema.safeParse(p.position).success
          ? p.position
          : undefined;
      projects.push({
        refKey,
        ...(originalId ? { originalId } : {}),
        spaceRefKey: spaceRes.spaceRefKey,
        name,
        description:
          typeof p.description === "string" ? cleanText(p.description).slice(0, 2000) : "",
        ...(typeof p.color === "string" && p.color.trim()
          ? { color: sanitizeLabelColor(p.color) }
          : {}),
        kind: parsedKind.success ? parsedKind.data : "project",
        ...(parsedStatus.success ? { status: parsedStatus.data } : {}),
        ...(targetDate ? { targetDate } : {}),
        ...(position ? { position } : {}),
        ...(archivedAt ? { archivedAt } : {}),
      });
    }
  }

  // Remap Space saved view projectIds now that oldProjectIdToRef is populated.
  for (const sp of spaces) {
    for (const planned of sp.savedViews ?? []) {
      planned.projectRefKeys = (planned.view.projectIds ?? []).map((id) =>
        id === "none" || id === "null" ? "none" : oldProjectIdToRef.get(id),
      );
    }
  }

  // Cycles (Wave 19C lossless JSON v2)
  const cycles: PlannedCycle[] = [];
  const oldCycleIdToRef = new Map<string, string>();
  const seenCycleOriginalIds = new Set<string>();
  if (Array.isArray(obj.cycles)) {
    for (const rawCyc of obj.cycles) {
      if (!rawCyc || typeof rawCyc !== "object") continue;
      const c = rawCyc as Record<string, unknown>;
      if (c.deletedAt) continue;
      const oldId = typeof c.id === "string" && c.id.trim() ? c.id.trim() : "";
      const name = typeof c.name === "string" ? sanitizeImportedLine(c.name).slice(0, 100) : "";
      const startDate = extractDateKey(typeof c.startDate === "string" ? c.startDate : null);
      const endDate = extractDateKey(typeof c.endDate === "string" ? c.endDate : null);
      if (!name || !startDate || !endDate || startDate > endDate) {
        skipped += 1;
        continue;
      }
      inFile.cycles += 1;
      const spaceRes = resolveSpaceRef(c.spaceId);
      if (!spaceRes.ok) {
        if (spaceRes.reason === "skipped") skippedBySkippedSpace.cycles += 1;
        else skippedByMissingSpace.cycles += 1;
        skipped += 1;
        continue;
      }
      if (explicitTargetSpaceId === undefined && !spaceRes.spaceRefKey) {
        warnings.push(`Skipped cycle "${name}": referenced Space is not in the import.`);
        skipped += 1;
        continue;
      }
      if (explicitTargetSpaceId === null) {
        warnings.push(`Skipped cycle "${name}": cycles require a Space.`);
        skipped += 1;
        continue;
      }
      if (cycles.length >= limits.maxCycles) {
        truncatedCycles += 1;
        skipped += 1;
        continue;
      }
      const refKey = `bh_cyc_${oldId || cycles.length}`;
      if (oldId) oldCycleIdToRef.set(oldId, refKey);
      const originalId =
        oldId && isValidExplicitEntityId(oldId) && !seenCycleOriginalIds.has(oldId)
          ? oldId
          : undefined;
      if (originalId) seenCycleOriginalIds.add(originalId);
      const parsedSummary = CycleFinishedSummarySchema.safeParse(c.finishedSummary);
      cycles.push({
        refKey,
        ...(originalId ? { originalId } : {}),
        spaceRefKey: spaceRes.spaceRefKey,
        name,
        description:
          typeof c.description === "string" ? cleanText(c.description).slice(0, 500) : "",
        startDate,
        endDate,
        status: SavedCycleStatusSchema.safeParse(c.status).data,
        ...(parsedSummary.success ? { finishedSummary: parsedSummary.data } : {}),
      });
    }
  }

  // Remap Space saved view cycleIds now that oldCycleIdToRef is populated (preserving "active" / "none").
  for (const sp of spaces) {
    for (const planned of sp.savedViews ?? []) {
      planned.cycleRefKeys = (planned.view.cycleIds ?? []).map((id) =>
        id === ACTIVE_CYCLE_FILTER || id === NO_CYCLE_FILTER ? id : oldCycleIdToRef.get(id),
      );
    }
  }

  // Items (never drop items from a skipped/missing Space into Intake; collect parents for topological sort!)
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const skippedSpaceItemIds = new Set<string>();
  const spaceValidCandidates: Array<{
    it: Record<string, unknown>;
    spaceRefKey: string | null;
  }> = [];

  for (const rawIt of rawItems) {
    if (!rawIt || typeof rawIt !== "object") {
      skipped += 1;
      continue;
    }
    const it = rawIt as Record<string, unknown>;
    if (it.deletedAt) {
      skipped += 1;
      continue;
    }
    const title = typeof it.title === "string" ? sanitizeImportedLine(it.title).slice(0, 240) : "";
    if (!title) {
      skipped += 1;
      continue;
    }
    inFile.items += 1;
    const spaceRes = resolveSpaceRef(it.spaceId);
    if (!spaceRes.ok) {
      if (typeof it.id === "string" && it.id.trim()) {
        skippedSpaceItemIds.add(it.id.trim());
      }
      if (spaceRes.reason === "skipped") skippedBySkippedSpace.items += 1;
      else skippedByMissingSpace.items += 1;
      skipped += 1;
      continue;
    }
    spaceValidCandidates.push({ it, spaceRefKey: spaceRes.spaceRefKey });
  }

  // Transitively skip any subtask whose parent belonged to a skipped/missing Space (never orphan into Intake!)
  if (skippedSpaceItemIds.size > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = spaceValidCandidates.length - 1; i >= 0; i -= 1) {
        const cand = spaceValidCandidates[i];
        if (!cand) continue;
        const pid = typeof cand.it.parentId === "string" ? cand.it.parentId.trim() : "";
        if (pid && skippedSpaceItemIds.has(pid)) {
          const cid = typeof cand.it.id === "string" ? cand.it.id.trim() : "";
          if (cid) skippedSpaceItemIds.add(cid);
          spaceValidCandidates.splice(i, 1);
          if (skippedSpaceIds.size > 0) skippedBySkippedSpace.items += 1;
          else skippedByMissingSpace.items += 1;
          skipped += 1;
          changed = true;
        }
      }
    }
  }

  const validItemIds = new Set<string>();
  const rawValidItems: Array<{ it: Record<string, unknown>; spaceRefKey: string | null }> = [];
  for (const cand of spaceValidCandidates) {
    if (rawValidItems.length >= limits.maxItems) {
      truncatedItems += 1;
      skipped += 1;
      continue;
    }
    if (typeof cand.it.id === "string" && cand.it.id.trim()) {
      validItemIds.add(cand.it.id.trim());
    }
    rawValidItems.push(cand);
  }

  const seenOldIds = new Set<string>();
  for (let idx = 0; idx < rawValidItems.length; idx += 1) {
    const entry = rawValidItems[idx];
    if (!entry) continue;
    const { it, spaceRefKey: resolvedSpaceRef } = entry;
    const rawOldId = typeof it.id === "string" && it.id.trim() ? it.id.trim() : "";
    let refKey: string;
    let originalId: string | undefined;
    if (rawOldId && !seenOldIds.has(rawOldId)) {
      seenOldIds.add(rawOldId);
      refKey = `bh_it_${rawOldId}`;
      if (isValidExplicitEntityId(rawOldId)) originalId = rawOldId;
    } else {
      if (rawOldId) {
        warnings.push(
          `Assigned unique ID to duplicate item "${String(it.title ?? "").slice(0, 80)}" (${rawOldId}).`,
        );
      }
      refKey = `bh_it_dup_${idx}`;
    }

    const title = sanitizeImportedLine(String(it.title ?? "")).slice(0, 240);
    const rawParentId = typeof it.parentId === "string" ? it.parentId.trim() : null;
    const parentRefKey =
      rawParentId && rawParentId !== rawOldId && validItemIds.has(rawParentId)
        ? `bh_it_${rawParentId}`
        : null;
    const statusInfo =
      typeof it.statusId === "string" ? oldStatusIdToInfo.get(it.statusId) : undefined;
    const labelRefKeys: string[] = [];
    if (Array.isArray(it.labelIds)) {
      for (const lid of it.labelIds) {
        if (typeof lid === "string") {
          const mapped = oldLabelIdToRef.get(lid);
          if (mapped && !labelRefKeys.includes(mapped) && labelRefKeys.length < 20) {
            labelRefKeys.push(mapped);
          }
        }
      }
    }
    const blockedByRefKeys: string[] = [];
    if (Array.isArray(it.blockedByIds)) {
      for (const bid of it.blockedByIds) {
        if (typeof bid === "string") {
          const trimmedBid = bid.trim();
          if (
            trimmedBid &&
            trimmedBid !== rawOldId &&
            validItemIds.has(trimmedBid) &&
            blockedByRefKeys.length < 20
          ) {
            const bRef = `bh_it_${trimmedBid}`;
            if (!blockedByRefKeys.includes(bRef)) {
              blockedByRefKeys.push(bRef);
            }
          }
        }
      }
    }
    const rawWait = typeof it.waitingOn === "string" ? it.waitingOn : null;
    const waitingOn: WaitingOn | null =
      rawWait === "me" || rawWait === "agent" || rawWait === "other" || rawWait === "date"
        ? rawWait
        : null;

    const rawScheduled = typeof it.scheduledFor === "string" ? it.scheduledFor : null;
    const parsedScheduled = rawScheduled ? parseScheduledForInput(rawScheduled) : null;
    const scheduledFor = parsedScheduled?.dateKey ?? extractDateKey(rawScheduled);
    if (rawScheduled && !scheduledFor) {
      warnings.push(`Skipped invalid scheduledFor "${rawScheduled}" on "${title}".`);
    }

    const rawDue = typeof it.dueAt === "string" ? it.dueAt : null;
    const dueRes = toDueIso(rawDue);
    const dueAt = dueRes?.dueAt ?? null;
    if (rawDue && !dueAt) {
      warnings.push(`Skipped invalid dueAt "${rawDue}" on "${title}".`);
    }

    const rawCompleted = typeof it.completedAt === "string" ? it.completedAt.trim() : "";
    const completedAt = rawCompleted ? parseStrictIsoTimestamp(rawCompleted) : null;
    if (rawCompleted && !completedAt) {
      warnings.push(`Skipped invalid completedAt timestamp "${rawCompleted}" on "${title}".`);
    }

    const rawArchived = typeof it.archivedAt === "string" ? it.archivedAt.trim() : "";
    const archivedAt = rawArchived ? parseStrictIsoTimestamp(rawArchived) : null;
    if (rawArchived && !archivedAt) {
      warnings.push(`Skipped invalid archivedAt timestamp "${rawArchived}" on "${title}".`);
    }

    const rawCreated = typeof it.createdAt === "string" ? it.createdAt.trim() : "";
    const createdAt = rawCreated ? (parseStrictIsoTimestamp(rawCreated) ?? undefined) : undefined;

    let repeatRule: RepeatRule | null = null;
    if (it.repeatRule !== undefined && it.repeatRule !== null) {
      const parsedRule = RepeatRuleSchema.safeParse(it.repeatRule);
      if (parsedRule.success) {
        repeatRule = parsedRule.data;
      } else {
        warnings.push(`Skipped invalid repeatRule on "${title}".`);
      }
    }

    const sourceSpaceKey =
      typeof it.spaceId === "string" && it.spaceId.trim()
        ? `bh_sp_${it.spaceId.trim()}`
        : resolvedSpaceRef;
    const spaceFieldRemap = sourceSpaceKey
      ? fieldKeyRemapBySpaceRef.get(sourceSpaceKey)
      : undefined;
    const fields: Record<string, unknown> = {};
    if (it.fields && typeof it.fields === "object" && !Array.isArray(it.fields)) {
      for (const [fk, fv] of Object.entries(it.fields as Record<string, unknown>)) {
        if (isStashedFieldKey(fk)) continue;
        const mappedKey = spaceFieldRemap?.get(fk) ?? fk;
        if (FORBIDDEN_KEYS.has(mappedKey) || mappedKey.length > 64) continue;
        if (
          fv === null ||
          typeof fv === "string" ||
          typeof fv === "number" ||
          typeof fv === "boolean"
        ) {
          fields[mappedKey] =
            typeof fv === "string" ? sliceToLimit(cleanText(fv), limits.maxFieldValueLength) : fv;
        }
      }
    }

    const projectRefKey =
      typeof it.projectId === "string" ? (oldProjectIdToRef.get(it.projectId) ?? null) : null;

    const cycleRefKey =
      typeof it.cycleId === "string" ? (oldCycleIdToRef.get(it.cycleId) ?? null) : null;

    let estimatedMinutes: number | null = null;
    if (it.estimatedMinutes !== undefined && it.estimatedMinutes !== null) {
      if (
        typeof it.estimatedMinutes === "number" &&
        Number.isInteger(it.estimatedMinutes) &&
        it.estimatedMinutes >= 1 &&
        it.estimatedMinutes <= 480
      ) {
        estimatedMinutes = it.estimatedMinutes;
      } else {
        warnings.push(
          `Skipped invalid estimatedMinutes "${String(it.estimatedMinutes)}" on "${title}".`,
        );
      }
    }
    let daySlot: DaySlot | null = null;
    if (it.daySlot !== undefined && it.daySlot !== null) {
      if (it.daySlot === "morning" || it.daySlot === "afternoon" || it.daySlot === "evening") {
        daySlot = it.daySlot;
      } else {
        warnings.push(`Skipped invalid daySlot "${String(it.daySlot)}" on "${title}".`);
      }
    }

    const importedLinks: ItemLink[] = [];
    const rawMetaObj =
      it.meta && typeof it.meta === "object" && !Array.isArray(it.meta)
        ? (it.meta as Record<string, unknown>)
        : null;
    const itemType: "task" | "intake" | "goal" | undefined =
      it.type === "task" || it.type === "intake" || it.type === "goal" ? it.type : undefined;
    let startTime: string | null = parsedScheduled?.startTime ?? null;
    const rawStartTime =
      rawMetaObj && rawMetaObj.startTime !== undefined ? rawMetaObj.startTime : it.startTime;
    if (rawStartTime !== undefined && rawStartTime !== null && rawStartTime !== "") {
      const normalized = normalizeStartTime(rawStartTime);
      if (normalized) {
        startTime = normalized;
      } else {
        warnings.push(`Skipped invalid startTime "${String(rawStartTime)}" on "${title}".`);
      }
    }
    let endDate: string | null = null;
    if (
      rawMetaObj &&
      rawMetaObj.endDate !== undefined &&
      rawMetaObj.endDate !== null &&
      rawMetaObj.endDate !== ""
    ) {
      const parsedEnd =
        typeof rawMetaObj.endDate === "string" ? extractDateKey(rawMetaObj.endDate) : null;
      if (parsedEnd && scheduledFor && parsedEnd >= scheduledFor) {
        endDate = parsedEnd;
      } else {
        warnings.push(`Skipped invalid endDate "${String(rawMetaObj.endDate)}" on "${title}".`);
      }
    }
    let endTime: string | null = null;
    if (
      rawMetaObj &&
      rawMetaObj.endTime !== undefined &&
      rawMetaObj.endTime !== null &&
      rawMetaObj.endTime !== ""
    ) {
      const normalizedEnd = normalizeStartTime(rawMetaObj.endTime);
      if (normalizedEnd) endTime = normalizedEnd;
    }
    let recurrenceAnchorDay: number | undefined;
    if (
      rawMetaObj &&
      typeof rawMetaObj.recurrenceAnchorDay === "number" &&
      Number.isInteger(rawMetaObj.recurrenceAnchorDay) &&
      rawMetaObj.recurrenceAnchorDay >= 1 &&
      rawMetaObj.recurrenceAnchorDay <= 31
    ) {
      recurrenceAnchorDay = rawMetaObj.recurrenceAnchorDay;
    }
    let requestOn: string | undefined;
    if (rawMetaObj && typeof rawMetaObj.requestOn === "string" && rawMetaObj.requestOn.trim()) {
      const parsedReqOn = extractDateKey(rawMetaObj.requestOn);
      if (parsedReqOn) requestOn = parsedReqOn;
    }
    let recurrenceSeriesRefKey: string | undefined;
    let recurrenceSeriesRawId: string | undefined;
    if (
      rawMetaObj &&
      typeof rawMetaObj.recurrenceSeriesId === "string" &&
      rawMetaObj.recurrenceSeriesId.trim()
    ) {
      const oldSeriesId = rawMetaObj.recurrenceSeriesId.trim();
      if (validItemIds.has(oldSeriesId)) {
        recurrenceSeriesRefKey = `bh_it_${oldSeriesId}`;
      } else if (isValidExplicitEntityId(oldSeriesId)) {
        recurrenceSeriesRawId = oldSeriesId;
      }
    }
    let spawnedFromRefKey: string | undefined;
    if (
      rawMetaObj &&
      typeof rawMetaObj.spawnedFromItemId === "string" &&
      rawMetaObj.spawnedFromItemId.trim()
    ) {
      const oldSpawnedId = rawMetaObj.spawnedFromItemId.trim();
      if (oldSpawnedId !== rawOldId && validItemIds.has(oldSpawnedId)) {
        spawnedFromRefKey = `bh_it_${oldSpawnedId}`;
      }
    }
    if (rawMetaObj && Array.isArray(rawMetaObj.links)) {
      const seenLinkIds = new Set<string>();
      for (const rawLk of rawMetaObj.links) {
        if (!rawLk || typeof rawLk !== "object") continue;
        const lk = rawLk as Record<string, unknown>;
        const urlCheck = validateItemLinkUrl(lk.url);
        if (!urlCheck.ok) {
          warnings.push(`Skipped invalid reference link on "${title}": ${urlCheck.error}.`);
          continue;
        }
        const idRaw = typeof lk.id === "string" ? lk.id.trim().slice(0, 64) : "";
        const id = idRaw && !seenLinkIds.has(idRaw) ? idRaw : randomUUID();
        seenLinkIds.add(id);
        const kindRes = ItemLinkKindSchema.safeParse(lk.kind);
        const kind = kindRes.success ? kindRes.data : inferItemLinkKind(urlCheck.url);
        const rawTitle =
          typeof lk.title === "string" ? cleanLine(lk.title).slice(0, MAX_ITEM_LINK_TITLE_LEN) : "";
        importedLinks.push({
          id,
          url: urlCheck.url,
          ...(rawTitle ? { title: rawTitle } : {}),
          kind,
        });
        if (importedLinks.length >= MAX_ITEM_LINKS) break;
      }
    }

    items.push({
      refKey,
      ...(originalId ? { originalId } : {}),
      parentRefKey,
      spaceRefKey: resolvedSpaceRef,
      ...(sourceSpaceKey ? { sourceSpaceKey } : {}),
      ...(projectRefKey ? { projectRefKey } : {}),
      ...(cycleRefKey ? { cycleRefKey } : {}),
      ...(itemType ? { itemType } : {}),
      title,
      description:
        typeof it.description === "string"
          ? sliceToLimit(cleanText(it.description), limits.maxDescriptionLength)
          : "",
      statusName: statusInfo?.name ?? null,
      statusGroup: statusInfo?.group ?? null,
      priority: mapPriority(typeof it.priority === "string" ? it.priority : null, false),
      scheduledFor,
      ...(endDate ? { endDate } : {}),
      ...(startTime ? { startTime } : {}),
      ...(endTime ? { endTime } : {}),
      dueAt,
      ...(dueRes?.hadTimeOfDay ? { dueHadTimeOfDay: true } : {}),
      estimatedMinutes,
      daySlot,
      ...(typeof it.siblingPosition === "string" &&
      OrderKeySchema.safeParse(it.siblingPosition).success
        ? { siblingPosition: it.siblingPosition }
        : {}),
      completedAt,
      ...(rawMetaObj?.undatedCompletion === true ? { undatedCompletion: true } : {}),
      archivedAt,
      repeatRule,
      ...(recurrenceAnchorDay !== undefined ? { recurrenceAnchorDay } : {}),
      ...(requestOn ? { requestOn } : {}),
      ...(recurrenceSeriesRefKey ? { recurrenceSeriesRefKey } : {}),
      ...(recurrenceSeriesRawId ? { recurrenceSeriesRawId } : {}),
      ...(spawnedFromRefKey ? { spawnedFromRefKey } : {}),
      fields,
      ...(importedLinks.length > 0 ? { links: importedLinks } : {}),
      waitingOn,
      waitingNote:
        typeof it.waitingNote === "string" ? cleanLine(it.waitingNote).slice(0, 500) || null : null,
      labelRefKeys,
      blockedByRefKeys: blockedByRefKeys.length > 0 ? blockedByRefKeys : undefined,
      ...(createdAt ? { createdAt } : {}),
    });
  }

  // Pages (never orphan a page whose Space was skipped/missing!)
  const seenPageOriginalIds = new Set<string>();
  if (Array.isArray(obj.pages)) {
    for (const rawPg of obj.pages) {
      if (!rawPg || typeof rawPg !== "object") continue;
      const pg = rawPg as Record<string, unknown>;
      if (pg.deletedAt) continue;
      const title =
        typeof pg.title === "string" ? sanitizeImportedLine(pg.title).slice(0, 200) : "";
      if (!title) continue;
      inFile.pages += 1;
      const spaceRes = resolveSpaceRef(pg.spaceId);
      if (!spaceRes.ok) {
        if (spaceRes.reason === "skipped") skippedBySkippedSpace.pages += 1;
        else skippedByMissingSpace.pages += 1;
        skipped += 1;
        continue;
      }
      if (pages.length >= limits.maxPages) {
        truncatedPages += 1;
        skipped += 1;
        continue;
      }
      const rawPageId = typeof pg.id === "string" ? pg.id.trim() : "";
      const originalId =
        rawPageId && isValidExplicitEntityId(rawPageId) && !seenPageOriginalIds.has(rawPageId)
          ? rawPageId
          : undefined;
      if (originalId) seenPageOriginalIds.add(originalId);

      const rawLinkedItemId = typeof pg.linkedItemId === "string" ? pg.linkedItemId.trim() : "";
      const linkedItemRefKey =
        rawLinkedItemId && seenOldIds.has(rawLinkedItemId) ? `bh_it_${rawLinkedItemId}` : null;

      const kind = pg.kind === "daily_log" ? "daily_log" : "doc";
      const dateKey =
        kind === "daily_log"
          ? extractDateKey(typeof pg.dateKey === "string" ? pg.dateKey : null)
          : null;
      pages.push({
        ...(originalId ? { originalId } : {}),
        spaceRefKey: spaceRes.spaceRefKey,
        ...(linkedItemRefKey ? { linkedItemRefKey } : {}),
        kind: kind === "daily_log" && !dateKey ? "doc" : kind,
        title,
        contentMd:
          typeof pg.contentMd === "string"
            ? sliceToLimit(cleanText(pg.contentMd), limits.maxPageContentLength)
            : "",
        dateKey,
      });
    }
  }

  // Habits (support both WorkspaceJsonExport `{ habit, entries }` and flat `Habit` objects!)
  const seenHabitOriginalIds = new Set<string>();
  if (Array.isArray(obj.habits)) {
    for (const rawEntry of obj.habits) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const entryObj = rawEntry as Record<string, unknown>;
      const h =
        entryObj.habit && typeof entryObj.habit === "object"
          ? (entryObj.habit as Record<string, unknown>)
          : entryObj;
      if (h.deletedAt) continue;
      const title = typeof h.title === "string" ? sanitizeImportedLine(h.title).slice(0, 120) : "";
      if (!title) continue;
      inFile.habits += 1;
      const rawEntries = Array.isArray(entryObj.entries) ? entryObj.entries : [];
      const spaceRes = resolveSpaceRef(h.spaceId);
      if (!spaceRes.ok) {
        if (spaceRes.reason === "skipped") skippedBySkippedSpace.habits += 1;
        else skippedByMissingSpace.habits += 1;
        skipped += 1;
        continue;
      }
      if (habits.length >= limits.maxHabits) {
        truncatedHabits += 1;
        skipped += 1;
        continue;
      }
      const rawHabitId = typeof h.id === "string" ? h.id.trim() : "";
      const originalId =
        rawHabitId && isValidExplicitEntityId(rawHabitId) && !seenHabitOriginalIds.has(rawHabitId)
          ? rawHabitId
          : undefined;
      if (originalId) seenHabitOriginalIds.add(originalId);

      const targetPerWeek =
        typeof h.targetPerWeek === "number" && h.targetPerWeek >= 1 && h.targetPerWeek <= 7
          ? Math.round(h.targetPerWeek)
          : 7;
      const parsedTargetHistory: HabitTargetHistoryEntry[] = [];
      if (Array.isArray(h.targetHistory)) {
        for (const rawTargetEntry of h.targetHistory) {
          if (!rawTargetEntry || typeof rawTargetEntry !== "object") continue;
          const te = rawTargetEntry as Record<string, unknown>;
          if (typeof te.targetPerWeek !== "number" || !Number.isFinite(te.targetPerWeek)) continue;
          const rounded = Math.round(te.targetPerWeek);
          if (rounded < 1 || rounded > 7) continue;
          if (te.fromWeek === null || te.fromWeek === undefined) {
            parsedTargetHistory.push({ fromWeek: null, targetPerWeek: rounded });
          } else if (typeof te.fromWeek === "string") {
            const dk = extractDateKey(te.fromWeek);
            if (dk) parsedTargetHistory.push({ fromWeek: dk, targetPerWeek: rounded });
          }
        }
      }
      const targetHistory = normalizeHabitTargetHistory(parsedTargetHistory, targetPerWeek);
      const parsedBreaks: HabitBreak[] = [];
      if (Array.isArray(h.breaks)) {
        for (const rawBreak of h.breaks) {
          if (!rawBreak || typeof rawBreak !== "object") continue;
          const b = rawBreak as Record<string, unknown>;
          const from = extractDateKey(typeof b.from === "string" ? b.from : null);
          if (!from) continue;
          const to =
            b.to === null || b.to === undefined
              ? null
              : extractDateKey(typeof b.to === "string" ? b.to : null);
          if (b.to !== null && b.to !== undefined && !to) continue;
          if (to !== null && to < from) continue;
          parsedBreaks.push({ from, to });
        }
      }
      const breaks = normalizeHabitBreaks(parsedBreaks);
      const roundedDailyTarget =
        typeof h.dailyTarget === "number" && Number.isFinite(h.dailyTarget)
          ? roundHabitValue(h.dailyTarget)
          : null;
      const dailyTarget =
        roundedDailyTarget !== null && roundedDailyTarget >= 0.01 && roundedDailyTarget <= 1_000_000
          ? roundedDailyTarget
          : null;
      const unit =
        dailyTarget !== null && typeof h.unit === "string"
          ? sanitizeImportedLine(h.unit).slice(0, 32)
          : "";
      const entriesByDate = new Map<
        string,
        { dateKey: string; completed: boolean; value?: number | null; note: string }
      >();
      let habitEntriesTruncatedForThis = 0;
      for (const rawHe of rawEntries) {
        if (!rawHe || typeof rawHe !== "object") continue;
        const he = rawHe as Record<string, unknown>;
        const dk = extractDateKey(typeof he.dateKey === "string" ? he.dateKey : null);
        if (!dk) continue;
        if (!entriesByDate.has(dk) && entriesByDate.size >= limits.maxHabitEntriesPerHabit) {
          habitEntriesTruncatedForThis += 1;
          continue;
        }
        const roundedEntryVal =
          typeof he.value === "number" && Number.isFinite(he.value)
            ? roundHabitValue(he.value)
            : null;
        const entryVal =
          roundedEntryVal !== null && roundedEntryVal > 0 && roundedEntryVal <= 1_000_000
            ? roundedEntryVal
            : null;
        entriesByDate.set(dk, {
          dateKey: dk,
          completed: Boolean(he.completed),
          ...(entryVal !== null ? { value: entryVal } : {}),
          note: typeof he.note === "string" ? cleanText(he.note).slice(0, 300) : "",
        });
      }
      truncatedHabitEntries += habitEntriesTruncatedForThis;
      const parsedEntries = Array.from(entriesByDate.values());
      inFile.habitEntries += parsedEntries.length + habitEntriesTruncatedForThis;
      const description =
        typeof h.description === "string" ? cleanText(h.description).slice(0, 400) : "";
      habits.push({
        ...(originalId ? { originalId } : {}),
        spaceRefKey: spaceRes.spaceRefKey,
        title,
        ...(description ? { description } : {}),
        targetPerWeek,
        ...(targetHistory.length > 0 ? { targetHistory } : {}),
        ...(breaks.length > 0 ? { breaks } : {}),
        ...(dailyTarget !== null ? { dailyTarget, unit } : {}),
        color: typeof h.color === "string" ? sanitizeLabelColor(h.color) : "#10b981",
        ...(parsedEntries.length > 0 ? { entries: parsedEntries } : {}),
      });
    }
  }

  // Focus Sessions (Wave 19C lossless JSON v2 — skips 'running' to respect idx_focus_one_running!)
  const focusSessions: PlannedFocusSession[] = [];
  const seenFocusOriginalIds = new Set<string>();
  const runningFocusLabels: string[] = [];
  if (Array.isArray(obj.focusSessions)) {
    for (const rawFs of obj.focusSessions) {
      if (!rawFs || typeof rawFs !== "object") continue;
      const fs = rawFs as Record<string, unknown>;
      if (fs.deletedAt) continue;
      if (fs.status === "running" || fs.status === "paused") {
        runningFocusLabels.push(String(fs.label ?? "Focus session").slice(0, 60));
        skipped += 1;
        continue;
      }
      if (fs.status !== "completed" && fs.status !== "canceled") {
        skipped += 1;
        continue;
      }
      const dateKey = extractDateKey(typeof fs.dateKey === "string" ? fs.dateKey : null);
      const startedAt =
        typeof fs.startedAt === "string" ? parseStrictIsoTimestamp(fs.startedAt) : null;
      if (!dateKey || !startedAt) {
        skipped += 1;
        continue;
      }
      inFile.focusSessions += 1;
      const rawItemId = typeof fs.itemId === "string" ? fs.itemId.trim() : "";
      const spaceRes = resolveSpaceRef(fs.spaceId);
      if (!spaceRes.ok || (rawItemId && skippedSpaceItemIds.has(rawItemId))) {
        if (!spaceRes.ok && spaceRes.reason === "missing") {
          skippedByMissingSpace.focusSessions += 1;
        } else {
          skippedBySkippedSpace.focusSessions += 1;
        }
        skipped += 1;
        continue;
      }
      if (focusSessions.length >= limits.maxFocusSessions) {
        truncatedFocusSessions += 1;
        skipped += 1;
        continue;
      }
      const rawFsId = typeof fs.id === "string" ? fs.id.trim() : "";
      const originalId =
        rawFsId && isValidExplicitEntityId(rawFsId) && !seenFocusOriginalIds.has(rawFsId)
          ? rawFsId
          : undefined;
      if (originalId) seenFocusOriginalIds.add(originalId);

      const endedAt =
        typeof fs.endedAt === "string" ? (parseStrictIsoTimestamp(fs.endedAt) ?? null) : null;
      const plannedMinutes =
        fs.plannedMinutes === null
          ? null
          : typeof fs.plannedMinutes === "number" && Number.isFinite(fs.plannedMinutes)
            ? Math.max(1, Math.min(240, Math.round(fs.plannedMinutes)))
            : 25;
      const actualMinutes =
        typeof fs.actualMinutes === "number" && Number.isFinite(fs.actualMinutes)
          ? Math.max(0, Math.min(240, Math.round(fs.actualMinutes)))
          : fs.status === "completed"
            ? (plannedMinutes ?? 1)
            : 0;
      const pausedMs =
        typeof fs.pausedMs === "number" && Number.isFinite(fs.pausedMs) && fs.pausedMs > 0
          ? Math.round(fs.pausedMs)
          : 0;
      const itemRefKey = rawItemId && seenOldIds.has(rawItemId) ? `bh_it_${rawItemId}` : null;
      const createdAt =
        typeof fs.createdAt === "string"
          ? (parseStrictIsoTimestamp(fs.createdAt) ?? undefined)
          : undefined;
      focusSessions.push({
        ...(originalId ? { originalId } : {}),
        spaceRefKey: spaceRes.spaceRefKey,
        itemRefKey,
        label:
          typeof fs.label === "string" && fs.label.trim()
            ? sanitizeImportedLine(fs.label).slice(0, 200)
            : "Focus session",
        plannedMinutes,
        actualMinutes,
        pausedMs,
        status: fs.status,
        dateKey,
        startedAt,
        endedAt,
        note: typeof fs.note === "string" ? cleanText(fs.note).slice(0, 500) : "",
        createdAt,
      });
    }
  }
  if (runningFocusLabels.length === 1) {
    warnings.push(
      `Skipped running focus session "${runningFocusLabels[0]}" (active timers cannot be imported).`,
    );
  } else if (runningFocusLabels.length > 1) {
    warnings.push(
      `Skipped ${fmtCountOf(runningFocusLabels.length, "running focus session")} (active timers cannot be imported).`,
    );
  }

  // Item Comments (Wave 14A — remapped onto imported or already-present items)
  const comments: PlannedComment[] = [];
  const seenCommentOriginalIds = new Set<string>();
  if (Array.isArray(obj.itemComments)) {
    const validKinds = new Set<ItemCommentKind>([
      "note",
      "question",
      "answer",
      "handoff",
      "approved",
    ]);
    const validActors = new Set<ActorType>(["user", "agent", "system"]);
    for (const rawCmt of obj.itemComments) {
      if (!rawCmt || typeof rawCmt !== "object") continue;
      const c = rawCmt as Record<string, unknown>;
      if (c.deletedAt) continue;
      const oldItemId = typeof c.itemId === "string" ? c.itemId.trim() : "";
      if (!oldItemId) continue;
      const body = typeof c.body === "string" ? cleanText(c.body).trim().slice(0, 4000) : "";
      if (!body) continue;
      if (skippedSpaceItemIds.has(oldItemId)) {
        inFile.comments += 1;
        if (skippedSpaceIds.size > 0) skippedBySkippedSpace.comments += 1;
        else skippedByMissingSpace.comments += 1;
        skipped += 1;
        continue;
      }
      if (!seenOldIds.has(oldItemId)) continue;
      inFile.comments += 1;
      if (comments.length >= limits.maxComments) {
        truncatedComments += 1;
        skipped += 1;
        continue;
      }
      const rawCmtId = typeof c.id === "string" ? c.id.trim() : "";
      const originalId =
        rawCmtId && isValidExplicitEntityId(rawCmtId) && !seenCommentOriginalIds.has(rawCmtId)
          ? rawCmtId
          : undefined;
      if (originalId) seenCommentOriginalIds.add(originalId);

      const actorType: ActorType =
        typeof c.actorType === "string" && validActors.has(c.actorType as ActorType)
          ? (c.actorType as ActorType)
          : "user";
      let kind: ItemCommentKind =
        typeof c.kind === "string" && validKinds.has(c.kind as ItemCommentKind)
          ? (c.kind as ItemCommentKind)
          : "note";
      if (actorType === "agent" && (kind === "answer" || kind === "approved")) {
        const originalKind = kind;
        kind = "note";
        warnings.push(`Downgraded imported agent comment with kind "${originalKind}" to "note".`);
      }
      const actorId =
        typeof c.actorId === "string" && c.actorId.trim()
          ? sanitizeImportedLine(c.actorId).slice(0, 64)
          : "import";
      const threadId =
        typeof c.threadId === "string" && c.threadId.trim()
          ? sanitizeImportedLine(c.threadId).slice(0, 120)
          : null;
      const createdAt =
        typeof c.createdAt === "string"
          ? (parseStrictIsoTimestamp(c.createdAt) ?? undefined)
          : undefined;
      const editedAt =
        typeof c.editedAt === "string" ? (parseStrictIsoTimestamp(c.editedAt) ?? null) : null;
      comments.push({
        ...(originalId ? { originalId } : {}),
        itemRefKey: `bh_it_${oldItemId}`,
        actorType,
        actorId,
        kind,
        body,
        threadId,
        createdAt,
        editedAt,
      });
    }
  }

  // Views, which older exports have in `appState.smart_views`
  const smartViews: PlannedSmartView[] = [];
  const rawSmartViews: unknown[] = Array.isArray(obj.smartViews)
    ? obj.smartViews
    : obj.appState &&
        typeof obj.appState === "object" &&
        Array.isArray((obj.appState as Record<string, unknown>).smart_views)
      ? ((obj.appState as Record<string, unknown>).smart_views as unknown[])
      : [];
  const seenSvNames = new Set<string>();
  for (const rawSv of rawSmartViews) {
    if (!rawSv || typeof rawSv !== "object") continue;
    const sv = rawSv as Record<string, unknown>;
    const name = typeof sv.name === "string" ? sanitizeImportedLine(sv.name).slice(0, 60) : "";
    if (!name || seenSvNames.has(name.toLowerCase())) continue;
    const parsedFilter = SmartViewFilterSchema.safeParse(sv.filter);
    if (!parsedFilter.success) {
      warnings.push(`Left out the view "${name}": its filters can't be read.`);
      continue;
    }
    const {
      spaceIds: rawSpaceIds,
      labelIds: rawLabelIds,
      projectIds: rawProjectIds,
      ...restFilter
    } = parsedFilter.data;
    const spaceRefKeys: Array<string | null> = [];
    let missingSpace = false;
    for (const rawSpaceId of rawSpaceIds) {
      if (rawSpaceId === null) {
        spaceRefKeys.push(null);
      } else {
        const mappedSpaceRes = resolveSpaceRef(rawSpaceId);
        if (!mappedSpaceRes.ok || !mappedSpaceRes.spaceRefKey) {
          missingSpace = true;
          break;
        }
        spaceRefKeys.push(mappedSpaceRes.spaceRefKey);
      }
    }
    if (missingSpace) {
      warnings.push(`Left out the view "${name}": its Space is not in the file.`);
      skipped += 1;
      continue;
    }
    const labelRefKeys: string[] = [];
    let missingLabel = false;
    for (const rawLabelId of rawLabelIds) {
      const mappedLabelRef = oldLabelIdToRef.get(rawLabelId);
      if (!mappedLabelRef) {
        missingLabel = true;
        break;
      }
      labelRefKeys.push(mappedLabelRef);
    }
    if (missingLabel) {
      warnings.push(`Left out the view "${name}": its label is not in the file.`);
      skipped += 1;
      continue;
    }
    const projectRefKeys: string[] = [];
    let missingProject = false;
    for (const rawProjectId of rawProjectIds ?? []) {
      if (rawProjectId === "none" || rawProjectId === "null") {
        projectRefKeys.push("none");
      } else {
        const mappedProjectRef = oldProjectIdToRef.get(rawProjectId);
        if (!mappedProjectRef) {
          missingProject = true;
          break;
        }
        projectRefKeys.push(mappedProjectRef);
      }
    }
    if (missingProject) {
      warnings.push(`Left out the view "${name}": its project is not in the file.`);
      skipped += 1;
      continue;
    }
    seenSvNames.add(name.toLowerCase());
    smartViews.push({
      name,
      icon: typeof sv.icon === "string" && sv.icon.trim() ? sv.icon.trim().slice(0, 32) : "filter",
      color: typeof sv.color === "string" ? sanitizeLabelColor(sv.color) : "#6366f1",
      spaceRefKeys,
      labelRefKeys,
      projectRefKeys,
      ...(typeof sv.groupBy === "string" ? { groupBy: sv.groupBy as SmartView["groupBy"] } : {}),
      ...(sv.sortBy === null || typeof sv.sortBy === "string"
        ? { sortBy: sv.sortBy as SmartView["sortBy"] }
        : {}),
      ...(sv.sortDir === "asc" || sv.sortDir === "desc" ? { sortDir: sv.sortDir } : {}),
      filter: restFilter,
    });
    if (smartViews.length >= 24) break;
  }

  // User-Authored Page Templates (Wave 21A — from top-level `pageTemplates` or `appState.page_templates`)
  const pageTemplates: PlannedPageTemplate[] = [];
  const rawPageTemplates: unknown[] = Array.isArray(obj.pageTemplates)
    ? obj.pageTemplates
    : obj.appState &&
        typeof obj.appState === "object" &&
        Array.isArray((obj.appState as Record<string, unknown>).page_templates)
      ? ((obj.appState as Record<string, unknown>).page_templates as unknown[])
      : [];
  const validIconSet = new Set<string>(PAGE_TEMPLATE_ICON_IDS);
  const seenTplNames = new Set<string>();
  for (const rawTpl of rawPageTemplates) {
    if (!rawTpl || typeof rawTpl !== "object") continue;
    const tpl = rawTpl as Record<string, unknown>;
    const name = typeof tpl.name === "string" ? sanitizeImportedLine(tpl.name).slice(0, 80) : "";
    if (!name || seenTplNames.has(name.toLowerCase())) continue;
    const description =
      typeof tpl.description === "string"
        ? sanitizeImportedCell(tpl.description).slice(0, 240)
        : "";
    const iconRaw = typeof tpl.icon === "string" ? tpl.icon.trim() : "";
    const icon: PageTemplateIcon = validIconSet.has(iconRaw)
      ? (iconRaw as PageTemplateIcon)
      : "file-text";
    const contentMd = typeof tpl.contentMd === "string" ? cleanText(tpl.contentMd) : "";
    if (Buffer.byteLength(contentMd, "utf8") > MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES) {
      warnings.push(`Skipped page template "${name}": content exceeds 50 KB limit.`);
      skipped += 1;
      continue;
    }
    seenTplNames.add(name.toLowerCase());
    pageTemplates.push({ name, description, icon, contentMd });
    inFile.pageTemplates += 1;
    if (pageTemplates.length >= MAX_USER_PAGE_TEMPLATES) break;
  }

  // Emit ONE grouped data-loss warning per category, ordered first!
  if (truncatedSpaces > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedSpaces, "Space", limits.maxSpaces));
  }
  const skippedSpaceWarning = formatSkippedBySpaceWarning(skippedBySkippedSpace, "skipped");
  if (skippedSpaceWarning) lossWarnings.push(skippedSpaceWarning);
  const missingSpaceWarning = formatSkippedBySpaceWarning(skippedByMissingSpace, "missing");
  if (missingSpaceWarning) lossWarnings.push(missingSpaceWarning);
  if (truncatedItems > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedItems, "item", limits.maxItems));
  }
  if (droppedLabelKeys.size > 0) {
    lossWarnings.push(formatLeftOutWarning(droppedLabelKeys.size, "label", limits.maxLabels));
  }
  if (truncatedCycles > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedCycles, "cycle", limits.maxCycles));
  }
  if (truncatedPages > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedPages, "page", limits.maxPages));
  }
  if (truncatedHabits > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedHabits, "habit", limits.maxHabits));
  }
  if (truncatedHabitEntries > 0) {
    lossWarnings.push(
      formatLeftOutWarning(
        truncatedHabitEntries,
        "habit day",
        limits.maxHabitEntriesPerHabit,
        "per habit",
      ),
    );
  }
  if (truncatedFocusSessions > 0) {
    lossWarnings.push(
      formatLeftOutWarning(truncatedFocusSessions, "focus session", limits.maxFocusSessions),
    );
  }
  if (truncatedComments > 0) {
    lossWarnings.push(formatLeftOutWarning(truncatedComments, "comment", limits.maxComments));
  }

  const truncated = lossWarnings.length > 0;

  return {
    detectedFormat: "b4work_json",
    spaces,
    ...(sourceFieldDefsBySpaceKey.size > 0 ? { sourceFieldDefsBySpaceKey } : {}),
    labels,
    ...(projects.length > 0 ? { projects } : {}),
    ...(cycles.length > 0 ? { cycles } : {}),
    items,
    pages,
    ...(pageTemplates.length > 0 ? { pageTemplates } : {}),
    habits,
    ...(focusSessions.length > 0 ? { focusSessions } : {}),
    comments,
    ...(smartViews.length > 0 ? { smartViews } : {}),
    inFile,
    truncated,
    skipped,
    lossWarnings,
    warnings,
  };
}

/** Topological sort so parents are ALWAYS created before subtasks; breaks any cycles safely. */
function sortItemsParentFirst(items: PlannedItem[], warnings: string[]): PlannedItem[] {
  const byRef = new Map(items.map((it) => [it.refKey, it]));
  const state = new Map<string, "visiting" | "done">();
  const ordered: PlannedItem[] = [];

  const visit = (item: PlannedItem) => {
    const st = state.get(item.refKey);
    if (st === "done") return;
    if (st === "visiting") {
      // Cycle detected -> break cleanly by promoting to top-level!
      warnings.push(`Broke cyclic parent reference on "${item.title}".`);
      item.parentRefKey = null;
      return;
    }
    state.set(item.refKey, "visiting");
    if (item.parentRefKey) {
      const parent = byRef.get(item.parentRefKey);
      if (parent && parent.refKey !== item.refKey) {
        if (state.get(parent.refKey) === "visiting") {
          warnings.push(`Broke cyclic parent reference on "${item.title}".`);
          item.parentRefKey = null;
        } else {
          visit(parent);
        }
      } else {
        item.parentRefKey = null;
      }
    }
    state.set(item.refKey, "done");
    ordered.push(item);
  };

  for (const it of items) visit(it);
  return ordered;
}

function buildPlan(
  core: B4WorkCore,
  input: WorkspaceImportInput,
  limitsOverride?: ImportLimits,
): NormalizedImportPlan {
  const requested = input.format ?? "auto";
  const byteLen = Buffer.byteLength(input.content, "utf8");
  if (byteLen > MAX_B4WORK_JSON_IMPORT_BYTES) {
    throw new B4WorkError(
      "VALIDATION",
      `That file is too large to import (the limit is ${Math.round(MAX_B4WORK_JSON_IMPORT_BYTES / (1024 * 1024))} MB).`,
    );
  }
  const canBeB4WorkJson =
    requested === "b4work_json" ||
    (requested === "auto" && input.content.trimStart().startsWith("{"));
  if (!canBeB4WorkJson && byteLen > MAX_IMPORT_BYTES) {
    throw new B4WorkError(
      "VALIDATION",
      `That file is too large to import (the limit is ${Math.round(MAX_IMPORT_BYTES / (1024 * 1024))} MB).`,
    );
  }
  if (input.targetSpaceId && !core.getSpace(input.targetSpaceId)) {
    throw new B4WorkError("NOT_FOUND", `Target Space not found: ${input.targetSpaceId}`);
  }

  const detected = detectFormat(input.content, requested);
  if (detected.format !== "b4work_json" && byteLen > MAX_IMPORT_BYTES) {
    throw new B4WorkError(
      "VALIDATION",
      `That file is too large to import (the limit is ${Math.round(MAX_IMPORT_BYTES / (1024 * 1024))} MB).`,
    );
  }
  const limits = resolveImportLimits(detected.format, limitsOverride);
  const nowIso = core.nowIso();

  let plan: NormalizedImportPlan;
  if (detected.format === "b4work_json") {
    plan = parseB4WorkJson(
      detected.jsonObj as Record<string, unknown>,
      input.targetSpaceId,
      limits,
    );
  } else if (detected.format === "trello_json") {
    const obj = detected.jsonObj as Record<string, unknown>;
    let existingTargetStatuses: Status[] | null = null;
    if (typeof input.targetSpaceId === "string") {
      existingTargetStatuses = core.listStatuses(input.targetSpaceId);
    } else if (input.targetSpaceId === undefined) {
      const boardName =
        (input.createSpaceName ? sanitizeImportedLine(input.createSpaceName) : "") ||
        (typeof obj.name === "string" && obj.name.trim()
          ? sanitizeImportedLine(obj.name)
          : "Trello Board");
      const matched = core
        .listSpaces()
        .find((s) => s.name.trim().toLowerCase() === boardName.trim().toLowerCase());
      if (matched) existingTargetStatuses = core.listStatuses(matched.id);
    }
    plan = parseTrelloJson(
      obj,
      input.targetSpaceId,
      input.createSpaceName,
      existingTargetStatuses,
      nowIso,
      limits,
    );
  } else if (detected.format === "todoist_csv") {
    const cleanSpaceName = input.createSpaceName ? sanitizeImportedLine(input.createSpaceName) : "";
    const spaceRef = cleanSpaceName && !input.targetSpaceId ? "new_space" : null;
    plan = parseTodoistCsv(detected.csvRows ?? [], spaceRef, core.todayDateKey(), limits);
    if (spaceRef && cleanSpaceName) {
      plan.spaces.push({
        refKey: spaceRef,
        name: cleanSpaceName.slice(0, 80),
        description: "Imported from Todoist CSV",
        color: "#6366f1",
        template: "project",
      });
      plan.inFile.spaces = 1;
    }
  } else {
    plan = parseLinearOrPlaneOrGenericCsv(
      detected.format,
      detected.csvRows ?? [],
      input.targetSpaceId,
      input.createSpaceName,
      nowIso,
      limits,
    );
  }

  plan.items = sortItemsParentFirst(plan.items, plan.warnings);
  return plan;
}

function matchSpaceStatus(
  statuses: readonly Status[],
  statusName: string | null,
  statusGroup: StatusGroup | null,
): string | null {
  if (statuses.length === 0) return null;
  if (statusName) {
    const norm = statusName.trim().toLowerCase();
    const exact = statuses.find((s) => s.name.trim().toLowerCase() === norm);
    if (exact) return exact.id;
  }
  if (statusGroup) {
    const byGroup = statuses.find((s) => s.group === statusGroup);
    if (byGroup) return byGroup.id;
  }
  return null;
}

/**
 * Resolves the destination status and completion state for an imported item, shared by preview
 * and commit for 1-to-1 parity:
 * - Canceled items stay in a `"canceled"` status with `completedAt: null` (or archive via fallback).
 * - Completed items prefer a name-matched `"done"` status, otherwise fall back to any `"done"`
 *   status so `core.updateItem` never wipes `completedAt` back to `null` on an open status.
 */
function resolveImportedItemStatus(
  statuses: readonly Status[],
  it: Pick<PlannedItem, "statusName" | "statusGroup" | "completedAt">,
): {
  statusId: string | null;
  matchedStatus: Status | undefined;
  effectiveCompletedAt: string | null;
  needsCanceledFallbackArchive: boolean;
} {
  if (it.statusGroup === "canceled") {
    const normName = it.statusName?.trim().toLowerCase();
    const matched =
      (normName
        ? statuses.find((s) => s.group === "canceled" && s.name.trim().toLowerCase() === normName)
        : undefined) ?? statuses.find((s) => s.group === "canceled");
    return {
      statusId: matched?.id ?? null,
      matchedStatus: matched,
      effectiveCompletedAt: null,
      needsCanceledFallbackArchive: matched?.group !== "canceled",
    };
  }

  if (it.completedAt) {
    const normName = it.statusName?.trim().toLowerCase();
    const matchedByName = normName
      ? statuses.find((s) => s.name.trim().toLowerCase() === normName)
      : undefined;
    const matched =
      matchedByName?.group === "done"
        ? matchedByName
        : (statuses.find((s) => s.group === "done") ??
          (matchedByName && matchedByName.group !== "canceled" ? matchedByName : undefined));
    return {
      statusId: matched?.id ?? null,
      matchedStatus: matched,
      effectiveCompletedAt: it.completedAt,
      needsCanceledFallbackArchive: false,
    };
  }

  const statusId = matchSpaceStatus(statuses, it.statusName, it.statusGroup);
  const matchedStatus = statusId ? statuses.find((s) => s.id === statusId) : undefined;
  return {
    statusId,
    matchedStatus,
    effectiveCompletedAt: null,
    needsCanceledFallbackArchive: false,
  };
}

type PlannedSpaceResolution =
  | {
      status: "existing";
      space: Space;
      matchedBy: "id" | "name";
    }
  | {
      status: "in_trash";
      trashedSpaceId: string;
      trashedSpaceName: string;
    }
  | {
      status: "new";
      /** Preserved original ID when valid, free in DB (active & trashed), and unique in this import. */
      createWithId?: string;
    };

/**
 * Resolves incoming Spaces 1-to-1 using the strict safe order:
 * 1. Space ID first (active -> existing match; deleted -> stays in Trash)
 * 2. Case-insensitive display name second — NEVER by slug/address name alone!
 * 3. Unmatched Spaces stay distinct new Spaces (never merging two file Spaces into one).
 * Shared by BOTH previewWorkspaceImport and commitWorkspaceImport for 100% parity.
 */
function resolvePlannedSpaces(
  core: B4WorkCore,
  planSpaces: readonly PlannedSpace[],
): {
  byRef: Map<string, PlannedSpaceResolution>;
  trashedSpaceIds: Set<string>;
} {
  const allRows = core.conn.db
    .prepare("SELECT id, name, deleted_at FROM spaces ORDER BY created_at ASC")
    .all() as Array<{ id: string; name: string; deleted_at: string | null }>;

  const activeSpaces = core.listSpaces();
  const activeById = new Map(activeSpaces.map((s) => [s.id, s]));
  const allExistingIds = new Set(allRows.map((r) => r.id));
  const trashedById = new Map<string, { id: string; name: string }>();
  for (const r of allRows) {
    if (r.deleted_at !== null) {
      trashedById.set(r.id, { id: r.id, name: r.name });
    }
  }

  const byRef = new Map<string, PlannedSpaceResolution>();
  const claimedActiveIds = new Set<string>();
  const reservedNewIds = new Set<string>();

  // Pass 1: Match strictly by Space ID first (handles renamed Spaces from the same workspace
  // and keeps Trashed Spaces in Trash instead of resurrecting or duplicating them).
  for (const sp of planSpaces) {
    if (!sp.originalId) continue;
    const active = activeById.get(sp.originalId);
    if (active && !claimedActiveIds.has(active.id)) {
      claimedActiveIds.add(active.id);
      byRef.set(sp.refKey, { status: "existing", space: active, matchedBy: "id" });
      continue;
    }
    const trashed = trashedById.get(sp.originalId);
    if (trashed) {
      byRef.set(sp.refKey, {
        status: "in_trash",
        trashedSpaceId: trashed.id,
        trashedSpaceName: trashed.name,
      });
    }
  }

  // Pass 2: Match remaining Spaces 1-to-1 by case-insensitive display name — NEVER by slug!
  for (const sp of planSpaces) {
    if (byRef.has(sp.refKey)) continue;
    const normName = sp.name.trim().toLowerCase();
    const match = activeSpaces.find(
      (e) => !claimedActiveIds.has(e.id) && e.name.trim().toLowerCase() === normName,
    );
    if (match) {
      claimedActiveIds.add(match.id);
      byRef.set(sp.refKey, { status: "existing", space: match, matchedBy: "name" });
    } else {
      let createWithId: string | undefined;
      if (
        sp.originalId &&
        !allExistingIds.has(sp.originalId) &&
        !reservedNewIds.has(sp.originalId)
      ) {
        createWithId = sp.originalId;
        reservedNewIds.add(sp.originalId);
      }
      byRef.set(sp.refKey, { status: "new", ...(createWithId ? { createWithId } : {}) });
    }
  }

  return { byRef, trashedSpaceIds: new Set(trashedById.keys()) };
}

type ExistingEntityState = "active" | "in_trash";

function loadExistingStatesById(
  core: B4WorkCore,
  table: "items" | "pages" | "habits" | "projects" | "cycles" | "item_comments" | "focus_sessions",
  ids: readonly string[],
  trashedSpaceIds: ReadonlySet<string>,
  hasSpaceIdColumn: boolean,
): Map<string, { state: ExistingEntityState; spaceId: string | null }> {
  const result = new Map<string, { state: ExistingEntityState; spaceId: string | null }>();
  if (ids.length === 0) return result;
  const uniqueIds = Array.from(new Set(ids));
  const selectSql = hasSpaceIdColumn
    ? `SELECT id, space_id, deleted_at FROM ${table} WHERE id IN (`
    : `SELECT id, NULL AS space_id, deleted_at FROM ${table} WHERE id IN (`;
  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = core.conn.db.prepare(`${selectSql}${placeholders})`).all(...chunk) as Array<{
      id: string;
      space_id: string | null;
      deleted_at: string | null;
    }>;
    for (const r of rows) {
      const inTrash =
        r.deleted_at !== null || (r.space_id !== null && trashedSpaceIds.has(r.space_id));
      result.set(r.id, {
        state: inTrash ? "in_trash" : "active",
        spaceId: r.space_id,
      });
    }
  }
  return result;
}

function loadExistingHabitDates(
  core: B4WorkCore,
  habitIds: readonly string[],
): Map<string, Set<string>> {
  const byHabit = new Map<string, Set<string>>();
  if (habitIds.length === 0) return byHabit;
  const uniqueIds = Array.from(new Set(habitIds));
  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = core.conn.db
      .prepare(`SELECT habit_id, date_key FROM habit_entries WHERE habit_id IN (${placeholders})`)
      .all(...chunk) as Array<{ habit_id: string; date_key: string }>;
    for (const r of rows) {
      let set = byHabit.get(r.habit_id);
      if (!set) {
        set = new Set<string>();
        byHabit.set(r.habit_id, set);
      }
      set.add(r.date_key);
    }
  }
  return byHabit;
}

function preloadActiveDailyLogKeys(core: B4WorkCore): Set<string> {
  const rows = core.conn.db
    .prepare(
      `SELECT space_id, date_key
       FROM pages
       WHERE deleted_at IS NULL AND kind = 'daily_log' AND date_key IS NOT NULL`,
    )
    .all() as Array<{ space_id: string | null; date_key: string }>;
  const keys = new Set<string>();
  for (const r of rows) {
    keys.add(`${r.space_id ?? "__global__"}::${r.date_key}`);
  }
  return keys;
}

interface ExistingItemRecord {
  state: ExistingEntityState;
  spaceId: string | null;
  title: string;
  createdAt: string;
}

function loadExistingItemsById(
  core: B4WorkCore,
  ids: readonly string[],
  trashedSpaceIds: ReadonlySet<string>,
): Map<string, ExistingItemRecord> {
  const result = new Map<string, ExistingItemRecord>();
  if (ids.length === 0) return result;
  const uniqueIds = Array.from(new Set(ids));
  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = core.conn.db
      .prepare(
        `SELECT id, space_id, deleted_at, title, created_at FROM items WHERE id IN (${placeholders})`,
      )
      .all(...chunk) as Array<{
      id: string;
      space_id: string | null;
      deleted_at: string | null;
      title: string;
      created_at: string;
    }>;
    for (const r of rows) {
      const inTrash =
        r.deleted_at !== null || (r.space_id !== null && trashedSpaceIds.has(r.space_id));
      result.set(r.id, {
        state: inTrash ? "in_trash" : "active",
        spaceId: r.space_id,
        title: r.title,
        createdAt: r.created_at,
      });
    }
  }
  return result;
}

type PlannedItemResolution =
  | { action: "skip_trash" }
  | { action: "already_present"; existingId: string; existingSpaceId: string | null }
  | { action: "create"; assignedId: string; remappedFrom?: string };

/**
 * Decides upfront for every planned item whether it is in Trash, already present (idempotent
 * re-import of the same item), created preserving its original ID, or colliding with a different
 * record in the target DB (so it gets a fresh UUID and triggers item mention rewriting).
 * Shared by BOTH previewWorkspaceImport and commitWorkspaceImport for 100% parity.
 */
function planItemIdResolutions(
  planItems: readonly PlannedItem[],
  trashedSpaceRefs: ReadonlySet<string>,
  existingItems: ReadonlyMap<string, ExistingItemRecord>,
): {
  byRef: Map<string, PlannedItemResolution>;
  remappedItemIds: Map<string, string>;
  resolvedFileItemIds: Set<string>;
} {
  const byRef = new Map<string, PlannedItemResolution>();
  const remappedItemIds = new Map<string, string>();
  const resolvedFileItemIds = new Set<string>();
  const reservedIds = new Set<string>(existingItems.keys());

  const allocateUniqueId = (): string => {
    let next = randomUUID();
    while (reservedIds.has(next)) next = randomUUID();
    reservedIds.add(next);
    return next;
  };

  for (const it of planItems) {
    if (it.spaceRefKey && trashedSpaceRefs.has(it.spaceRefKey)) {
      byRef.set(it.refKey, { action: "skip_trash" });
      continue;
    }
    if (it.originalId) {
      const existing = existingItems.get(it.originalId);
      if (existing) {
        const sameTitle = existing.title.trim().toLowerCase() === it.title.trim().toLowerCase();
        const sameCreatedAt = Boolean(it.createdAt) && existing.createdAt === it.createdAt;
        if (sameTitle || sameCreatedAt) {
          if (existing.state === "in_trash") {
            byRef.set(it.refKey, { action: "skip_trash" });
          } else {
            byRef.set(it.refKey, {
              action: "already_present",
              existingId: it.originalId,
              existingSpaceId: existing.spaceId,
            });
            resolvedFileItemIds.add(it.originalId.toLowerCase());
          }
          continue;
        }
        // ID is already taken by a DIFFERENT record: assign a fresh UUID and remap mentions!
        const freshId = allocateUniqueId();
        remappedItemIds.set(it.originalId, freshId);
        resolvedFileItemIds.add(it.originalId.toLowerCase());
        resolvedFileItemIds.add(freshId.toLowerCase());
        byRef.set(it.refKey, {
          action: "create",
          assignedId: freshId,
          remappedFrom: it.originalId,
        });
        continue;
      }
      if (!reservedIds.has(it.originalId)) {
        reservedIds.add(it.originalId);
        resolvedFileItemIds.add(it.originalId.toLowerCase());
        byRef.set(it.refKey, { action: "create", assignedId: it.originalId });
        continue;
      }
    }
    const freshId = allocateUniqueId();
    resolvedFileItemIds.add(freshId.toLowerCase());
    byRef.set(it.refKey, { action: "create", assignedId: freshId });
  }

  return { byRef, remappedItemIds, resolvedFileItemIds };
}

/**
 * Counts item mentions across imported texts whose target ID/prefix exists in neither the
 * import file nor the target workspace (active items in active Spaces).
 */
function countUnresolvedItemMentions(
  core: B4WorkCore,
  texts: readonly string[],
  resolvedFileItemIds: ReadonlySet<string>,
): number {
  if (texts.length === 0) return 0;
  const resolvedList = Array.from(resolvedFileItemIds);
  const dbExistsCache = new Map<string, boolean>();
  const existsInTargetDb = (mentionIdLower: string): boolean => {
    const cached = dbExistsCache.get(mentionIdLower);
    if (cached !== undefined) return cached;
    const [from, before] = toIdRange(mentionIdLower);
    const hit = core.conn.db
      .prepare(
        `SELECT 1 AS ok
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.id >= ? AND i.id < ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
         LIMIT 1`,
      )
      .get(from, before);
    const ok = Boolean(hit);
    dbExistsCache.set(mentionIdLower, ok);
    return ok;
  };

  let unresolved = 0;
  for (const text of texts) {
    if (!text) continue;
    for (const mention of extractItemMentions(text)) {
      const id = mention.normalizedId;
      if (resolvedFileItemIds.has(id)) continue;
      if (resolvedList.some((fid) => fid.startsWith(id))) continue;
      if (existsInTargetDb(id)) continue;
      unresolved += 1;
    }
  }
  return unresolved;
}

function formatUnresolvedMentionsWarning(count: number): string | null {
  if (count <= 0) return null;
  if (count === 1) {
    return "1 item mention points to an item that isn't in the file or this workspace.";
  }
  return `${fmtCountOf(count, "item mention")} point to items that aren't in the file or this workspace.`;
}

function pushGroupedSkipWarning(
  warnings: string[],
  titles: readonly string[],
  singleFormatter: (title: string) => string,
  multiFormatter: (count: number) => string,
): void {
  if (titles.length === 1 && titles[0] !== undefined) {
    warnings.push(singleFormatter(titles[0]));
  } else if (titles.length > 1) {
    warnings.push(multiFormatter(titles.length));
  }
}

type ImportFieldResolution =
  | { status: "ok"; targetKey: string; type: FieldType; label: string }
  | { status: "type_mismatch"; label: string }
  | { status: "module_disabled"; label: string }
  | { status: "no_space"; label: string };

interface PlannedImportCustomFieldCreate {
  scopeKey: string;
  spaceId: string | null;
  key: string;
  label: string;
  type: FieldType;
  options: string[];
}

interface ImportCustomFieldScope {
  scopeKey: string;
  spaceId: string | null;
  spaceName: string;
  customFieldsEnabled: boolean;
}

interface ImportCustomFieldPlan {
  fieldsToCreate: PlannedImportCustomFieldCreate[];
  fieldNames: string[];
  resolutionByTargetAndSource: Map<string, ImportFieldResolution>;
  remappedFieldsByItemRef: Map<string, Record<string, unknown>>;
  warnings: string[];
}

/**
 * Resolves imported custom field definitions and item custom field values by `(name, kind)`
 * for both Preview and Commit so counts, field names, remapped keys, and warnings always match.
 */
function planImportCustomFields(params: {
  core: B4WorkCore;
  plan: NormalizedImportPlan;
  targetSpaceId: string | null | undefined;
  trashedSpaceRefs: ReadonlySet<string>;
  itemsToAdd: ReadonlyArray<{ item: PlannedItem; scope: ImportCustomFieldScope }>;
  resolveSpaceRefScope: (spaceRefKey: string | null) => ImportCustomFieldScope;
  isPreview: boolean;
}): ImportCustomFieldPlan {
  const {
    core,
    plan,
    targetSpaceId,
    trashedSpaceRefs,
    itemsToAdd,
    resolveSpaceRefScope,
    isPreview,
  } = params;

  interface ScopeFieldState {
    activeByLowerLabel: Map<string, { key: string; label: string; type: FieldType }>;
    usedKeys: Set<string>;
    allocatedNewKeys: Set<string>;
  }

  const scopeStates = new Map<string, ScopeFieldState>();
  const getScopeState = (scope: ImportCustomFieldScope): ScopeFieldState => {
    let state = scopeStates.get(scope.scopeKey);
    if (!state) {
      const existingDefs = scope.spaceId ? core.listFieldDefinitions(scope.spaceId) : [];
      const activeByLowerLabel = new Map<string, { key: string; label: string; type: FieldType }>();
      for (const def of existingDefs) {
        activeByLowerLabel.set(def.label.trim().toLowerCase(), {
          key: def.key,
          label: def.label,
          type: def.type,
        });
      }
      const usedKeys = scope.spaceId ? core.collectUsedFieldKeys(scope.spaceId) : new Set<string>();
      state = { activeByLowerLabel, usedKeys, allocatedNewKeys: new Set<string>() };
      scopeStates.set(scope.scopeKey, state);
    }
    return state;
  };

  const fieldsToCreate: PlannedImportCustomFieldCreate[] = [];
  const fieldNames: string[] = [];
  const resolutionByTargetAndSource = new Map<string, ImportFieldResolution>();
  const warnings: string[] = [];

  const registerDefsForScope = (
    scope: ImportCustomFieldScope,
    sourceSpaceKey: string,
    defs: readonly PlannedFieldDef[],
    warningSpaceName: string,
    emitDisabledWarning: boolean,
  ): void => {
    if (scope.spaceId === null && scope.scopeKey === "__global__") {
      for (const fd of defs) {
        resolutionByTargetAndSource.set(`${scope.scopeKey}::${sourceSpaceKey}::${fd.key}`, {
          status: "no_space",
          label: fd.label,
        });
      }
      return;
    }
    if (!scope.customFieldsEnabled) {
      for (const fd of defs) {
        resolutionByTargetAndSource.set(`${scope.scopeKey}::${sourceSpaceKey}::${fd.key}`, {
          status: "module_disabled",
          label: fd.label,
        });
      }
      if (emitDisabledWarning) {
        warnings.push(
          `Custom fields are off in the Space "${warningSpaceName}", so its ${countOf(defs.length, "field")} ${isPreview ? "won't" : "weren't"} be added.`,
        );
      }
      return;
    }

    const state = getScopeState(scope);
    for (const fd of defs) {
      const lower = fd.label.trim().toLowerCase();
      const existing = state.activeByLowerLabel.get(lower);
      const mapKey = `${scope.scopeKey}::${sourceSpaceKey}::${fd.key}`;
      if (existing) {
        if (existing.type === fd.type) {
          resolutionByTargetAndSource.set(mapKey, {
            status: "ok",
            targetKey: existing.key,
            type: existing.type,
            label: existing.label,
          });
        } else {
          resolutionByTargetAndSource.set(mapKey, {
            status: "type_mismatch",
            label: fd.label,
          });
        }
        continue;
      }

      let allocatedKey: string | null = null;
      if (scope.spaceId) {
        const reusable = core.findReusableDeletedFieldKey(scope.spaceId, fd.label, fd.type);
        if (reusable && !state.allocatedNewKeys.has(reusable)) {
          allocatedKey = reusable;
        }
      }
      if (!allocatedKey) {
        allocatedKey = !state.usedKeys.has(fd.key)
          ? fd.key
          : allocateFreeFieldKey(fd.label, state.usedKeys);
      }
      state.usedKeys.add(allocatedKey);
      state.allocatedNewKeys.add(allocatedKey);
      state.activeByLowerLabel.set(lower, {
        key: allocatedKey,
        label: fd.label,
        type: fd.type,
      });
      fieldsToCreate.push({
        scopeKey: scope.scopeKey,
        spaceId: scope.spaceId,
        key: allocatedKey,
        label: fd.label,
        type: fd.type,
        options: fd.options,
      });
      fieldNames.push(fd.label);
      resolutionByTargetAndSource.set(mapKey, {
        status: "ok",
        targetKey: allocatedKey,
        type: fd.type,
        label: fd.label,
      });
    }
  };

  if (targetSpaceId === undefined) {
    for (const sp of plan.spaces) {
      if (trashedSpaceRefs.has(sp.refKey)) continue;
      if (!sp.fieldDefinitions?.length) continue;
      const scope = resolveSpaceRefScope(sp.refKey);
      registerDefsForScope(scope, sp.refKey, sp.fieldDefinitions, sp.name, true);
    }
  } else if (plan.sourceFieldDefsBySpaceKey && plan.sourceFieldDefsBySpaceKey.size > 0) {
    // Importing into a chosen target Space (or No Space): collect source Spaces contributing imported items
    const contributingByScope = new Map<
      string,
      { scope: ImportCustomFieldScope; sourceSpaceKeys: string[] }
    >();
    for (const { item, scope } of itemsToAdd) {
      const sourceSpaceKey = item.sourceSpaceKey ?? item.spaceRefKey;
      if (!sourceSpaceKey || !plan.sourceFieldDefsBySpaceKey.has(sourceSpaceKey)) continue;
      let bucket = contributingByScope.get(scope.scopeKey);
      if (!bucket) {
        bucket = { scope, sourceSpaceKeys: [] };
        contributingByScope.set(scope.scopeKey, bucket);
      }
      if (!bucket.sourceSpaceKeys.includes(sourceSpaceKey)) {
        bucket.sourceSpaceKeys.push(sourceSpaceKey);
      }
    }
    for (const { scope, sourceSpaceKeys } of contributingByScope.values()) {
      const totalDefs = sourceSpaceKeys.reduce(
        (sum, ssk) => sum + (plan.sourceFieldDefsBySpaceKey?.get(ssk)?.length ?? 0),
        0,
      );
      if (!scope.customFieldsEnabled && scope.spaceId !== null && totalDefs > 0) {
        for (const ssk of sourceSpaceKeys) {
          const defs = plan.sourceFieldDefsBySpaceKey.get(ssk) ?? [];
          registerDefsForScope(scope, ssk, defs, scope.spaceName, false);
        }
        warnings.push(
          `Custom fields are off in the Space "${scope.spaceName}", so ${countOf(totalDefs, "field")} ${isPreview ? "won't" : "weren't"} be added.`,
        );
        continue;
      }
      for (const ssk of sourceSpaceKeys) {
        const defs = plan.sourceFieldDefsBySpaceKey.get(ssk) ?? [];
        registerDefsForScope(scope, ssk, defs, scope.spaceName, false);
      }
    }
  }

  const mismatchedCounts = new Map<string, { label: string; count: number }>();
  const noSpaceCounts = new Map<string, { label: string; count: number }>();
  const remappedFieldsByItemRef = new Map<string, Record<string, unknown>>();

  for (const { item, scope } of itemsToAdd) {
    const entries = Object.entries(item.fields);
    if (entries.length === 0) continue;
    const sourceSpaceKey = item.sourceSpaceKey ?? item.spaceRefKey;
    if (!sourceSpaceKey) continue;
    const remapped: Record<string, unknown> = {};
    for (const [fk, fv] of entries) {
      if (isStashedFieldKey(fk) || fv === null || fv === undefined) continue;
      const res = resolutionByTargetAndSource.get(`${scope.scopeKey}::${sourceSpaceKey}::${fk}`);
      if (!res) continue;
      if (res.status === "ok") {
        remapped[res.targetKey] = fv;
      } else if (res.status === "type_mismatch") {
        if (!(typeof fv === "string" && fv.trim() === "")) {
          const key = `${scope.scopeKey}::${res.label.toLowerCase()}`;
          const prev = mismatchedCounts.get(key);
          if (prev) prev.count += 1;
          else mismatchedCounts.set(key, { label: res.label, count: 1 });
        }
      } else if (res.status === "no_space") {
        if (!(typeof fv === "string" && fv.trim() === "")) {
          const key = res.label.toLowerCase();
          const prev = noSpaceCounts.get(key);
          if (prev) prev.count += 1;
          else noSpaceCounts.set(key, { label: res.label, count: 1 });
        }
      }
    }
    if (Object.keys(remapped).length > 0) {
      remappedFieldsByItemRef.set(item.refKey, remapped);
    }
  }

  for (const { label, count } of mismatchedCounts.values()) {
    warnings.push(
      `${countOf(count, "value")} of “${label}”: the Space has a field with this name of another kind`,
    );
  }
  for (const { label, count } of noSpaceCounts.values()) {
    warnings.push(
      `${countOf(count, "value")} of “${label}”: items without a Space can't have custom fields`,
    );
  }

  return {
    fieldsToCreate,
    fieldNames,
    resolutionByTargetAndSource,
    remappedFieldsByItemRef,
    warnings,
  };
}

/**
 * Pure read-only dry-run preview of an import payload (zero writes to SQLite).
 */
export function previewWorkspaceImport(
  core: B4WorkCore,
  input: WorkspaceImportInput,
  options?: { limits?: ImportLimits },
): WorkspaceImportPreview {
  const plan = buildPlan(core, input, options?.limits);
  const spaceRes = resolvePlannedSpaces(core, plan.spaces);

  const spacesToCreate: PlannedSpace[] = [];
  const matchedSpaceIdByRef = new Map<string, string>();
  const trashedSpaceRefs = new Set<string>();
  let inTrashSpaces = 0;

  for (const sp of plan.spaces) {
    const r = spaceRes.byRef.get(sp.refKey);
    if (!r) continue;
    if (r.status === "existing") {
      matchedSpaceIdByRef.set(sp.refKey, r.space.id);
    } else if (r.status === "in_trash") {
      trashedSpaceRefs.add(sp.refKey);
      inTrashSpaces += 1;
    } else {
      spacesToCreate.push(sp);
    }
  }

  const existingLabels = core.listLabels();
  const existingLabelKeys = new Set(
    existingLabels.map((l) => `${l.spaceId ?? "__global__"}::${normalizeLabelName(l.name)}`),
  );
  const resolvedSpaceIdForPreview = input.targetSpaceId ?? null;
  const labelsToCreate = plan.labels.filter((l) => {
    if (l.spaceRefKey && trashedSpaceRefs.has(l.spaceRefKey)) return false;
    const targetSpaceKey = l.spaceRefKey
      ? (matchedSpaceIdByRef.get(l.spaceRefKey) ?? `new:${l.spaceRefKey}`)
      : (resolvedSpaceIdForPreview ?? "__global__");
    return !existingLabelKeys.has(`${targetSpaceKey}::${normalizeLabelName(l.name)}`);
  });

  const labelNameByRef = new Map(plan.labels.map((l) => [l.refKey, l.name]));
  const previewWarnings = [...plan.warnings];
  let previewSkipped = plan.skipped + inTrashSpaces;

  // Report Pages/Habits that will be skipped due to disabled modules right in Preview too!
  const previewResolveSpaceId = (refKey: string | null): string | null => {
    if (input.targetSpaceId !== undefined) return input.targetSpaceId;
    if (refKey) return matchedSpaceIdByRef.get(refKey) ?? null;
    return null;
  };
  const globalEffectiveMods = core.listEffectiveModules();
  const globalModeByMod = new Map(globalEffectiveMods.map((m) => [m.manifest.id, m.globalMode]));
  const globalConfigsForPreview: ModuleConfigRecord[] = globalEffectiveMods.map((m) => ({
    moduleId: m.manifest.id,
    spaceId: null,
    globalMode: m.globalMode,
    spaceEnabled: null,
    settings: m.settings,
    updatedAt: "",
  }));
  const plannedSpaceTemplateByRef = new Map(
    plan.spaces.map((sp) => [sp.refKey, sp.template ?? "project"]),
  );
  const isModuleEnabledForPreviewRef = (
    moduleId: ModuleId,
    refKey: string | null,
  ): { enabled: boolean; resolvedSpaceId: string | null; scopeKey: string } => {
    const sid = previewResolveSpaceId(refKey);
    if (sid !== null) {
      return { enabled: core.isModuleEnabled(moduleId, sid), resolvedSpaceId: sid, scopeKey: sid };
    }
    const trulyGlobal =
      input.targetSpaceId === null || (input.targetSpaceId === undefined && refKey === null);
    if (trulyGlobal) {
      return {
        enabled: globalModeByMod.get(moduleId) === "enabled",
        resolvedSpaceId: null,
        scopeKey: "__global__",
      };
    }
    // Brand-new Space that will be created during commit: evaluate its exact template defaults!
    const template: SpaceTemplate =
      (refKey ? plannedSpaceTemplateByRef.get(refKey) : undefined) ?? "project";
    const eff = resolveEffectiveModules(globalConfigsForPreview, { spaceTemplate: template }).find(
      (m) => m.manifest.id === moduleId,
    );
    return {
      enabled: Boolean(eff?.effectiveEnabled),
      resolvedSpaceId: null,
      scopeKey: `new:${refKey ?? "create_space"}`,
    };
  };

  // Track counts per planned Space refKey for clear Space routing preview
  const destItemCountByRef = new Map<string, number>();
  const destPageCountByRef = new Map<string, number>();
  const destHabitCountByRef = new Map<string, number>();
  const bumpCount = (map: Map<string, number>, key: string | null) => {
    if (!key) return;
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  // Items (ID preservation + idempotent re-import + Trash respect + collision detection)
  const existingItemRecords = loadExistingItemsById(
    core,
    plan.items.flatMap((it) => (it.originalId ? [it.originalId] : [])),
    spaceRes.trashedSpaceIds,
  );
  const itemPlan = planItemIdResolutions(plan.items, trashedSpaceRefs, existingItemRecords);
  let previewTopItems = 0;
  let previewSubtasks = 0;
  let alreadyPresentItems = 0;
  let inTrashItems = 0;
  const previewItemRefActive = new Map<
    string,
    { spaceRefKey: string | null; existingSpaceId?: string | null }
  >();
  const previewItemsToAdd: Array<{
    item: PlannedItem;
    isSubtask: boolean;
    effectiveSpaceRef: string | null;
    overrideSpaceId?: string | null;
  }> = [];
  const previewMentionTexts: string[] = [];
  const allPreviewItemsToAdd: Array<{
    item: PlannedItem;
    effectiveSpaceRef: string | null;
    overrideSpaceId?: string | null;
  }> = [];

  for (const it of plan.items) {
    const res = itemPlan.byRef.get(it.refKey);
    if (!res || res.action === "skip_trash") {
      inTrashItems += 1;
      previewSkipped += 1;
      continue;
    }
    if (res.action === "already_present") {
      alreadyPresentItems += 1;
      previewSkipped += 1;
      previewItemRefActive.set(it.refKey, {
        spaceRefKey: it.spaceRefKey,
        existingSpaceId: res.existingSpaceId,
      });
      continue;
    }
    const parentInfo = it.parentRefKey ? previewItemRefActive.get(it.parentRefKey) : undefined;
    const isSubtask = Boolean(parentInfo);
    const effectiveSpaceRef = parentInfo ? parentInfo.spaceRefKey : it.spaceRefKey;
    const overrideSpaceId = parentInfo?.existingSpaceId;
    previewItemRefActive.set(it.refKey, {
      spaceRefKey: effectiveSpaceRef,
      ...(overrideSpaceId !== undefined ? { existingSpaceId: overrideSpaceId } : {}),
    });
    if (isSubtask) previewSubtasks += 1;
    else previewTopItems += 1;
    if (it.description) previewMentionTexts.push(it.description);
    bumpCount(destItemCountByRef, effectiveSpaceRef);
    allPreviewItemsToAdd.push({
      item: it,
      effectiveSpaceRef,
      ...(overrideSpaceId !== undefined ? { overrideSpaceId } : {}),
    });
    if (previewItemsToAdd.length < 10) {
      previewItemsToAdd.push({
        item: it,
        isSubtask,
        effectiveSpaceRef,
        ...(overrideSpaceId !== undefined ? { overrideSpaceId } : {}),
      });
    }
  }

  // Space Item Templates that would be imported (for dangling mention checks)
  for (const sp of plan.spaces) {
    if (trashedSpaceRefs.has(sp.refKey) || !sp.rawItemTemplates?.length) continue;
    const matchedSpaceId = matchedSpaceIdByRef.get(sp.refKey) ?? null;
    const liveSpace = matchedSpaceId ? core.getSpace(matchedSpaceId) : null;
    const existingTemplates: SpaceItemTemplate[] = Array.isArray(liveSpace?.settings.itemTemplates)
      ? (liveSpace.settings.itemTemplates as SpaceItemTemplate[])
      : [];
    const seenNames = new Set(existingTemplates.map((t) => t.name.trim().toLowerCase()));
    let tplCount = existingTemplates.length;
    for (const rawTpl of sp.rawItemTemplates) {
      if (!rawTpl || typeof rawTpl !== "object") continue;
      const tplObj = rawTpl as Record<string, unknown>;
      const name = typeof tplObj.name === "string" ? tplObj.name.trim().toLowerCase() : "";
      if (!name || seenNames.has(name) || tplCount >= 20) continue;
      seenNames.add(name);
      tplCount += 1;
      if (typeof tplObj.description === "string" && tplObj.description) {
        previewMentionTexts.push(tplObj.description);
      }
      if (Array.isArray(tplObj.subtasks)) {
        for (const sub of tplObj.subtasks) {
          if (typeof sub === "string" && sub) previewMentionTexts.push(sub);
        }
      }
    }
  }

  // Comments (skip existing IDs & comments whose parent item is in Trash / skipped)
  let previewComments = 0;
  let alreadyPresentComments = 0;
  if (plan.comments?.length) {
    const existingCommentStates = loadExistingStatesById(
      core,
      "item_comments",
      plan.comments.flatMap((c) => (c.originalId ? [c.originalId] : [])),
      spaceRes.trashedSpaceIds,
      false,
    );
    for (const cmt of plan.comments) {
      if (cmt.originalId && existingCommentStates.has(cmt.originalId)) {
        alreadyPresentComments += 1;
        previewSkipped += 1;
        continue;
      }
      if (!previewItemRefActive.has(cmt.itemRefKey)) {
        previewSkipped += 1;
        continue;
      }
      if (cmt.body) previewMentionTexts.push(cmt.body);
      previewComments += 1;
    }
  }

  // Pages (ID preservation + Trash respect + module gating + daily_log dedup)
  const existingPageStates = loadExistingStatesById(
    core,
    "pages",
    plan.pages.flatMap((p) => (p.originalId ? [p.originalId] : [])),
    spaceRes.trashedSpaceIds,
    true,
  );
  let previewPages = 0;
  let alreadyPresentPages = 0;
  let inTrashPages = 0;
  const skippedDisabledPageTitles: string[] = [];
  const skippedDupDailyLogDates: string[] = [];
  const previewDailyKeys = preloadActiveDailyLogKeys(core);
  for (const pg of plan.pages) {
    if (pg.spaceRefKey && trashedSpaceRefs.has(pg.spaceRefKey)) {
      inTrashPages += 1;
      previewSkipped += 1;
      continue;
    }
    if (pg.originalId) {
      const existing = existingPageStates.get(pg.originalId);
      if (existing) {
        if (existing.state === "in_trash") {
          inTrashPages += 1;
        } else {
          alreadyPresentPages += 1;
        }
        previewSkipped += 1;
        continue;
      }
    }
    const scope = isModuleEnabledForPreviewRef("pages", pg.spaceRefKey);
    if (!scope.enabled) {
      skippedDisabledPageTitles.push(pg.title);
      previewSkipped += 1;
      continue;
    }
    if (pg.kind === "daily_log" && pg.dateKey) {
      const dk = `${scope.scopeKey}::${pg.dateKey}`;
      if (previewDailyKeys.has(dk)) {
        skippedDupDailyLogDates.push(pg.dateKey);
        previewSkipped += 1;
        continue;
      }
      previewDailyKeys.add(dk);
    }
    if (pg.contentMd) previewMentionTexts.push(pg.contentMd);
    previewPages += 1;
    bumpCount(destPageCountByRef, pg.spaceRefKey);
  }
  pushGroupedSkipWarning(
    previewWarnings,
    skippedDisabledPageTitles,
    (title) =>
      `Will skip page "${title}" — Pages is off there. Turn it on in the app, under Settings → Modules.`,
    (count) =>
      `Will skip ${fmtCountOf(count, "page")} — Pages is off there. Turn it on in the app, under Settings → Modules.`,
  );
  pushGroupedSkipWarning(
    previewWarnings,
    skippedDupDailyLogDates,
    (dateKey) => `Will skip duplicate daily log for ${dateKey}.`,
    (count) => `Will skip ${fmtCountOf(count, "duplicate daily log")}.`,
  );

  // Habits & Habit Entries (ID preservation + Trash respect + existing dateKey dedup)
  const existingHabitStates = loadExistingStatesById(
    core,
    "habits",
    plan.habits.flatMap((h) => (h.originalId ? [h.originalId] : [])),
    spaceRes.trashedSpaceIds,
    true,
  );
  const existingActiveHabitIds = Array.from(existingHabitStates.entries())
    .filter(([, v]) => v.state === "active")
    .map(([id]) => id);
  const existingDatesByHabitId = loadExistingHabitDates(core, existingActiveHabitIds);
  let previewHabits = 0;
  let previewHabitEntries = 0;
  let alreadyPresentHabits = 0;
  let alreadyPresentHabitEntries = 0;
  let inTrashHabits = 0;
  const skippedDisabledHabitTitles: string[] = [];
  for (const h of plan.habits) {
    if (h.spaceRefKey && trashedSpaceRefs.has(h.spaceRefKey)) {
      inTrashHabits += 1;
      previewSkipped += 1;
      continue;
    }
    if (h.originalId) {
      const existing = existingHabitStates.get(h.originalId);
      if (existing) {
        if (existing.state === "in_trash") {
          inTrashHabits += 1;
          previewSkipped += 1;
        } else {
          alreadyPresentHabits += 1;
          previewSkipped += 1;
          if (h.entries?.length) {
            const habitModEnabled =
              existing.spaceId !== null
                ? core.isModuleEnabled("habits", existing.spaceId)
                : globalModeByMod.get("habits") === "enabled";
            if (habitModEnabled) {
              const knownDates = existingDatesByHabitId.get(h.originalId) ?? new Set<string>();
              for (const entry of h.entries) {
                if (knownDates.has(entry.dateKey)) alreadyPresentHabitEntries += 1;
                else previewHabitEntries += 1;
              }
            }
          }
        }
        continue;
      }
    }
    const scope = isModuleEnabledForPreviewRef("habits", h.spaceRefKey);
    if (!scope.enabled) {
      skippedDisabledHabitTitles.push(h.title);
      previewSkipped += 1;
    } else {
      previewHabits += 1;
      previewHabitEntries += h.entries?.length ?? 0;
      bumpCount(destHabitCountByRef, h.spaceRefKey);
    }
  }
  pushGroupedSkipWarning(
    previewWarnings,
    skippedDisabledHabitTitles,
    (title) =>
      `Will skip habit "${title}" — Habits is off there. Turn it on in the app, under Settings → Modules.`,
    (count) =>
      `Will skip ${fmtCountOf(count, "habit")} — Habits is off there. Turn it on in the app, under Settings → Modules.`,
  );

  // Field Definitions (matched by name + kind, including when importing into another Space)
  const plannedSpaceNameByRef = new Map(plan.spaces.map((sp) => [sp.refKey, sp.name]));
  const resolvePreviewCustomFieldScope = (
    refKey: string | null,
    overrideSpaceId?: string | null,
  ): ImportCustomFieldScope => {
    if (overrideSpaceId !== undefined) {
      if (overrideSpaceId === null) {
        return {
          scopeKey: "__global__",
          spaceId: null,
          spaceName: "No Space",
          customFieldsEnabled: false,
        };
      }
      const sp = core.getSpace(overrideSpaceId);
      return {
        scopeKey: overrideSpaceId,
        spaceId: overrideSpaceId,
        spaceName: sp?.name ?? "Space",
        customFieldsEnabled: core.isModuleEnabled("custom_fields", overrideSpaceId),
      };
    }
    const scope = isModuleEnabledForPreviewRef("custom_fields", refKey);
    const liveSpace = scope.resolvedSpaceId ? core.getSpace(scope.resolvedSpaceId) : null;
    return {
      scopeKey: scope.scopeKey,
      spaceId: scope.resolvedSpaceId,
      spaceName:
        liveSpace?.name ?? (refKey ? (plannedSpaceNameByRef.get(refKey) ?? "Space") : "No Space"),
      customFieldsEnabled: scope.enabled,
    };
  };
  const previewCustomFields = planImportCustomFields({
    core,
    plan,
    targetSpaceId: input.targetSpaceId,
    trashedSpaceRefs,
    itemsToAdd: allPreviewItemsToAdd.map((entry) => ({
      item: entry.item,
      scope: resolvePreviewCustomFieldScope(entry.effectiveSpaceRef, entry.overrideSpaceId),
    })),
    resolveSpaceRefScope: (refKey) => resolvePreviewCustomFieldScope(refKey),
    isPreview: true,
  });
  const previewFieldDefs = previewCustomFields.fieldsToCreate.length;
  const previewFieldNames = previewCustomFields.fieldNames;
  previewWarnings.push(...previewCustomFields.warnings);

  // Space Projects
  let previewProjects = 0;
  const previewActiveProjectSpaceRefByRef = new Map<string, string | null>();
  if (plan.projects?.length) {
    const existingProjectStates = loadExistingStatesById(
      core,
      "projects",
      plan.projects.flatMap((p) => (p.originalId ? [p.originalId] : [])),
      spaceRes.trashedSpaceIds,
      true,
    );
    const existingProjectNamesByScope = new Map<string, Set<string>>();
    for (const proj of plan.projects) {
      if (proj.spaceRefKey && trashedSpaceRefs.has(proj.spaceRefKey)) {
        previewSkipped += 1;
        continue;
      }
      if (proj.originalId && existingProjectStates.has(proj.originalId)) {
        const existing = existingProjectStates.get(proj.originalId);
        if (existing?.state === "active") {
          const matchedSpaceId = proj.spaceRefKey
            ? (matchedSpaceIdByRef.get(proj.spaceRefKey) ?? null)
            : (input.targetSpaceId ?? null);
          if (existing.spaceId && existing.spaceId === matchedSpaceId) {
            previewActiveProjectSpaceRefByRef.set(proj.refKey, proj.spaceRefKey);
          }
        }
        previewSkipped += 1;
        continue;
      }
      const targetScopeKey = proj.spaceRefKey ?? "__target__";
      const resolvedSpaceId = proj.spaceRefKey
        ? (matchedSpaceIdByRef.get(proj.spaceRefKey) ?? null)
        : (input.targetSpaceId ?? null);
      let names = existingProjectNamesByScope.get(targetScopeKey);
      if (!names) {
        names = new Set(
          resolvedSpaceId
            ? core
                .listProjects(resolvedSpaceId, { includeArchived: true })
                .map((p) => p.name.trim().toLowerCase())
            : [],
        );
        existingProjectNamesByScope.set(targetScopeKey, names);
      }
      const key = proj.name.trim().toLowerCase();
      previewActiveProjectSpaceRefByRef.set(proj.refKey, proj.spaceRefKey);
      if (names.has(key)) continue;
      names.add(key);
      previewProjects += 1;
    }
  }

  // Cycles
  let previewCycles = 0;
  const previewActiveCycleSpaceRefByRef = new Map<string, string | null>();
  if (plan.cycles?.length) {
    const existingCycleStates = loadExistingStatesById(
      core,
      "cycles",
      plan.cycles.flatMap((c) => (c.originalId ? [c.originalId] : [])),
      spaceRes.trashedSpaceIds,
      true,
    );
    const existingCycleKeysByScope = new Map<string, Set<string>>();
    const skippedDisabledCycleNames: string[] = [];
    for (const cyc of plan.cycles) {
      if (cyc.spaceRefKey && trashedSpaceRefs.has(cyc.spaceRefKey)) {
        previewSkipped += 1;
        continue;
      }
      if (cyc.originalId && existingCycleStates.has(cyc.originalId)) {
        const existing = existingCycleStates.get(cyc.originalId);
        if (existing?.state === "active") {
          const matchedSpaceId = cyc.spaceRefKey
            ? (matchedSpaceIdByRef.get(cyc.spaceRefKey) ?? null)
            : (input.targetSpaceId ?? null);
          if (existing.spaceId && existing.spaceId === matchedSpaceId) {
            previewActiveCycleSpaceRefByRef.set(cyc.refKey, cyc.spaceRefKey);
          }
        }
        previewSkipped += 1;
        continue;
      }
      const scope = isModuleEnabledForPreviewRef("cycles", cyc.spaceRefKey);
      if (!scope.enabled || scope.scopeKey === "__global__") {
        skippedDisabledCycleNames.push(cyc.name);
        previewSkipped += 1;
        continue;
      }
      let keys = existingCycleKeysByScope.get(scope.scopeKey);
      if (!keys) {
        keys = new Set(
          scope.resolvedSpaceId
            ? core
                .listCyclesWithProgress(scope.resolvedSpaceId)
                .map(
                  (e) =>
                    `${e.cycle.name.trim().toLowerCase()}::${e.cycle.startDate}::${e.cycle.endDate}`,
                )
            : [],
        );
        existingCycleKeysByScope.set(scope.scopeKey, keys);
      }
      const key = `${cyc.name.trim().toLowerCase()}::${cyc.startDate}::${cyc.endDate}`;
      previewActiveCycleSpaceRefByRef.set(cyc.refKey, cyc.spaceRefKey);
      if (keys.has(key)) continue;
      keys.add(key);
      previewCycles += 1;
    }
    pushGroupedSkipWarning(
      previewWarnings,
      skippedDisabledCycleNames,
      (name) =>
        `Will skip cycle "${name}" — Cycles is off there. Turn it on in the app, under Settings → Modules.`,
      (count) =>
        `Will skip ${fmtCountOf(count, "cycle")} — Cycles is off there. Turn it on in the app, under Settings → Modules.`,
    );
  }

  // Saved Views warnings (evaluated after Projects and Cycles so all filter references match commit 1-for-1)
  const plannedLabelByRef = new Map(plan.labels.map((l) => [l.refKey, l]));
  for (const sp of plan.spaces) {
    if (trashedSpaceRefs.has(sp.refKey)) continue;
    if (!sp.savedViews?.length) continue;
    const matchedSpaceId = matchedSpaceIdByRef.get(sp.refKey) ?? null;
    const liveSpace = matchedSpaceId ? core.getSpace(matchedSpaceId) : null;
    const existingViews = liveSpace ? readSavedViews(liveSpace.settings) : [];
    const seenViewNames = new Set(existingViews.map((v) => v.name.toLowerCase()));
    let viewCount = existingViews.length;
    const newSpaceStatusSpecs =
      sp.initialStatuses && sp.initialStatuses.length > 0
        ? sp.initialStatuses
        : (SPACE_TEMPLATES[sp.template ?? "project"]?.statuses ?? []);
    const dstStatuses: Array<{ id: string; name: string; group: StatusGroup }> = matchedSpaceId
      ? core.listStatuses(matchedSpaceId)
      : newSpaceStatusSpecs.map((st, idx) => ({
          id: `tpl:${idx}`,
          name: st.name,
          group: st.group,
        }));
    const cyclesEnabledForSpace = isModuleEnabledForPreviewRef("cycles", sp.refKey).enabled;
    for (const {
      view,
      statuses,
      labelRefKeys,
      projectRefKeys = [],
      cycleRefKeys = [],
    } of sp.savedViews) {
      if (seenViewNames.has(view.name.toLowerCase())) continue;
      if (viewCount >= MAX_SPACE_SAVED_VIEWS) {
        previewWarnings.push(
          `Truncated saved views in Space "${sp.name}" to ${MAX_SPACE_SAVED_VIEWS} maximum.`,
        );
        break;
      }
      const matchedStatusCount = statuses.filter(
        (st) => st && matchSpaceStatus(dstStatuses as Status[], st.name, st.group),
      ).length;
      const matchedLabelCount = labelRefKeys.filter((refKey) => {
        if (!refKey) return false;
        const lbl = plannedLabelByRef.get(refKey);
        if (!lbl) return false;
        return lbl.spaceRefKey === null || lbl.spaceRefKey === sp.refKey;
      }).length;
      const matchedProjectCount = projectRefKeys.filter((refKey) => {
        if (!refKey) return false;
        if (refKey === "none") return true;
        return previewActiveProjectSpaceRefByRef.get(refKey) === sp.refKey;
      }).length;
      const matchedCycleCount = cycleRefKeys.filter((refKey) => {
        if (!refKey) return false;
        if (refKey === ACTIVE_CYCLE_FILTER || refKey === NO_CYCLE_FILTER) return true;
        if (!cyclesEnabledForSpace) return false;
        return previewActiveCycleSpaceRefByRef.get(refKey) === sp.refKey;
      }).length;
      if (
        matchedStatusCount < statuses.length ||
        matchedLabelCount < labelRefKeys.length ||
        matchedProjectCount < projectRefKeys.length ||
        matchedCycleCount < cycleRefKeys.length
      ) {
        previewWarnings.push(
          `The view "${view.name}" in Space "${sp.name}" no longer filters by a status, label, project, or cycle that wasn't found.`,
        );
      }
      seenViewNames.add(view.name.toLowerCase());
      viewCount += 1;
    }
  }

  // Focus Sessions
  let previewFocusSessions = 0;
  let alreadyPresentFocusSessions = 0;
  if (plan.focusSessions?.length) {
    const existingFocusStates = loadExistingStatesById(
      core,
      "focus_sessions",
      plan.focusSessions.flatMap((fs) => (fs.originalId ? [fs.originalId] : [])),
      spaceRes.trashedSpaceIds,
      true,
    );
    const eligibleSessions = plan.focusSessions.filter((fs) => {
      if (fs.spaceRefKey && trashedSpaceRefs.has(fs.spaceRefKey)) {
        previewSkipped += 1;
        return false;
      }
      if (fs.originalId && existingFocusStates.has(fs.originalId)) {
        alreadyPresentFocusSessions += 1;
        previewSkipped += 1;
        return false;
      }
      return true;
    });
    if (eligibleSessions.length > 0) {
      if (!core.isModuleEnabled("today")) {
        previewWarnings.push(
          `Will skip ${fmtCountOf(eligibleSessions.length, "focus session")} — Today is off. Turn it on in the app, under Settings → Modules.`,
        );
        previewSkipped += eligibleSessions.length;
      } else {
        previewFocusSessions = eligibleSessions.length;
      }
    }
  }

  // Page Templates
  let previewPageTemplates = 0;
  if (plan.pageTemplates?.length) {
    const pagesMod = core.listEffectiveModules().find((m) => m.manifest.id === "pages");
    if (!pagesMod || pagesMod.globalMode === "disabled") {
      previewWarnings.push(
        `Will skip ${fmtCountOf(plan.pageTemplates.length, "page template")} — Pages is off. Turn it on in the app, under Settings → Modules.`,
      );
      previewSkipped += plan.pageTemplates.length;
    } else {
      const existingTpls = core.listUserPageTemplates();
      const existingNames = new Set(existingTpls.map((t) => t.name.trim().toLowerCase()));
      let remainingSlots = Math.max(0, MAX_USER_PAGE_TEMPLATES - existingTpls.length);
      for (const tpl of plan.pageTemplates) {
        if (existingNames.has(tpl.name.trim().toLowerCase())) continue;
        if (remainingSlots <= 0) {
          previewWarnings.push(
            `Will skip remaining page templates (${MAX_USER_PAGE_TEMPLATES}-template cap reached).`,
          );
          break;
        }
        existingNames.add(tpl.name.trim().toLowerCase());
        remainingSlots -= 1;
        if (tpl.contentMd) previewMentionTexts.push(tpl.contentMd);
        previewPageTemplates += 1;
      }
    }
  }

  // Trash notice
  const trashWarning = formatInTrashWarning(
    {
      spaces: inTrashSpaces,
      items: inTrashItems,
      pages: inTrashPages,
      habits: inTrashHabits,
    },
    true,
  );
  if (trashWarning) previewWarnings.push(trashWarning);

  // Unresolved item mentions notice
  const unresolvedItemMentions = countUnresolvedItemMentions(
    core,
    previewMentionTexts,
    itemPlan.resolvedFileItemIds,
  );
  const unresolvedWarning = formatUnresolvedMentionsWarning(unresolvedItemMentions);
  if (unresolvedWarning) previewWarnings.push(unresolvedWarning);

  // Build ordered Space routing list: existing target Spaces FIRST, then new Spaces
  const existingSpaceDestinations: WorkspaceImportSpaceDestination[] = [];
  const newSpaceDestinations: WorkspaceImportSpaceDestination[] = [];
  if (input.targetSpaceId !== undefined) {
    if (input.targetSpaceId !== null) {
      const targetSp = core.getSpace(input.targetSpaceId);
      if (targetSp) {
        existingSpaceDestinations.push({
          sourceName: targetSp.name,
          targetSpaceId: targetSp.id,
          targetName: targetSp.name,
          status: "existing",
          matchedBy: "target",
          itemCount: previewTopItems + previewSubtasks,
          ...(previewPages > 0 ? { pageCount: previewPages } : {}),
          ...(previewHabits > 0 ? { habitCount: previewHabits } : {}),
        });
      }
    }
  } else {
    for (const sp of plan.spaces) {
      const r = spaceRes.byRef.get(sp.refKey);
      if (!r || r.status === "in_trash") continue;
      const itemCount = destItemCountByRef.get(sp.refKey) ?? 0;
      const pageCount = destPageCountByRef.get(sp.refKey) ?? 0;
      const habitCount = destHabitCountByRef.get(sp.refKey) ?? 0;
      if (r.status === "existing") {
        existingSpaceDestinations.push({
          sourceName: sp.name,
          targetSpaceId: r.space.id,
          targetName: r.space.name,
          status: "existing",
          matchedBy: r.matchedBy,
          itemCount,
          ...(pageCount > 0 ? { pageCount } : {}),
          ...(habitCount > 0 ? { habitCount } : {}),
        });
      } else {
        newSpaceDestinations.push({
          sourceName: sp.name,
          targetSpaceId: null,
          targetName: sp.name,
          status: "new",
          itemCount,
          ...(pageCount > 0 ? { pageCount } : {}),
          ...(habitCount > 0 ? { habitCount } : {}),
        });
      }
    }
  }
  const spaceDestinations = [...existingSpaceDestinations, ...newSpaceDestinations];

  const hasAlreadyPresent =
    alreadyPresentItems > 0 ||
    alreadyPresentPages > 0 ||
    alreadyPresentHabits > 0 ||
    alreadyPresentHabitEntries > 0 ||
    alreadyPresentFocusSessions > 0 ||
    alreadyPresentComments > 0;

  const hasInTrash = inTrashItems > 0 || inTrashPages > 0 || inTrashHabits > 0 || inTrashSpaces > 0;
  const dueTimesNormalized = allPreviewItemsToAdd.filter(
    (entry) => entry.item.dueHadTimeOfDay,
  ).length;
  const undatedCompletedCount = allPreviewItemsToAdd.filter(
    (entry) => entry.item.undatedCompletion && entry.item.statusGroup !== "canceled",
  ).length;

  // Resolve the actual statuses each destination Space will have so preview statusHint & canceled/state warnings match commit 1-for-1
  const plannedSpaceByRef = new Map(plan.spaces.map((sp) => [sp.refKey, sp]));
  const previewStatusesCache = new Map<string, Status[]>();
  const getPreviewStatusesForScope = (
    effectiveSpaceRef: string | null,
    overrideSpaceId?: string | null,
  ): { spaceId: string | null; isNewSpace: boolean; statuses: Status[] } => {
    const existingSpaceId =
      overrideSpaceId !== undefined ? overrideSpaceId : previewResolveSpaceId(effectiveSpaceRef);
    if (existingSpaceId !== null) {
      let cached = previewStatusesCache.get(existingSpaceId);
      if (!cached) {
        cached = core.listStatuses(existingSpaceId);
        previewStatusesCache.set(existingSpaceId, cached);
      }
      return { spaceId: existingSpaceId, isNewSpace: false, statuses: cached };
    }
    if (input.targetSpaceId === undefined && effectiveSpaceRef) {
      const sp = plannedSpaceByRef.get(effectiveSpaceRef);
      if (sp) {
        const cacheKey = `new:${sp.refKey}`;
        let cached = previewStatusesCache.get(cacheKey);
        if (!cached) {
          const specs =
            sp.initialStatuses && sp.initialStatuses.length > 0
              ? sp.initialStatuses
              : SPACE_TEMPLATES[sp.template ?? "project"].statuses;
          cached = specs.map((st, idx) => ({
            id: `preview:${sp.refKey}:${idx}`,
            spaceId: cacheKey,
            group: st.group,
            name: st.name,
            color: st.color ?? statusKind(st.group).color,
            position: idx,
            isDefault: Boolean(st.isDefault),
          }));
          if (!cached.some((st) => st.isDefault && isOpenGroup(st.group))) {
            const firstOpen = cached.find((st) => isOpenGroup(st.group));
            if (firstOpen) firstOpen.isDefault = true;
          }
          previewStatusesCache.set(cacheKey, cached);
        }
        return { spaceId: null, isNewSpace: true, statuses: cached };
      }
    }
    return { spaceId: null, isNewSpace: false, statuses: [] };
  };

  const resolvePreviewStatusHint = (
    it: PlannedItem,
    isSubtask: boolean,
    effectiveSpaceRef: string | null,
    overrideSpaceId?: string | null,
  ): string | null => {
    const scope = getPreviewStatusesForScope(effectiveSpaceRef, overrideSpaceId);
    const resolvedStatus = resolveImportedItemStatus(scope.statuses, it);
    if (scope.statuses.length === 0) {
      if (resolvedStatus.effectiveCompletedAt) return "Done";
      if (resolvedStatus.needsCanceledFallbackArchive) return "Archived";
      return null;
    }
    if (resolvedStatus.needsCanceledFallbackArchive) {
      return "Archived";
    }
    const resolved =
      resolvedStatus.matchedStatus ??
      scope.statuses.find((s) => s.isDefault && isOpenGroup(s.group)) ??
      scope.statuses.find((s) => isOpenGroup(s.group)) ??
      scope.statuses[0];
    if (!resolved) return null;
    return isSubtask ? subtaskStatusName(resolved.group) : resolved.name;
  };

  // Warn when canceled items can't keep a Canceled status, or when statuses are lost without a Space
  let canceledNoSpaceCount = 0;
  let canceledNoStatusInSpaceCount = 0;
  let lostOpenStatusCount = 0;
  const lostOpenStatusNames: string[] = [];
  for (const entry of allPreviewItemsToAdd) {
    const scope = getPreviewStatusesForScope(entry.effectiveSpaceRef, entry.overrideSpaceId);
    const it = entry.item;
    const resolvedStatus = resolveImportedItemStatus(scope.statuses, it);
    if (scope.statuses.length === 0) {
      if (resolvedStatus.needsCanceledFallbackArchive) {
        canceledNoSpaceCount += 1;
      } else if (!resolvedStatus.effectiveCompletedAt && it.statusName) {
        lostOpenStatusCount += 1;
        if (
          lostOpenStatusNames.length < 4 &&
          !lostOpenStatusNames.some((n) => n.toLowerCase() === it.statusName?.toLowerCase())
        ) {
          lostOpenStatusNames.push(it.statusName);
        }
      }
    } else if (resolvedStatus.needsCanceledFallbackArchive) {
      canceledNoStatusInSpaceCount += 1;
    }
  }
  if (canceledNoSpaceCount > 0) {
    previewWarnings.push(
      canceledNoSpaceCount === 1
        ? "1 canceled item can't stay Canceled without a Space, so it will be archived instead (choose a Space to keep it Canceled)."
        : `${fmtCountOf(canceledNoSpaceCount, "canceled item")} can't stay Canceled without a Space, so they will be archived instead (choose a Space to keep them Canceled).`,
    );
  }
  if (canceledNoStatusInSpaceCount > 0) {
    previewWarnings.push(
      canceledNoStatusInSpaceCount === 1
        ? "1 canceled item will be archived because this Space has no Canceled status."
        : `${fmtCountOf(canceledNoStatusInSpaceCount, "canceled item")} will be archived because this Space has no Canceled status.`,
    );
  }
  if (lostOpenStatusCount > 0) {
    const named = lostOpenStatusNames.join(", ");
    previewWarnings.push(
      `Without a Space, ${countOf(lostOpenStatusCount, "item")} can't keep ${lostOpenStatusCount === 1 ? "its" : "their"} status (${named}). Choose a Space to keep them.`,
    );
  }

  // Warn when importing a Trello board whose name matches an existing Space (second copies!)
  if (plan.detectedFormat === "trello_json" && input.targetSpaceId === undefined) {
    for (const sp of plan.spaces) {
      const r = spaceRes.byRef.get(sp.refKey);
      if (r?.status !== "existing") continue;
      const existingTitles = new Set(
        core
          .listItems({
            spaceId: r.space.id,
            includeCompleted: true,
            includeArchived: true,
            limit: 1000,
          })
          .map((item) => item.title.trim().toLowerCase()),
      );
      const matchingCards = allPreviewItemsToAdd.filter(
        (entry) =>
          !entry.item.parentRefKey &&
          entry.effectiveSpaceRef === sp.refKey &&
          existingTitles.has(entry.item.title.trim().toLowerCase()),
      ).length;
      previewWarnings.push(
        matchingCards > 0
          ? `A Space named "${r.space.name}" is already here, and ${fmtCountOf(matchingCards, "card")} already match items in it. Importing again will add second copies.`
          : `A Space named "${r.space.name}" is already here. Importing the same board again will add second copies.`,
      );
    }
  }

  return {
    detectedFormat: plan.detectedFormat,
    counts: {
      spacesToCreate: spacesToCreate.length,
      labelsToCreate: labelsToCreate.length,
      ...(previewFieldDefs > 0 ? { fieldDefinitions: previewFieldDefs } : {}),
      ...(previewProjects > 0 ? { projects: previewProjects } : {}),
      ...(previewCycles > 0 ? { cycles: previewCycles } : {}),
      items: previewTopItems,
      subtasks: previewSubtasks,
      pages: previewPages,
      ...(previewPageTemplates > 0 ? { pageTemplates: previewPageTemplates } : {}),
      habits: previewHabits,
      ...(previewHabitEntries > 0 ? { habitEntries: previewHabitEntries } : {}),
      ...(previewFocusSessions > 0 ? { focusSessions: previewFocusSessions } : {}),
      ...(previewComments > 0 ? { comments: previewComments } : {}),
      skipped: previewSkipped,
    },
    inFile: {
      spaces: plan.inFile.spaces,
      labels: plan.inFile.labels,
      ...(plan.inFile.fieldDefinitions > 0
        ? { fieldDefinitions: plan.inFile.fieldDefinitions }
        : {}),
      ...((plan.inFile.projects ?? 0) > 0 ? { projects: plan.inFile.projects } : {}),
      ...(plan.inFile.cycles > 0 ? { cycles: plan.inFile.cycles } : {}),
      items: plan.inFile.items,
      pages: plan.inFile.pages,
      ...(plan.inFile.pageTemplates > 0 ? { pageTemplates: plan.inFile.pageTemplates } : {}),
      habits: plan.inFile.habits,
      ...(plan.inFile.habitEntries > 0 ? { habitEntries: plan.inFile.habitEntries } : {}),
      ...(plan.inFile.focusSessions > 0 ? { focusSessions: plan.inFile.focusSessions } : {}),
      ...(plan.inFile.comments > 0 ? { comments: plan.inFile.comments } : {}),
    },
    ...(hasAlreadyPresent
      ? {
          alreadyPresent: {
            items: alreadyPresentItems,
            pages: alreadyPresentPages,
            habits: alreadyPresentHabits,
            ...(alreadyPresentHabitEntries > 0 ? { habitEntries: alreadyPresentHabitEntries } : {}),
            ...(alreadyPresentFocusSessions > 0
              ? { focusSessions: alreadyPresentFocusSessions }
              : {}),
            ...(alreadyPresentComments > 0 ? { comments: alreadyPresentComments } : {}),
          },
        }
      : {}),
    ...(hasInTrash
      ? {
          inTrash: {
            items: inTrashItems,
            pages: inTrashPages,
            habits: inTrashHabits,
            ...(inTrashSpaces > 0 ? { spaces: inTrashSpaces } : {}),
          },
        }
      : {}),
    ...(spaceDestinations.length > 0 ? { spaceDestinations } : {}),
    ...(plan.truncated ? { truncated: true } : {}),
    ...(unresolvedItemMentions > 0 ? { unresolvedItemMentions } : {}),
    ...(dueTimesNormalized > 0 ? { dueTimesNormalized } : {}),
    ...(undatedCompletedCount > 0 ? { undatedCompletedCount } : {}),
    ...(plan.skippedSummary ? { skippedSummary: plan.skippedSummary } : {}),
    ...(plan.suggestedSpaceName ? { suggestedSpaceName: plan.suggestedSpaceName } : {}),
    spaceNames: spacesToCreate.map((s) => s.name),
    labelNames: labelsToCreate.map((l) => l.name),
    ...(previewFieldNames.length > 0 ? { fieldNames: previewFieldNames } : {}),
    sampleItems: previewItemsToAdd.map(
      ({ item: it, isSubtask, effectiveSpaceRef, overrideSpaceId }) => ({
        title: it.title,
        priority: it.priority,
        statusHint: resolvePreviewStatusHint(it, isSubtask, effectiveSpaceRef, overrideSpaceId),
        scheduledFor: it.scheduledFor,
        dueAt: it.dueAt,
        completed: Boolean(it.completedAt),
        labels: it.labelRefKeys
          .map((rk) => labelNameByRef.get(rk))
          .filter((n): n is string => Boolean(n)),
        isSubtask,
      }),
    ),
    warnings: [...plan.lossWarnings, ...previewWarnings],
  };
}

/**
 * Atomically imports Spaces, Labels, Items (parents then subtasks), Pages, and Habits
 * in ONE SQLite transaction and ONE reversible Undo/Redo batch.
 * Strictly human-only (agents cannot trigger bulk workspace imports).
 */
export function commitWorkspaceImport(
  core: B4WorkCore,
  input: WorkspaceImportInput,
  options: MutationOptions & { limits?: ImportLimits } = {},
): WorkspaceImportCommitResult {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Agents cannot commit bulk workspace imports");
  }

  const plan = buildPlan(core, input, options.limits);
  const batchId = `import-${randomUUID()}`;
  const batchOpts: MutationOptions = {
    actor: options.actor,
    threadId: options.threadId,
    humanApproved: options.humanApproved,
    batchId,
  };

  const warnings = [...plan.warnings];
  let skipped = plan.skipped;
  let createdSpaces = 0;
  let createdLabels = 0;
  let createdFieldDefs = 0;
  let createdProjects = 0;
  let createdCycles = 0;
  let createdTopItems = 0;
  let createdSubtasks = 0;
  let createdPages = 0;
  let createdPageTemplates = 0;
  let createdHabits = 0;
  let createdHabitEntries = 0;
  let createdFocusSessions = 0;
  let createdComments = 0;

  let inTrashSpaces = 0;
  let inTrashItems = 0;
  let inTrashPages = 0;
  let inTrashHabits = 0;

  core.runInTransaction(() => {
    const spaceRes = resolvePlannedSpaces(core, plan.spaces);
    const spaceRefToId = new Map<string, string>();
    const trashedSpaceRefs = new Set<string>();
    const spaceStatusesById = new Map<string, Status[]>();

    for (const sp of core.listSpaces()) {
      spaceStatusesById.set(sp.id, core.listStatuses(sp.id));
    }

    // 1. Spaces (ID first -> case-insensitive display name, 1-to-1, NEVER by slug alone!)
    for (const sp of plan.spaces) {
      const resolved = spaceRes.byRef.get(sp.refKey);
      if (!resolved) continue;
      if (resolved.status === "existing") {
        spaceRefToId.set(sp.refKey, resolved.space.id);
      } else if (resolved.status === "in_trash") {
        trashedSpaceRefs.add(sp.refKey);
        inTrashSpaces += 1;
        skipped += 1;
      } else {
        const hasImportedActiveList =
          input.targetSpaceId === undefined &&
          (plan.projects ?? []).some((p) => p.spaceRefKey === sp.refKey && !p.archivedAt);
        const res = core.createSpace(
          {
            ...(resolved.createWithId ? { id: resolved.createWithId } : {}),
            name: sp.name,
            description: sp.description,
            ...(sp.icon ? { icon: sp.icon } : {}),
            color: sp.color,
            template: sp.template,
            ...(!hasImportedActiveList && sp.targetDate ? { targetDate: sp.targetDate } : {}),
          },
          {
            ...batchOpts,
            ...(hasImportedActiveList ? { skipDefaultList: true } : {}),
            ...(sp.initialStatuses && sp.initialStatuses.length > 0
              ? { initialStatuses: sp.initialStatuses }
              : {}),
          },
        );
        if (sp.archivedAt) {
          core.updateSpace(res.space.id, { archivedAt: sp.archivedAt }, batchOpts);
        }
        spaceRefToId.set(sp.refKey, res.space.id);
        spaceStatusesById.set(res.space.id, res.statuses);
        createdSpaces += 1;
      }
    }

    const resolveTargetSpaceId = (spaceRefKey: string | null): string | null => {
      if (input.targetSpaceId !== undefined) return input.targetSpaceId;
      if (spaceRefKey) return spaceRefToId.get(spaceRefKey) ?? null;
      return null;
    };

    // 2. Labels
    const existingLabels = core.listLabels();
    const labelByScopeAndName = new Map<string, string>();
    for (const lbl of existingLabels) {
      labelByScopeAndName.set(
        `${lbl.spaceId ?? "__global__"}::${normalizeLabelName(lbl.name)}`,
        lbl.id,
      );
    }

    const labelRefToId = new Map<string, string>();
    for (const lbl of plan.labels) {
      if (lbl.spaceRefKey && trashedSpaceRefs.has(lbl.spaceRefKey)) {
        skipped += 1;
        continue;
      }
      const targetSpaceId = resolveTargetSpaceId(lbl.spaceRefKey);
      const scopeKey = `${targetSpaceId ?? "__global__"}::${normalizeLabelName(lbl.name)}`;
      const existingId = labelByScopeAndName.get(scopeKey);
      if (existingId) {
        labelRefToId.set(lbl.refKey, existingId);
      } else {
        const created = core.createLabel(
          {
            spaceId: targetSpaceId,
            name: lbl.name,
            color: lbl.color,
          },
          batchOpts,
        );
        labelByScopeAndName.set(scopeKey, created.id);
        labelRefToId.set(lbl.refKey, created.id);
        createdLabels += 1;
      }
    }

    // Pre-resolve item IDs BEFORE custom fields, Space item templates, items, comments, pages, and
    // page templates so ID collisions get fresh UUIDs, custom field planning matches commit items
    // 1-for-1, and all item mentions across imported texts rewrite cleanly!
    const existingItemRecords = loadExistingItemsById(
      core,
      plan.items.flatMap((it) => (it.originalId ? [it.originalId] : [])),
      spaceRes.trashedSpaceIds,
    );
    const itemPlan = planItemIdResolutions(plan.items, trashedSpaceRefs, existingItemRecords);
    const rewriteMentions = (text: string): string =>
      itemPlan.remappedItemIds.size === 0
        ? text
        : rewriteItemMentionIds(text, itemPlan.remappedItemIds, itemPlan.resolvedFileItemIds)
            .content;
    const importedMentionTexts: string[] = [];

    const resolveCommitCustomFieldScope = (spaceId: string | null): ImportCustomFieldScope => {
      if (spaceId === null) {
        return {
          scopeKey: "__global__",
          spaceId: null,
          spaceName: "No Space",
          customFieldsEnabled: false,
        };
      }
      const sp = core.getSpace(spaceId);
      return {
        scopeKey: spaceId,
        spaceId,
        spaceName: sp?.name ?? "Space",
        customFieldsEnabled: core.isModuleEnabled("custom_fields", spaceId),
      };
    };
    const preItemRefToSpaceId = new Map<string, string | null>();
    const commitItemsToAdd: Array<{ item: PlannedItem; scope: ImportCustomFieldScope }> = [];
    for (const it of plan.items) {
      const res = itemPlan.byRef.get(it.refKey);
      if (!res || res.action === "skip_trash") continue;
      if (res.action === "already_present") {
        preItemRefToSpaceId.set(it.refKey, res.existingSpaceId);
        continue;
      }
      const spaceId =
        it.parentRefKey && preItemRefToSpaceId.has(it.parentRefKey)
          ? (preItemRefToSpaceId.get(it.parentRefKey) ?? null)
          : resolveTargetSpaceId(it.spaceRefKey);
      preItemRefToSpaceId.set(it.refKey, spaceId);
      commitItemsToAdd.push({ item: it, scope: resolveCommitCustomFieldScope(spaceId) });
    }

    // 2b. Space Custom Field Definitions (resolved by name + kind BEFORE Space settings & requests!)
    const customFieldPlan = planImportCustomFields({
      core,
      plan,
      targetSpaceId: input.targetSpaceId,
      trashedSpaceRefs,
      itemsToAdd: commitItemsToAdd,
      resolveSpaceRefScope: (refKey) => resolveCommitCustomFieldScope(resolveTargetSpaceId(refKey)),
      isPreview: false,
    });
    warnings.push(...customFieldPlan.warnings);
    for (const fd of customFieldPlan.fieldsToCreate) {
      if (!fd.spaceId) continue;
      core.createFieldDefinition(
        {
          spaceId: fd.spaceId,
          key: fd.key,
          label: fd.label,
          type: fd.type,
          options: fd.options,
        },
        batchOpts,
      );
      createdFieldDefs += 1;
    }

    // 2c-a. Space Projects (ID-preserving & deduplicated by ID or name in Space) — created before
    // Space settings so imported Saved Views can remap `projectIds` cleanly!
    const projectRefToInfo = new Map<string, { id: string; spaceId: string }>();
    if (plan.projects?.length) {
      const existingProjectStates = loadExistingStatesById(
        core,
        "projects",
        plan.projects.flatMap((p) => (p.originalId ? [p.originalId] : [])),
        spaceRes.trashedSpaceIds,
        true,
      );
      const existingProjectByKey = new Map<string, string>();
      const loadedProjSpaces = new Set<string>();
      const usedProjectIds = new Set<string>();

      for (const proj of plan.projects) {
        if (proj.spaceRefKey && trashedSpaceRefs.has(proj.spaceRefKey)) {
          skipped += 1;
          continue;
        }
        if (proj.originalId) {
          const existing = existingProjectStates.get(proj.originalId);
          if (existing) {
            if (existing.state === "active" && existing.spaceId) {
              projectRefToInfo.set(proj.refKey, { id: proj.originalId, spaceId: existing.spaceId });
            }
            skipped += 1;
            continue;
          }
        }
        const targetSpaceId = resolveTargetSpaceId(proj.spaceRefKey);
        if (!targetSpaceId) {
          warnings.push(`Skipped project "${proj.name}": target Space could not be resolved.`);
          skipped += 1;
          continue;
        }
        if (!loadedProjSpaces.has(targetSpaceId)) {
          loadedProjSpaces.add(targetSpaceId);
          for (const existing of core.listProjects(targetSpaceId, { includeArchived: true })) {
            existingProjectByKey.set(
              `${targetSpaceId}::${existing.name.trim().toLowerCase()}`,
              existing.id,
            );
          }
        }
        const dedupKey = `${targetSpaceId}::${proj.name.trim().toLowerCase()}`;
        const existingId = existingProjectByKey.get(dedupKey);
        if (existingId) {
          projectRefToInfo.set(proj.refKey, { id: existingId, spaceId: targetSpaceId });
        } else {
          const createId =
            proj.originalId && !usedProjectIds.has(proj.originalId) ? proj.originalId : undefined;
          const createdProject = core.createProject(
            {
              ...(createId ? { id: createId } : {}),
              spaceId: targetSpaceId,
              name: proj.name,
              description: proj.description,
              ...(proj.color ? { color: proj.color } : {}),
              ...(proj.kind ? { kind: proj.kind } : {}),
              ...(proj.status ? { status: proj.status } : {}),
              ...(proj.targetDate !== undefined ? { targetDate: proj.targetDate } : {}),
              ...(proj.position ? { position: proj.position } : {}),
            },
            batchOpts,
          );
          if (proj.archivedAt) {
            core.updateProject(createdProject.id, { archivedAt: proj.archivedAt }, batchOpts);
          }
          usedProjectIds.add(createdProject.id);
          existingProjectByKey.set(dedupKey, createdProject.id);
          projectRefToInfo.set(proj.refKey, { id: createdProject.id, spaceId: targetSpaceId });
          createdProjects += 1;
        }
      }
    }

    // Ensure every newly created Space has at least one active List even if imported lists were skipped.
    for (const spId of spaceRefToId.values()) {
      const liveSpace = core.getSpace(spId);
      if (!liveSpace) continue;
      const activeLists = core.listProjects(spId, { includeArchived: false });
      if (activeLists.length === 0) {
        core.createProject(
          {
            spaceId: spId,
            name: DEFAULT_LIST_NAME,
            color: liveSpace.color,
            kind: "list",
          },
          batchOpts,
        );
      }
    }

    // 2c-b. Space Focus Cycles (module-gated, ID-preserving, & deduplicated by ID or name + date window)
    // Created BEFORE Space settings so imported Saved Views can remap `cycleIds` cleanly!
    const cycleRefToInfo = new Map<string, { id: string; spaceId: string }>();
    if (plan.cycles?.length) {
      const existingCycleStates = loadExistingStatesById(
        core,
        "cycles",
        plan.cycles.flatMap((c) => (c.originalId ? [c.originalId] : [])),
        spaceRes.trashedSpaceIds,
        true,
      );
      const existingCycleByKey = new Map<string, string>();
      const loadedSpaces = new Set<string>();
      const skippedDisabledCycleNames: string[] = [];
      const usedCycleIds = new Set<string>();

      for (const cyc of plan.cycles) {
        if (cyc.spaceRefKey && trashedSpaceRefs.has(cyc.spaceRefKey)) {
          skipped += 1;
          continue;
        }
        if (cyc.originalId) {
          const existing = existingCycleStates.get(cyc.originalId);
          if (existing) {
            if (existing.state === "active" && existing.spaceId) {
              cycleRefToInfo.set(cyc.refKey, { id: cyc.originalId, spaceId: existing.spaceId });
            }
            skipped += 1;
            continue;
          }
        }
        const targetSpaceId = resolveTargetSpaceId(cyc.spaceRefKey);
        if (!targetSpaceId) {
          warnings.push(`Skipped cycle "${cyc.name}": target Space could not be resolved.`);
          skipped += 1;
          continue;
        }
        if (!core.isModuleEnabled("cycles", targetSpaceId)) {
          skippedDisabledCycleNames.push(cyc.name);
          skipped += 1;
          continue;
        }
        if (!loadedSpaces.has(targetSpaceId)) {
          loadedSpaces.add(targetSpaceId);
          for (const existing of core.listCyclesWithProgress(targetSpaceId)) {
            existingCycleByKey.set(
              `${targetSpaceId}::${existing.cycle.name.trim().toLowerCase()}::${existing.cycle.startDate}::${existing.cycle.endDate}`,
              existing.cycle.id,
            );
          }
        }
        const dedupKey = `${targetSpaceId}::${cyc.name.trim().toLowerCase()}::${cyc.startDate}::${cyc.endDate}`;
        const existingId = existingCycleByKey.get(dedupKey);
        if (existingId) {
          cycleRefToInfo.set(cyc.refKey, { id: existingId, spaceId: targetSpaceId });
        } else {
          const createId =
            cyc.originalId && !usedCycleIds.has(cyc.originalId) ? cyc.originalId : undefined;
          const createdCycle = core.createCycle(
            {
              ...(createId ? { id: createId } : {}),
              spaceId: targetSpaceId,
              name: cyc.name,
              description: cyc.description,
              startDate: cyc.startDate,
              endDate: cyc.endDate,
              status: cyc.status,
              ...(cyc.finishedSummary ? { finishedSummary: cyc.finishedSummary } : {}),
            },
            batchOpts,
          );
          usedCycleIds.add(createdCycle.id);
          existingCycleByKey.set(dedupKey, createdCycle.id);
          cycleRefToInfo.set(cyc.refKey, { id: createdCycle.id, spaceId: targetSpaceId });
          createdCycles += 1;
        }
      }
      pushGroupedSkipWarning(
        warnings,
        skippedDisabledCycleNames,
        (name) =>
          `Skipped cycle "${name}" — Cycles is off there. Turn it on in the app, under Settings → Modules.`,
        (count) =>
          `Skipped ${fmtCountOf(count, "cycle")} — Cycles is off there. Turn it on in the app, under Settings → Modules.`,
      );
    }

    // 2c-c. Restore Space settings (`itemTemplates`, `savedViews`, `agentInstructions`, `targetDate`, & `requests`)
    // with remapped label IDs, project IDs, cycle IDs, and custom field keys
    for (const sp of plan.spaces) {
      if (
        !sp.rawItemTemplates?.length &&
        !sp.savedViews?.length &&
        !sp.agentInstructions &&
        !sp.targetDate &&
        !sp.requests
      ) {
        continue;
      }
      const targetSpaceId = spaceRefToId.get(sp.refKey);
      if (!targetSpaceId) continue;
      const liveSpace = core.getSpace(targetSpaceId);
      if (!liveSpace) continue;

      const nextSettings: Record<string, unknown> = {};
      let settingsChanged = false;

      if (sp.rawItemTemplates?.length) {
        const existingTemplates: SpaceItemTemplate[] = Array.isArray(
          liveSpace.settings.itemTemplates,
        )
          ? (liveSpace.settings.itemTemplates as SpaceItemTemplate[])
          : [];
        const mergedTemplates: SpaceItemTemplate[] = [...existingTemplates];
        const seenIds = new Set(existingTemplates.map((t) => t.id));
        const seenNames = new Set(existingTemplates.map((t) => t.name.trim().toLowerCase()));

        for (const rawTpl of sp.rawItemTemplates) {
          if (!rawTpl || typeof rawTpl !== "object") continue;
          const tplObj = rawTpl as Record<string, unknown>;
          const refKeys = Array.isArray(tplObj._labelRefKeys)
            ? (tplObj._labelRefKeys as string[])
            : [];
          const remappedLabelIds: string[] = [];
          for (const rk of refKeys) {
            const lid = labelRefToId.get(rk);
            if (!lid) continue;
            const lbl = core.getLabel(lid);
            if (lbl && (lbl.spaceId === null || lbl.spaceId === targetSpaceId)) {
              if (!remappedLabelIds.includes(lid)) remappedLabelIds.push(lid);
            }
          }
          const candidateId =
            typeof tplObj.id === "string" && tplObj.id.trim() && !seenIds.has(tplObj.id)
              ? tplObj.id
              : randomUUID();
          const rawDesc =
            typeof tplObj.description === "string" ? cleanText(tplObj.description) : "";
          const rawSubtasks = Array.isArray(tplObj.subtasks)
            ? tplObj.subtasks
                .filter((s): s is string => typeof s === "string")
                .map((s) => sanitizeImportedLine(s))
            : undefined;
          const sanitizedSubtasks = Array.isArray(tplObj.subtasks)
            ? tplObj.subtasks.map((s) =>
                typeof s === "string" ? rewriteMentions(sanitizeImportedLine(s)) : s,
              )
            : undefined;
          const parsedTpl = SpaceItemTemplateSchema.safeParse({
            ...tplObj,
            ...(typeof tplObj.name === "string" ? { name: sanitizeImportedLine(tplObj.name) } : {}),
            ...(typeof tplObj.title === "string"
              ? { title: sanitizeImportedLine(tplObj.title) }
              : {}),
            ...(typeof tplObj.waitingNote === "string"
              ? { waitingNote: cleanLine(tplObj.waitingNote) || null }
              : {}),
            id: candidateId,
            ...(typeof tplObj.description === "string"
              ? { description: rewriteMentions(rawDesc) }
              : {}),
            ...(sanitizedSubtasks ? { subtasks: sanitizedSubtasks } : {}),
            labelIds: remappedLabelIds.slice(0, 20),
          });
          if (!parsedTpl.success) {
            warnings.push(`Skipped invalid item template in Space "${sp.name}".`);
            continue;
          }
          if (seenNames.has(parsedTpl.data.name.trim().toLowerCase())) continue;
          if (mergedTemplates.length >= 20) {
            warnings.push(`Truncated item templates in Space "${sp.name}" to 20 maximum.`);
            break;
          }
          if (rawDesc) importedMentionTexts.push(rawDesc);
          if (rawSubtasks) {
            for (const sub of rawSubtasks) if (sub) importedMentionTexts.push(sub);
          }
          seenIds.add(parsedTpl.data.id);
          seenNames.add(parsedTpl.data.name.trim().toLowerCase());
          mergedTemplates.push(parsedTpl.data);
          settingsChanged = true;
        }
        if (settingsChanged) {
          nextSettings.itemTemplates = mergedTemplates;
        }
      }

      if (sp.savedViews?.length) {
        const mergedViews = readSavedViews(liveSpace.settings);
        const seenViewIds = new Set(mergedViews.map((v) => v.id));
        const seenViewNames = new Set(mergedViews.map((v) => v.name.toLowerCase()));
        const dstStatuses = spaceStatusesById.get(targetSpaceId) ?? [];
        const cyclesEnabled = core.isModuleEnabled("cycles", targetSpaceId);

        for (const {
          view,
          statuses,
          labelRefKeys,
          projectRefKeys = [],
          cycleRefKeys = [],
        } of sp.savedViews) {
          if (seenViewNames.has(view.name.toLowerCase())) continue;
          if (mergedViews.length >= MAX_SPACE_SAVED_VIEWS) {
            warnings.push(
              `Truncated saved views in Space "${sp.name}" to ${MAX_SPACE_SAVED_VIEWS} maximum.`,
            );
            break;
          }
          const statusIds = statuses.flatMap((st) => {
            const id = st ? matchSpaceStatus(dstStatuses, st.name, st.group) : null;
            return id ? [id] : [];
          });
          const labelIds = labelRefKeys.flatMap((refKey) => {
            const label = refKey ? core.getLabel(labelRefToId.get(refKey) ?? "") : null;
            const fits = label && (label.spaceId === null || label.spaceId === targetSpaceId);
            return fits ? [label.id] : [];
          });
          const projectIds = projectRefKeys.flatMap((refKey) => {
            if (refKey === "none") return ["none"];
            const info = refKey ? projectRefToInfo.get(refKey) : undefined;
            return info && info.spaceId === targetSpaceId ? [info.id] : [];
          });
          const cycleIds = cycleRefKeys.flatMap((refKey) => {
            if (refKey === ACTIVE_CYCLE_FILTER || refKey === NO_CYCLE_FILTER) return [refKey];
            if (!cyclesEnabled) return [];
            const info = refKey ? cycleRefToInfo.get(refKey) : undefined;
            return info && info.spaceId === targetSpaceId ? [info.id] : [];
          });
          if (
            statusIds.length < statuses.length ||
            labelIds.length < labelRefKeys.length ||
            projectIds.length < projectRefKeys.length ||
            cycleIds.length < cycleRefKeys.length
          ) {
            warnings.push(
              `The view "${view.name}" in Space "${sp.name}" no longer filters by a status, label, project, or cycle that wasn't found.`,
            );
          }
          const id = seenViewIds.has(view.id) ? randomUUID() : view.id;
          seenViewIds.add(id);
          seenViewNames.add(view.name.toLowerCase());
          mergedViews.push({
            ...view,
            id,
            statusIds: [...new Set(statusIds)],
            labelIds: [...new Set(labelIds)],
            projectIds: [...new Set(projectIds)],
            cycleIds: [...new Set(cycleIds)],
          });
          nextSettings.savedViews = mergedViews;
          settingsChanged = true;
        }
      }

      if (sp.agentInstructions && !readSpaceAgentInstructions(liveSpace.settings)) {
        nextSettings.agentInstructions = sp.agentInstructions;
        settingsChanged = true;
      }

      if (sp.targetDate && isProjectSpace(liveSpace) && !readSpaceTargetDate(liveSpace.settings)) {
        nextSettings.targetDate = sp.targetDate;
        settingsChanged = true;
      }

      if (sp.requests && liveSpace.settings.requests === undefined) {
        const remapRequestRole = (
          role: keyof RequestFields,
          sourceKey: string | undefined,
        ): string | undefined => {
          if (!sourceKey) return undefined;
          const res = customFieldPlan.resolutionByTargetAndSource.get(
            `${targetSpaceId}::${sp.refKey}::${sourceKey}`,
          );
          if (res?.status !== "ok" || res.type !== REQUEST_FIELD_TYPES[role]) return undefined;
          return res.targetKey;
        };
        const mappedArrived = remapRequestRole("arrived", sp.requests.arrived);
        if (mappedArrived) {
          const candidateRequests: Record<string, string> = { arrived: mappedArrived };
          const leadDays = remapRequestRole("leadDays", sp.requests.leadDays);
          const target = remapRequestRole("target", sp.requests.target);
          const lastArrived = remapRequestRole("lastArrived", sp.requests.lastArrived);
          if (leadDays) candidateRequests.leadDays = leadDays;
          if (target) candidateRequests.target = target;
          if (lastArrived) candidateRequests.lastArrived = lastArrived;
          const parsedRequests = RequestFieldsSchema.safeParse(candidateRequests);
          if (parsedRequests.success) {
            nextSettings.requests = parsedRequests.data;
            settingsChanged = true;
          }
        }
      }

      if (settingsChanged) {
        core.updateSpace(targetSpaceId, { settings: nextSettings }, batchOpts);
      }
    }

    // 3 & 4. Items (strictly topological: parent items first, then subtasks; preserves free IDs & remaps collisions)
    const plannedFinalItemIdByRef = new Map<string, string>();
    for (const [refKey, res] of itemPlan.byRef.entries()) {
      if (res.action === "create") plannedFinalItemIdByRef.set(refKey, res.assignedId);
      else if (res.action === "already_present") {
        plannedFinalItemIdByRef.set(refKey, res.existingId);
      }
    }
    const itemRefToId = new Map<string, string>();
    const itemRefToSpaceId = new Map<string, string | null>();
    const createdItemRefs = new Set<string>();
    let commitCanceledNoSpaceCount = 0;
    let commitCanceledNoStatusInSpaceCount = 0;

    for (const it of plan.items) {
      const res = itemPlan.byRef.get(it.refKey);
      if (!res || res.action === "skip_trash") {
        inTrashItems += 1;
        skipped += 1;
        continue;
      }
      if (res.action === "already_present") {
        skipped += 1;
        itemRefToId.set(it.refKey, res.existingId);
        itemRefToSpaceId.set(it.refKey, res.existingSpaceId);
        continue;
      }

      const parentId = it.parentRefKey ? (itemRefToId.get(it.parentRefKey) ?? null) : null;
      // Subtasks inherit their parent's resolved Space so Space integrity always holds
      const spaceId =
        parentId && it.parentRefKey && itemRefToSpaceId.has(it.parentRefKey)
          ? (itemRefToSpaceId.get(it.parentRefKey) ?? null)
          : resolveTargetSpaceId(it.spaceRefKey);

      const statuses = spaceId ? (spaceStatusesById.get(spaceId) ?? []) : [];
      const { statusId, effectiveCompletedAt, needsCanceledFallbackArchive } =
        resolveImportedItemStatus(statuses, it);
      if (needsCanceledFallbackArchive) {
        if (spaceId === null) commitCanceledNoSpaceCount += 1;
        else commitCanceledNoStatusInSpaceCount += 1;
      }
      const effectiveArchivedAt =
        it.archivedAt ?? (needsCanceledFallbackArchive ? core.nowIso() : null);

      // Only attach labels that belong to this item's Space or Global
      const validLabelIds: string[] = [];
      for (const lrk of it.labelRefKeys) {
        const lid = labelRefToId.get(lrk);
        if (!lid) continue;
        const lblObj = core.getLabel(lid);
        if (lblObj && (lblObj.spaceId === null || lblObj.spaceId === spaceId)) {
          if (!validLabelIds.includes(lid)) validLabelIds.push(lid);
        }
      }

      const mappedProject = it.projectRefKey ? projectRefToInfo.get(it.projectRefKey) : undefined;
      const validProjectId =
        mappedProject && spaceId !== null && mappedProject.spaceId === spaceId
          ? mappedProject.id
          : null;

      const mappedCycle = it.cycleRefKey ? cycleRefToInfo.get(it.cycleRefKey) : undefined;
      const validCycleId =
        mappedCycle &&
        spaceId !== null &&
        mappedCycle.spaceId === spaceId &&
        core.isModuleEnabled("cycles", spaceId)
          ? mappedCycle.id
          : null;

      if (it.description) importedMentionTexts.push(it.description);

      const remappedFields = customFieldPlan.remappedFieldsByItemRef.get(it.refKey);
      const initialMeta: Record<string, unknown> = {};
      if (it.links && it.links.length > 0) initialMeta.links = it.links;
      if (it.undatedCompletion && effectiveCompletedAt) initialMeta.undatedCompletion = true;
      if (needsCanceledFallbackArchive) initialMeta.canceledStatusFallback = true;
      if (it.endDate && it.scheduledFor && it.endDate >= it.scheduledFor) {
        initialMeta.endDate = it.endDate;
      }
      if (it.endTime) initialMeta.endTime = it.endTime;
      if (it.recurrenceAnchorDay !== undefined && !(effectiveCompletedAt && it.repeatRule)) {
        initialMeta.recurrenceAnchorDay = it.recurrenceAnchorDay;
      }
      if (it.requestOn) initialMeta.requestOn = it.requestOn;
      const mappedSeriesId = it.recurrenceSeriesRefKey
        ? (itemRefToId.get(it.recurrenceSeriesRefKey) ??
          plannedFinalItemIdByRef.get(it.recurrenceSeriesRefKey))
        : it.recurrenceSeriesRawId;
      if (mappedSeriesId) initialMeta.recurrenceSeriesId = mappedSeriesId;
      const mappedSpawnedFromId = it.spawnedFromRefKey
        ? (itemRefToId.get(it.spawnedFromRefKey) ??
          plannedFinalItemIdByRef.get(it.spawnedFromRefKey))
        : undefined;
      if (mappedSpawnedFromId && mappedSpawnedFromId !== res.assignedId) {
        initialMeta.spawnedFromItemId = mappedSpawnedFromId;
      }

      const defaultItemType: "task" | "intake" =
        spaceId === null &&
        !it.scheduledFor &&
        !parentId &&
        !effectiveCompletedAt &&
        !effectiveArchivedAt
          ? "intake"
          : "task";
      const effectiveItemType: "task" | "intake" | "goal" =
        it.itemType === "goal"
          ? "goal"
          : it.itemType === "task"
            ? "task"
            : it.itemType === "intake"
              ? spaceId === null &&
                !it.scheduledFor &&
                !parentId &&
                !effectiveCompletedAt &&
                !effectiveArchivedAt &&
                it.waitingOn !== "date"
                ? "intake"
                : "task"
              : defaultItemType;

      const created = core.createItem(
        {
          id: res.assignedId,
          spaceId,
          parentId,
          ...(validProjectId ? { projectId: validProjectId } : {}),
          cycleId: validCycleId,
          type: effectiveItemType,
          title: it.title,
          description: rewriteMentions(it.description),
          statusId,
          priority: it.priority,
          labelIds: validLabelIds,
          scheduledFor: it.scheduledFor,
          ...(it.startTime ? { startTime: it.startTime } : {}),
          dueAt: it.dueAt,
          estimatedMinutes: it.estimatedMinutes ?? null,
          daySlot: it.daySlot ?? null,
          ...(parentId && it.siblingPosition ? { siblingPosition: it.siblingPosition } : {}),
          // Set repeatRule on create ONLY for open items; for already-completed items we attach it
          // AFTER applying historical completedAt so recurring auto-spawn never fires!
          repeatRule: effectiveCompletedAt ? null : it.repeatRule,
          fields:
            remappedFields && Object.keys(remappedFields).length > 0 ? remappedFields : undefined,
          meta: Object.keys(initialMeta).length > 0 ? initialMeta : undefined,
          waitingOn: it.waitingOn,
          waitingNote: it.waitingNote,
          // Always strip externalRef & keep user source so imports never collide with synced connectors!
          source: "user",
          externalRef: null,
        },
        batchOpts,
      );

      // Preserve exact historical completedAt (even when Space status mapped to done and defaulted to nowIso!)
      // and preserve archivedAt cleanly under the same reversible batchId!
      // Canceled items always have effectiveCompletedAt: null so they stay Canceled with completedAt: null.
      const postPatch: {
        statusId?: string | null;
        completedAt?: string;
        archivedAt?: string;
        meta?: Record<string, unknown>;
      } = {};
      if (effectiveCompletedAt && created.completedAt !== effectiveCompletedAt) {
        postPatch.completedAt = effectiveCompletedAt;
        if (created.statusId !== null) {
          postPatch.statusId = created.statusId;
        }
        if (it.undatedCompletion) {
          postPatch.meta = { ...created.meta, undatedCompletion: true };
        }
      }
      if (effectiveArchivedAt) {
        postPatch.archivedAt = effectiveArchivedAt;
      }
      if (Object.keys(postPatch).length > 0) {
        core.updateItem(created.id, postPatch, batchOpts);
      }

      // Attach repeatRule to already-completed items in a second patch after completedAt is stored
      // so `transitionedToDone` is false and zero duplicate recurring occurrences spawn!
      if (effectiveCompletedAt && it.repeatRule) {
        const updatedWithRepeat = core.updateItem(
          created.id,
          { repeatRule: it.repeatRule },
          batchOpts,
        );
        if (it.recurrenceAnchorDay !== undefined) {
          core.updateItem(
            created.id,
            { meta: { ...updatedWithRepeat.meta, recurrenceAnchorDay: it.recurrenceAnchorDay } },
            batchOpts,
          );
        }
      }

      createdItemRefs.add(it.refKey);
      itemRefToId.set(it.refKey, created.id);
      itemRefToSpaceId.set(it.refKey, spaceId);
      if (parentId) createdSubtasks += 1;
      else createdTopItems += 1;
    }

    if (commitCanceledNoSpaceCount > 0) {
      warnings.push(
        commitCanceledNoSpaceCount === 1
          ? "1 canceled item couldn't stay Canceled without a Space, so it was archived instead."
          : `${fmtCountOf(commitCanceledNoSpaceCount, "canceled item")} couldn't stay Canceled without a Space, so they were archived instead.`,
      );
    }
    if (commitCanceledNoStatusInSpaceCount > 0) {
      warnings.push(
        commitCanceledNoStatusInSpaceCount === 1
          ? "1 canceled item was archived because this Space has no Canceled status."
          : `${fmtCountOf(commitCanceledNoStatusInSpaceCount, "canceled item")} were archived because this Space has no Canceled status.`,
      );
    }

    // 4b. Wire remapped item dependencies (`blockedByIds`) ONLY for newly created items!
    // Ordering guarantee: undoBatch (seq DESC) clears blockedByIds BEFORE deleting items;
    // redoBatch (seq ASC) restores all items BEFORE re-applying blockedByIds.
    for (const it of plan.items) {
      if (!createdItemRefs.has(it.refKey)) continue;
      if (!it.blockedByRefKeys || it.blockedByRefKeys.length === 0) continue;
      const newId = itemRefToId.get(it.refKey);
      if (!newId) continue;
      const mappedBlockerIds = it.blockedByRefKeys
        .map((rk) => itemRefToId.get(rk))
        .filter((bid): bid is string => Boolean(bid) && bid !== newId);
      if (mappedBlockerIds.length === 0) continue;
      try {
        core.updateItem(newId, { blockedByIds: mappedBlockerIds }, batchOpts);
      } catch (err) {
        warnings.push(
          `Skipped dependencies on "${it.title}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 4c. Restore item thread comments inside the same atomic Undo/Redo batch (preserving IDs)!
    if (plan.comments && plan.comments.length > 0) {
      const existingCommentStates = loadExistingStatesById(
        core,
        "item_comments",
        plan.comments.flatMap((c) => (c.originalId ? [c.originalId] : [])),
        spaceRes.trashedSpaceIds,
        false,
      );
      const usedCommentIds = new Set<string>();
      for (const cmt of plan.comments) {
        if (cmt.originalId && existingCommentStates.has(cmt.originalId)) {
          skipped += 1;
          continue;
        }
        const newItemId = itemRefToId.get(cmt.itemRefKey);
        if (!newItemId) {
          skipped += 1;
          continue;
        }
        const createId =
          cmt.originalId && !usedCommentIds.has(cmt.originalId) ? cmt.originalId : undefined;
        if (cmt.body) importedMentionTexts.push(cmt.body);
        const createdComment = core.insertImportedComment(
          {
            ...(createId ? { id: createId } : {}),
            itemId: newItemId,
            actorType: cmt.actorType,
            actorId: cmt.actorId,
            kind: cmt.kind,
            body: rewriteMentions(cmt.body),
            threadId: cmt.threadId,
            createdAt: cmt.createdAt,
            editedAt: cmt.editedAt ?? null,
          },
          batchOpts,
        );
        usedCommentIds.add(createdComment.id);
        createdComments += 1;
      }
    }

    const commitGlobalModeByMod = new Map(
      core.listEffectiveModules().map((m) => [m.manifest.id, m.globalMode]),
    );
    const isCommitModuleEnabledForScope = (
      moduleId: "pages" | "habits",
      spaceId: string | null,
    ): boolean => {
      if (spaceId !== null) return core.isModuleEnabled(moduleId, spaceId);
      return commitGlobalModeByMod.get(moduleId) === "enabled";
    };

    // 5. Pages (ID-preserving + Trash respect + module-gated + full-SQL daily_log dedup!)
    if (plan.pages.length > 0) {
      const existingPageStates = loadExistingStatesById(
        core,
        "pages",
        plan.pages.flatMap((p) => (p.originalId ? [p.originalId] : [])),
        spaceRes.trashedSpaceIds,
        true,
      );
      const existingDailyKeys = preloadActiveDailyLogKeys(core);
      const skippedDisabledPageTitles: string[] = [];
      const skippedDupDailyLogDates: string[] = [];
      const usedPageIds = new Set<string>();

      for (const pg of plan.pages) {
        if (pg.spaceRefKey && trashedSpaceRefs.has(pg.spaceRefKey)) {
          inTrashPages += 1;
          skipped += 1;
          continue;
        }
        if (pg.originalId) {
          const existing = existingPageStates.get(pg.originalId);
          if (existing) {
            if (existing.state === "in_trash") inTrashPages += 1;
            skipped += 1;
            continue;
          }
        }
        const spaceId = resolveTargetSpaceId(pg.spaceRefKey);
        if (!isCommitModuleEnabledForScope("pages", spaceId)) {
          skippedDisabledPageTitles.push(pg.title);
          skipped += 1;
          continue;
        }
        if (pg.kind === "daily_log" && pg.dateKey) {
          const dk = `${spaceId ?? "__global__"}::${pg.dateKey}`;
          if (existingDailyKeys.has(dk)) {
            skippedDupDailyLogDates.push(pg.dateKey);
            skipped += 1;
            continue;
          }
          existingDailyKeys.add(dk);
        }
        const linkedItemId = pg.linkedItemRefKey
          ? (itemRefToId.get(pg.linkedItemRefKey) ?? null)
          : null;
        const createId =
          pg.originalId && !usedPageIds.has(pg.originalId) ? pg.originalId : undefined;
        if (pg.contentMd) importedMentionTexts.push(pg.contentMd);
        const createdPage = core.createPage(
          {
            ...(createId ? { id: createId } : {}),
            spaceId,
            kind: pg.kind,
            title: pg.title,
            contentMd: rewriteMentions(pg.contentMd),
            dateKey: pg.dateKey,
            ...(linkedItemId ? { linkedItemId } : {}),
          },
          batchOpts,
        );
        usedPageIds.add(createdPage.id);
        createdPages += 1;
      }
      pushGroupedSkipWarning(
        warnings,
        skippedDisabledPageTitles,
        (title) =>
          `Skipped page "${title}" — Pages is off there. Turn it on in the app, under Settings → Modules.`,
        (count) =>
          `Skipped ${fmtCountOf(count, "page")} — Pages is off there. Turn it on in the app, under Settings → Modules.`,
      );
      pushGroupedSkipWarning(
        warnings,
        skippedDupDailyLogDates,
        (dateKey) => `Skipped duplicate daily log for ${dateKey}.`,
        (count) => `Skipped ${fmtCountOf(count, "duplicate daily log")}.`,
      );
    }

    // 6. Habits, and the days they were done on (ID-preserving + Trash respect + date dedup)
    if (plan.habits.length > 0) {
      const existingHabitStates = loadExistingStatesById(
        core,
        "habits",
        plan.habits.flatMap((h) => (h.originalId ? [h.originalId] : [])),
        spaceRes.trashedSpaceIds,
        true,
      );
      const skippedDisabledHabitTitles: string[] = [];
      const usedHabitIds = new Set<string>();

      for (const h of plan.habits) {
        if (h.spaceRefKey && trashedSpaceRefs.has(h.spaceRefKey)) {
          inTrashHabits += 1;
          skipped += 1;
          continue;
        }
        if (h.originalId) {
          const existing = existingHabitStates.get(h.originalId);
          if (existing) {
            if (existing.state === "in_trash") {
              inTrashHabits += 1;
              skipped += 1;
            } else {
              skipped += 1;
              if (
                h.entries &&
                h.entries.length > 0 &&
                isCommitModuleEnabledForScope("habits", existing.spaceId)
              ) {
                createdHabitEntries += core.insertImportedHabitEntries(
                  h.originalId,
                  h.entries,
                  batchOpts,
                );
              }
            }
            continue;
          }
        }
        const spaceId = resolveTargetSpaceId(h.spaceRefKey);
        if (!isCommitModuleEnabledForScope("habits", spaceId)) {
          skippedDisabledHabitTitles.push(h.title);
          skipped += 1;
          continue;
        }
        const createId = h.originalId && !usedHabitIds.has(h.originalId) ? h.originalId : undefined;
        const createdHabit = core.createHabit(
          {
            ...(createId ? { id: createId } : {}),
            spaceId,
            title: h.title,
            ...(h.description ? { description: h.description } : {}),
            targetPerWeek: h.targetPerWeek,
            ...(h.targetHistory && h.targetHistory.length > 0
              ? { targetHistory: h.targetHistory }
              : {}),
            ...(h.breaks && h.breaks.length > 0 ? { breaks: h.breaks } : {}),
            ...(h.dailyTarget != null ? { dailyTarget: h.dailyTarget, unit: h.unit ?? "" } : {}),
            color: h.color,
          },
          batchOpts,
        );
        usedHabitIds.add(createdHabit.id);
        createdHabits += 1;
        if (h.entries && h.entries.length > 0) {
          createdHabitEntries += core.insertImportedHabitEntries(
            createdHabit.id,
            h.entries,
            batchOpts,
          );
        }
      }
      pushGroupedSkipWarning(
        warnings,
        skippedDisabledHabitTitles,
        (title) =>
          `Skipped habit "${title}" — Habits is off there. Turn it on in the app, under Settings → Modules.`,
        (count) =>
          `Skipped ${fmtCountOf(count, "habit")} — Habits is off there. Turn it on in the app, under Settings → Modules.`,
      );
    }

    // 6b. Historical Focus Sessions (ID-preserving + module-gated by `today`, remapped spaceId & itemId!)
    if (plan.focusSessions && plan.focusSessions.length > 0) {
      const existingFocusStates = loadExistingStatesById(
        core,
        "focus_sessions",
        plan.focusSessions.flatMap((fs) => (fs.originalId ? [fs.originalId] : [])),
        spaceRes.trashedSpaceIds,
        true,
      );
      const eligibleSessions = plan.focusSessions.filter((fs) => {
        if (fs.spaceRefKey && trashedSpaceRefs.has(fs.spaceRefKey)) {
          skipped += 1;
          return false;
        }
        if (fs.originalId && existingFocusStates.has(fs.originalId)) {
          skipped += 1;
          return false;
        }
        return true;
      });
      if (eligibleSessions.length > 0) {
        if (!core.isModuleEnabled("today")) {
          warnings.push(
            `Skipped ${fmtCountOf(eligibleSessions.length, "focus session")} — Today is off. Turn it on in the app, under Settings → Modules.`,
          );
          skipped += eligibleSessions.length;
        } else {
          const usedFocusIds = new Set<string>();
          for (const fs of eligibleSessions) {
            const remappedItemId = fs.itemRefKey ? (itemRefToId.get(fs.itemRefKey) ?? null) : null;
            const remappedSpaceId =
              remappedItemId && fs.itemRefKey
                ? (itemRefToSpaceId.get(fs.itemRefKey) ?? null)
                : resolveTargetSpaceId(fs.spaceRefKey);
            const createId =
              fs.originalId && !usedFocusIds.has(fs.originalId) ? fs.originalId : undefined;
            const createdSession = core.insertImportedFocusSession(
              {
                ...(createId ? { id: createId } : {}),
                spaceId: remappedSpaceId,
                itemId: remappedItemId,
                label: fs.label,
                plannedMinutes: fs.plannedMinutes,
                actualMinutes: fs.actualMinutes,
                pausedMs: fs.pausedMs,
                status: fs.status,
                dateKey: fs.dateKey,
                startedAt: fs.startedAt,
                endedAt: fs.endedAt,
                note: fs.note,
                createdAt: fs.createdAt,
              },
              batchOpts,
            );
            usedFocusIds.add(createdSession.id);
            createdFocusSessions += 1;
          }
        }
      }
    }

    // 7. Views, but none whose name is taken
    if (plan.smartViews && plan.smartViews.length > 0) {
      const existingViews = core.listSmartViews();
      const existingNames = new Set(existingViews.map((v) => v.name.trim().toLowerCase()));
      let currentCount = existingViews.length;
      for (const sv of plan.smartViews) {
        if (existingNames.has(sv.name.trim().toLowerCase())) continue;
        if (currentCount >= MAX_SMART_VIEWS) {
          warnings.push(`Left out some views: there can be up to ${MAX_SMART_VIEWS}.`);
          break;
        }
        if (sv.spaceRefKeys.some((ref) => ref !== null && trashedSpaceRefs.has(ref))) {
          skipped += 1;
          continue;
        }
        const remappedSpaceIds: Array<string | null> = [];
        let spaceNotImported = false;
        for (const ref of sv.spaceRefKeys) {
          const targetId = resolveTargetSpaceId(ref);
          if (ref !== null && !targetId) {
            spaceNotImported = true;
            break;
          }
          remappedSpaceIds.push(targetId);
        }
        if (spaceNotImported) {
          warnings.push(`Left out the view "${sv.name}": its Space was not imported.`);
          skipped += 1;
          continue;
        }
        const remappedLabelIds: string[] = [];
        let labelNotImported = false;
        for (const ref of sv.labelRefKeys) {
          const targetId = labelRefToId.get(ref);
          if (!targetId) {
            labelNotImported = true;
            break;
          }
          remappedLabelIds.push(targetId);
        }
        if (labelNotImported) {
          warnings.push(`Left out the view "${sv.name}": its label was not imported.`);
          skipped += 1;
          continue;
        }
        const remappedProjectIds: string[] = [];
        let projectNotImported = false;
        for (const ref of sv.projectRefKeys ?? []) {
          if (ref === "none") {
            remappedProjectIds.push("none");
          } else {
            const info = projectRefToInfo.get(ref);
            if (!info) {
              projectNotImported = true;
              break;
            }
            remappedProjectIds.push(info.id);
          }
        }
        if (projectNotImported) {
          warnings.push(`Left out the view "${sv.name}": its project was not imported.`);
          skipped += 1;
          continue;
        }
        core.createSmartView(
          {
            name: sv.name,
            icon: sv.icon,
            color: sv.color,
            ...(sv.groupBy ? { groupBy: sv.groupBy } : {}),
            ...(sv.sortBy !== undefined ? { sortBy: sv.sortBy } : {}),
            ...(sv.sortDir ? { sortDir: sv.sortDir } : {}),
            filter: {
              ...sv.filter,
              spaceIds: remappedSpaceIds,
              labelIds: remappedLabelIds,
              projectIds: remappedProjectIds,
            },
          },
          batchOpts,
        );
        existingNames.add(sv.name.trim().toLowerCase());
        currentCount += 1;
      }
    }
    // 8. User-Authored Page Templates (Wave 21A — atomic undoable batch, gated by Pages module)
    if (plan.pageTemplates && plan.pageTemplates.length > 0) {
      const pagesMod = core.listEffectiveModules().find((m) => m.manifest.id === "pages");
      if (!pagesMod || pagesMod.globalMode === "disabled") {
        warnings.push(
          `Skipped ${fmtCountOf(plan.pageTemplates.length, "page template")} — Pages is off. Turn it on in the app, under Settings → Modules.`,
        );
        skipped += plan.pageTemplates.length;
      } else {
        const existingTpls = core.listUserPageTemplates();
        const existingNames = new Set(existingTpls.map((t) => t.name.trim().toLowerCase()));
        let currentCount = existingTpls.length;
        for (let idx = 0; idx < plan.pageTemplates.length; idx += 1) {
          const tpl = plan.pageTemplates[idx];
          if (!tpl) continue;
          if (existingNames.has(tpl.name.trim().toLowerCase())) continue;
          if (currentCount >= MAX_USER_PAGE_TEMPLATES) {
            const remaining = plan.pageTemplates
              .slice(idx)
              .filter((t) => !existingNames.has(t.name.trim().toLowerCase())).length;
            warnings.push(
              `Skipped remaining ${remaining} page template(s) because the ${MAX_USER_PAGE_TEMPLATES}-template cap was reached.`,
            );
            skipped += remaining;
            break;
          }
          try {
            if (tpl.contentMd) importedMentionTexts.push(tpl.contentMd);
            core.createUserPageTemplate(
              {
                name: tpl.name,
                description: tpl.description,
                icon: tpl.icon,
                contentMd: rewriteMentions(tpl.contentMd),
              },
              batchOpts,
            );
            existingNames.add(tpl.name.trim().toLowerCase());
            currentCount += 1;
            createdPageTemplates += 1;
          } catch (err) {
            warnings.push(
              `Skipped page template "${tpl.name}": ${err instanceof Error ? err.message : String(err)}`,
            );
            skipped += 1;
          }
        }
      }
    }

    const unresolvedWarning = formatUnresolvedMentionsWarning(
      countUnresolvedItemMentions(core, importedMentionTexts, itemPlan.resolvedFileItemIds),
    );
    if (unresolvedWarning) warnings.push(unresolvedWarning);
  });

  const trashWarning = formatInTrashWarning(
    {
      spaces: inTrashSpaces,
      items: inTrashItems,
      pages: inTrashPages,
      habits: inTrashHabits,
    },
    false,
  );
  if (trashWarning) warnings.push(trashWarning);

  return {
    detectedFormat: plan.detectedFormat,
    batchId,
    created: {
      spaces: createdSpaces,
      labels: createdLabels,
      ...(createdFieldDefs > 0 ? { fieldDefinitions: createdFieldDefs } : {}),
      ...(createdProjects > 0 ? { projects: createdProjects } : {}),
      ...(createdCycles > 0 ? { cycles: createdCycles } : {}),
      items: createdTopItems,
      subtasks: createdSubtasks,
      pages: createdPages,
      ...(createdPageTemplates > 0 ? { pageTemplates: createdPageTemplates } : {}),
      habits: createdHabits,
      ...(createdHabitEntries > 0 ? { habitEntries: createdHabitEntries } : {}),
      ...(createdFocusSessions > 0 ? { focusSessions: createdFocusSessions } : {}),
      ...(createdComments > 0 ? { comments: createdComments } : {}),
    },
    skipped,
    ...(plan.truncated ? { truncated: true } : {}),
    warnings: [...plan.lossWarnings, ...warnings],
  };
}

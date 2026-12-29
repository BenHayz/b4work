import {
  DateKeySchema,
  type DaySlot,
  DEFAULT_DAEMON_PORT,
  describeProjectProgress,
  formatIcsMorningTrigger,
  formatPlainDuration,
  getLocalDateKey,
  type ItemPriority,
  isOpenProjectStatus,
  isProjectSpace,
  multiDaySpanOf,
  normalizeStartTime,
  readItemStartTime,
  readSpaceTargetDate,
  type SpaceWithMeta,
  shiftDateKey,
  shiftDateKeyMonths,
  startTimeToMinutes,
} from "@b4work/contracts";
import { comingDates } from "@b4work/contracts/recurrence";
import { readRequestFields } from "@b4work/contracts/requests";
import type { CoreContext } from "./context.ts";
import * as cyclesDomain from "./cycles.ts";
import { B4WorkError } from "./errors.ts";
import { ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { formatModuleDisabledMessage } from "./modules.ts";
import { markdownToPlainText, truncateUtf16Safe } from "./plainText.ts";
import { getReminderSettings } from "./reminders.ts";
import * as spacesDomain from "./spaces.ts";

/** How many months ahead to project future occurrences of open repeating items. */
export const CALENDAR_REPEAT_HORIZON_MONTHS = 3;

const DAY_SLOT_LABELS: Record<DaySlot, string> = {
  morning: "Morning",
  afternoon: "Afternoon",
  evening: "Evening",
};

const PRIORITY_LABELS: Record<Exclude<ItemPriority, "none">, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
};

export interface CalendarIcsExportOptions {
  /** Scope to a specific Space ID, `null` for No Space items only, or `undefined` for all allowed scopes. */
  spaceId?: string | null;
  includeCompleted?: boolean;
  includeCycles?: boolean;
  /** Default `true`: omits private item descriptions from exported VEVENTs. */
  summaryOnly?: boolean;
  /** Default `false`: skips already-imported `.ics` connector events to prevent sync echo loops. */
  includeImportedIcs?: boolean;
  /**
   * Whether to attach morning RFC 5545 `VALARM` reminders to open due-date events.
   * Defaults to the workspace's saved `calendarFeedReminders` setting (off by default).
   */
  includeReminders?: boolean;
  /** Optional local `HH:MM` morning time for `VALARM` triggers (defaults to saved `morningReminderTime`, `"09:00"` -> `PT9H`). */
  reminderTime?: string;
  /** Base origin for item `URL:` properties (defaults to `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`). */
  baseUrl?: string;
  now?: Date;
}

/**
 * Escapes RFC 5545 TEXT property values and strips control characters so no user/agent/synced
 * title or note can ever break out of a property line or inject forged `BEGIN:VEVENT` blocks.
 */
export function escapeIcsText(raw: string): string {
  return (
    raw
      // Strip NUL & forbidden C0/DEL/C1 controls (keep \t, \n, \r for normalization below)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 5545 requires stripping forbidden control chars
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/[\r\u2028\u2029]/g, "\n")
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\n/g, "\\n")
  );
}

/**
 * Folds an RFC 5545 content line at `maxOctets` (75 UTF-8 bytes) using `CRLF + SPACE` without
 * ever splitting a multi-byte UTF-8 sequence or surrogate pair.
 */
export function foldIcsLine(line: string, maxOctets = 75): string {
  if (Buffer.byteLength(line, "utf8") <= maxOctets) return line;
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = maxOctets;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (current.length > 0 && currentBytes + chBytes > limit) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      // Continuation lines start with a 1-octet leading space
      limit = Math.max(1, maxOctets - 1);
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join("\r\n ");
}

function sanitizeUidPart(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned || "item";
}

function normalizeCalendarBaseUrl(raw?: string): string {
  const fallback = `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`;
  if (!raw?.trim()) return fallback;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

function buildItemCalendarUrl(baseOrigin: string, itemId: string): string {
  const url = new URL("/", baseOrigin);
  url.searchParams.set("item", itemId);
  return url.toString();
}

function buildSpaceCalendarUrl(baseOrigin: string, spaceSlug: string): string {
  const url = new URL(`/s/${encodeURIComponent(spaceSlug)}`, baseOrigin);
  url.searchParams.set("view", "overview");
  return url.toString();
}

function buildProjectCalendarUrl(
  baseOrigin: string,
  spaceSlug: string,
  projectSlug: string,
): string {
  return new URL(
    `/s/${encodeURIComponent(spaceSlug)}/p/${encodeURIComponent(projectSlug)}`,
    baseOrigin,
  ).toString();
}

function formatUtcDtstamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

function toIcsDate(dateKey: string): string | null {
  if (!DateKeySchema.safeParse(dateKey).success) return null;
  return dateKey.replaceAll("-", "");
}

function nextDayIcsDate(dateKey: string): string | null {
  if (!DateKeySchema.safeParse(dateKey).success) return null;
  const next = shiftDateKey(dateKey, 1);
  return toIcsDate(next);
}

const DEFAULT_TIMED_EVENT_MINUTES = 30;

function formatIcsLocalDateTime(dateKey: string, hour: number, minute: number): string | null {
  const ymd = toIcsDate(dateKey);
  if (!ymd) return null;
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  return `${ymd}T${hh}${mm}00`;
}

function computeTimedEventBounds(
  dateKey: string,
  startTime: string,
  estimatedMinutes: number | null,
): { dtstart: string; dtend: string } | null {
  const startMinutes = startTimeToMinutes(startTime);
  const startHour = Math.floor(startMinutes / 60);
  const startMinute = startMinutes % 60;
  const dtstart = formatIcsLocalDateTime(dateKey, startHour, startMinute);
  if (!dtstart) return null;

  const duration =
    estimatedMinutes !== null && estimatedMinutes > 0
      ? estimatedMinutes
      : DEFAULT_TIMED_EVENT_MINUTES;
  const totalEnd = startMinutes + duration;
  const dayOverflow = Math.floor(totalEnd / (24 * 60));
  const endInDay = totalEnd % (24 * 60);
  const endDateKey = dayOverflow > 0 ? shiftDateKey(dateKey, dayOverflow) : dateKey;
  const dtend = formatIcsLocalDateTime(endDateKey, Math.floor(endInDay / 60), endInDay % 60);
  if (!dtend) return null;
  return { dtstart, dtend };
}

function extractDueDateKey(dueAt: string | null): string | null {
  if (!dueAt || dueAt.length < 10) return null;
  const raw = dueAt.slice(0, 10);
  return DateKeySchema.safeParse(raw).success ? raw : null;
}

function isImportedIcsItem(item: {
  source: string;
  externalRef: string | null;
  meta: Record<string, unknown>;
}): boolean {
  if (typeof item.meta?.connector === "string" && item.meta.connector.toLowerCase() === "ics") {
    return true;
  }
  if (typeof item.externalRef === "string" && item.externalRef.toLowerCase().startsWith("ics:")) {
    return true;
  }
  if (item.source === "connector") {
    return true;
  }
  return false;
}

function isRepeatingRequestItem(
  item: {
    repeatRule: { frequency: string; monthWeekday?: unknown; monthLastDay?: boolean } | null;
  },
  spaceEntry: SpaceWithMeta | null,
): boolean {
  if (
    item.repeatRule?.frequency !== "monthly" ||
    item.repeatRule.monthWeekday !== undefined ||
    item.repeatRule.monthLastDay === true ||
    !spaceEntry
  ) {
    return false;
  }
  const customFieldsOn = spaceEntry.modules.some(
    (m) => m.manifest.id === "custom_fields" && m.effectiveEnabled,
  );
  if (!customFieldsOn) return false;
  return readRequestFields(spaceEntry.space.settings, spaceEntry.fieldDefinitions) !== null;
}

/**
 * Generates an RFC 5545 `text/calendar` feed for B4Work scheduled items, due-date milestones,
 * projected future occurrences of open repeating items (~3 months ahead), and active/upcoming
 * Focus Cycles, enforcing `calendar` & `cycles` module gating, echo-loop exclusion,
 * privacy-by-default (`summaryOnly: true`), plain-text notes, strict escaping, and 75-octet folding.
 */
export function exportCalendarIcs(
  ctx: CoreContext,
  options: CalendarIcsExportOptions = {},
): string {
  const effectiveModules = ctx.listEffectiveModules();
  const calendarMod = effectiveModules.find((m) => m.manifest.id === "calendar");
  const calendarGlobalMode = calendarMod?.globalMode ?? "disabled";
  if (calendarGlobalMode === "disabled") {
    throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("calendar"), {
      moduleId: "calendar",
      spaceId: null,
    });
  }

  const spacesWithMeta = spacesDomain.listSpacesWithMeta(ctx);
  const spaceById = new Map(spacesWithMeta.map((s) => [s.space.id, s]));

  let allowedSpaceIds: Set<string>;
  let includePersonal: boolean;
  let calName: string;

  if (typeof options.spaceId === "string") {
    const sp = ctx.getSpace(options.spaceId);
    if (!sp) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${options.spaceId}`);
    }
    ctx.assertModuleEnabled("calendar", options.spaceId);
    allowedSpaceIds = new Set([sp.id]);
    includePersonal = false;
    calName = `B4Work — ${sp.name}`;
  } else if (options.spaceId === null) {
    if (calendarGlobalMode !== "enabled") {
      throw new B4WorkError(
        "MODULE_DISABLED",
        formatModuleDisabledMessage("calendar", { perSpace: true, forNoSpace: true }),
        { moduleId: "calendar", spaceId: null },
      );
    }
    allowedSpaceIds = new Set();
    includePersonal = true;
    calName = "B4Work — No Space";
  } else {
    allowedSpaceIds = new Set(
      spacesWithMeta
        .filter(
          (s) =>
            s.space.archivedAt === null &&
            s.modules.some((m) => m.manifest.id === "calendar" && m.effectiveEnabled),
        )
        .map((s) => s.space.id),
    );
    includePersonal = calendarGlobalMode === "enabled";
    calName = "B4Work";
  }

  const includeCompleted = Boolean(options.includeCompleted);
  const includeCycles = options.includeCycles !== false;
  const summaryOnly = options.summaryOnly !== false;
  const includeImportedIcs = Boolean(options.includeImportedIcs);
  const reminderSettings = getReminderSettings(ctx);
  const includeReminders = options.includeReminders ?? reminderSettings.calendarFeedReminders;
  const reminderTrigger = formatIcsMorningTrigger(
    options.reminderTime ?? reminderSettings.morningReminderTime,
  );
  const baseOrigin = normalizeCalendarBaseUrl(options.baseUrl);
  const now = options.now ?? new Date(ctx.nowIso());
  const dtstamp = formatUtcDtstamp(now);
  const todayKey = options.now ? getLocalDateKey(options.now) : ctx.todayDateKey();
  const repeatHorizonEnd = shiftDateKeyMonths(todayKey, CALENDAR_REPEAT_HORIZON_MONTHS);

  const completedSql = includeCompleted
    ? ""
    : `AND i.completed_at IS NULL AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))`;

  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}, st."group" AS status_group
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         AND (i.scheduled_for IS NOT NULL OR i.due_at IS NOT NULL)
         ${completedSql}`,
    )
    .all() as unknown as Array<ItemRow & { status_group: string | null }>;

  const closedItemIds = new Set<string>();
  const canceledItemIds = new Set<string>();
  for (const row of rows) {
    if (row.status_group === "canceled") {
      canceledItemIds.add(row.id);
      closedItemIds.add(row.id);
    } else if (row.completed_at !== null || row.status_group === "done") {
      closedItemIds.add(row.id);
    }
  }

  const scopedItems = rows
    .map(mapItemRow)
    .filter((item) => {
      if (!includeImportedIcs && isImportedIcsItem(item)) return false;
      if (item.spaceId === null) return includePersonal;
      return allowedSpaceIds.has(item.spaceId);
    })
    .sort((a, b) => {
      const aKey = a.scheduledFor ?? extractDueDateKey(a.dueAt) ?? "";
      const bKey = b.scheduledFor ?? extractDueDateKey(b.dueAt) ?? "";
      if (aKey !== bKey) return aKey.localeCompare(bKey);
      if (a.position !== b.position) return a.position < b.position ? -1 : 1;
      return a.id.localeCompare(b.id);
    });

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//B4Work//Calendar Feed//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];

  // Resolve mentioned item titles strictly within this feed's allowed Space scope
  const titleCache = new Map<string, string | null>();
  const resolveItemTitle = (idPrefix: string): string | null => {
    const needle = idPrefix.trim().toLowerCase();
    if (needle.length < 6) return null;
    if (titleCache.has(needle)) return titleCache.get(needle) ?? null;
    const matched = ctx.conn.db
      .prepare(
        `SELECT i.title, i.space_id
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         WHERE lower(i.id) LIKE ? ESCAPE '\\'
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         ORDER BY i.id ASC
         LIMIT 2`,
      )
      .all(`${needle.replace(/[\\%_]/g, "\\$&")}%`) as Array<{
      title: string;
      space_id: string | null;
    }>;
    let resolved: string | null = null;
    if (matched.length === 1 && matched[0]) {
      const row = matched[0];
      const inScope = row.space_id === null ? includePersonal : allowedSpaceIds.has(row.space_id);
      if (inScope) resolved = row.title;
    }
    titleCache.set(needle, resolved);
    return resolved;
  };

  const emitItemDescription = (item: ReturnType<typeof mapItemRow>, spaceName: string | null) => {
    if (summaryOnly) return null;
    const metaLines: string[] = [];
    if (spaceName) metaLines.push(`Space: ${spaceName}`);
    if (item.priority !== "none") metaLines.push(`Priority: ${PRIORITY_LABELS[item.priority]}`);
    if (item.estimatedMinutes !== null) {
      metaLines.push(`Estimate: ${formatPlainDuration(item.estimatedMinutes)}`);
    }
    const startTime = readItemStartTime(item.meta);
    if (startTime) metaLines.push(`Time: ${startTime}`);
    if (item.daySlot) metaLines.push(`Time of day: ${DAY_SLOT_LABELS[item.daySlot]}`);
    const body = markdownToPlainText(item.description, { resolveItemTitle, maxLength: 2000 });
    const sections: string[] = [];
    if (metaLines.length > 0) sections.push(metaLines.join("\n"));
    if (body) sections.push(body);
    if (sections.length === 0) return null;
    return truncateUtf16Safe(sections.join("\n\n"), 2000);
  };

  const emitDueAlarm = (title: string, trigger = reminderTrigger) => {
    lines.push("BEGIN:VALARM");
    lines.push("ACTION:DISPLAY");
    lines.push(`TRIGGER:${trigger}`);
    lines.push(`DESCRIPTION:${escapeIcsText(`Due today: ${title}`)}`);
    lines.push("END:VALARM");
  };

  const emitItemEvent = (params: {
    uid: string;
    dateKey: string;
    endDateKey?: string | null;
    startTime?: string | null;
    endTime?: string | null;
    estimatedMinutes?: number | null;
    summary: string;
    status?: "CONFIRMED" | "CANCELLED";
    itemUrl: string;
    spaceName: string | null;
    desc: string | null;
    alarmTitle: string | null;
  }) => {
    const isMultiDay = Boolean(params.endDateKey && params.endDateKey > params.dateKey);
    let timedBounds: { dtstart: string; dtend: string } | null = null;
    if (isMultiDay) {
      if (params.startTime && params.endTime && params.endDateKey) {
        const startMin = startTimeToMinutes(params.startTime);
        const endMin = startTimeToMinutes(params.endTime);
        const dtstart = formatIcsLocalDateTime(
          params.dateKey,
          Math.floor(startMin / 60),
          startMin % 60,
        );
        const dtend = formatIcsLocalDateTime(
          params.endDateKey,
          Math.floor(endMin / 60),
          endMin % 60,
        );
        if (!dtstart || !dtend) return;
        timedBounds = { dtstart, dtend };
      }
    } else if (params.startTime) {
      timedBounds = computeTimedEventBounds(
        params.dateKey,
        params.startTime,
        params.estimatedMinutes ?? null,
      );
      if (!timedBounds) return;
    }
    const allDayStart = timedBounds ? null : toIcsDate(params.dateKey);
    const allDayEnd = timedBounds
      ? null
      : nextDayIcsDate(isMultiDay && params.endDateKey ? params.endDateKey : params.dateKey);
    if (!timedBounds && (!allDayStart || !allDayEnd)) return;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${params.uid}`);
    lines.push(`DTSTAMP:${dtstamp}`);
    if (timedBounds) {
      lines.push(`DTSTART:${timedBounds.dtstart}`);
      lines.push(`DTEND:${timedBounds.dtend}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${allDayStart}`);
      lines.push(`DTEND;VALUE=DATE:${allDayEnd}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(params.summary)}`);
    lines.push(`STATUS:${params.status ?? "CONFIRMED"}`);
    lines.push(timedBounds ? "TRANSP:OPAQUE" : "TRANSP:TRANSPARENT");
    lines.push(`URL:${params.itemUrl}`);
    if (params.spaceName) lines.push(`CATEGORIES:${escapeIcsText(params.spaceName)}`);
    if (params.desc) lines.push(`DESCRIPTION:${escapeIcsText(params.desc)}`);
    if (params.alarmTitle) {
      emitDueAlarm(params.alarmTitle, timedBounds ? "-PT10M" : reminderTrigger);
    }
    lines.push("END:VEVENT");
  };

  for (const item of scopedItems) {
    const spaceEntry = item.spaceId ? (spaceById.get(item.spaceId) ?? null) : null;
    const spaceName = spaceEntry?.space.name ?? null;
    const isCanceled = canceledItemIds.has(item.id);
    const isClosed = closedItemIds.has(item.id);
    const statusPrefix = isCanceled ? "[Canceled] " : item.completedAt ? "[Done] " : "";
    const eventStatus = isCanceled ? "CANCELLED" : "CONFIRMED";
    const safeId = sanitizeUidPart(item.id);
    const desc = emitItemDescription(item, spaceName);
    const itemUrl = buildItemCalendarUrl(baseOrigin, item.id);
    const dueKey = extractDueDateKey(item.dueAt);
    const startTime = readItemStartTime(item.meta);
    const endTime = normalizeStartTime(item.meta.endTime);
    const span = multiDaySpanOf(item);
    const canRemindDue = includeReminders && !isClosed;

    if (item.scheduledFor) {
      emitItemEvent({
        uid: `b4work-item-${safeId}@local`,
        dateKey: item.scheduledFor,
        endDateKey: span?.endDate ?? null,
        startTime,
        endTime: span ? endTime : null,
        estimatedMinutes: item.estimatedMinutes,
        summary: `${statusPrefix}${item.title}`,
        status: eventStatus,
        itemUrl,
        spaceName,
        desc,
        alarmTitle: canRemindDue && dueKey === item.scheduledFor ? item.title : null,
      });
    }

    if (dueKey && dueKey !== item.scheduledFor) {
      emitItemEvent({
        uid: `b4work-due-${safeId}@local`,
        dateKey: dueKey,
        summary: `${statusPrefix}[Due] ${item.title}`,
        status: eventStatus,
        itemUrl,
        spaceName,
        desc,
        alarmTitle: canRemindDue ? item.title : null,
      });
    }

    if (
      !isClosed &&
      item.repeatRule?.from === "scheduled" &&
      (item.scheduledFor !== null || dueKey !== null) &&
      !isRepeatingRequestItem(item, spaceEntry)
    ) {
      const futureDates = comingDates(item, {
        from: todayKey,
        to: repeatHorizonEnd,
        todayKey,
      });
      const isDueOnly = !item.scheduledFor && dueKey !== null;
      const isProjectedDue =
        isDueOnly || (item.scheduledFor !== null && dueKey === item.scheduledFor);
      const projectedPrefix = isDueOnly ? "↻ [Due] " : "↻ ";
      const uidKind = isDueOnly ? "due" : "item";

      for (const dateKey of futureDates) {
        if (isDueOnly ? dateKey === dueKey : dateKey === item.scheduledFor) continue;
        emitItemEvent({
          uid: `b4work-${uidKind}-${safeId}-repeat-${dateKey}@local`,
          dateKey,
          endDateKey: !isDueOnly && span ? shiftDateKey(dateKey, span.totalDays - 1) : null,
          startTime: isDueOnly ? null : startTime,
          endTime: !isDueOnly && span ? endTime : null,
          estimatedMinutes: isDueOnly ? null : item.estimatedMinutes,
          summary: `${projectedPrefix}${item.title}`,
          itemUrl,
          spaceName,
          desc,
          alarmTitle: canRemindDue && isProjectedDue ? item.title : null,
        });
      }
    }
  }

  // Emit active & upcoming Focus Cycles strictly double-gated by BOTH `cycles` AND `calendar` in each Space!
  if (includeCycles && options.spaceId !== null && allowedSpaceIds.size > 0) {
    const activeCycles = cyclesDomain
      .listCycles(ctx, {
        dateKey: todayKey,
        spaceId: typeof options.spaceId === "string" ? options.spaceId : undefined,
      })
      .filter((c) => allowedSpaceIds.has(c.spaceId))
      .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id));

    for (const c of activeCycles) {
      const start = toIcsDate(c.startDate);
      const end = nextDayIcsDate(c.endDate);
      if (!start || !end) continue;
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:b4work-cycle-${sanitizeUidPart(c.id)}@local`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART;VALUE=DATE:${start}`);
      lines.push(`DTEND;VALUE=DATE:${end}`);
      lines.push(`SUMMARY:${escapeIcsText(`[Cycle] ${c.spaceName}: ${c.name}`)}`);
      lines.push("STATUS:CONFIRMED");
      lines.push("TRANSP:TRANSPARENT");
      lines.push(`CATEGORIES:${escapeIcsText(c.spaceName)}`);
      if (!summaryOnly) {
        lines.push(
          `DESCRIPTION:${escapeIcsText(`Progress: ${c.completedItems}/${c.totalItems} (${c.percentComplete}%)`)}`,
        );
      }
      lines.push("END:VEVENT");
    }
  }

  // Emit project Space target dates as all-day milestones strictly within allowedSpaceIds.
  if (options.spaceId !== null && allowedSpaceIds.size > 0) {
    const targetProjects = spacesWithMeta
      .filter((entry) => allowedSpaceIds.has(entry.space.id) && isProjectSpace(entry.space))
      .flatMap((entry) => {
        const targetDate = readSpaceTargetDate(entry.space.settings);
        return targetDate ? [{ entry, targetDate }] : [];
      })
      .sort(
        (a, b) =>
          a.targetDate.localeCompare(b.targetDate) ||
          a.entry.space.name.localeCompare(b.entry.space.name) ||
          a.entry.space.id.localeCompare(b.entry.space.id),
      );

    for (const { entry, targetDate } of targetProjects) {
      const start = toIcsDate(targetDate);
      const end = nextDayIcsDate(targetDate);
      if (!start || !end) continue;
      const done = entry.doneItemCount ?? 0;
      const total = entry.itemCount + done;
      const progressText = describeProjectProgress(done, total);
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:b4work-space-target-${sanitizeUidPart(entry.space.id)}@local`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART;VALUE=DATE:${start}`);
      lines.push(`DTEND;VALUE=DATE:${end}`);
      lines.push(`SUMMARY:${escapeIcsText(`${entry.space.name} (target day)`)}`);
      lines.push("STATUS:CONFIRMED");
      lines.push("TRANSP:TRANSPARENT");
      lines.push(`URL:${buildSpaceCalendarUrl(baseOrigin, entry.space.slug)}`);
      lines.push(`CATEGORIES:${escapeIcsText(entry.space.name)}`);
      if (!summaryOnly && progressText) {
        lines.push(`DESCRIPTION:${escapeIcsText(progressText)}`);
      }
      lines.push("END:VEVENT");
    }

    // Also emit open Space Project target dates strictly within allowedSpaceIds.
    const spaceProjectTargets = spacesWithMeta
      .filter((entry) => allowedSpaceIds.has(entry.space.id))
      .flatMap((entry) =>
        (entry.projects ?? [])
          .filter(
            (proj) =>
              proj.archivedAt === null &&
              proj.targetDate !== null &&
              isOpenProjectStatus(proj.status),
          )
          .map((proj) => ({ entry, proj, targetDate: proj.targetDate as string })),
      )
      .sort(
        (a, b) =>
          a.targetDate.localeCompare(b.targetDate) ||
          a.proj.name.localeCompare(b.proj.name) ||
          a.proj.id.localeCompare(b.proj.id),
      );

    for (const { entry, proj, targetDate } of spaceProjectTargets) {
      const start = toIcsDate(targetDate);
      const end = nextDayIcsDate(targetDate);
      if (!start || !end) continue;
      const progressText = describeProjectProgress(proj.doneItems, proj.totalItems);
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:b4work-project-target-${sanitizeUidPart(proj.id)}@local`);
      lines.push(`DTSTAMP:${dtstamp}`);
      lines.push(`DTSTART;VALUE=DATE:${start}`);
      lines.push(`DTEND;VALUE=DATE:${end}`);
      lines.push(`SUMMARY:${escapeIcsText(`${proj.name} (target day)`)}`);
      lines.push("STATUS:CONFIRMED");
      lines.push("TRANSP:TRANSPARENT");
      lines.push(`URL:${buildProjectCalendarUrl(baseOrigin, entry.space.slug, proj.slug)}`);
      lines.push(`CATEGORIES:${escapeIcsText(entry.space.name)}`);
      if (!summaryOnly && progressText) {
        lines.push(`DESCRIPTION:${escapeIcsText(progressText)}`);
      }
      lines.push("END:VEVENT");
    }
  }

  lines.push("END:VCALENDAR");
  return `${lines.map((l) => foldIcsLine(l)).join("\r\n")}\r\n`;
}

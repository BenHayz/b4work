import {
  DateKeySchema,
  DEFAULT_DAEMON_PORT,
  formatIcsMorningTrigger,
  shiftDateKey,
} from "@b4work/contracts";
import type { CoreContext } from "./context.ts";
import * as cyclesDomain from "./cycles.ts";
import { B4WorkError } from "./errors.ts";
import { ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { formatModuleDisabledMessage } from "./modules.ts";
import { getReminderSettings } from "./reminders.ts";
import * as spacesDomain from "./spaces.ts";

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

/**
 * Generates an RFC 5545 `text/calendar` feed for B4Work scheduled items, due-date milestones,
 * and active/upcoming Focus Cycles, enforcing `calendar` & `cycles` module gating, echo-loop
 * exclusion, privacy-by-default (`summaryOnly: true`), strict escaping, and 75-octet folding.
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
        .filter((s) => s.modules.some((m) => m.manifest.id === "calendar" && m.effectiveEnabled))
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
  const dtstamp = formatUtcDtstamp(options.now ?? new Date(ctx.nowIso()));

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
  for (const row of rows) {
    if (
      row.completed_at !== null ||
      row.status_group === "done" ||
      row.status_group === "canceled"
    ) {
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

  const emitItemDescription = (item: ReturnType<typeof mapItemRow>, spaceName: string | null) => {
    if (summaryOnly) return null;
    const parts: string[] = [];
    if (spaceName) parts.push(`Space: ${spaceName}`);
    if (item.priority !== "none") parts.push(`Priority: ${item.priority}`);
    if (item.estimatedMinutes !== null) parts.push(`Estimate: ~${item.estimatedMinutes}m`);
    if (item.daySlot) parts.push(`Time of day: ${item.daySlot}`);
    const body = item.description.trim();
    if (body) parts.push(body);
    if (parts.length === 0) return null;
    return parts.join("\n").slice(0, 2000);
  };

  const emitDueAlarm = (title: string) => {
    lines.push("BEGIN:VALARM");
    lines.push("ACTION:DISPLAY");
    lines.push(`TRIGGER:${reminderTrigger}`);
    lines.push(`DESCRIPTION:${escapeIcsText(`Due today: ${title}`)}`);
    lines.push("END:VALARM");
  };

  for (const item of scopedItems) {
    const spaceName = item.spaceId ? (spaceById.get(item.spaceId)?.space.name ?? null) : null;
    const donePrefix = item.completedAt ? "[Done] " : "";
    const safeId = sanitizeUidPart(item.id);
    const desc = emitItemDescription(item, spaceName);
    const itemUrl = buildItemCalendarUrl(baseOrigin, item.id);
    const dueKey = extractDueDateKey(item.dueAt);
    const canRemindDue = includeReminders && !closedItemIds.has(item.id);

    if (item.scheduledFor) {
      const start = toIcsDate(item.scheduledFor);
      const end = nextDayIcsDate(item.scheduledFor);
      if (start && end) {
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:b4work-item-${safeId}@local`);
        lines.push(`DTSTAMP:${dtstamp}`);
        lines.push(`DTSTART;VALUE=DATE:${start}`);
        lines.push(`DTEND;VALUE=DATE:${end}`);
        lines.push(`SUMMARY:${escapeIcsText(`${donePrefix}${item.title}`)}`);
        lines.push("STATUS:CONFIRMED");
        lines.push("TRANSP:TRANSPARENT");
        lines.push(`URL:${itemUrl}`);
        if (spaceName) lines.push(`CATEGORIES:${escapeIcsText(spaceName)}`);
        if (desc) lines.push(`DESCRIPTION:${escapeIcsText(desc)}`);
        if (canRemindDue && dueKey === item.scheduledFor) {
          emitDueAlarm(item.title);
        }
        lines.push("END:VEVENT");
      }
    }

    if (dueKey && dueKey !== item.scheduledFor) {
      const start = toIcsDate(dueKey);
      const end = nextDayIcsDate(dueKey);
      if (start && end) {
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:b4work-due-${safeId}@local`);
        lines.push(`DTSTAMP:${dtstamp}`);
        lines.push(`DTSTART;VALUE=DATE:${start}`);
        lines.push(`DTEND;VALUE=DATE:${end}`);
        lines.push(`SUMMARY:${escapeIcsText(`${donePrefix}[Due] ${item.title}`)}`);
        lines.push("STATUS:CONFIRMED");
        lines.push("TRANSP:TRANSPARENT");
        lines.push(`URL:${itemUrl}`);
        if (spaceName) lines.push(`CATEGORIES:${escapeIcsText(spaceName)}`);
        if (desc) lines.push(`DESCRIPTION:${escapeIcsText(desc)}`);
        if (canRemindDue) {
          emitDueAlarm(item.title);
        }
        lines.push("END:VEVENT");
      }
    }
  }

  // Emit active & upcoming Focus Cycles strictly double-gated by BOTH `cycles` AND `calendar` in each Space!
  if (includeCycles && options.spaceId !== null && allowedSpaceIds.size > 0) {
    const activeCycles = cyclesDomain
      .listCycles(ctx, {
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

  lines.push("END:VCALENDAR");
  return `${lines.map((l) => foldIcsLine(l)).join("\r\n")}\r\n`;
}

/** Opt-in due-date and timed-item reminder preferences (off by default, stored in `app_state`). */
export interface ReminderSettings {
  /** Off by default: sends one morning summary alert per local day when something is due or left over. */
  morningReminderEnabled: boolean;
  /** Local 24-hour start time (`HH:MM`, default `"09:00"`) for the morning summary and calendar deadline alarms. */
  morningReminderTime: string;
  /** Off by default: attaches morning `VALARM` reminders to open due-date events in the `.ics` feed. */
  calendarFeedReminders: boolean;
  /** Off by default: sends a notification ten minutes before an open timed item starts. */
  timedItemReminderEnabled: boolean;
}

export interface UpdateReminderSettingsInput {
  morningReminderEnabled?: boolean;
  morningReminderTime?: string;
  calendarFeedReminders?: boolean;
  timedItemReminderEnabled?: boolean;
}

export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  morningReminderEnabled: false,
  morningReminderTime: "09:00",
  calendarFeedReminders: false,
  timedItemReminderEnabled: false,
};

export const REMINDER_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidReminderTime(value: string): boolean {
  return REMINDER_TIME_RE.test(value);
}

export function parseReminderTime(value: string): { hour: number; minute: number } | null {
  const match = REMINDER_TIME_RE.exec(value);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * Formats a local `HH:MM` morning time as an RFC 5545 relative `DURATION` offset from an all-day
 * event's `DTSTART;VALUE=DATE` midnight (e.g. `"09:00"` -> `"PT9H"`, `"08:30"` -> `"PT8H30M"`).
 */
export function formatIcsMorningTrigger(timeHHMM: string): string {
  const parsed = parseReminderTime(timeHHMM) ?? { hour: 9, minute: 0 };
  if (parsed.hour === 0 && parsed.minute === 0) return "PT0S";
  const parts: string[] = [];
  if (parsed.hour > 0) parts.push(`${parsed.hour}H`);
  if (parsed.minute > 0) parts.push(`${parsed.minute}M`);
  return `PT${parts.join("")}`;
}

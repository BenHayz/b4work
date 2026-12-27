import {
  DEFAULT_REMINDER_SETTINGS,
  DateKeySchema,
  type ReminderSettings,
  type UpdateReminderSettingsInput,
  isValidReminderTime,
} from "@b4work/contracts";
import { readAppState, writeAppState } from "./appState.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";

/** Where opt-in morning reminder and calendar deadline alarm settings live in `app_state`. */
export const REMINDER_SETTINGS_KEY = "reminder_settings";

/** Local `YYYY-MM-DD` date key when the daily morning summary notification was last emitted. */
export const MORNING_REMINDER_LAST_SENT_KEY = "morning_reminder_last_sent";

export function getReminderSettings(ctx: Pick<CoreContext, "conn">): ReminderSettings {
  const stored = readAppState<Partial<ReminderSettings>>(ctx, REMINDER_SETTINGS_KEY);
  return {
    morningReminderEnabled: stored?.morningReminderEnabled === true,
    morningReminderTime:
      typeof stored?.morningReminderTime === "string" &&
      isValidReminderTime(stored.morningReminderTime)
        ? stored.morningReminderTime
        : DEFAULT_REMINDER_SETTINGS.morningReminderTime,
    calendarFeedReminders: stored?.calendarFeedReminders === true,
  };
}

export function updateReminderSettings(
  ctx: CoreContext,
  patch: UpdateReminderSettingsInput,
  options: MutationOptions = {},
): ReminderSettings {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may change reminder settings");
  }
  const current = getReminderSettings(ctx);
  let morningReminderTime = current.morningReminderTime;
  if (patch.morningReminderTime !== undefined) {
    const trimmed = patch.morningReminderTime.trim();
    if (!isValidReminderTime(trimmed)) {
      throw new B4WorkError("VALIDATION", "Use a 24-hour time such as 09:00");
    }
    morningReminderTime = trimmed;
  }
  const next: ReminderSettings = {
    morningReminderEnabled: patch.morningReminderEnabled ?? current.morningReminderEnabled,
    morningReminderTime,
    calendarFeedReminders: patch.calendarFeedReminders ?? current.calendarFeedReminders,
  };
  writeAppState(ctx, REMINDER_SETTINGS_KEY, next);
  return next;
}

export function getMorningReminderLastSentDate(ctx: Pick<CoreContext, "conn">): string | null {
  const stored = readAppState<unknown>(ctx, MORNING_REMINDER_LAST_SENT_KEY);
  if (typeof stored !== "string") return null;
  return DateKeySchema.safeParse(stored).success ? stored : null;
}

export function setMorningReminderLastSentDate(ctx: CoreContext, dateKey: string): void {
  writeAppState(ctx, MORNING_REMINDER_LAST_SENT_KEY, dateKey);
}

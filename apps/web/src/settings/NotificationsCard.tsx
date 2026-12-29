import type {
  BootstrapPayload,
  ReminderSettings,
  UpdateReminderSettingsInput,
} from "@b4work/contracts";
import { DEFAULT_REMINDER_SETTINGS, isValidReminderTime } from "@b4work/contracts/reminders";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { api } from "../lib/api.ts";
import { isModuleOn } from "../lib/modules.ts";
import {
  type NotificationState,
  showExample,
  turnOffNotifications,
  turnOnNotifications,
  useNotificationState,
} from "../lib/notifications.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { Switch } from "../ui/Switch.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

function describe(state: NotificationState): string {
  const { b4workDesktop } = window;
  const howItWorks = b4workDesktop
    ? "Also while the window is closed, for as long as B4Work is in the menu bar."
    : "Only for this browser, while B4Work is open in it. That can be in the background.";
  switch (state) {
    case "unavailable":
      return window.isSecureContext
        ? "This browser can't show notifications."
        : "Browsers only allow notifications on the computer that B4Work runs on, or at an address that starts with https.";
    case "blocked":
      return "Your browser blocks notifications from B4Work. Allow them in the browser's settings for this page.";
    case "on":
      return `${howItWorks} If none shows up, ${
        b4workDesktop
          ? "allow them for B4Work in the settings of your computer."
          : "your computer may be hiding notifications from this browser."
      }`;
    default:
      return howItWorks;
  }
}

export function NotificationsCard(props: { bootstrap: BootstrapPayload }) {
  const state = useNotificationState();
  // Also when only some Spaces have agents
  const hasAgents = props.bootstrap.modules.some(
    ({ manifest, globalMode }) => manifest.id === "agents" && globalMode !== "disabled",
  );
  const hasToday = isModuleOn(props.bootstrap, "today");
  const reasons = [
    hasAgents ? "when an agent asks you something, wants your approval or hands in work" : "",
    hasToday ? "when a focus timer ends" : "",
  ].filter(Boolean);
  if (reasons.length === 0) return null;

  return (
    <SettingsCard
      title="Notifications"
      description={`Your computer tells you ${reasons.join(", and ")}.`}
      action={
        <Switch
          checked={state === "on"}
          label="Show notifications"
          disabled={state === "unavailable"}
          onChange={(on) => (on ? void turnOnNotifications() : turnOffNotifications())}
        />
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <p
          className={`min-w-0 flex-1 basis-64 leading-relaxed ${
            state === "blocked" ? "text-amber-200" : "text-ink-secondary"
          }`}
        >
          {describe(state)}
        </p>
        {state === "on" && (
          <button type="button" onClick={showExample} className={SECONDARY_BUTTON}>
            Show an example
          </button>
        )}
      </div>
      {hasToday && (
        <MorningReminderRow
          notificationsOn={state === "on"}
          initial={props.bootstrap.reminderSettings ?? DEFAULT_REMINDER_SETTINGS}
        />
      )}
    </SettingsCard>
  );
}

function MorningReminderRow(props: { notificationsOn: boolean; initial: ReminderSettings }) {
  const queryClient = useQueryClient();
  const timeId = useId();
  const [settings, setSettings] = useState<ReminderSettings>(props.initial);
  const [timeDraft, setTimeDraft] = useState(props.initial.morningReminderTime);

  useEffect(() => {
    setSettings({
      morningReminderEnabled: props.initial.morningReminderEnabled,
      morningReminderTime: props.initial.morningReminderTime,
      calendarFeedReminders: props.initial.calendarFeedReminders,
      timedItemReminderEnabled: props.initial.timedItemReminderEnabled,
    });
    setTimeDraft(props.initial.morningReminderTime);
  }, [
    props.initial.morningReminderEnabled,
    props.initial.morningReminderTime,
    props.initial.calendarFeedReminders,
    props.initial.timedItemReminderEnabled,
  ]);

  const save = useMutation({
    mutationFn: (patch: UpdateReminderSettingsInput) => api.updateReminderSettings(patch),
    onSuccess: (saved) => {
      setSettings(saved);
      setTimeDraft(saved.morningReminderTime);
      queryClient.setQueryData(queryKeys.reminderSettings(), saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    meta: { showsOwnError: true },
  });

  const canToggleMorning = props.notificationsOn || settings.morningReminderEnabled;
  const canToggleTimed = props.notificationsOn || settings.timedItemReminderEnabled;

  return (
    <div className="space-y-3 border-t border-border-subtle pt-3 text-xs">
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-medium text-ink-primary">Morning reminder</div>
            <p className="text-ink-secondary">
              Once a day when something is due or left from earlier.
            </p>
          </div>
          <Switch
            checked={settings.morningReminderEnabled}
            label="Morning reminder"
            disabled={save.isPending || !canToggleMorning}
            onChange={(morningReminderEnabled) => save.mutate({ morningReminderEnabled })}
          />
        </div>
        {!props.notificationsOn && (
          <p className="text-ink-secondary">
            Turn on notifications above to get a morning reminder.
          </p>
        )}
        {settings.morningReminderEnabled && (
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={timeId} className="text-ink-secondary">
              Start time
            </label>
            <input
              id={timeId}
              type="time"
              aria-label="Morning reminder time"
              value={timeDraft}
              disabled={save.isPending}
              onChange={(e) => {
                const next = e.target.value;
                setTimeDraft(next);
                if (isValidReminderTime(next) && next !== settings.morningReminderTime) {
                  save.mutate({ morningReminderTime: next });
                }
              }}
              className={`${FIELD} w-auto`}
            />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="font-medium text-ink-primary">Before items with a time</div>
          <p className="text-ink-secondary">Ten minutes before an item with a clock time.</p>
        </div>
        <Switch
          checked={settings.timedItemReminderEnabled}
          label="Before items with a time"
          disabled={save.isPending || !canToggleTimed}
          onChange={(timedItemReminderEnabled) => save.mutate({ timedItemReminderEnabled })}
        />
      </div>
      {save.error && (
        <p role="alert" className="text-danger">
          {save.error.message}
        </p>
      )}
    </div>
  );
}

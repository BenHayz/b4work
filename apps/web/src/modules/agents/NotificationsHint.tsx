import { Bell } from "lucide-react";
import {
  turnOffNotifications,
  turnOnNotifications,
  useNotificationState,
} from "../../lib/notifications.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";

/** Offers notifications once, where they help most. After that they are in the settings. */
export function NotificationsHint() {
  if (useNotificationState() !== "new") return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-border-subtle bg-surface-elevated py-2.5 pr-2.5 pl-4">
      <p className="flex min-w-0 flex-1 basis-64 items-center gap-2.5 text-sm text-ink-secondary">
        <Bell className="h-4 w-4 shrink-0 text-ink-muted" />
        Your computer can tell you when an agent needs you.
      </p>
      <div className="flex items-center gap-1">
        <button type="button" onClick={turnOffNotifications} className={QUIET_BUTTON}>
          No, thanks
        </button>
        <button
          type="button"
          onClick={() => void turnOnNotifications()}
          className={SECONDARY_BUTTON}
        >
          Turn on notifications
        </button>
      </div>
    </div>
  );
}

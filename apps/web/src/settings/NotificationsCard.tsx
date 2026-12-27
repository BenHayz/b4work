import type { BootstrapPayload } from "@b4work/contracts";
import { isModuleOn } from "../lib/modules.ts";
import {
  type NotificationState,
  showExample,
  turnOffNotifications,
  turnOnNotifications,
  useNotificationState,
} from "../lib/notifications.ts";
import { Switch } from "../ui/Switch.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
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
  const reasons = [
    hasAgents ? "when an agent asks you something, wants your approval or hands in work" : "",
    isModuleOn(props.bootstrap, "today") ? "when a focus timer ends" : "",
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
    </SettingsCard>
  );
}

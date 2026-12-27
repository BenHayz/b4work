import type { BootstrapPayload } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { Monitor, Moon, Sun } from "lucide-react";
import { useId } from "react";
import {
  formatHumanDateKey,
  formatMoment,
  nextMondayDateKey,
  useTodayDateKey,
} from "../lib/date.ts";
import { isModuleOn } from "../lib/modules.ts";
import {
  THEME_PALETTES,
  setPalette,
  setTheme,
  useResolvedTheme,
  useThemePalette,
  useThemePreference,
} from "../lib/theme.ts";
import { useUpdateFirstSteps } from "../lib/useFirstSteps.ts";
import { SampleButton } from "../shell/SampleButton.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { DesktopCards } from "./DesktopCards.tsx";
import { NotificationsCard } from "./NotificationsCard.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { useRoutine } from "./useRoutine.ts";

export function GeneralSettings(props: { bootstrap: BootstrapPayload }) {
  return (
    <>
      <SettingsCard
        title="Theme"
        description="System follows the light or dark setting of this device."
        action={
          <SegmentedControl
            label="Theme"
            value={useThemePreference()}
            onChange={setTheme}
            options={[
              { value: "system", label: "System", icon: Monitor },
              { value: "dark", label: "Dark", icon: Moon },
              { value: "light", label: "Light", icon: Sun },
            ]}
          />
        }
      >
        <PalettePicker />
      </SettingsCard>
      <NotificationsCard bootstrap={props.bootstrap} />
      {window.b4workDesktop && <DesktopCards app={window.b4workDesktop} />}
      {isModuleOn(props.bootstrap, "pages") && (
        <WeeklyPageCard hasReview={isModuleOn(props.bootstrap, "today")} />
      )}
      <FirstStepsSettings bootstrap={props.bootstrap} />
      <SettingsCard
        title="Sample project"
        description="Examples to look around in, for the modules you use. What you add or change yourself stays when you remove it."
        action={<SampleButton sample={props.bootstrap.sample} />}
      />
    </>
  );
}

function PalettePicker() {
  const name = useId();
  const palette = useThemePalette();
  const resolved = useResolvedTheme();
  return (
    <fieldset aria-label="Color theme" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {THEME_PALETTES.map((option) => {
        const swatch = option.swatch[resolved];
        return (
          <label
            key={option.id}
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg border border-border-subtle bg-surface-base px-2.5 py-2 text-xs font-medium text-ink-secondary transition-colors hover:border-border-strong hover:text-ink-primary has-checked:border-accent has-checked:bg-accent/10 has-checked:text-ink-primary has-focus-visible:ring-2 has-focus-visible:ring-accent has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-surface-elevated"
          >
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={palette === option.id}
              onChange={() => setPalette(option.id)}
              className="absolute inset-0 cursor-pointer appearance-none"
            />
            <span
              aria-hidden="true"
              className="relative flex h-5 w-7 shrink-0 overflow-hidden rounded border border-border-strong/70"
              style={{ backgroundColor: swatch.base }}
            >
              <span
                className="h-full w-2.5 border-r border-border-strong/50"
                style={{ backgroundColor: swatch.elevated }}
              />
              <span
                className="m-auto h-2 w-2 rounded-full"
                style={{ backgroundColor: swatch.accent }}
              />
            </span>
            <span className="truncate">{option.name}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function FirstStepsSettings(props: { bootstrap: BootstrapPayload }) {
  const { firstSteps } = props.bootstrap;
  const update = useUpdateFirstSteps();
  return (
    <SettingsCard
      title="First steps"
      description="A short list on Today of things to try."
      action={
        <Switch
          checked={firstSteps ? !firstSteps.hidden : false}
          label="Show the first steps on Today"
          disabled={update.isPending}
          onChange={(show) => update.mutate({ hidden: !show })}
        />
      }
    />
  );
}

function WeeklyPageCard(props: { hasReview: boolean }) {
  const { routine, update } = useRoutine("weekly_review_page");
  const todayKey = useTodayDateKey();
  if (!routine) return null;
  return (
    <SettingsCard
      title={routine.name}
      description={routine.description}
      action={
        <Switch
          checked={routine.enabled}
          label="Write a page about every week"
          onChange={(enabled) => update.mutate({ id: routine.id, enabled })}
        />
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <p className={routine.lastStatus === "error" ? "text-danger" : "text-ink-secondary"}>
          {routine.lastRunAt
            ? `${formatMoment(routine.lastRunAt)}: ${routine.lastSummary}`
            : routine.enabled
              ? `The first page comes on ${formatHumanDateKey(nextMondayDateKey(todayKey))}.`
              : "No page yet."}
        </p>
        {props.hasReview && (
          <Link to="/review" className={SECONDARY_BUTTON}>
            Open the weekly review
          </Link>
        )}
      </div>
    </SettingsCard>
  );
}

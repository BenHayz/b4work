import type { BootstrapPayload } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import {
  formatHumanDateKey,
  formatMoment,
  nextMondayDateKey,
  useTodayDateKey,
} from "../lib/date.ts";
import { isModuleOn } from "../lib/modules.ts";
import { formatNumberDisplay, parseNumber } from "../lib/numbers.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  setPalette,
  setTheme,
  THEME_PALETTES,
  useResolvedTheme,
  useThemePalette,
  useThemePreference,
} from "../lib/theme.ts";
import { useUpdateFirstSteps } from "../lib/useFirstSteps.ts";
import { SampleButton } from "../shell/SampleButton.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";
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
      <DailyCapacityCard bootstrap={props.bootstrap} />
      {isModuleOn(props.bootstrap, "intake") && <InboxListCard bootstrap={props.bootstrap} />}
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
            className="relative flex cursor-pointer items-center gap-2.5 rounded-lg border border-border-subtle bg-surface-base px-2.5 py-2 text-xs font-medium text-ink-secondary transition-colors hover:border-border-strong hover:text-ink-primary has-checked:border-accent has-checked:bg-accent/10 has-checked:text-ink-primary forced-colors:has-checked:border-2 forced-colors:has-checked:border-[Highlight] forced-colors:has-checked:bg-[Highlight] forced-colors:has-checked:text-[HighlightText] has-focus-visible:ring-2 has-focus-visible:ring-accent has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-surface-elevated"
          >
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={palette === option.id}
              onChange={() => setPalette(option.id)}
              className="absolute inset-0 cursor-pointer appearance-none focus-visible:outline-hidden"
            />
            <span
              aria-hidden="true"
              className="relative flex h-5 w-7 shrink-0 overflow-hidden rounded border border-border-strong/70 forced-colors:forced-color-adjust-none"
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

function InboxListCard(props: { bootstrap: BootstrapPayload }) {
  const { bootstrap } = props;
  const selectId = useId();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const activeGroups = bootstrap.spaces
    .filter((entry) => entry.space.archivedAt === null)
    .map((entry) => ({
      space: entry.space,
      lists: (entry.lists ?? []).filter((list) => list.archivedAt === null),
    }))
    .filter((group) => group.lists.length > 0);

  const save = useMutation({
    mutationFn: (inboxListId: string | null) => api.updateInboxList(inboxListId),
    onSuccess: () => {
      setError(null);
      setSavedNotice(true);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Could not save default inbox list.");
    },
  });

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(false), 2000);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  return (
    <SettingsCard
      title="Default inbox list"
      description="Where new items captured in Intake land until you give them a day or move them to another list."
      action={
        <div className="flex items-center gap-2">
          <select
            id={selectId}
            aria-label="Default inbox list"
            value={bootstrap.inboxListId ?? ""}
            disabled={save.isPending}
            onChange={(e) => {
              const next = e.target.value || null;
              if (next === (bootstrap.inboxListId ?? null)) return;
              setSavedNotice(false);
              save.mutate(next);
            }}
            className={`${FIELD} max-w-56`}
          >
            <option value="">Not set (auto-create on capture)</option>
            {activeGroups.map(({ space, lists }) => (
              <optgroup key={space.id} label={space.name}>
                {lists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {list.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {savedNotice && (
            <span role="status" className="text-xs text-ink-muted">
              Saved
            </span>
          )}
        </div>
      }
    >
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </SettingsCard>
  );
}

function formatCapacityHours(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "";
  const hours = Math.round((minutes / 60) * 100) / 100;
  return formatNumberDisplay(hours);
}

function DailyCapacityCard(props: { bootstrap: BootstrapPayload }) {
  const savedMinutes = props.bootstrap.dailyCapacityMinutes ?? null;
  const savedText = formatCapacityHours(savedMinutes);
  const inputId = useId();
  const errorId = useId();
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const escapeRef = useRef(false);

  const save = useMutation({
    mutationFn: (minutes: number | null) => api.updateDailyCapacity(minutes),
    onSuccess: () => {
      setDraft(null);
      setError(null);
      setSavedNotice(true);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Could not save hours for a day.");
    },
  });

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(false), 2000);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  const value = draft ?? savedText;

  function commit(raw: string): boolean {
    const trimmed = raw.trim();
    if (trimmed === "") {
      setError(null);
      if (savedMinutes === null) {
        setDraft(null);
        return true;
      }
      save.mutate(null);
      return true;
    }
    const parsed = parseNumber(trimmed);
    if (!parsed.ok || parsed.value === null) {
      setError("Enter a number of hours up to 24, or leave it empty.");
      return false;
    }
    const minutes = Math.round(parsed.value * 60);
    if (parsed.value <= 0 || parsed.value > 24 || minutes < 1 || minutes > 1440) {
      setError("Enter a number of hours up to 24, or leave it empty.");
      return false;
    }
    setError(null);
    if (minutes === savedMinutes) {
      setDraft(null);
      return true;
    }
    save.mutate(minutes);
    return true;
  }

  return (
    <SettingsCard
      title="Hours for a day"
      description="How many hours of planned work fit in a day. Leave it empty to keep days without a limit. When a day goes over, Today, Plan the day, and the calendar mark the total in amber."
      action={
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <input
              id={inputId}
              type="text"
              inputMode="decimal"
              aria-label="Hours for a day"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              placeholder="e.g. 6"
              value={value}
              disabled={save.isPending}
              onChange={(e) => {
                setDraft(e.target.value);
                if (error) setError(null);
                if (savedNotice) setSavedNotice(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (commit(e.currentTarget.value)) e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  escapeRef.current = true;
                  setDraft(null);
                  setError(null);
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                if (escapeRef.current) {
                  escapeRef.current = false;
                  return;
                }
                if (draft !== null) commit(e.currentTarget.value);
              }}
              className={`${FIELD} w-20 text-right tabular-nums`}
            />
            <span className="text-xs text-ink-secondary">hours</span>
          </div>
          {savedMinutes !== null && (
            <button
              type="button"
              disabled={save.isPending}
              onClick={() => {
                setDraft(null);
                setError(null);
                save.mutate(null);
              }}
              className={QUIET_BUTTON}
            >
              Clear
            </button>
          )}
        </div>
      }
    >
      {error && (
        <p id={errorId} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      {!error && savedNotice && <p className="text-xs text-ink-secondary">Saved.</p>}
    </SettingsCard>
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

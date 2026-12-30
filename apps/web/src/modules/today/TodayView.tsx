import type { BackupInfo } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CalendarCheck } from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, formatMoment, useTodayDateKey } from "../../lib/date.ts";
import { isItemPanelOpen } from "../../lib/itemPanel.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import {
  acquireShortcutFieldGuard,
  isChordEventConsumed,
  isEditableElement,
  isFieldGoneSuppressed,
  isGChordActive,
  isModalOrDialogOpen,
} from "../../lib/shortcutState.ts";
import { matchesShortcut } from "../../lib/shortcuts.ts";
import { useLinkDrop } from "../../lib/useLinkDrop.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { RestoreBackupDialog } from "../../settings/RestoreBackupDialog.tsx";
import { readCorruptDatabaseError } from "../../shell/DamagedDatabaseScreen.tsx";
import { FirstStepsCard } from "../../shell/FirstStepsCard.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ErrorBoundary } from "../../ui/ErrorBoundary.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { Section } from "../../ui/Section.tsx";
import { NeedsMe } from "../agents/NeedsMe.tsx";
import { getWebModule } from "../registry.ts";
import type { ModuleRouteProps, TodaySectionProps } from "../types.ts";
import { CyclesToFinish } from "./CyclesToFinish.tsx";
import { DayPlan } from "./DayPlan.tsx";
import { FocusLog } from "./FocusLog.tsx";
import { FocusMenu } from "./FocusMenu.tsx";
import { ItemsToPlan, LeftoversMenu } from "./ItemsToPlan.tsx";
import { ProjectsComingUp } from "./ProjectsComingUp.tsx";
import { PrReviewSummaryCard } from "./PrReviewSummaryCard.tsx";
import { TodayHeader } from "./TodayHeader.tsx";

/** One day: what needs a decision first, then the plan, then habits and the daily log. */
export default function TodayView(props: ModuleRouteProps) {
  const { bootstrap, onOpenItem, onChangeDateKey } = props;
  const todayKey = useTodayDateKey();
  const dateKey = props.selectedDateKey ?? todayKey;
  const isToday = dateKey === todayKey;
  const isPast = dateKey < todayKey;
  const [wantsToPick, setWantsToPick] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState<{
    backup: BackupInfo;
    moment: string;
  } | null>(null);
  const isPicking = wantsToPick && !isPast;
  const addRef = useRef<HTMLInputElement | null>(null);

  const today = useQuery({
    queryKey: queryKeys.todaySummary(dateKey),
    queryFn: () => api.getTodaySummary(dateKey),
  });
  const summary = today.data?.summary;
  const backupProblem = bootstrap.backupProblem ?? null;
  const corruptToday = today.isError ? readCorruptDatabaseError(today.error) : null;
  const openRestore = (lastGood: { filename: string; createdAt: string }) =>
    setRestoringBackup({
      backup: { filename: lastGood.filename, createdAt: lastGood.createdAt, sizeBytes: 0 },
      moment: formatMoment(lastGood.createdAt),
    });
  const focus = useQuery({
    queryKey: queryKeys.focus(dateKey),
    queryFn: () => api.getFocus(dateKey),
  }).data;

  const { canceledStatusIds } = useWorkspaceIndex(bootstrap);
  const { open, done, closed, unscheduledDue } = useMemo(() => {
    const items = summary?.scheduledItems ?? [];
    const isCanceled = (statusId: string | null) => canceledStatusIds.has(statusId ?? "");
    const done = items.filter((item) => item.completedAt);
    const canceled = items.filter((item) => !item.completedAt && isCanceled(item.statusId));
    const open = items.filter((item) => !item.completedAt && !isCanceled(item.statusId));
    const openIds = new Set(open.map((item) => item.id));
    const dueCandidates = [
      ...(summary?.dueItems ?? []),
      ...(isToday ? (summary?.needsMeItems ?? []) : []),
    ];
    const unscheduledDue: typeof open = [];
    const seenDue = new Set<string>();
    for (const item of dueCandidates) {
      if (
        item.scheduledFor === null &&
        !item.completedAt &&
        !isCanceled(item.statusId) &&
        item.dueAt?.slice(0, 10) === dateKey &&
        !openIds.has(item.id) &&
        !seenDue.has(item.id)
      ) {
        seenDue.add(item.id);
        unscheduledDue.push(item);
      }
    }
    return {
      open,
      done,
      closed: [...done, ...canceled],
      unscheduledDue,
    };
  }, [summary, canceledStatusIds, isToday, dateKey]);

  const showDay = (day: string) => onChangeDateKey?.(day === todayKey ? undefined : day);
  const dropDateKey = isPast ? todayKey : dateKey;
  const linkDrop = useLinkDrop({
    scheduledFor: dropDateKey,
    placeLabel: `for ${dayInWords(dropDateKey, todayKey)}`,
    onOpenItem,
  });
  const onAction = (action: "prev" | "next" | "pick") => {
    if (action === "prev") showDay(shiftDateKey(dateKey, -1));
    else if (action === "next") showDay(shiftDateKey(dateKey, 1));
    else if (!isPast) setWantsToPick(!wantsToPick);
  };
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const action =
        matchesShortcut(e, "[") || matchesShortcut(e, "shift+ArrowLeft")
          ? "prev"
          : matchesShortcut(e, "]") || matchesShortcut(e, "shift+ArrowRight")
            ? "next"
            : !e.repeat && matchesShortcut(e, "P")
              ? "pick"
              : undefined;
      if (!action) return;
      if (isGChordActive() || isChordEventConsumed(e) || isFieldGoneSuppressed(e)) return;
      if (isEditableElement(e.target) || isModalOrDialogOpen() || isItemPanelOpen()) return;
      e.preventDefault();
      onActionRef.current(action);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, []);

  return (
    <div
      {...linkDrop.dropProps}
      className={`mx-auto max-w-3xl space-y-6 has-data-bulk-bar:pb-28 ${
        linkDrop.isDraggingLink
          ? "rounded-xl ring-2 ring-accent/60 ring-offset-4 ring-offset-surface-base"
          : ""
      }`}
    >
      {linkDrop.isDraggingLink && (
        <div
          role="status"
          className="rounded-lg border border-accent/50 bg-accent/10 px-3.5 py-2 text-xs font-medium text-ink-primary"
        >
          Drop link to add for {dayInWords(dropDateKey, todayKey)}
        </div>
      )}
      <TodayHeader
        bootstrap={bootstrap}
        dateKey={dateKey}
        todayKey={todayKey}
        open={open}
        unscheduledDue={unscheduledDue}
        openTotal={summary?.scheduledOpenTotal}
        doneCount={summary?.scheduledDoneTotal ?? done.length}
        focusMinutes={focus?.todayMinutes ?? 0}
        withAgents={isToday ? (summary?.waitingOnAgentItems ?? []) : []}
        withAgentsTotal={isToday ? summary?.waitingOnAgentTotal : undefined}
        onChangeDateKey={showDay}
      >
        {!isToday ? (
          <button type="button" onClick={() => showDay(todayKey)} className={QUIET_BUTTON}>
            Back to today
          </button>
        ) : (
          <Link to="/review" className={QUIET_BUTTON}>
            Weekly review
          </Link>
        )}
        {dateKey <= todayKey && (
          <FocusMenu
            bootstrap={bootstrap}
            dateKey={dateKey}
            running={bootstrap.activeFocusSession}
            onOpenTimer={() => props.onOpenFocusWindow?.()}
          />
        )}
        {!isPast && (
          <button
            type="button"
            aria-expanded={isPicking}
            title="Pick from your items (P)"
            onClick={() => setWantsToPick(!wantsToPick)}
            className={PRIMARY_BUTTON}
          >
            <CalendarCheck className="h-3.5 w-3.5" />
            Plan the day
          </button>
        )}
      </TodayHeader>

      {backupProblem && (backupProblem.corrupt || isToday) && (
        <div
          role="alert"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs text-ink-primary ${
            backupProblem.corrupt
              ? "border-danger/40 bg-danger/10"
              : "border-warning/30 bg-warning/10"
          }`}
        >
          <span>
            {backupProblem.corrupt ? (
              <>
                Your B4Work database is damaged, so backups can't be saved.{" "}
                {backupProblem.lastGoodBackup
                  ? `Your last good backup is from ${formatMoment(backupProblem.lastGoodBackup.createdAt)}.`
                  : "Open Backups to check for a copy in another folder."}
              </>
            ) : backupProblem.since ? (
              `B4Work couldn't make a backup since ${formatMoment(backupProblem.since)}: ${backupProblem.message.replace(/\.+$/, "")}.`
            ) : (
              `B4Work couldn't make a backup: ${backupProblem.message.replace(/\.+$/, "")}.`
            )}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {backupProblem.corrupt && backupProblem.lastGoodBackup && (
              <button
                type="button"
                onClick={() => {
                  if (backupProblem.lastGoodBackup) openRestore(backupProblem.lastGoodBackup);
                }}
                className={PRIMARY_BUTTON}
              >
                Restore last good backup
              </button>
            )}
            <Link
              to="/settings/$section"
              params={{ section: "backups" }}
              className={SECONDARY_BUTTON}
            >
              Open Backups
            </Link>
          </div>
        </div>
      )}

      {summary ? (
        <>
          {isToday && (
            <>
              {bootstrap.backupCopyProblem && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-ink-primary"
                >
                  <span>
                    {bootstrap.backupCopyProblem.since
                      ? `Backup copies haven't worked since ${formatMoment(bootstrap.backupCopyProblem.since)}. `
                      : "Backup copies aren't working. "}
                    {bootstrap.backupCopyProblem.message}
                  </span>
                  <Link
                    to="/settings/$section"
                    params={{ section: "backups" }}
                    className={SECONDARY_BUTTON}
                  >
                    Open Backups
                  </Link>
                </div>
              )}
              {bootstrap.githubSyncProblem && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-ink-primary"
                >
                  <span>
                    {bootstrap.githubSyncProblem.since
                      ? `GitHub sync hasn't worked since ${formatMoment(bootstrap.githubSyncProblem.since)}. `
                      : "GitHub sync isn't working. "}
                    {bootstrap.githubSyncProblem.message}
                  </span>
                  <Link
                    to="/settings/$section"
                    params={{ section: "connections" }}
                    className={SECONDARY_BUTTON}
                  >
                    Open Connections
                  </Link>
                </div>
              )}
              <FirstStepsCard bootstrap={bootstrap} onAddItem={() => addRef.current?.focus()} />
              <NeedsMe
                bootstrap={bootstrap}
                waiting={{
                  data: {
                    items: summary.needsMeItems,
                    total: summary.needsMeTotal,
                    activeBlockerCounts: summary.activeBlockerCounts,
                  },
                  isError: false,
                  refetch: today.refetch,
                }}
                onOpenItem={onOpenItem}
              />
              <PrReviewSummaryCard
                enabled={Boolean(bootstrap.prReviewQueueEnabled)}
                todayKey={todayKey}
              />
              <CyclesToFinish bootstrap={bootstrap} />
              <ProjectsComingUp
                projects={summary.upcomingProjects ?? []}
                dateKey={dateKey}
                isToday
              />
              <ItemsToPlan
                title="Due soon"
                items={summary.dueItems ?? []}
                total={summary.dueTotal}
                overdueGroup={{
                  todayKey,
                  overdueCount: summary.overdueCount ?? 0,
                }}
                allLink={
                  <Link to="/views" search={{ view: "builtin:overdue" }} className="text-link">
                    Open Overdue
                  </Link>
                }
                blockerCounts={summary.activeBlockerCounts}
                bootstrap={bootstrap}
                emptyFallbackRef={addRef}
                onOpenItem={onOpenItem}
              />
              <ItemsToPlan
                title="Left from earlier"
                items={summary.rolloverItems}
                total={summary.rolloverTotal}
                blockerCounts={summary.activeBlockerCounts}
                bootstrap={bootstrap}
                emptyFallbackRef={addRef}
                action={
                  (summary.rolloverTotal ?? summary.rolloverItems.length) > 1 && (
                    <LeftoversMenu dateKey={dateKey} />
                  )
                }
                onOpenItem={onOpenItem}
              />
            </>
          )}
          {!isToday && (
            <ProjectsComingUp
              projects={summary.upcomingProjects ?? []}
              dateKey={dateKey}
              isToday={false}
            />
          )}
          <DayPlan
            bootstrap={bootstrap}
            summary={summary}
            todayKey={todayKey}
            open={open}
            unscheduledDue={unscheduledDue}
            closed={closed}
            isPicking={isPicking}
            onPick={setWantsToPick}
            addRef={addRef}
            onOpenItem={onOpenItem}
          />
          <FocusLog
            sessions={focus?.sessions.filter(({ status }) => status === "completed") ?? []}
            totalMinutes={focus?.todayMinutes ?? 0}
            onOpenItem={onOpenItem}
          />
        </>
      ) : today.isError ? (
        corruptToday ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-danger/10 p-4 text-sm text-ink-primary"
          >
            <span>
              Could not load this day because your B4Work database is damaged.
              {!backupProblem?.corrupt && corruptToday.lastGoodBackup
                ? ` Your last good backup is from ${formatMoment(corruptToday.lastGoodBackup.createdAt)}.`
                : ""}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {!backupProblem?.corrupt && corruptToday.lastGoodBackup && (
                <button
                  type="button"
                  onClick={() => {
                    if (corruptToday.lastGoodBackup) openRestore(corruptToday.lastGoodBackup);
                  }}
                  className={PRIMARY_BUTTON}
                >
                  Restore last good backup
                </button>
              )}
              {!backupProblem?.corrupt && (
                <Link
                  to="/settings/$section"
                  params={{ section: "backups" }}
                  className={SECONDARY_BUTTON}
                >
                  Open Backups
                </Link>
              )}
              <button
                type="button"
                onClick={() => void today.refetch()}
                className={SECONDARY_BUTTON}
              >
                Try again
              </button>
            </div>
          </div>
        ) : (
          <LoadError message="Could not load this day." onRetry={() => void today.refetch()} />
        )
      ) : (
        <p className="text-sm text-ink-secondary">Loading...</p>
      )}

      <ModuleSections
        bootstrap={bootstrap}
        dateKey={dateKey}
        todayKey={todayKey}
        onOpenItem={onOpenItem}
      />

      {restoringBackup && (
        <RestoreBackupDialog
          backup={restoringBackup.backup}
          moment={restoringBackup.moment}
          onClose={() => setRestoringBackup(null)}
        />
      )}
    </div>
  );
}

/** What other modules add to a day, such as habits. */
function ModuleSections(props: TodaySectionProps) {
  const { bootstrap, dateKey, todayKey } = props;
  const { modules, spaces } = bootstrap;
  const isOn = ({ manifest: { id }, effectiveEnabled, globalMode }: (typeof modules)[number]) =>
    effectiveEnabled ||
    // The daily log belongs to no Space. Habits can.
    (id !== "pages" &&
      globalMode === "per_space" &&
      spaces.some((entry) =>
        entry.modules.some((m) => m.manifest.id === id && m.effectiveEnabled),
      ));
  return modules
    .filter(isOn)
    .flatMap(({ manifest }) => getWebModule(manifest.id).todaySection ?? [])
    .filter(({ untilToday }) => !untilToday || dateKey <= todayKey)
    .sort((a, b) => a.order - b.order)
    .map(({ id, title, component: Component }) => (
      <Section key={id} title={title}>
        <ErrorBoundary key={dateKey} label={title}>
          <Suspense fallback={<p className="text-sm text-ink-secondary">Loading...</p>}>
            <Component key={dateKey} {...props} />
          </Suspense>
        </ErrorBoundary>
      </Section>
    ));
}

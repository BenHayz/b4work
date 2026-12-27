import type { BootstrapPayload, Item } from "@b4work/contracts";
import { formatDuration, shiftDateKey } from "@b4work/contracts/date";
import { capitalize } from "@b4work/contracts/words";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { dayInWords, formatHumanDateKey } from "../../lib/date.ts";

/** The day that the page shows, how it is going, and the way to the days around it. */
export function TodayHeader(props: {
  bootstrap: BootstrapPayload;
  dateKey: string;
  todayKey: string;
  /** What is planned and still to do. */
  open: readonly Item[];
  /** True count of open items planned for this day (may exceed `open.length` when sliced). */
  openTotal?: number;
  doneCount: number;
  focusMinutes: number;
  withAgents: readonly Item[];
  withAgentsTotal?: number;
  onChangeDateKey: (dateKey: string) => void;
  /** What can be done with the day. */
  children: ReactNode;
}) {
  const { dateKey, open, openTotal, doneCount, focusMinutes, withAgents, withAgentsTotal } = props;
  const effectiveOpenTotal = Math.max(open.length, openTotal ?? open.length);
  const name = capitalize(dayInWords(dateKey, props.todayKey));
  const date = formatHumanDateKey(dateKey);
  const minutesToDo = open.reduce((sum, item) => sum + (item.estimatedMinutes ?? 0), 0);
  const facts = [
    name !== date && date,
    effectiveOpenTotal + doneCount > 0 && `${doneCount} of ${effectiveOpenTotal + doneCount} done`,
    minutesToDo > 0 && `~${formatDuration(minutesToDo)} to do`,
    focusMinutes > 0 && `${formatDuration(focusMinutes)} of focus`,
  ].filter((fact) => fact !== false);

  return (
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <div>
        <div className="-ml-1.5 flex items-center gap-0.5">
          <DayButton
            label="Previous day"
            shortcut="["
            onClick={() => props.onChangeDateKey(shiftDateKey(dateKey, -1))}
          >
            <ChevronLeft className="h-4 w-4" />
          </DayButton>
          <DayButton
            label="Next day"
            shortcut="]"
            onClick={() => props.onChangeDateKey(shiftDateKey(dateKey, 1))}
          >
            <ChevronRight className="h-4 w-4" />
          </DayButton>
          <h1 className="ml-1.5 text-xl font-semibold text-ink-primary">{name}</h1>
        </div>
        <p className="mt-1 text-sm text-ink-secondary">
          {facts.join(" · ")}
          {withAgents.length > 0 && (
            <>
              {facts.length > 0 && " · "}
              <AgentsLink bootstrap={props.bootstrap} items={withAgents} total={withAgentsTotal} />
            </>
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{props.children}</div>
    </header>
  );
}

function DayButton(props: {
  label: string;
  shortcut: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={`${props.label} (${props.shortcut})`}
      onClick={props.onClick}
      className="rounded p-1.5 text-ink-secondary outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
    >
      {props.children}
    </button>
  );
}

/** Goes to where these items are listed: all agents, those of one Space, or a view of all Spaces. */
function AgentsLink(props: {
  bootstrap: BootstrapPayload;
  items: readonly Item[];
  total?: number;
}) {
  const { bootstrap, items, total } = props;
  const count = Math.max(items.length, total ?? items.length);
  const text = `${count} with agents`;
  const className = "underline decoration-border-strong underline-offset-2 hover:text-ink-primary";
  if (bootstrap.modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled)) {
    return (
      <Link to="/agents" className={className}>
        {text}
      </Link>
    );
  }
  const [spaceId, ...others] = new Set(items.map((item) => item.spaceId));
  const entry = bootstrap.spaces.find(({ space }) => space.id === spaceId);
  if (entry && others.length === 0) {
    return (
      <Link
        to="/s/$slug"
        params={{ slug: entry.space.slug }}
        search={{ view: "agents" }}
        className={className}
      >
        {text}
      </Link>
    );
  }
  return (
    <Link to="/views" search={{ view: "builtin:with_agents" }} className={className}>
      {text}
    </Link>
  );
}

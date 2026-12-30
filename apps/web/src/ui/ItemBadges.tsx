import type {
  FieldDefinition,
  Item,
  Label,
  Space,
  Status,
  SubtaskCount,
  WaitingOn,
} from "@b4work/contracts";
import { itemCycleCount, ordinal } from "@b4work/contracts/cycles";
import { formatRepeatRuleLabel } from "@b4work/contracts/recurrence";
import { statusKind, subtaskStatusGroup, subtaskStatusName } from "@b4work/contracts/statuses";
import { capitalize } from "@b4work/contracts/words";
import { Calendar, ListChecks, Lock, type LucideIcon, RefreshCw, Repeat } from "lucide-react";
import type { ReactNode } from "react";
import { dayInWords, formatHumanDateKey } from "../lib/date.ts";
import { formatNumberDisplay } from "../lib/numbers.ts";
import { startTimeOf } from "../lib/timeOfDay.ts";
import { Bidi } from "./BidiText.tsx";
import { DueBadge } from "./DueBadge.tsx";
import { LabelPill } from "./LabelPill.tsx";
import { PriorityBadge } from "./PriorityBadge.tsx";

const TONE = {
  plain: "bg-ink-secondary/10 text-ink-secondary",
  amber: "bg-amber-500/15 text-amber-200",
  emerald: "bg-emerald-500/15 text-emerald-200",
  indigo: "bg-indigo-500/15 text-indigo-200",
  sky: "bg-sky-500/15 text-sky-200",
  danger: "bg-danger/15 text-danger",
} as const;

export function Badge(props: {
  tone?: keyof typeof TONE;
  icon?: LucideIcon;
  title?: string;
  maxWidth?: string;
  children: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <span
      title={props.title}
      className={`inline-flex ${props.maxWidth ?? "max-w-full"} shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs ${
        TONE[props.tone ?? "plain"]
      }`}
    >
      {Icon && <Icon className="h-3 w-3 shrink-0" />}
      <span className="min-w-0 truncate">{props.children}</span>
    </span>
  );
}

export function WaitingBadge(props: {
  waitingOn?: WaitingOn | null;
  note?: string | null;
  /** Keep the badge compact (e.g. on Kanban cards), with the note for screen readers only. */
  compact?: boolean;
  /** Keep the badge plain when the note already has a line of its own in the row. */
  hideNote?: boolean;
}) {
  const note = props.note?.trim() || undefined;
  switch (props.waitingOn) {
    case "me":
      return (
        <Badge tone="amber" title={note}>
          Needs me
        </Badge>
      );
    case "agent":
      return (
        <Badge tone="indigo" title={note}>
          With an agent
        </Badge>
      );
    case "other":
      if (!note || props.hideNote) return <Badge title={note}>Waiting</Badge>;
      if (props.compact) {
        return (
          <Badge title={note}>
            Waiting
            <span className="sr-only">: {note}</span>
          </Badge>
        );
      }
      return (
        <Badge title={note} maxWidth="max-w-[min(13rem,100%)]">
          Waiting: <Bidi className="b4-bidi">{note}</Bidi>
        </Badge>
      );
    case "date":
      return <Badge title={note}>Later</Badge>;
    default:
      return null;
  }
}

function describeField(field: FieldDefinition, value: unknown): ReactNode | null {
  if (value === undefined || value === null || value === "" || value === false) return null;
  const label = <Bidi className="b4-bidi">{field.label}</Bidi>;
  switch (field.type) {
    case "checkbox":
    case "url":
      return label;
    case "date":
      return (
        <>
          {label}: {formatHumanDateKey(String(value).slice(0, 10))}
        </>
      );
    case "rating":
      return (
        <>
          {label}: {String(value)}/5
        </>
      );
    case "number":
      return typeof value === "number" ? (
        <>
          {label}: {formatNumberDisplay(value)}
        </>
      ) : null;
    default:
      return (
        <>
          {label}: <Bidi className="b4-bidi">{String(value)}</Bidi>
        </>
      );
  }
}

export function ParentBadge(props: {
  item: Pick<Item, "parentId" | "parentTitle">;
  /** Opens the parent item. Leave out where the surrounding card or row is a single button. */
  onOpenParent?: (parentId: string) => void;
}) {
  const { parentId, parentTitle } = props.item;
  if (!parentId) return null;
  const content = parentTitle ? (
    <>
      ↳ <Bidi className="b4-bidi">{parentTitle}</Bidi>
    </>
  ) : (
    "Subtask"
  );
  const maxWidth = "max-w-[min(12rem,100%)]";
  if (props.onOpenParent && parentTitle) {
    return (
      <button
        type="button"
        title={parentTitle}
        onClick={(e) => {
          e.stopPropagation();
          props.onOpenParent?.(parentId);
        }}
        className={`relative z-10 inline-flex ${maxWidth} shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs ${TONE.plain} focus-visible:outline-hidden hover:bg-ink-secondary/20 hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent`}
      >
        <span className="min-w-0 truncate">{content}</span>
      </button>
    );
  }
  return (
    <Badge title={parentTitle ?? undefined} maxWidth={maxWidth}>
      {content}
    </Badge>
  );
}

/** What is worth knowing about an item at a glance. Done and canceled items need less of it. */
export function ItemBadges(props: {
  item: Item;
  closed: boolean;
  todayKey: string;
  labelById: ReadonlyMap<string, Label>;
  /** For a list with items of several Spaces. */
  space?: Pick<Space, "name" | "color">;
  /** The project inside the Space this item belongs to, if any. */
  project?: { name: string; color: string };
  /** For a list that shows no other sign of it. */
  status?: Pick<Status, "name" | "color"> & { group?: Status["group"] };
  /** True when the item's Space lets nested items use all of the Space's custom statuses. */
  fullSubtaskStatuses?: boolean;
  /** Hide the parent breadcrumb badge (e.g. inside an indented outline where nesting already shows it). */
  hideParent?: boolean;
  /** The cycle this item belongs to, if any. */
  cycleName?: string;
  /** Hide the cycle name badge (e.g. inside a cycle's own list or when grouped by Cycle). */
  hideCycle?: boolean;
  /** For a list of one day. */
  hideDay?: boolean;
  /** For a list that only has items in Later. */
  inLater?: boolean;
  /** For a list of what waits for one person or for agents. */
  hideWaitingOn?: boolean;
  /** Compact waiting badge for narrow cards (keeps note in title and for screen readers). */
  compactWaiting?: boolean;
  /** Plain waiting badge where the waiting note already appears on its own line in the row. */
  hideWaitingNote?: boolean;
  /** Opens a subtask's parent item when its badge is clicked. Omit inside single-button cards. */
  onOpenParent?: (parentId: string) => void;
  /** Items this one waits for, and items that wait for this one. */
  blockerCount?: number;
  blockingCount?: number;
  subtaskCount?: SubtaskCount;
  fields?: readonly FieldDefinition[];
}) {
  const { item, closed, todayKey } = props;
  const shownStatus =
    props.status && item.parentId !== null && props.status.group && !props.fullSubtaskStatuses
      ? {
          name: subtaskStatusName(props.status.group),
          color: statusKind(subtaskStatusGroup(props.status.group)).color,
        }
      : props.status;
  const day = !props.hideDay && item.scheduledFor && dayInWords(item.scheduledFor, todayKey);
  const rawStartTime = !props.hideDay ? startTimeOf(item) : null;
  const visibleStartTime = rawStartTime && !item.title.includes(rawStartTime) ? rawStartTime : null;
  const labels = item.labelIds.flatMap((id) => props.labelById.get(id) ?? []);
  const cycleCount = itemCycleCount(item);
  return (
    <>
      {(
        [
          ["space", props.space],
          ["project", props.project],
          ["status", shownStatus],
        ] as const
      ).map(
        ([kind, place]) =>
          place && (
            <Badge key={`${kind}:${place.name}`}>
              <span
                className="mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle"
                style={{ backgroundColor: place.color }}
              />
              <Bidi className="b4-bidi">{place.name}</Bidi>
            </Badge>
          ),
      )}
      {!props.hideParent && <ParentBadge item={item} onOpenParent={props.onOpenParent} />}
      <PriorityBadge priority={item.priority} />
      {!closed && Boolean(props.blockerCount) && (
        <Badge tone="amber" icon={Lock}>
          Blocked ({props.blockerCount})
        </Badge>
      )}
      {!closed && Boolean(props.blockingCount) && (
        <Badge tone="sky">Unblocks {props.blockingCount}</Badge>
      )}
      {!closed && !props.hideWaitingOn && !(props.inLater && item.waitingOn === "date") && (
        <WaitingBadge
          waitingOn={item.waitingOn}
          note={item.waitingNote}
          compact={props.compactWaiting}
          hideNote={props.hideWaitingNote}
        />
      )}
      {!props.hideCycle && props.cycleName && (
        <Badge icon={RefreshCw} maxWidth="max-w-[min(11rem,100%)]" title={props.cycleName}>
          <Bidi className="b4-bidi">{props.cycleName}</Bidi>
        </Badge>
      )}
      {!closed && cycleCount >= 3 && (
        <Badge tone="amber" title={`This item has been in ${cycleCount} cycles`}>
          In its {ordinal(cycleCount)} cycle
        </Badge>
      )}
      {labels.slice(0, 3).map((label) => (
        <LabelPill key={label.id} label={label} compact />
      ))}
      {labels.length > 3 && <Badge>+{labels.length - 3}</Badge>}
      {props.fields?.map((field) => {
        const text = describeField(field, item.fields[field.key]);
        return text && <Badge key={field.id}>{text}</Badge>;
      })}
      {Boolean(props.subtaskCount?.total) && (
        <Badge icon={ListChecks} title="Subtasks done">
          {props.subtaskCount?.completed}/{props.subtaskCount?.total}
        </Badge>
      )}
      {item.repeatRule && (
        <Badge icon={Repeat}>
          {formatRepeatRuleLabel(item.repeatRule, { refYear: Number(todayKey.slice(0, 4)) })}
        </Badge>
      )}
      {day && !closed && (
        <Badge icon={Calendar} title={item.waitingOn === "other" ? "Ask again on" : "Scheduled"}>
          {visibleStartTime ? `${capitalize(day)}, ${visibleStartTime}` : capitalize(day)}
        </Badge>
      )}
      {!closed && <DueBadge dueAt={item.dueAt} todayKey={todayKey} />}
    </>
  );
}

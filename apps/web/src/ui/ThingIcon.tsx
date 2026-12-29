import {
  Archive,
  Bot,
  Calendar,
  CalendarOff,
  CheckCircle2,
  Circle,
  Clock,
  FileText,
  Filter,
  Flame,
  Hourglass,
  Lock,
  type LucideIcon,
  Play,
  Repeat,
} from "lucide-react";

const VIEW_ICONS: Record<string, LucideIcon> = {
  archive: Archive,
  bot: Bot,
  calendar: Calendar,
  "calendar-off": CalendarOff,
  clock: Clock,
  flame: Flame,
  hourglass: Hourglass,
  lock: Lock,
  play: Play,
};

export const viewIcon = (name?: string): LucideIcon => VIEW_ICONS[name ?? ""] ?? Filter;

/** The sign of an item, a page, a habit, or a view, for a list that has all of them. */
export function ThingIcon(props: {
  type: "item" | "page" | "habit" | "smart_view";
  isDone?: boolean;
  /** Of the Space that an item or habit is in. */
  color?: string | null;
  /** Which icon a view has. */
  icon?: string;
}) {
  if (props.type === "item") {
    return props.isDone ? (
      <CheckCircle2 aria-label="Done" className="h-4 w-4 shrink-0 text-success" />
    ) : (
      <Circle className="h-4 w-4 shrink-0" style={{ color: props.color ?? undefined }} />
    );
  }
  if (props.type === "page") return <FileText aria-label="Page" className="h-4 w-4 shrink-0" />;
  if (props.type === "habit") {
    return (
      <Repeat
        aria-label="Habit"
        className="h-4 w-4 shrink-0"
        style={{ color: props.color ?? undefined }}
      />
    );
  }
  const Icon = viewIcon(props.icon);
  return <Icon aria-label="View" className="h-4 w-4 shrink-0" />;
}

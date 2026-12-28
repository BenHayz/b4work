import {
  BookOpen,
  Bot,
  CalendarClock,
  Database,
  Keyboard,
  type LucideIcon,
  Sun,
  Wrench,
} from "lucide-react";

export interface HelpTopic {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Extra search terms matched in ⌘K. */
  keywords: string;
}

export const HELP_TOPICS = [
  {
    id: "the-words",
    label: "The words",
    icon: BookOpen,
    keywords: "space item intake today later needs me cycle daily log glossary vocabulary",
  },
  {
    id: "a-day-with-b4work",
    label: "A day with B4Work",
    icon: Sun,
    keywords: "workflow add sort plan finish look back daily review focus",
  },
  {
    id: "dates-and-repeats",
    label: "Scheduled, due, and repeating",
    icon: CalendarClock,
    keywords: "scheduled due deadline repeat recurring snooze rollover overdue today",
  },
  {
    id: "typing-details",
    label: "What you can type",
    icon: Keyboard,
    keywords: "quick capture syntax add shortcuts tags priority due estimate waiting quotes search",
  },
  {
    id: "working-with-agents",
    label: "Working with agents",
    icon: Bot,
    keywords: "ai claude codex cursor mcp connect approvals standing orders privacy t3 undo",
  },
  {
    id: "your-data",
    label: "Your data",
    icon: Database,
    keywords:
      "files sqlite backups restore move new computer second network export import todoist trello linear csv delete trash purge",
  },
  {
    id: "when-something-is-wrong",
    label: "When something is wrong",
    icon: Wrench,
    keywords: "troubleshoot status doctor logs daemon damaged database bug security report",
  },
] as const satisfies readonly HelpTopic[];

export type HelpTopicId = (typeof HELP_TOPICS)[number]["id"];

export function findHelpTopic(id: string | undefined) {
  return HELP_TOPICS.find((topic) => topic.id === id);
}

import { formatHumanDateKey } from "./date.ts";

export const MAX_USER_PAGE_TEMPLATES = 20;
export const MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES = 50_000;
export const MAX_USER_PAGE_TEMPLATES_TOTAL_BYTES = 512 * 1024;

export const PAGE_TEMPLATE_ICON_IDS = [
  "file-text",
  "book-open",
  "list-checks",
  "lightbulb",
  "compass",
  "sparkles",
  "bug",
  "rocket",
  "calendar",
  "clipboard",
] as const;

export type PageTemplateIcon = (typeof PAGE_TEMPLATE_ICON_IDS)[number];

export interface UserPageTemplate {
  id: string;
  name: string;
  description: string;
  icon: PageTemplateIcon;
  contentMd: string;
  createdAt: string;
  updatedAt: string;
}

/** A page that B4Work brings along, to start others with. */
export interface PageTemplateDefinition {
  id: "meeting_notes" | "project_plan" | "weekly_reflection" | "decision";
  name: string;
  /** What a page is called that starts with it */
  title: (dateKey: string) => string;
  contentMd: string;
}

/** A page with these headings, each with what is below it. */
function withSections(sections: Record<string, string>): string {
  return Object.entries(sections)
    .map(([heading, below]) => `## ${heading}\n\n${below}`)
    .join("\n\n");
}

export const PAGE_TEMPLATES: readonly PageTemplateDefinition[] = [
  {
    id: "meeting_notes",
    name: "Meeting notes",
    title: (dateKey) => `Meeting · ${formatHumanDateKey(dateKey)}`,
    contentMd: withSections({
      "Who is there": "- ",
      Notes: "- ",
      "What we decided": "- ",
      "To do": "- [ ] ",
    }),
  },
  {
    id: "project_plan",
    name: "Project plan",
    title: () => "Project plan",
    contentMd: withSections({
      "What we want to reach": "- ",
      "What belongs to it": "- ",
      "What does not": "- ",
      Steps: "- [ ] ",
      "Open questions": "- ",
    }),
  },
  {
    id: "weekly_reflection",
    name: "Weekly reflection",
    title: (dateKey) => `Weekly reflection · ${formatHumanDateKey(dateKey)}`,
    contentMd: withSections({
      "What went well": "- ",
      "What was hard, and what I learned": "- ",
      "What matters most next week": "- [ ] ",
    }),
  },
  {
    id: "decision",
    name: "Decision",
    title: (dateKey) => `Decision · ${formatHumanDateKey(dateKey)}`,
    contentMd: withSections({
      "What it is about": "- ",
      "What we could do": "- ",
      "What we decided, and why": "- ",
      "When to look at it again": "- ",
    }),
  },
];

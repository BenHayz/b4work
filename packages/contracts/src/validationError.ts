/** The shape of one item in the server's Zod `issues` array. */
export interface ValidationIssue {
  code?: string;
  /** Zod v3 uses `type`; Zod v4 uses `origin`. */
  type?: string;
  origin?: string;
  maximum?: number;
  minimum?: number;
  expected?: string;
  received?: string;
  values?: readonly unknown[];
  options?: readonly unknown[];
  keys?: readonly string[];
  format?: string;
  path?: ReadonlyArray<string | number>;
  message?: string;
}

const FIELD_LABELS: Record<string, string> = {
  title: "A title",
  name: "A name",
  body: "A comment",
  instructions: "Instructions",
  notes: "Notes",
  description: "A description",
  waitingNote: "This note",
  agentRef: "The agent field",
  q: "A search",
  note: "A note",
  label: "A label",
  contentMd: "The text",
  agentInstructions: "Agent instructions",
  scheduledFor: "The scheduled date",
  startTime: "Time",
  dueAt: "The due date",
  startDate: "The start date",
  endDate: "The end date",
  dateKey: "The date",
  date: "The date",
  priority: "Priority",
  waitingOn: "Waiting on",
  daySlot: "Time of day",
  estimatedMinutes: "Estimate",
  plannedMinutes: "Focus length",
  addMinutes: "Extra minutes",
  actualMinutes: "Focus time",
  targetPerWeek: "Days per week",
  status: "Status",
  group: "Status kind",
  spaceId: "Space",
  itemId: "Item",
  parentId: "Parent item",
  projectId: "Project",
  cycleId: "Cycle",
  statusId: "Status",
  targetDate: "The target date",
  entityType: "Type",
  format: "Format",
  handback: "Reply action",
  url: "Link address",
  color: "Color",
  address: "Email address",
  dailyCapacityMinutes: "Hours for a day",
  morningReminderTime: "Reminder time",
  commandId: "Action",
  token: "Token",
  code: "Sign-in code",
  frequency: "Repeat frequency",
  interval: "Repeat interval",
  weekdays: "Repeat days",
  until: "The repeat end date",
  count: "The number of times",
  breaks: "Repeat breaks",
};

const DATE_FIELDS = new Set([
  "scheduledFor",
  "startDate",
  "endDate",
  "dateKey",
  "date",
  "completedFrom",
  "completedTo",
  "scheduledFrom",
  "scheduledTo",
  "dueBefore",
  "dueAfter",
  "targetDate",
  "from",
  "to",
  "until",
]);

const RAW_ZOD_MESSAGE_RE =
  /^(?:Invalid input:|Invalid option:|Invalid enum|Too small:|Too big:|Expected |Required$|Unrecognized key)/;

const fmt = (count: number) => count.toLocaleString("en-US");
const OR = new Intl.ListFormat("en", { type: "disjunction" });

function formatAllowedValues(values: readonly unknown[]): string | null {
  const strings = values
    .filter((v): v is string | number | boolean => v !== null && v !== undefined)
    .map((v) => String(v));
  if (strings.length === 0 || strings.length > 10) return null;
  return OR.format(strings);
}

function formatExpectedType(subject: string, expected: string | undefined): string {
  switch (expected) {
    case "number":
    case "int":
    case "integer":
      return `${subject} must be a number.`;
    case "boolean":
      return `${subject} must be true or false.`;
    case "string":
      return `${subject} must be text.`;
    case "array":
      return `${subject} must be a list.`;
    case "object":
    case "record":
      return `${subject} isn't in the right format.`;
    default:
      return `${subject} isn't valid.`;
  }
}

/** Formats a single server validation issue into plain words for the user. */
export function formatValidationIssue(issue: ValidationIssue): string | null {
  const stringPath = (issue.path ?? []).filter((part): part is string => typeof part === "string");
  const fullPath = stringPath.join(".");
  const leaf = stringPath.at(-1);

  if (
    (fullPath === "settings.savedViews" || leaf === "savedViews") &&
    issue.code === "too_big" &&
    typeof issue.maximum === "number"
  ) {
    return `A Space can have up to ${fmt(issue.maximum)} views. Delete one first.`;
  }
  if (leaf === "labelIds" && issue.code === "too_big" && typeof issue.maximum === "number") {
    return `An item can have up to ${fmt(issue.maximum)} labels.`;
  }
  if (leaf === "blockedByIds" && issue.code === "too_big" && typeof issue.maximum === "number") {
    return `An item can have up to ${fmt(issue.maximum)} blockers.`;
  }
  if (leaf === "position") {
    return "The card couldn't be moved.";
  }

  const kind = issue.origin ?? issue.type;
  const subject = (leaf && FIELD_LABELS[leaf]) || "This field";

  if (issue.code === "too_big" && typeof issue.maximum === "number") {
    if (kind === "string") {
      const textSubject = (leaf && FIELD_LABELS[leaf]) || "This text";
      return `${textSubject} can have up to ${fmt(issue.maximum)} characters.`;
    }
    if (kind === "array") {
      return `You can have at most ${fmt(issue.maximum)} entries.`;
    }
    if (kind === "number" || kind === "int") {
      const numSubject = (leaf && FIELD_LABELS[leaf]) || "This value";
      return `${numSubject} can be at most ${fmt(issue.maximum)}.`;
    }
  }

  if (issue.code === "too_small" && typeof issue.minimum === "number") {
    if (kind === "string") {
      return issue.minimum <= 1
        ? `${subject} can't be empty.`
        : `${subject} needs at least ${fmt(issue.minimum)} characters.`;
    }
    if (kind === "array") {
      return issue.minimum <= 1
        ? `${subject} needs at least one entry.`
        : `${subject} needs at least ${fmt(issue.minimum)} entries.`;
    }
    if (kind === "number" || kind === "int") {
      const numSubject = (leaf && FIELD_LABELS[leaf]) || "This value";
      return `${numSubject} must be at least ${fmt(issue.minimum)}.`;
    }
  }

  if (issue.code === "invalid_value" || issue.code === "invalid_enum_value") {
    const allowed = formatAllowedValues(issue.values ?? issue.options ?? []);
    if (allowed) {
      return `${subject} must be ${allowed}.`;
    }
    return `${subject} isn't one of the allowed choices.`;
  }

  if (issue.code === "invalid_type") {
    const rawMsg = issue.message ?? "";
    if (issue.received === "undefined" || /\breceived undefined\b/i.test(rawMsg)) {
      return `${subject} is required.`;
    }
    return formatExpectedType(subject, issue.expected);
  }

  if (issue.code === "invalid_format" || issue.code === "invalid_string") {
    if (leaf && DATE_FIELDS.has(leaf)) {
      return `${subject} must be a date like 2026-12-30.`;
    }
    if (leaf === "url" || issue.format === "url") {
      return "Enter a full web address starting with https:// or http://.";
    }
    if (leaf === "address" || issue.format === "email") {
      return "Enter a valid email address, such as alex@example.com.";
    }
    if (leaf === "color") {
      return "Enter a color such as #3b82f6.";
    }
    const rawMsg = issue.message?.trim();
    if (rawMsg && !RAW_ZOD_MESSAGE_RE.test(rawMsg)) return rawMsg;
    return `${subject} isn't in the right format.`;
  }

  if (issue.code === "unrecognized_keys") {
    const keys = (issue.keys ?? []).filter((k) => typeof k === "string" && k.length > 0);
    if (keys.length > 0) {
      return `Unknown ${keys.length === 1 ? "field" : "fields"}: ${keys.join(", ")}.`;
    }
    return "Some fields in this request aren't recognized.";
  }

  const rawMsg = issue.message?.trim();
  if (rawMsg) {
    if (RAW_ZOD_MESSAGE_RE.test(rawMsg)) {
      return `${subject} isn't valid.`;
    }
    return rawMsg;
  }
  return null;
}

/** Turns the server's `issues` array into a readable sentence instead of "Validation error". */
export function describeValidationError(fallback: string, issues: unknown): string {
  if (!Array.isArray(issues) || issues.length === 0) return fallback;
  const messages: string[] = [];
  for (const raw of issues) {
    if (!raw || typeof raw !== "object") continue;
    const formatted = formatValidationIssue(raw as ValidationIssue);
    if (formatted && !messages.includes(formatted)) messages.push(formatted);
    if (messages.length >= 2) break;
  }
  return messages.length > 0 ? messages.join(" ") : fallback;
}

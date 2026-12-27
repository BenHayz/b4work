/** The shape of one item in the server's Zod `issues` array. */
export interface ValidationIssue {
  code?: string;
  /** Zod v3 uses `type`; Zod v4 uses `origin`. */
  type?: string;
  origin?: string;
  maximum?: number;
  minimum?: number;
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
};

const fmt = (count: number) => count.toLocaleString("en-US");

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

  if (issue.code === "too_big" && typeof issue.maximum === "number") {
    if (kind === "string") {
      const subject = (leaf && FIELD_LABELS[leaf]) || "This text";
      return `${subject} can have up to ${fmt(issue.maximum)} characters.`;
    }
    if (kind === "array") {
      return `You can have at most ${fmt(issue.maximum)} entries.`;
    }
    if (kind === "number") {
      const subject = (leaf && FIELD_LABELS[leaf]) || "This value";
      return `${subject} can be at most ${fmt(issue.maximum)}.`;
    }
  }

  if (issue.code === "too_small" && typeof issue.minimum === "number") {
    if (kind === "string") {
      const subject = (leaf && FIELD_LABELS[leaf]) || "This field";
      return issue.minimum <= 1
        ? `${subject} can't be empty.`
        : `${subject} needs at least ${fmt(issue.minimum)} characters.`;
    }
  }

  return issue.message?.trim() || null;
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

export const PROPOSAL_DIFF_ACTIONS = [
  "create",
  "update",
  "delete",
  "archive",
  "restore",
  "complete",
  "reopen",
  "cancel",
  "later",
  "bulk",
  "action",
] as const;

export type ProposalDiffAction = (typeof PROPOSAL_DIFF_ACTIONS)[number];

export interface ProposalFieldChangeLike {
  field: string;
  label: string;
  before: string | null;
  after: string | null;
}

export interface ProposalAffectedItemLike {
  id: string;
  title: string | null;
  context: string | null;
}

export interface ProposalAffectedLike {
  label: string;
  total: number;
  items: readonly ProposalAffectedItemLike[];
}

export interface ProposalTextDiffLike {
  field: string;
  label: string;
  summary: string;
  before: string;
  after: string;
  truncated?: boolean;
}

export interface ProposalBasedOnLike {
  itemId: string;
  title: string | null;
  sender?: string | null;
  snippet?: string | null;
}

export interface ProposalDiffSummaryLike {
  entityType: "item" | "page" | "space" | "label" | "cycle" | "habit" | "field" | "workspace";
  entityId: string | null;
  entityTitle: string | null;
  /** Optional scope qualification for the headline, e.g. "in Band" or "in all Spaces". */
  entityScope?: string | null;
  action: ProposalDiffAction;
  fields: readonly ProposalFieldChangeLike[];
  affected?: ProposalAffectedLike;
  notes?: readonly string[];
  textDiffs?: readonly ProposalTextDiffLike[];
  basedOn?: ProposalBasedOnLike;
  stale?: boolean;
}

/**
 * Only fields that the card's headline sentence ALREADY states.
 * Any other changed field (for example Priority or Scheduled alongside an Archive) stays visible.
 */
export const IMPLIED_FIELDS_BY_ACTION: Readonly<
  Partial<Record<ProposalDiffAction, ReadonlySet<string>>>
> = {
  delete: new Set(["deletedAt"]),
  archive: new Set(["archivedAt"]),
  restore: new Set(["archivedAt"]),
  complete: new Set(["completedAt"]),
  reopen: new Set(["completedAt"]),
  later: new Set(["waitingOn", "scheduledFor"]),
};

export interface ProposalHeadline {
  /** Words before the entity title, e.g. "Brings the item ". For bulk actions, the full headline. */
  prefix: string;
  /** Entity title for single-target actions; null for bulk actions or missing targets. */
  target: string | null;
  /** Words after the entity title, e.g. " back from the archive". */
  suffix: string;
  /** Plain-text headline as read on the approval card. */
  text: string;
  /** Plain-text headline with quotes around single-target titles for terminal output. */
  cliText: string;
}

export interface ProposalPresentation {
  missing: boolean;
  missingMessage: string | null;
  stale: boolean;
  staleMessage: string | null;
  isBulk: boolean;
  headline: ProposalHeadline;
  /** Field rows not already stated by the headline. */
  rows: ProposalFieldChangeLike[];
  /** Consequence sentence(s) such as moving subtasks, dropped labels, or stopped recurrence. */
  consequence: string | null;
  /** Individual consequence notes from the diff, without the affected label. */
  notes: string[];
  /** True when approving would change nothing. */
  isEmpty: boolean;
}

function entityKindLabel(entityType: ProposalDiffSummaryLike["entityType"]): string {
  return entityType === "space" ? "Space" : entityType;
}

function singleTargetPhrase(
  action: ProposalDiffAction,
  kind: string,
): { prefix: string; suffix: string } {
  switch (action) {
    case "create":
      return { prefix: `Adds the ${kind} `, suffix: "" };
    case "delete":
      return { prefix: `Deletes the ${kind} `, suffix: "" };
    case "archive":
      return { prefix: `Archives the ${kind} `, suffix: "" };
    case "restore":
      return { prefix: `Brings the ${kind} `, suffix: " back from the archive" };
    case "complete":
      return { prefix: `Finishes the ${kind} `, suffix: "" };
    case "reopen":
      return { prefix: `Reopens the ${kind} `, suffix: "" };
    case "cancel":
      return { prefix: `Cancels the ${kind} `, suffix: "" };
    case "later":
      return { prefix: `Puts the ${kind} `, suffix: " off to Later" };
    case "update":
    case "bulk":
    case "action":
      return { prefix: `Changes the ${kind} `, suffix: "" };
  }
}

function joinSentences(parts: readonly string[]): string {
  const cleaned = parts.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length <= 1) return cleaned[0] ?? "";
  let out = cleaned[0] ?? "";
  for (let i = 1; i < cleaned.length; i += 1) {
    const next = cleaned[i] ?? "";
    out = out.endsWith(".") ? `${out} ${next}` : `${out}. ${next}`;
  }
  return out;
}

/**
 * Single shared plain-language presentation of a pending proposal, used by both the web approval
 * card and the terminal (`b4work approvals`).
 */
export function describeProposalSummary(diff: ProposalDiffSummaryLike): ProposalPresentation {
  const kind = entityKindLabel(diff.entityType);
  if (diff.entityId && diff.entityTitle === null) {
    const missingMessage = `This ${kind} no longer exists, so approving will fail`;
    return {
      missing: true,
      missingMessage,
      stale: false,
      staleMessage: null,
      isBulk: false,
      headline: {
        prefix: missingMessage,
        target: null,
        suffix: "",
        text: missingMessage,
        cliText: missingMessage,
      },
      rows: [],
      consequence: null,
      notes: [],
      isEmpty: false,
    };
  }

  if (diff.stale) {
    const target = diff.entityTitle;
    const staleMessage = target
      ? `${target} has changed since the agent read it, so approving will fail`
      : `This ${kind} has changed since the agent read it, so approving will fail`;
    return {
      missing: false,
      missingMessage: null,
      stale: true,
      staleMessage,
      isBulk: false,
      headline: {
        prefix: staleMessage,
        target,
        suffix: "",
        text: staleMessage,
        cliText: staleMessage,
      },
      rows: [],
      consequence: null,
      notes: [],
      isEmpty: false,
    };
  }

  const isBulk = Boolean(diff.affected) && !diff.entityId;
  const implied = IMPLIED_FIELDS_BY_ACTION[diff.action];
  const rows = implied ? diff.fields.filter((f) => !implied.has(f.field)) : [...diff.fields];
  const notes = (diff.notes ?? []).filter((n) => n.trim().length > 0);

  let headline: ProposalHeadline;
  if (isBulk && diff.affected) {
    headline = {
      prefix: diff.affected.label,
      target: null,
      suffix: "",
      text: diff.affected.label,
      cliText: diff.affected.label,
    };
  } else {
    const { prefix, suffix } = singleTargetPhrase(diff.action, kind);
    const title = diff.entityTitle ?? "";
    const quoted = `"${title}"`;
    const scopeSuffix = diff.entityScope ? ` ${diff.entityScope}` : "";
    const fullSuffix = `${scopeSuffix}${suffix}`;
    headline = {
      prefix,
      target: title,
      suffix: fullSuffix,
      text: `${prefix}${diff.action === "create" ? quoted : title}${fullSuffix}`,
      cliText: `${prefix}${quoted}${fullSuffix}`,
    };
  }

  const consequenceParts = [
    ...(!isBulk && diff.affected?.label ? [diff.affected.label] : []),
    ...notes,
  ];
  const consequence = consequenceParts.length > 0 ? joinSentences(consequenceParts) : null;
  const isEmpty =
    diff.fields.length === 0 &&
    !diff.affected &&
    notes.length === 0 &&
    (diff.textDiffs?.length ?? 0) === 0;

  return {
    missing: false,
    missingMessage: null,
    stale: false,
    staleMessage: null,
    isBulk,
    headline,
    rows,
    consequence,
    notes,
    isEmpty,
  };
}

/** Terminal lines for `b4work approvals`, backed by the same summary as the web card. */
export function formatProposalDiffLines(
  diff: ProposalDiffSummaryLike,
  options: { maxListedItems?: number } = {},
): string[] {
  const maxListed = options.maxListedItems ?? 20;
  const summary = describeProposalSummary(diff);
  if (summary.missing && summary.missingMessage) {
    return [`      ${summary.missingMessage}`];
  }
  if (summary.stale && summary.staleMessage) {
    return [`      ${summary.staleMessage}`];
  }

  const changes = summary.rows.map(
    (f) => `${f.label}: ${f.before === null ? "" : `${f.before} → `}${f.after ?? "none"}`,
  );
  const suffix = changes.length > 0 ? ` (${changes.join("; ")})` : "";
  const lines: string[] = [];
  const hasListedItems = Boolean(diff.affected && diff.affected.items.length > 0);

  const consequenceText = summary.consequence?.replace(/\.$/, "") ?? null;

  if (summary.isBulk) {
    lines.push(
      `      ${summary.headline.cliText}${suffix}${hasListedItems && !consequenceText ? ":" : ""}`,
    );
    if (consequenceText) {
      lines.push(`      ${consequenceText}${hasListedItems ? ":" : ""}`);
    }
  } else {
    lines.push(`      ${summary.headline.cliText}${suffix}`);
    if (consequenceText) {
      lines.push(`      ${consequenceText}${hasListedItems ? ":" : ""}`);
    }
  }

  if (diff.affected && diff.affected.items.length > 0) {
    for (const item of diff.affected.items.slice(0, maxListed)) {
      lines.push(
        item.title === null
          ? `        - No longer exists, so approving will fail [${item.id.slice(0, 6)}]`
          : `        - ${item.title}${item.context ? ` (${item.context})` : ""}`,
      );
    }
    if (diff.affected.total > maxListed) {
      lines.push(`        …and ${diff.affected.total - maxListed} more (see --json)`);
    }
  }

  if (diff.basedOn) {
    if (diff.basedOn.title === null) {
      lines.push("      Based on: an item that no longer exists");
    } else {
      const parts = [`"${diff.basedOn.title}"`];
      if (diff.basedOn.sender) parts.push(`(From ${diff.basedOn.sender})`);
      const snippet = diff.basedOn.snippet?.replace(/\s+/g, " ").trim();
      const detail = snippet
        ? ` — ${snippet.length > 140 ? `${snippet.slice(0, 139)}…` : snippet}`
        : "";
      lines.push(`      Based on: ${parts.join(" ")}${detail}`);
    }
  }

  return lines;
}

const BULK_PAST_TENSE: ReadonlyArray<readonly [string, string]> = [
  ["Archives ", "Archived "],
  ["Finishes ", "Finished "],
  ["Deletes ", "Deleted "],
  ["Reopens ", "Reopened "],
  ["Brings ", "Brought "],
  ["Cancels ", "Canceled "],
  ["Puts ", "Put "],
  ["Moves ", "Moved "],
  ["Changes ", "Changed "],
  ["Unschedules ", "Unscheduled "],
  ["Removes ", "Removed "],
  ["Takes ", "Took "],
  ["Hides ", "Hid "],
];

/** Honest past-tense toast message after approving a proposal, matching what actually happened. */
export function formatProposalDoneMessage(
  diff: ProposalDiffSummaryLike | undefined,
  fallbackTitle: string,
): string {
  if (!diff) return `Approved "${fallbackTitle}"`;
  const isBulk = Boolean(diff.affected) && !diff.entityId;
  if (isBulk && diff.affected) {
    // Strip the live ", N of them open" count from the present-tense card headline
    const cleaned = diff.affected.label
      .replace(/, \d+ of them open, and /, " and ")
      .replace(/, \d+ of them open$/, "");
    for (const [present, past] of BULK_PAST_TENSE) {
      if (cleaned.startsWith(present)) {
        return `${past}${cleaned.slice(present.length)}`;
      }
    }
    return cleaned;
  }
  const kind = entityKindLabel(diff.entityType);
  const name = diff.entityTitle ? `"${diff.entityTitle}"` : `the ${kind}`;
  switch (diff.action) {
    case "create":
      return `Added ${name}`;
    case "delete":
      return `Deleted ${name}`;
    case "archive":
      return `Archived ${name}`;
    case "restore":
      return `Brought ${name} back from the archive`;
    case "complete":
      return `Finished ${name}`;
    case "reopen":
      return `Reopened ${name}`;
    case "cancel":
      return `Canceled ${name}`;
    case "later":
      return `Put ${name} off to Later`;
    case "update":
    case "bulk":
    case "action":
      return `Changed ${name}`;
  }
}

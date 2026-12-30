import {
  DEFAULT_PR_QUEUE_SETTINGS,
  normalizePrQueueUrl,
  type PrQueueSettings,
  PrQueueSettingsSchema,
  type PrQueueSnoozeEntry,
  PrQueueSnoozeEntrySchema,
  type PrQueueSnoozeInput,
  type UpdatePrQueueSettingsInput,
} from "@b4work/contracts";
import { readAppState } from "./appState.ts";
import type { B4WorkCore } from "./b4work.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";

/** Stored in `app_state` (never exported in workspace JSON, never creates `items` rows). */
export const PR_REVIEW_QUEUE_SETTINGS_KEY = "pr_review_queue_settings";
export const PR_REVIEW_QUEUE_SNOOZES_KEY = "pr_review_queue_snoozes";

const MAX_STORED_SNOOZES = 300;

export function getPrQueueSettings(ctx: Pick<CoreContext, "conn">): PrQueueSettings {
  const raw = readAppState<unknown>(ctx, PR_REVIEW_QUEUE_SETTINGS_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ...DEFAULT_PR_QUEUE_SETTINGS,
      priorityLabels: [...DEFAULT_PR_QUEUE_SETTINGS.priorityLabels],
    };
  }
  const parsed = PrQueueSettingsSchema.safeParse({
    ...DEFAULT_PR_QUEUE_SETTINGS,
    ...(raw as Record<string, unknown>),
  });
  if (!parsed.success) {
    return {
      ...DEFAULT_PR_QUEUE_SETTINGS,
      priorityLabels: [...DEFAULT_PR_QUEUE_SETTINGS.priorityLabels],
    };
  }
  return parsed.data;
}

export function updatePrQueueSettings(
  core: B4WorkCore,
  patch: UpdatePrQueueSettingsInput,
  options: MutationOptions = {},
): PrQueueSettings {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may change PR review queue settings");
  }
  return core.runInTransaction(() => {
    const current = getPrQueueSettings(core);
    const cleanedLabels =
      patch.priorityLabels !== undefined
        ? Array.from(
            new Set(
              patch.priorityLabels.map((label) => label.trim()).filter((label) => label.length > 0),
            ),
          )
        : current.priorityLabels;
    const next = PrQueueSettingsSchema.parse({
      ...current,
      ...patch,
      priorityLabels: cleanedLabels,
    });
    core.setAppStateJson(PR_REVIEW_QUEUE_SETTINGS_KEY, next);
    return next;
  });
}

export function getPrQueueSnoozes(
  ctx: Pick<CoreContext, "conn">,
  todayKey?: string,
): Record<string, PrQueueSnoozeEntry> {
  const raw = readAppState<unknown>(ctx, PR_REVIEW_QUEUE_SNOOZES_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, PrQueueSnoozeEntry> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = PrQueueSnoozeEntrySchema.safeParse(value);
    if (!parsed.success) continue;
    if (todayKey && parsed.data.until <= todayKey) continue;
    result[key] = parsed.data;
  }
  return result;
}

function writePrQueueSnoozes(
  core: B4WorkCore,
  snoozes: Record<string, PrQueueSnoozeEntry>,
): Record<string, PrQueueSnoozeEntry> {
  const entries = Object.entries(snoozes)
    .sort((a, b) => (a[1].snoozedAt > b[1].snoozedAt ? -1 : 1))
    .slice(0, MAX_STORED_SNOOZES);
  const bounded = Object.fromEntries(entries);
  core.setAppStateJson(PR_REVIEW_QUEUE_SNOOZES_KEY, bounded);
  return bounded;
}

export function setPrQueueSnooze(
  core: B4WorkCore,
  input: PrQueueSnoozeInput,
  options: MutationOptions = {},
): { canonicalUrl: string; until: string | null } {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may snooze pull requests");
  }
  const canonicalUrl = normalizePrQueueUrl(input.url);
  if (!canonicalUrl) {
    throw new B4WorkError("VALIDATION", "This does not look like a pull request link.");
  }
  return core.runInTransaction(() => {
    const todayKey = core.todayDateKey();
    const current = getPrQueueSnoozes(core, todayKey);
    if (input.until === null || input.until <= todayKey) {
      delete current[canonicalUrl];
      writePrQueueSnoozes(core, current);
      return { canonicalUrl, until: null };
    }
    current[canonicalUrl] = {
      until: input.until,
      snoozedAt: core.nowIso(),
    };
    writePrQueueSnoozes(core, current);
    return { canonicalUrl, until: input.until };
  });
}

/**
 * Drops expired snoozes (and snoozes for PRs that are no longer open when the upstream list
 * was not truncated) so `app_state` stays tiny over time.
 */
export function prunePrQueueSnoozes(
  core: B4WorkCore,
  options: { todayKey: string; openCanonicalUrls?: ReadonlySet<string> },
): Record<string, PrQueueSnoozeEntry> {
  const raw = readAppState<unknown>(core, PR_REVIEW_QUEUE_SNOOZES_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next: Record<string, PrQueueSnoozeEntry> = {};
  let dirty = false;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = PrQueueSnoozeEntrySchema.safeParse(value);
    if (!parsed.success) {
      dirty = true;
      continue;
    }
    if (parsed.data.until <= options.todayKey) {
      dirty = true;
      continue;
    }
    if (options.openCanonicalUrls && !options.openCanonicalUrls.has(key)) {
      dirty = true;
      continue;
    }
    next[key] = parsed.data;
  }
  if (dirty) {
    return writePrQueueSnoozes(core, next);
  }
  return next;
}

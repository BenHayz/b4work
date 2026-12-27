import type { FirstStepId, FirstSteps, ModuleId, UpdateFirstStepsInput } from "@b4work/contracts";
import { readAppState, writeAppState } from "./appState.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { listSpaces } from "./spaces.ts";

const STATE_KEY = "first_steps";

interface StoredFirstSteps {
  hidden: boolean;
  opened: FirstStepId[];
}

const readStored = (ctx: CoreContext) => readAppState<StoredFirstSteps>(ctx, STATE_KEY);

/** Shows the first steps on Today from now on, unless someone decided about that before. */
export function startFirstSteps(ctx: CoreContext): void {
  if (!readStored(ctx)) writeAppState(ctx, STATE_KEY, { hidden: false, opened: [] });
}

/** Null in a workspace from before there were first steps: its owner knows the way by now. */
export function getFirstSteps(ctx: CoreContext): FirstSteps | null {
  const stored = readStored(ctx);
  if (!stored) return null;
  if (stored.hidden) return { hidden: true, steps: [] };

  const modules = ctx.listEffectiveModules();
  const isOn = (id: ModuleId) => modules.some((m) => m.manifest.id === id && m.effectiveEnabled);
  const isOpened = (id: FirstStepId) => ({ id, done: stored.opened.includes(id) });
  // The history knows what was done already, also when it is deleted by now
  const hasHappened = (id: FirstStepId, condition: string) => ({
    id,
    done:
      ctx.conn.db.prepare(`SELECT 1 FROM event_log WHERE ${condition} LIMIT 1`).get() !== undefined,
  });

  return {
    hidden: false,
    steps: [
      hasHappened("add_item", "actor_type = 'user' AND action = 'item.created'"),
      hasHappened(
        "complete_item",
        `actor_type = 'user' AND action = 'item.updated'
         AND json_extract(patch_after_json, '$.completedAt') IS NOT NULL`,
      ),
      ...(listSpaces(ctx).length > 0 ? [isOpened("open_space")] : []),
      ...(isOn("pages")
        ? [hasHappened("write_page", "actor_type = 'user' AND action = 'page.created'")]
        : []),
      ...(isOn("agents") ? [hasHappened("connect_agent", "actor_type = 'agent'")] : []),
      isOpened("open_settings"),
    ],
  };
}

export function updateFirstSteps(
  ctx: CoreContext,
  input: UpdateFirstStepsInput,
  options: MutationOptions = {},
): FirstSteps | null {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can change the first steps");
  }
  const stored = readStored(ctx) ?? { hidden: true, opened: [] };
  writeAppState(ctx, STATE_KEY, {
    hidden: input.hidden ?? stored.hidden,
    opened: [...new Set([...stored.opened, ...(input.opened ? [input.opened] : [])])],
  });
  return getFirstSteps(ctx);
}

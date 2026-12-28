import type { SpaceWithMeta, StandingOrder, StandingOrderStats } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { STANDING_ORDER_LABELS } from "@b4work/contracts/standingOrders";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatMoment } from "../../lib/date.ts";
import { describeWholeNumberError, parseWholeNumber } from "../../lib/numbers.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { pickableSpaces } from "../../lib/spaces.ts";
import { LabeledSelect } from "../../settings/selects.tsx";
import { BidiSentence } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Switch } from "../../ui/Switch.tsx";

/** A rule that auto-approves requests an agent submits via `b4work_propose_action`. */
export type Rule = Pick<
  StandingOrder,
  "commandId" | "actorId" | "spaceId" | "maxPerHour" | "enabled"
>;

/** The rules of a Space, with those that count everywhere, or all of them. */
export function useRules(spaceId?: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: queryKeys.standingOrders(spaceId),
    queryFn: () => api.listStandingOrders({ spaceId, includeGlobal: Boolean(spaceId) }),
  });
}

/** "When Codex asks to add items in Website" */
function describeRule(rule: Rule, spaces: readonly SpaceWithMeta[]): string {
  const space = spaces.find((entry) => entry.space.id === rule.spaceId)?.space.name;
  const who = rule.actorId === null ? "any agent" : agentName(rule.actorId);
  const what = `When ${who} asks to ${STANDING_ORDER_LABELS[rule.commandId]}`;
  if (rule.commandId === "intake.capture") return what;
  if (rule.commandId === "intake.triage") return `${what} into ${space ?? "any Space"}`;
  return `${what} ${space ? `in ${space}` : "anywhere"}`;
}

function describeUse(rule: Rule, stats?: StandingOrderStats): string {
  if (stats && stats.lastHourCount >= rule.maxPerHour) {
    return `Done ${countOf(stats.lastHourCount, "time")} in the last hour, so B4Work asks you again for now`;
  }
  const limit = `Up to ${countOf(rule.maxPerHour, "time")} an hour`;
  if (!stats?.lastTriggeredAt) return `${limit} · Not used yet`;
  return `${limit} · Used ${countOf(stats.totalApproved, "time")}, last ${formatMoment(stats.lastTriggeredAt)}`;
}

/** Requests that B4Work approves for you automatically, to switch off, change or remove. */
export function AllowedActions(props: { spaceId?: string; spaces: readonly SpaceWithMeta[] }) {
  const queryClient = useQueryClient();
  const { data } = useRules(props.spaceId);
  const [changing, setChanging] = useState<StandingOrder | null>(null);
  const reload = () => queryClient.invalidateQueries({ queryKey: queryKeys.standingOrdersPrefix });
  const toggle = useMutation({
    mutationFn: ({ rule, enabled }: { rule: StandingOrder; enabled: boolean }) =>
      api.updateStandingOrder(rule.id, { enabled }),
    onSuccess: reload,
  });
  const remove = useMutation({
    mutationFn: (rule: StandingOrder) => api.deleteStandingOrder(rule.id),
    onSuccess: reload,
  });

  return (
    <>
      <ul className={LIST_CARD}>
        {data?.standingOrders.map((rule) => {
          const sentence = describeRule(rule, props.spaces);
          return (
            <li
              key={rule.id}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
            >
              <div className="min-w-0 flex-1 basis-56">
                <p
                  className={`text-sm break-words ${rule.enabled ? "text-ink-primary" : "text-ink-muted"}`}
                >
                  <BidiSentence text={sentence} />
                </p>
                <p className="text-xs text-ink-muted">
                  {rule.enabled
                    ? describeUse(rule, data.statsByOrderId?.[rule.id])
                    : "Off, so B4Work asks you"}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label={`Change: ${sentence}`}
                  onClick={() => setChanging(rule)}
                  className={QUIET_BUTTON}
                >
                  Change
                </button>
                <button
                  type="button"
                  aria-label={`Remove: ${sentence}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(rule)}
                  className={QUIET_BUTTON}
                >
                  Remove
                </button>
                <Switch
                  label={sentence}
                  checked={rule.enabled}
                  disabled={toggle.isPending}
                  onChange={(enabled) => toggle.mutate({ rule, enabled })}
                />
              </div>
            </li>
          );
        })}
      </ul>
      {changing && (
        <RuleDialog
          title="Change auto-approval rule"
          confirmLabel="Save"
          rule={changing}
          savedId={changing.id}
          spaces={props.spaces}
          onClose={() => setChanging(null)}
        />
      )}
    </>
  );
}

const LIMIT_RANGE = { min: 1, max: 200 };

/** Says what will be allowed, and saves it. */
export function RuleDialog(props: {
  title: string;
  confirmLabel: string;
  /** What to start with. */
  rule: Rule;
  /** The rule to change, instead of adding one. */
  savedId?: string;
  spaces: readonly SpaceWithMeta[];
  onSaved?: () => void;
  onClose: () => void;
}) {
  const { savedId, spaces } = props;
  const { commandId, enabled } = props.rule;
  const queryClient = useQueryClient();
  const [actorId, setActorId] = useState(props.rule.actorId);
  const [spaceId, setSpaceId] = useState(props.rule.spaceId);
  const [limit, setLimit] = useState(String(props.rule.maxPerHour));
  const limitErrorId = useId();
  const parsedLimit = parseWholeNumber(limit, LIMIT_RANGE);
  const isLimitValid = parsedLimit.ok;
  const limitError = isLimitValid ? null : describeWholeNumberError(LIMIT_RANGE);
  const maxPerHour = parsedLimit.ok ? parsedLimit.value : props.rule.maxPerHour;
  const rule: Rule = { commandId, actorId, spaceId, maxPerHour, enabled };
  const sentence = describeRule(rule, spaces);

  const save = useMutation({
    mutationFn: () => {
      const input = { ...rule, name: sentence.slice(0, 120) };
      return savedId ? api.updateStandingOrder(savedId, input) : api.createStandingOrder(input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.standingOrdersPrefix });
      props.onClose();
      props.onSaved?.();
    },
    meta: { showsOwnError: true },
  });

  return (
    <Dialog
      title={props.title}
      busy={save.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="button"
          disabled={save.isPending || !isLimitValid}
          onClick={() => {
            if (isLimitValid) save.mutate();
          }}
          className={PRIMARY_BUTTON}
        >
          {props.confirmLabel}
        </button>
      }
    >
      <p className="text-ink-primary">
        <BidiSentence text={`${sentence}, B4Work says yes for you.`} />
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <LabeledSelect
          label="Who"
          value={actorId ?? ""}
          onChange={(value) => setActorId(value || null)}
        >
          {props.rule.actorId && (
            <option value={props.rule.actorId}>{agentName(props.rule.actorId)}</option>
          )}
          <option value="">Any agent</option>
        </LabeledSelect>
        {commandId !== "intake.capture" && (
          <LabeledSelect
            label="Where"
            value={spaceId ?? ""}
            onChange={(value) => setSpaceId(value || null)}
          >
            <option value="">Anywhere</option>
            {pickableSpaces(spaces, spaceId).map(({ space }) => (
              <option key={space.id} value={space.id}>
                {space.archivedAt ? `${space.name} (archived)` : space.name}
              </option>
            ))}
          </LabeledSelect>
        )}
      </div>
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-xs text-ink-secondary">
          At most
          <input
            type="text"
            inputMode="numeric"
            aria-invalid={!isLimitValid || undefined}
            aria-describedby={limitError ? limitErrorId : undefined}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
            className="w-18 rounded-md border border-border-subtle bg-surface-base px-2.5 py-1.5 text-ink-primary tabular-nums focus-visible:outline-hidden focus-visible:border-accent aria-invalid:border-danger"
          />
          times an hour
        </label>
        {limitError && (
          <p id={limitErrorId} role="alert" className="text-xs text-danger">
            {limitError}
          </p>
        )}
      </div>
      <p className="text-xs">
        Agents can add, change, finish and archive things without asking, and you can undo all of
        that under What agents did. Deleting and requests based on text from outside, such as an
        email, always need your approval.
      </p>
      {save.error && (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}

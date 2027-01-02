import type { PlanItemEdit, ProposalPlan } from "@b4work/contracts";
import { useId } from "react";
import { formatHumanDateKey } from "../../lib/date.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { DateField } from "../../ui/DateField.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";

export const MAX_PLAN_TITLE_LENGTH = 240;

export interface PlanDraftEntry {
  included: boolean;
  title: string;
  scheduledFor: string | null;
}

export type PlanDraftMap = Record<string, PlanDraftEntry>;

export function createInitialPlanDraft(plan: ProposalPlan): PlanDraftMap {
  const map: PlanDraftMap = {};
  for (const step of plan.items) {
    map[step.key] = {
      included: true,
      title: step.title,
      scheduledFor: step.scheduledFor,
    };
    for (const sub of step.subtasks) {
      map[sub.key] = {
        included: true,
        title: sub.title,
        scheduledFor: sub.scheduledFor,
      };
    }
  }
  return map;
}

export function summarizePlanDraft(
  plan: ProposalPlan,
  draft: PlanDraftMap,
): {
  includedCount: number;
  proposedCount: number;
  hasEmptyTitle: boolean;
  hasTooLongTitle: boolean;
  hasInvalidTitle: boolean;
  edits: PlanItemEdit[];
} {
  let includedCount = 0;
  let hasEmptyTitle = false;
  let hasTooLongTitle = false;
  const edits: PlanItemEdit[] = [];

  for (const step of plan.items) {
    const stepDraft = draft[step.key] ?? {
      included: true,
      title: step.title,
      scheduledFor: step.scheduledFor,
    };
    const trimmedTitle = stepDraft.title.trim();
    if (stepDraft.included) {
      includedCount += 1;
      if (!trimmedTitle) hasEmptyTitle = true;
      if (trimmedTitle.length > MAX_PLAN_TITLE_LENGTH) hasTooLongTitle = true;
    }

    const stepEdit: PlanItemEdit = { key: step.key };
    let stepChanged = false;
    if (!stepDraft.included) {
      stepEdit.included = false;
      stepChanged = true;
    } else {
      if (trimmedTitle && trimmedTitle !== step.title) {
        stepEdit.title = trimmedTitle;
        stepChanged = true;
      }
      if ((stepDraft.scheduledFor ?? null) !== (step.scheduledFor ?? null)) {
        stepEdit.scheduledFor = stepDraft.scheduledFor ?? null;
        stepChanged = true;
      }
    }
    if (stepChanged) edits.push(stepEdit);

    for (const sub of step.subtasks) {
      const subDraft = draft[sub.key] ?? {
        included: true,
        title: sub.title,
        scheduledFor: sub.scheduledFor,
      };
      if (!stepDraft.included) continue;
      const trimmedSub = subDraft.title.trim();
      if (subDraft.included) {
        includedCount += 1;
        if (!trimmedSub) hasEmptyTitle = true;
        if (trimmedSub.length > MAX_PLAN_TITLE_LENGTH) hasTooLongTitle = true;
      }
      const subEdit: PlanItemEdit = { key: sub.key };
      let subChanged = false;
      if (!subDraft.included) {
        subEdit.included = false;
        subChanged = true;
      } else {
        if (trimmedSub && trimmedSub !== sub.title) {
          subEdit.title = trimmedSub;
          subChanged = true;
        }
        if ((subDraft.scheduledFor ?? null) !== (sub.scheduledFor ?? null)) {
          subEdit.scheduledFor = subDraft.scheduledFor ?? null;
          subChanged = true;
        }
      }
      if (subChanged) edits.push(subEdit);
    }
  }

  return {
    includedCount,
    proposedCount: plan.totalItems,
    hasEmptyTitle,
    hasTooLongTitle,
    hasInvalidTitle: hasEmptyTitle || hasTooLongTitle,
    edits,
  };
}

/** Ordered editable checklist of steps, dates, dependencies, and subtasks inside a plan approval card. */
export function PlanProposalEditor(props: {
  plan: ProposalPlan;
  draft: PlanDraftMap;
  disabled: boolean;
  onChange: (key: string, patch: Partial<PlanDraftEntry>) => void;
}) {
  const { plan, draft, disabled, onChange } = props;
  const editorId = useId();

  // Map every active (included) plan key to its live title so "after ..." updates immediately on rename/untick
  const activeTitleByKey = new Map<string, string>();
  for (const step of plan.items) {
    const stepDraft = draft[step.key];
    const stepIncluded = stepDraft ? stepDraft.included : true;
    if (!stepIncluded) continue;
    activeTitleByKey.set(step.key, (stepDraft?.title ?? step.title).trim() || step.title);
    for (const sub of step.subtasks) {
      const subDraft = draft[sub.key];
      const subIncluded = subDraft ? subDraft.included : true;
      if (!subIncluded) continue;
      activeTitleByKey.set(sub.key, (subDraft?.title ?? sub.title).trim() || sub.title);
    }
  }

  const blockerTitlesFor = (
    blockedByKeys: readonly string[],
    existingTitles: readonly string[],
  ): Array<{ id: string; title: string }> => {
    const inPlan = blockedByKeys
      .map((k) => {
        const title = activeTitleByKey.get(k);
        return title ? { id: `plan:${k}`, title } : null;
      })
      .filter((entry): entry is { id: string; title: string } => entry !== null);
    const existing = existingTitles.map((title) => ({ id: `existing:${title}`, title }));
    return [...inPlan, ...existing];
  };

  return (
    <ol
      aria-label="Steps in this plan"
      className="divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface-base"
    >
      {plan.items.map((step, idx) => {
        const stepDraft = draft[step.key] ?? {
          included: true,
          title: step.title,
          scheduledFor: step.scheduledFor,
        };
        const stepIncluded = stepDraft.included;
        const stepTrimmed = stepDraft.title.trim();
        const stepEmpty = stepIncluded && stepTrimmed.length === 0;
        const stepTooLong = stepIncluded && stepTrimmed.length > MAX_PLAN_TITLE_LENGTH;
        const stepTitleInvalid = stepEmpty || stepTooLong;
        const stepErrorId = stepTitleInvalid ? `${editorId}-step-${idx}-err` : undefined;
        const stepBlockers = blockerTitlesFor(step.blockedByKeys, step.existingBlockedByTitles);

        return (
          <li key={step.key} className="space-y-1.5 px-2.5 py-2">
            <div
              className={`flex flex-wrap items-center gap-2 ${stepIncluded ? "" : "opacity-55"}`}
            >
              <input
                type="checkbox"
                checked={stepIncluded}
                disabled={disabled}
                aria-label={`Include step ${idx + 1}: ${step.title}`}
                onChange={(e) => onChange(step.key, { included: e.target.checked })}
                className="h-3.5 w-3.5 shrink-0 accent-accent"
              />
              <span className="w-5 shrink-0 text-right text-xs text-ink-muted tabular-nums">
                {idx + 1}.
              </span>
              <input
                type="text"
                dir="auto"
                value={stepDraft.title}
                disabled={disabled || !stepIncluded}
                aria-label={`Title for step ${idx + 1}`}
                aria-invalid={stepTitleInvalid || undefined}
                aria-describedby={stepErrorId}
                onChange={(e) => onChange(step.key, { title: e.target.value })}
                className={`min-w-36 flex-1 rounded border px-1.5 py-0.5 text-sm text-ink-primary focus-visible:outline-hidden ${
                  stepTitleInvalid
                    ? "border-danger bg-danger/5 focus-visible:border-danger"
                    : "border-transparent bg-transparent hover:border-border-subtle focus-visible:border-accent focus-visible:bg-surface-elevated"
                } ${stepIncluded ? "" : "line-through"}`}
              />
              <div className="w-32 shrink-0">
                {stepIncluded ? (
                  <DateField
                    value={stepDraft.scheduledFor ?? ""}
                    aria-label={`Day for ${stepDraft.title || step.title}`}
                    pickerLabel={`Pick day for ${stepDraft.title || step.title}`}
                    words={
                      stepDraft.scheduledFor ? formatHumanDateKey(stepDraft.scheduledFor) : "No day"
                    }
                    onCommit={(dateKey) => {
                      if (!disabled) onChange(step.key, { scheduledFor: dateKey });
                    }}
                    className="rounded border border-border-subtle bg-surface-elevated px-2 py-0.5 text-xs text-ink-secondary"
                  />
                ) : (
                  <span className="block px-2 py-0.5 text-xs text-ink-muted">
                    {stepDraft.scheduledFor ? formatHumanDateKey(stepDraft.scheduledFor) : "No day"}
                  </span>
                )}
              </div>
            </div>

            {stepEmpty && (
              <p id={stepErrorId} role="alert" className="pl-11 text-xs text-danger">
                Enter a title, or untick this step.
              </p>
            )}
            {!stepEmpty && stepIncluded && (
              <LengthNotice
                id={stepTooLong ? stepErrorId : undefined}
                length={stepTrimmed.length}
                max={MAX_PLAN_TITLE_LENGTH}
                label="A title"
                className="pl-11"
              />
            )}

            {(step.dueOn ||
              step.priority ||
              (!plan.spaceName && step.spaceName) ||
              stepBlockers.length > 0 ||
              step.description) && (
              <div
                className={`flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-11 text-2xs text-ink-muted ${
                  stepIncluded ? "" : "opacity-55"
                }`}
              >
                {!plan.spaceName && step.spaceName && (
                  <span>
                    <Bidi>{step.spaceName}</Bidi>
                  </span>
                )}
                {step.dueOn && <span>Due {formatHumanDateKey(step.dueOn)}</span>}
                {step.priority && <span className="capitalize">{step.priority}</span>}
                {stepBlockers.length > 0 && (
                  <span>
                    after{" "}
                    {stepBlockers.map((blocker, bIdx) => (
                      <span key={blocker.id}>
                        {bIdx > 0 && ", "}
                        <Bidi>{blocker.title}</Bidi>
                      </span>
                    ))}
                  </span>
                )}
                {step.description && (
                  <span className="b4-bidi line-clamp-1 max-w-full text-ink-secondary">
                    {step.description}
                  </span>
                )}
              </div>
            )}

            {step.subtasks.length > 0 && (
              <ul className="space-y-1 pt-0.5 pl-10">
                {step.subtasks.map((sub, subIdx) => {
                  const subDraft = draft[sub.key] ?? {
                    included: true,
                    title: sub.title,
                    scheduledFor: sub.scheduledFor,
                  };
                  const subActive = stepIncluded && subDraft.included;
                  const subTrimmed = subDraft.title.trim();
                  const subEmpty = subActive && subTrimmed.length === 0;
                  const subTooLong = subActive && subTrimmed.length > MAX_PLAN_TITLE_LENGTH;
                  const subTitleInvalid = subEmpty || subTooLong;
                  const subErrorId = subTitleInvalid
                    ? `${editorId}-sub-${idx}-${subIdx}-err`
                    : undefined;
                  const subBlockers = blockerTitlesFor(
                    sub.blockedByKeys,
                    sub.existingBlockedByTitles,
                  );

                  return (
                    <li key={sub.key} className={`space-y-0.5 ${subActive ? "" : "opacity-55"}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={subActive}
                          disabled={disabled || !stepIncluded}
                          aria-label={`Include subtask: ${sub.title}`}
                          onChange={(e) => onChange(sub.key, { included: e.target.checked })}
                          className="h-3.5 w-3.5 shrink-0 accent-accent"
                        />
                        <input
                          type="text"
                          dir="auto"
                          value={subDraft.title}
                          disabled={disabled || !subActive}
                          aria-label={`Title for subtask ${sub.title}`}
                          aria-invalid={subTitleInvalid || undefined}
                          aria-describedby={subErrorId}
                          onChange={(e) => onChange(sub.key, { title: e.target.value })}
                          className={`min-w-32 flex-1 rounded border px-1.5 py-0.5 text-xs text-ink-primary focus-visible:outline-hidden ${
                            subTitleInvalid
                              ? "border-danger bg-danger/5 focus-visible:border-danger"
                              : "border-transparent bg-transparent hover:border-border-subtle focus-visible:border-accent focus-visible:bg-surface-elevated"
                          } ${subActive ? "" : "line-through"}`}
                        />
                        {(subDraft.scheduledFor || sub.scheduledFor || subActive) && (
                          <div className="w-32 shrink-0">
                            {subActive ? (
                              <DateField
                                value={subDraft.scheduledFor ?? ""}
                                aria-label={`Day for ${subDraft.title || sub.title}`}
                                pickerLabel={`Pick day for ${subDraft.title || sub.title}`}
                                words={
                                  subDraft.scheduledFor
                                    ? formatHumanDateKey(subDraft.scheduledFor)
                                    : "No day"
                                }
                                onCommit={(dateKey) => {
                                  if (!disabled) {
                                    onChange(sub.key, { scheduledFor: dateKey });
                                  }
                                }}
                                className="rounded border border-border-subtle bg-surface-elevated px-2 py-0.5 text-xs text-ink-secondary"
                              />
                            ) : (
                              <span className="block px-2 py-0.5 text-xs text-ink-muted">
                                {subDraft.scheduledFor
                                  ? formatHumanDateKey(subDraft.scheduledFor)
                                  : "No day"}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {subEmpty && (
                        <p id={subErrorId} role="alert" className="pl-6 text-xs text-danger">
                          Enter a title, or untick this subtask.
                        </p>
                      )}
                      {!subEmpty && subActive && (
                        <LengthNotice
                          id={subTooLong ? subErrorId : undefined}
                          length={subTrimmed.length}
                          max={MAX_PLAN_TITLE_LENGTH}
                          label="A title"
                          className="pl-6"
                        />
                      )}
                      {(sub.dueOn || sub.priority || subBlockers.length > 0) && (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-6 text-2xs text-ink-muted">
                          {sub.dueOn && <span>Due {formatHumanDateKey(sub.dueOn)}</span>}
                          {sub.priority && <span className="capitalize">{sub.priority}</span>}
                          {subBlockers.length > 0 && (
                            <span>
                              after{" "}
                              {subBlockers.map((blocker, bIdx) => (
                                <span key={blocker.id}>
                                  {bIdx > 0 && ", "}
                                  <Bidi>{blocker.title}</Bidi>
                                </span>
                              ))}
                            </span>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}

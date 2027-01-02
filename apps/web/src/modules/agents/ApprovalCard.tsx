import type { ApproveProposalInput, Proposal, ProposalDiffSummary } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { describeProposalSummary } from "@b4work/contracts/proposalSummary";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { FieldChanges } from "../../history/parts.tsx";
import { formatMoment } from "../../lib/date.ts";
import { Bidi, BidiSentence } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { TextChanges } from "../pages/TextChanges.tsx";
import { AffectedItems } from "./AffectedItems.tsx";
import {
  createInitialPlanDraft,
  type PlanDraftEntry,
  type PlanDraftMap,
  PlanProposalEditor,
  summarizePlanDraft,
} from "./PlanProposalEditor.tsx";

/** Lists of IDs that the card replaces with the items themselves. */
const NAMED_LISTS = new Set(["ids", "itemIds", "moves"]);
/** Structured Space-creation keys that are rendered explicitly on the card. */
const SPACE_SETUP_KEYS = new Set(["statuses", "fields", "labels", "templates", "instructions"]);
const TARGETED_EDIT_KEYS = new Set(["find", "replaceWith", "everywhere"]);

const URL_RE = /^https?:\/\//i;

/** Fold long text diffs after roughly ten visible rows so Today stays scannable. */
const INITIAL_DIFF_LINES = 10;

/** Whether the agent sent more than the card shows, such as the rest of a long text or a hidden URL. */
function hasMore(payload: Record<string, unknown>, diff: ProposalDiffSummary): boolean {
  const summary = describeProposalSummary(diff);
  if (summary.missing || summary.stale) return false;
  const coveredTextFields = new Set([
    ...(diff.textDiffs ?? []).map((td) => td.field),
    ...(diff.fullTexts ?? []).map((ft) => ft.field),
  ]);
  const pureAppendFields = new Set(
    summary.rows.filter((row) => row.label === "Adds").map((row) => row.field),
  );
  const targetedTextCovered =
    coveredTextFields.has("contentMd") ||
    coveredTextFields.has("description") ||
    pureAppendFields.has("contentMd") ||
    pureAppendFields.has("description");
  const shown = [
    summary.headline.text,
    summary.consequence,
    ...summary.rows.flatMap(({ before, after }) => [before, after]),
    ...(diff.fullTexts ?? []).map((ft) => ft.text),
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n");
  const isShown = (value: unknown): boolean => {
    if (typeof value === "string") {
      const normalized = value.replace(/\s+/g, " ").trim();
      if (!normalized) return true;
      // Never treat a URL as an opaque ID: its full address must be visible on the card
      if (URL_RE.test(normalized)) return shown.includes(normalized);
      return normalized.length <= 40 || shown.includes(normalized);
    }
    if (Array.isArray(value)) return value.length <= 3 && value.every(isShown);
    return typeof value !== "object" || value === null || Object.values(value).every(isShown);
  };
  const containsUnshownUrl = (value: unknown): boolean => {
    if (typeof value === "string") {
      const normalized = value.replace(/\s+/g, " ").trim();
      return URL_RE.test(normalized) && !shown.includes(normalized);
    }
    if (Array.isArray(value)) return value.some(containsUnshownUrl);
    return (
      typeof value === "object" && value !== null && Object.values(value).some(containsUnshownUrl)
    );
  };
  return Object.entries(payload).some(([key, value]) => {
    if (diff.affected && NAMED_LISTS.has(key)) return false;
    if (targetedTextCovered && TARGETED_EDIT_KEYS.has(key)) return false;
    if (key === "refactorWikiLinks") return false;
    if (diff.plan && key === "items") return containsUnshownUrl(value);
    if (diff.entityType === "space" && diff.action === "create" && SPACE_SETUP_KEYS.has(key)) {
      return containsUnshownUrl(value);
    }
    if (
      diff.entityType === "space" &&
      key === "settings" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => coveredTextFields.has(k))
    ) {
      return false;
    }
    if (coveredTextFields.has(key) || pureAppendFields.has(key)) return false;
    return !isShown(value);
  });
}

/** Whether the payload carries fields beyond target entity IDs already named on the card. */
function hasNonIdPayload(payload: Record<string, unknown>, diff: ProposalDiffSummary): boolean {
  return Object.keys(payload).some((key) => {
    if (diff.entityId && (key === "id" || key === "itemId")) return false;
    if (diff.affected && NAMED_LISTS.has(key)) return false;
    return true;
  });
}

/** Something that an agent wants to do, and that waits for a yes or no. */
export function ApprovalCard(props: {
  request: Proposal;
  /** What approving does. Missing when B4Work has no words for it. */
  diff?: ProposalDiffSummary;
  disabled: boolean;
  onApprove: (input?: ApproveProposalInput) => void;
  onReject: (reason?: string) => void;
  /** Missing when B4Work always has to ask about this. */
  onAlwaysAllow?: () => void;
  /** Before the button that asks once more takes the place of this one. */
  onAskAgain: () => void;
  onOpenItem: (itemId: string) => void;
  onOpenPage: (pageId: string) => void;
}) {
  const { request, diff, disabled } = props;
  const isStale = Boolean(diff?.stale);
  const [showsAll, setShowsAll] = useState(
    () =>
      !diff ||
      hasMore(request.payload, diff) ||
      (request.tainted && !isStale && !diff.basedOn && hasNonIdPayload(request.payload, diff)),
  );
  const [asksAgain, setAsksAgain] = useState(false);
  const [planDraft, setPlanDraft] = useState<PlanDraftMap>(() =>
    diff?.plan ? createInitialPlanDraft(diff.plan) : {},
  );

  const planSummary = diff?.plan ? summarizePlanDraft(diff.plan, planDraft) : null;

  function updatePlanDraft(key: string, patch: Partial<PlanDraftEntry>) {
    setPlanDraft((prev) => {
      const current = prev[key];
      if (!current) return prev;
      return { ...prev, [key]: { ...current, ...patch } };
    });
  }

  function submitApproval() {
    if (planSummary && planSummary.edits.length > 0) {
      props.onApprove({ planEdits: planSummary.edits });
    } else {
      props.onApprove();
    }
  }

  const approveButtonText = planSummary
    ? planSummary.includedCount === planSummary.proposedCount
      ? `Add ${planSummary.proposedCount} ${planSummary.proposedCount === 1 ? "item" : "items"}`
      : `Add ${planSummary.includedCount} of ${planSummary.proposedCount} ${planSummary.proposedCount === 1 ? "item" : "items"}`
    : "Approve";

  const approveDisabled =
    disabled ||
    (planSummary !== null && (planSummary.includedCount === 0 || planSummary.hasInvalidTitle));

  const retryReason = diff?.entityTitle
    ? `${diff.entityTitle} has changed since you read it. Read it again, then make your change.`
    : `This ${diff?.entityType === "item" ? "item" : "page"} has changed since you read it. Read it again, then make your change.`;

  return (
    <article aria-label={request.title} className="flex items-start gap-2.5 py-3 pr-4 pl-3">
      <ShieldAlert className="mt-px h-4.5 w-4.5 shrink-0 text-amber-300" />
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <p className="b4-bidi text-sm break-words text-ink-primary">{request.title}</p>
          <p className="text-xs break-words text-ink-muted">
            {agentName(request.requestedBy)} · {formatMoment(request.createdAt)}
          </p>
        </div>

        {diff ? (
          <Effect
            diff={diff}
            requestTitle={request.title}
            planDraft={planDraft}
            disabled={disabled}
            onPlanDraftChange={updatePlanDraft}
            onOpenItem={props.onOpenItem}
            onOpenPage={props.onOpenPage}
          />
        ) : (
          <p className="text-sm text-ink-primary">
            Runs the command <code className="text-xs">{request.commandId}</code>
          </p>
        )}

        {request.tainted && (
          <p className="text-xs text-amber-200">
            This is based on text from outside, such as an email. Read everything below before you
            approve it.
          </p>
        )}
        {diff?.basedOn && <BasedOnSource basedOn={diff.basedOn} onOpenItem={props.onOpenItem} />}
        {showsAll && <Payload payload={request.payload} />}

        <div className="flex flex-wrap items-center gap-2">
          {asksAgain && !isStale ? (
            <>
              <button
                type="button"
                aria-label={`Yes, approve: ${request.title}`}
                disabled={approveDisabled}
                onClick={submitApproval}
                className={PRIMARY_BUTTON}
              >
                {planSummary ? `Yes, ${approveButtonText.toLowerCase()}` : "Yes, approve it"}
              </button>
              <button
                type="button"
                onClick={() => setAsksAgain(false)}
                className={SECONDARY_BUTTON}
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              {isStale ? (
                <button
                  type="button"
                  aria-label={`Ask the agent to look again: ${request.title}`}
                  disabled={disabled}
                  onClick={() => props.onReject(retryReason)}
                  className={PRIMARY_BUTTON}
                >
                  Ask the agent to look again
                </button>
              ) : (
                <button
                  type="button"
                  aria-label={`Approve: ${request.title}`}
                  disabled={approveDisabled}
                  onClick={() => {
                    if (request.tainted) {
                      props.onAskAgain();
                      setAsksAgain(true);
                    } else {
                      submitApproval();
                    }
                  }}
                  className={PRIMARY_BUTTON}
                >
                  {approveButtonText}
                </button>
              )}
              <button
                type="button"
                aria-label={`Reject: ${request.title}`}
                disabled={disabled}
                onClick={() => props.onReject()}
                className={SECONDARY_BUTTON}
              >
                Reject
              </button>
              {!isStale && props.onAlwaysAllow && (
                <button
                  type="button"
                  aria-label={`Auto-approve: ${request.title}`}
                  disabled={disabled}
                  onClick={props.onAlwaysAllow}
                  className={QUIET_BUTTON}
                >
                  Auto-approve…
                </button>
              )}
              <button
                type="button"
                aria-label={`${showsAll ? "Show less" : "Show everything"}: ${request.title}`}
                aria-expanded={showsAll}
                onClick={() => setShowsAll((shown) => !shown)}
                className={QUIET_BUTTON}
              >
                {showsAll ? "Show less" : "Show everything"}
              </button>
            </>
          )}
        </div>
      </div>
    </article>
  );
}

/** What approving really does. The title of a request is only what the agent says about it. */
function Effect(props: {
  diff: ProposalDiffSummary;
  requestTitle: string;
  planDraft: PlanDraftMap;
  disabled: boolean;
  onPlanDraftChange: (key: string, patch: Partial<PlanDraftEntry>) => void;
  onOpenItem: (itemId: string) => void;
  onOpenPage: (pageId: string) => void;
}) {
  const { diff } = props;
  const summary = describeProposalSummary(diff);
  if (summary.missing) {
    return (
      <p className="text-sm text-amber-200">
        <BidiSentence text={`${summary.missingMessage}.`} />
      </p>
    );
  }

  const { action, affected, entityId, entityType } = diff;
  const openers = { item: props.onOpenItem, page: props.onOpenPage };
  // A copy is not there yet, and its ID is that of the original
  const open =
    action !== "create" && (entityType === "item" || entityType === "page")
      ? openers[entityType]
      : null;

  if (summary.stale) {
    return (
      <p className="text-sm text-amber-200">
        {entityId && diff.entityTitle && open ? (
          <>
            <button
              type="button"
              onClick={() => open(entityId)}
              className="text-left underline decoration-dotted underline-offset-2 hover:decoration-solid"
            >
              <Bidi className="b4-bidi">{diff.entityTitle}</Bidi>
            </button>{" "}
            has changed since the agent read it, so approving will fail.
          </>
        ) : (
          <BidiSentence text={`${summary.staleMessage}.`} />
        )}
      </p>
    );
  }

  const textDiffs = diff.textDiffs ?? [];
  const fullTexts = diff.fullTexts ?? [];
  const richTextFields = new Set([
    ...textDiffs.map((td) => td.field),
    ...fullTexts.map((ft) => ft.field),
  ]);
  const nonTextRows = summary.rows.filter((row) => !richTextFields.has(row.field));

  return (
    <div className="space-y-1.5">
      <p
        className={`text-sm break-words ${action === "delete" ? "text-danger" : "text-ink-primary"}`}
      >
        {summary.isBulk ? (
          <BidiSentence text={summary.headline.text} />
        ) : (
          <>
            {summary.headline.prefix}
            {entityId && open ? (
              <button
                type="button"
                onClick={() => open(entityId)}
                className="text-left underline decoration-dotted underline-offset-2 hover:decoration-solid"
              >
                <Bidi className="b4-bidi">{summary.headline.target}</Bidi>
              </button>
            ) : (
              <>
                "<Bidi>{summary.headline.target ?? ""}</Bidi>"
              </>
            )}
            <BidiSentence text={summary.headline.suffix} />
          </>
        )}
      </p>
      <FieldChanges changes={nonTextRows} />
      {diff.plan && (
        <PlanProposalEditor
          plan={diff.plan}
          draft={props.planDraft}
          disabled={props.disabled}
          onChange={props.onPlanDraftChange}
        />
      )}
      {textDiffs.map((td) => (
        <div key={td.field} className="space-y-1">
          <p className="text-xs text-ink-secondary">
            {td.label}: <span className="text-ink-primary">{td.summary}</span>
          </p>
          {td.truncated ? (
            <p className="text-xs text-ink-muted">
              This text is too long to show line by line here.
            </p>
          ) : (
            <div className="overflow-hidden rounded-md border border-border-subtle bg-surface-base">
              <TextChanges
                before={td.before}
                after={td.after}
                maxInitialLines={td.field === "agentInstructions" ? undefined : INITIAL_DIFF_LINES}
              />
            </div>
          )}
        </div>
      ))}
      {fullTexts.map((block) => (
        <div key={`${block.field}-${block.label}`} className="space-y-1">
          <p className="text-xs font-medium text-ink-secondary">{block.label}</p>
          {block.caption && <p className="text-xs text-ink-muted">{block.caption}</p>}
          <div className="b4-bidi rounded-md border border-border-subtle bg-surface-base px-3 py-2 text-xs break-words whitespace-pre-wrap text-ink-primary">
            {block.text}
          </div>
        </div>
      ))}
      {summary.consequence && (
        <p className="text-xs break-words text-ink-primary">
          <BidiSentence text={summary.consequence} />
        </p>
      )}
      {summary.isEmpty && <p className="text-xs text-ink-secondary">Nothing would change.</p>}
      {affected && (
        <AffectedItems
          affected={affected}
          hideLabel
          requestTitle={props.requestTitle}
          onOpenItem={props.onOpenItem}
        />
      )}
    </div>
  );
}

/** Source item (such as an email) that prompted this request, in place of a raw ID. */
function BasedOnSource(props: {
  basedOn: NonNullable<ProposalDiffSummary["basedOn"]>;
  onOpenItem: (itemId: string) => void;
}) {
  const { basedOn, onOpenItem } = props;
  if (basedOn.title === null) {
    return (
      <div className="rounded-md border border-border-subtle bg-surface-base/60 px-3 py-2 text-xs text-ink-muted">
        Based on an item that no longer exists.
      </div>
    );
  }
  return (
    <div className="space-y-1 rounded-md border border-border-subtle bg-surface-base/60 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-ink-muted">Based on</span>
        <button
          type="button"
          onClick={() => onOpenItem(basedOn.itemId)}
          className="min-w-0 text-left font-medium break-words text-ink-primary underline decoration-dotted underline-offset-2 hover:decoration-solid"
        >
          <Bidi className="b4-bidi">{basedOn.title}</Bidi>
        </button>
        {basedOn.sender && (
          <span className="min-w-0 break-words text-ink-secondary">
            · From <Bidi className="b4-bidi">{basedOn.sender}</Bidi>
          </span>
        )}
      </div>
      {basedOn.snippet && (
        <p className="b4-bidi break-words whitespace-pre-wrap text-ink-secondary">
          {basedOn.snippet}
        </p>
      )}
    </div>
  );
}

/** Exactly what the agent sent, with texts as they are. */
function Payload(props: { payload: Record<string, unknown> }) {
  return (
    <dl className="max-h-96 space-y-2 overflow-auto rounded-md bg-surface-base p-3 font-mono text-2xs">
      {Object.entries(props.payload).map(([key, value]) => (
        <div key={key}>
          <dt className="text-ink-muted">{key}</dt>
          <dd className="break-words whitespace-pre-wrap text-ink-secondary">
            {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

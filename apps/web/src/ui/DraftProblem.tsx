import type { ActorType } from "@b4work/contracts";
import { actorName } from "@b4work/contracts/agents";
import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { ApiError, explainError } from "../lib/api.ts";
import type { DraftState, TextDraft } from "../lib/textDraft.ts";
import { explainFailedSave } from "../lib/useTextDraft.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";
import { MarkdownPreview } from "./MarkdownPreview.tsx";

interface ProblemProps {
  draft: TextDraft;
  state: DraftState;
  /** The query for who has changed the text last */
  lastEdit: {
    data: { actorType: ActorType; actorId: string } | null | undefined;
    refetch: () => unknown;
  };
  /** Where people find what they have not kept: "the versions of this page" */
  history: string;
}

/** Says why a text isn't saved, and what the user can do about it. It stays in sight below the text. */
export function DraftProblem(props: ProblemProps) {
  const { draft, state } = props;
  if (state.clashes.length > 0) return <Clash {...props} />;
  if (state.status !== "stuck") return null;
  return (
    <Problem
      message={`Not saved. ${explainFailedSave(state.error)}`}
      action="Try again"
      onAction={() => void draft.save().catch(() => {})}
    />
  );
}

function Problem(props: { message: string; action: string; onAction: () => void }) {
  return (
    <div
      role="alert"
      className="sticky -bottom-(--page-space) z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/60 bg-surface-card px-4 py-3 text-sm text-ink-primary shadow-lg"
    >
      <span className="min-w-0 flex-1">{props.message}</span>
      <button type="button" onClick={props.onAction} className={SECONDARY_BUTTON}>
        {props.action}
      </button>
    </div>
  );
}

/** Two people have changed the same lines, and only one of them can say what is right. */
function Clash(props: ProblemProps) {
  const { draft, state } = props;
  const { data: lastEdit, refetch } = props.lastEdit;
  // Someone has changed it just now, so what is known can be older than that
  useEffect(() => void refetch(), [refetch]);
  const isByUser = !lastEdit || lastEdit.actorType === "user";
  const other = isByUser ? "Another window" : actorName(lastEdit);
  const choose = useMutation({ mutationFn: draft.choose, meta: { showsOwnError: true } });

  if (!state.isChoosing) {
    return (
      <Problem
        message={`${other} has changed the same lines as you. Nothing is saved until you choose which ones to keep.`}
        action="Choose..."
        onAction={() => {
          choose.reset();
          draft.askToChoose(true);
        }}
      />
    );
  }
  const chooseErrorMessage = choose.error
    ? choose.error instanceof ApiError && choose.error.status === 404
      ? explainFailedSave(choose.error)
      : explainError(choose.error)
    : null;
  return (
    <Dialog
      title="Which lines do you want to keep?"
      closeLabel="Later"
      wide
      busy={choose.isPending}
      onClose={() => {
        choose.reset();
        draft.askToChoose(false);
      }}
      actions={
        <>
          <button
            type="button"
            disabled={choose.isPending}
            onClick={() => choose.mutate("theirs")}
            className={SECONDARY_BUTTON}
          >
            Use {isByUser ? "the other ones" : `the ones by ${other}`}
          </button>
          <button
            type="button"
            disabled={choose.isPending}
            onClick={() => choose.mutate("mine")}
            className={PRIMARY_BUTTON}
          >
            Keep mine
          </button>
        </>
      }
    >
      <p>The others stay in {props.history}, so you can still get them back.</p>
      {chooseErrorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          Not saved. {chooseErrorMessage}
        </div>
      )}
      {state.clashes.map((clash, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: clashes have no ids and never reorder
        <div key={`${index}-${clash.mine}`} className="grid gap-3 sm:grid-cols-2">
          <Lines by="You wrote" text={clash.mine} />
          <Lines by={`${other} wrote`} text={clash.theirs} />
        </div>
      ))}
    </Dialog>
  );
}

function Lines({ by, text }: { by: string; text: string }) {
  return (
    <section aria-label={by} className="min-w-0 space-y-1">
      <h3 className="text-xs text-ink-secondary">{by}</h3>
      <div className="max-h-60 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-3">
        {text.trim() ? (
          <MarkdownPreview
            markdown={text}
            linkRemoteImages
            className="text-sm leading-relaxed text-ink-primary"
          />
        ) : (
          <p className="text-ink-muted">Nothing: these lines are gone</p>
        )}
      </div>
    </section>
  );
}

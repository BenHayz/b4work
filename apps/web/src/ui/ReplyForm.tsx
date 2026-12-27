import type { Item, ReplyHandbackMode } from "@b4work/contracts";
import {
  readAgentRef,
  readHandedIn,
  readOpenQuestions,
  readSuggestedAnswers,
} from "@b4work/contracts/agents";
import { validateItemLinkUrl } from "@b4work/contracts/itemLinks";
import { useRef } from "react";
import { shortcutLabel } from "../lib/platform.ts";
import { useT3 } from "../lib/t3.ts";
import { mainHandback } from "../lib/useReply.ts";
import { useWriting } from "../lib/useWriting.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "./buttonStyles.ts";
import { WriteForm } from "./WriteForm.tsx";

/**
 * Returns the validated GitHub URL when an item is an untouched GitHub PR review request with no
 * local agent on it, so UI surfaces offer "Open on GitHub" instead of a local agent reply box.
 */
export function githubSenseUrl(item: Item, hasChat: boolean): string | null {
  if (
    hasChat ||
    item.source !== "sense" ||
    item.meta.connector !== "github" ||
    item.meta.kind !== "pr_review"
  ) {
    return null;
  }
  if (readAgentRef(item) !== null || readHandedIn(item) !== null) return null;
  if (readSuggestedAnswers(item).length > 0 || readOpenQuestions(item).length > 0) return null;
  if (
    item.waitingNote !== null &&
    item.waitingNote.trim() !== "" &&
    !item.waitingNote.startsWith("GitHub review requested")
  ) {
    return null;
  }
  const check = validateItemLinkUrl(item.meta.url);
  return check.ok ? check.url : null;
}

/** Tells people in the box what to write there. */
export function replyHint(item: Item): string {
  const what = readHandedIn(item) === null ? "Write your reply" : "Say what to change";
  return `${what} (${shortcutLabel("Enter")} to send)`;
}

/** The ways to send a reply. The last one belongs to the form, so it also sends with the keyboard. */
export function ReplyButtons(props: {
  agentsOn: boolean;
  disabled: boolean;
  onReply: (handback: ReplyHandbackMode) => void;
}) {
  return (
    <>
      {props.agentsOn && (
        <button
          type="button"
          title="The item is yours again"
          disabled={props.disabled}
          onClick={() => props.onReply("clear")}
          className={SECONDARY_BUTTON}
        >
          Reply and take over
        </button>
      )}
      <button
        type="button"
        title="Marks the item as done"
        disabled={props.disabled}
        onClick={() => props.onReply("complete")}
        className={SECONDARY_BUTTON}
      >
        Reply and finish
      </button>
      <button type="submit" disabled={props.disabled} className={PRIMARY_BUTTON}>
        {props.agentsOn ? "Reply to the agent" : "Reply"}
      </button>
    </>
  );
}

/** Answers an item in a list, below its row. */
export function ReplyForm(props: { item: Item; agentsOn: boolean; onClose: () => void }) {
  const { item, agentsOn, onClose } = props;
  const t3 = useT3();
  const boxRef = useRef<HTMLTextAreaElement | null>(null);
  const writing = useWriting(item, { purpose: "answer", boxRef, onSent: onClose });
  if (githubSenseUrl(item, t3.hasChat(item)) !== null) return null;

  return (
    <WriteForm
      writing={writing}
      name={`Reply to "${item.title}"`}
      hint={replyHint(item)}
      links={{
        canLinkPages: true,
        canLinkItems: true,
        currentItemId: item.id,
        spaceId: item.spaceId,
      }}
      autoFocus
      className="bg-surface-card"
      onEscape={onClose}
      onSend={() => writing.reply(mainHandback(agentsOn))}
    >
      <button
        type="button"
        onClick={() => {
          writing.write("");
          onClose();
        }}
        className={QUIET_BUTTON}
      >
        Cancel
      </button>
      <ReplyButtons agentsOn={agentsOn} disabled={!writing.canSend} onReply={writing.reply} />
    </WriteForm>
  );
}

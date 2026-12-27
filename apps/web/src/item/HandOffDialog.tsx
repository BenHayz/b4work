import type { Item, ItemComment, Status } from "@b4work/contracts";
import { useId, useState } from "react";
import { api, explainError } from "../lib/api.ts";
import { shortcutLabel } from "../lib/platform.ts";
import { clearHandOff, useUnsentHandOff } from "../lib/unsentTexts.ts";
import { useCopyText } from "../lib/useCopyText.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LengthNotice } from "../ui/LengthNotice.tsx";

const MAX_INSTRUCTIONS_LENGTH = 4000;
const MAX_AGENT_REF_LENGTH = 500;

/** Gives an item to an agent, with a comment that says what to do. */
export function HandOffDialog(props: {
  item: Item;
  /** The status that says that someone works on it, if the item isn't that far yet. */
  startedStatus: Pick<Status, "name"> | null;
  /** Saves what someone has just written, so that the agent gets it too. */
  saveText: () => Promise<void>;
  /** The item as text for an agent, with this comment. */
  describe: (item: Item, comment: ItemComment) => string;
  onClose: () => void;
}) {
  const { item, startedStatus, onClose } = props;
  const formId = useId();
  const copyText = useCopyText();
  const change = useUndoableChange({ showsOwnError: true });
  const { instructions, agentRef, setInstructions, setAgentRef } = useUnsentHandOff(
    item.id,
    item.agentRef ?? "",
  );
  const [isStarted, setIsStarted] = useState(false);
  const [copies, setCopies] = useState(true);
  const instructionsLength = instructions.trim().length;
  const agentRefLength = agentRef.trim().length;
  const instructionsTooLong = instructionsLength > MAX_INSTRUCTIONS_LENGTH;
  const agentRefTooLong = agentRefLength > MAX_AGENT_REF_LENGTH;
  const canSend =
    instructionsLength > 0 && !instructionsTooLong && !agentRefTooLong && !change.isPending;

  function send() {
    if (!canSend) return;
    const trimmedInstructions = instructions.trim();
    const trimmedAgentRef = agentRef.trim() || null;
    change.mutate({
      run: async (options) => {
        await props.saveText();
        const { item: handedOff, comment } = await api.handoffItemToAgent(
          item.id,
          {
            instructions: trimmedInstructions,
            agentRef: trimmedAgentRef,
            moveToInProgress: isStarted,
          },
          options,
        );
        clearHandOff(item.id);
        onClose();
        const message = `Handed "${handedOff.title}" to an agent`;
        if (!copies) return message;
        const prompt = props.describe(handedOff, comment);
        try {
          await navigator.clipboard.writeText(prompt);
          return `${message}, and copied the prompt`;
        } catch {
          // Safari only allows it right after a click
          const run = () =>
            void copyText(prompt, "the prompt", "Your browser doesn't allow it at this address.");
          return { message, next: { label: "Copy the prompt", run } };
        }
      },
    });
  }

  return (
    <Dialog
      title="Hand off to an agent"
      busy={change.isPending}
      onClose={onClose}
      actions={
        <button type="submit" form={formId} disabled={!canSend} className={PRIMARY_BUTTON}>
          Hand off
        </button>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <label className="block space-y-1 text-xs">
          What should it do, and when is it done?
          <textarea
            required
            dir="auto"
            rows={4}
            aria-invalid={instructionsTooLong || undefined}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
              event.preventDefault();
              send();
            }}
            placeholder={`${shortcutLabel("Enter")} hands it off`}
            className={FIELD}
          />
          <LengthNotice
            length={instructionsLength}
            max={MAX_INSTRUCTIONS_LENGTH}
            label="Instructions"
          />
        </label>
        <label className="block space-y-1 text-xs">
          Which agent? (optional)
          <input
            dir="auto"
            aria-invalid={agentRefTooLong || undefined}
            value={agentRef}
            onChange={(event) => setAgentRef(event.target.value)}
            placeholder="Its name, or a link to the chat, PR or branch"
            className={FIELD}
          />
          <LengthNotice
            length={agentRefLength}
            max={MAX_AGENT_REF_LENGTH}
            label="The agent field"
          />
        </label>
        {startedStatus && (
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={isStarted}
              onChange={(event) => setIsStarted(event.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            Move it to <Bidi>{startedStatus.name}</Bidi>
          </label>
        )}
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={copies}
            onChange={(event) => setCopies(event.target.checked)}
            className="h-3.5 w-3.5 accent-accent"
          />
          Copy the prompt, to paste it into the agent
        </label>
      </form>
      {change.isError && (
        <p role="alert" className="text-danger">
          {explainError(change.error)}
        </p>
      )}
    </Dialog>
  );
}

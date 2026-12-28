import type { Item } from "@b4work/contracts";
import { type OpenQuestion, readHandedIn, readSuggestedAnswers } from "@b4work/contracts/agents";
import type { MouseEvent } from "react";
import { mainHandback, useIsWriting, useReply } from "../lib/useReply.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "./buttonStyles.ts";

/** Whether one click can say what an agent waits for. */
export const hasAnswerButtons = (item: Item) =>
  readHandedIn(item) !== null || readSuggestedAnswers(item).length > 0;

/** Says yes to what an agent has done, or gives one of the answers that it suggests. */
export function AnswerButtons(props: {
  item: Item;
  agentsOn: boolean;
  /** In a list, the names of the buttons say which item they are about. */
  isInList?: boolean;
  onAccept: () => void;
}) {
  const { item, agentsOn, isInList, onAccept } = props;
  const { isWriting } = useIsWriting(item);
  const reply = useReply(item, { letsUndo: true });

  const button = (name: string, onClick: () => void) => ({
    type: "button" as const,
    "aria-label": isInList ? `${name}: "${item.title}"` : name,
    disabled: isWriting,
    onClick: (event: MouseEvent) => {
      // With one item answered, the next one moves up, right under a double click
      if (event.detail < 2) onClick();
    },
  });

  if (readHandedIn(item) !== null) {
    return (
      <button
        {...button("Looks good", onAccept)}
        title="Marks the item as done"
        className={PRIMARY_BUTTON}
      >
        Looks good
      </button>
    );
  }
  return readSuggestedAnswers(item).map(({ text, isRecommended }) => (
    <button
      key={text}
      {...button(isRecommended ? `${text}, recommended` : text, () =>
        reply(text, mainHandback(agentsOn)),
      )}
      className={`${isRecommended ? PRIMARY_BUTTON : SECONDARY_BUTTON} max-w-full text-left`}
    >
      <span className="b4-bidi min-w-0 break-words">{text}</span>
      {isRecommended && <span className="font-normal opacity-80">Recommended</span>}
    </button>
  ));
}

/** Quick-answer buttons for one question when an agent has asked several in a row. */
export function QuestionAnswerButtons(props: {
  item: Item;
  question: OpenQuestion;
  agentsOn: boolean;
  isInList?: boolean;
}) {
  const { item, question, agentsOn, isInList } = props;
  const { isWriting } = useIsWriting(item);
  const reply = useReply(item, { letsUndo: true });

  return question.answers.map(({ text, isRecommended }) => {
    const name = isRecommended ? `${text}, recommended` : text;
    const label = isInList
      ? `${name}: "${question.question}" — "${item.title}"`
      : `${name}: "${question.question}"`;
    return (
      <button
        key={text}
        type="button"
        aria-label={label}
        disabled={isWriting}
        onClick={(event: MouseEvent) => {
          // Answering one question moves the next one up, right under a double click
          if (event.detail < 2) reply(text, mainHandback(agentsOn), question.id);
        }}
        className={`${isRecommended ? PRIMARY_BUTTON : SECONDARY_BUTTON} max-w-full text-left`}
      >
        <span className="b4-bidi min-w-0 break-words">{text}</span>
        {isRecommended && <span className="font-normal opacity-80">Recommended</span>}
      </button>
    );
  });
}

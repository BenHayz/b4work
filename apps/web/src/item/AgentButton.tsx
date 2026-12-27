import type { Item } from "@b4work/contracts";
import { Bot, ExternalLink, Play } from "lucide-react";
import { useT3 } from "../lib/t3.ts";
import { PRIMARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";

/** Gets an agent to work on the item, or shows the chat of the one that does. */
export function AgentButton(props: {
  item: Item;
  hasChat: boolean;
  /** Saves what someone has just written, so that the agent reads it too. */
  saveText: () => Promise<void>;
  /** Without T3 Code, people bring the item to an agent themselves. */
  onHandOff?: () => void;
}) {
  const { item, onHandOff } = props;
  const t3 = useT3();
  // The buttons for T3 Code stay the same element, so that the keyboard doesn't lose its place
  if (props.hasChat) {
    return (
      <button
        type="button"
        title="Open its chat in T3 Code"
        onClick={() => t3.openChat(item)}
        className={TOOL_BUTTON}
      >
        <ExternalLink className="h-4 w-4" />
        Open in T3
      </button>
    );
  }
  if (t3.canStart(item)) {
    return (
      <button
        type="button"
        title="Start an agent on it in T3 Code"
        aria-disabled={t3.isStarting(item)}
        onClick={() => t3.start(item, { saveText: props.saveText })}
        className={PRIMARY_BUTTON}
      >
        <Play className="h-3.5 w-3.5 fill-current" />
        {t3.isStarting(item) ? "Starting…" : "Work on it"}
      </button>
    );
  }
  if (!onHandOff) return null;
  return (
    <button type="button" title="Hand off to an agent" onClick={onHandOff} className={TOOL_BUTTON}>
      <Bot className="h-4 w-4" />
      Hand off
    </button>
  );
}

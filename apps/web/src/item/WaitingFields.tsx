import type { WaitingOn, WaitingOnFilter } from "@b4work/contracts";
import { ExternalLink, GitBranch, Reply } from "lucide-react";
import { useT3 } from "../lib/t3.ts";
import { waitingOnChoices } from "../lib/waitingOn.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { githubSenseUrl } from "../ui/ReplyForm.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";
import type { Parts } from "./useParts.ts";

/** Who has to do something before an item can go on, and what that is. */
export function WaitingFields(
  props: PartProps & {
    parts: Parts;
    /** Goes to where someone can answer. */
    onReply: () => void;
  },
) {
  const { item, place, parts, save } = props;
  const { waitingOn, waitingNote } = item;
  const t3 = useT3();
  const isGithubOnly = githubSenseUrl(item, t3.hasChat(item)) !== null;
  const agentRef = item.agentRef ?? "";
  const branch = place.branch !== agentRef ? place.branch : null;

  function waitFor(who: WaitingOnFilter) {
    // Without someone to wait for, there is nothing to say about it either
    void save(
      who === "none" ? { waitingOn: null, waitingNote: null } : { waitingOn: who as WaitingOn },
    );
  }

  return (
    <>
      <Field label="Waiting on">
        {(id) => (
          <div className="flex items-center">
            <div className="min-w-0 flex-1">
              <QuietSelect
                id={id}
                isEmpty={!waitingOn}
                value={waitingOn ?? "none"}
                onChange={(e) => waitFor(e.target.value as WaitingOnFilter)}
              >
                {waitingOnChoices(place.hasAgents || waitingOn === "agent").map(
                  ({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ),
                )}
              </QuietSelect>
            </div>
            {waitingOn === "me" && !item.completedAt && !item.archivedAt && !isGithubOnly && (
              <button type="button" onClick={props.onReply} className={TOOL_BUTTON}>
                <Reply className="h-3.5 w-3.5" />
                Reply
              </button>
            )}
          </div>
        )}
      </Field>
      {parts.has("note") && (
        <Field label="What for">
          {(id) => (
            <SavedInput
              id={id}
              wraps
              limit={500}
              limitLabel="This note"
              value={waitingNote ?? ""}
              placeholder="A decision, a review or a reply"
              onSave={(text) => save({ waitingNote: text || null })}
            />
          )}
        </Field>
      )}
      {parts.has("agent") && (
        <Field label="Agent">
          {(id) => (
            <>
              <div className="flex items-start">
                <SavedInput
                  id={id}
                  limit={500}
                  limitLabel="The agent field"
                  value={agentRef}
                  placeholder="Its name, a link or a branch"
                  onSave={(text) => save({ agentRef: text || null })}
                  className="w-full min-w-0"
                />
                {/^https?:\/\//i.test(agentRef) && (
                  <a
                    href={agentRef}
                    target="_blank"
                    rel="noreferrer"
                    aria-label="Open the link to the agent"
                    title="Open"
                    className={TOOL_BUTTON}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
              {branch && (
                <button
                  type="button"
                  title="The branch that the code of this Space is on"
                  onClick={() => void save({ agentRef: branch })}
                  className={`${TOOL_BUTTON} min-w-0 max-w-full shrink self-start`}
                >
                  <GitBranch className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">Use {branch}</span>
                </button>
              )}
            </>
          )}
        </Field>
      )}
    </>
  );
}

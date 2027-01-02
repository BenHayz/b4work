import type { WaitingOn, WaitingOnFilter } from "@b4work/contracts";
import {
  extractWaitingPeople,
  formatWaitingNote,
  parseWaitingNote,
} from "@b4work/contracts/waiting";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, GitBranch, Reply } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { isItemOpen } from "../lib/items.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useT3 } from "../lib/t3.ts";
import { waitingOnChoices } from "../lib/waitingOn.ts";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { githubSenseUrl } from "../ui/ReplyForm.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import { Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";
import type { Parts } from "./useParts.ts";

const MAX_NOTE_LEN = 500;
const MAX_PERSON_LEN = 80;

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
  const isWaitingOther = waitingOn === "other";
  const t3 = useT3();
  const isGithubOnly = githubSenseUrl(item, t3.hasChat(item)) !== null;
  const agentRef = item.agentRef ?? "";
  const branch = place.branch !== agentRef ? place.branch : null;
  const peopleListId = useId();
  const [personOnly, setPersonOnly] = useState<{ itemId: string; note: string } | null>(null);

  const waitingOtherQuery = useQuery({
    enabled: isWaitingOther,
    queryKey: queryKeys.waitingItems("other"),
    queryFn: () => api.listItems({ waitingOn: "other", includeCompleted: false, limit: 200 }),
  });

  const people = useMemo(
    () =>
      extractWaitingPeople((waitingOtherQuery.data?.items ?? []).map((each) => each.waitingNote)),
    [waitingOtherQuery.data],
  );

  const parsedNote = useMemo(() => parseWaitingNote(waitingNote), [waitingNote]);
  const isPersonOnly =
    isWaitingOther &&
    parsedNote.person === null &&
    parsedNote.detail !== "" &&
    ((personOnly?.itemId === item.id && personOnly.note === parsedNote.detail) ||
      people.some((name) => name.toLowerCase() === parsedNote.detail.toLowerCase()));
  const whoValue = isWaitingOther
    ? (parsedNote.person ?? (isPersonOnly ? parsedNote.detail : ""))
    : "";
  const whatValue = isWaitingOther ? (isPersonOnly ? "" : parsedNote.detail) : (waitingNote ?? "");

  // Keep latest saved Who?/What for in sync across back-to-back field blurs before the first PATCH settles.
  const latestRef = useRef({
    itemId: item.id,
    waitingNote,
    isPersonOnly,
    who: whoValue,
    what: whatValue,
  });
  if (
    latestRef.current.itemId !== item.id ||
    latestRef.current.waitingNote !== waitingNote ||
    latestRef.current.isPersonOnly !== isPersonOnly
  ) {
    latestRef.current = {
      itemId: item.id,
      waitingNote,
      isPersonOnly,
      who: whoValue,
      what: whatValue,
    };
  }

  function waitFor(who: WaitingOnFilter) {
    setPersonOnly(null);
    // Without someone to wait for, there is nothing to say about it either
    void save(
      who === "none" ? { waitingOn: null, waitingNote: null } : { waitingOn: who as WaitingOn },
    );
  }

  function savePerson(nextPerson: string) {
    const cleanPerson = nextPerson.trim().replace(/:+$/, "").trim();
    const curWhat = latestRef.current.what;
    latestRef.current = { ...latestRef.current, who: cleanPerson };
    if (cleanPerson && !curWhat) {
      setPersonOnly({ itemId: item.id, note: cleanPerson });
    } else {
      setPersonOnly(null);
    }
    return save({ waitingNote: formatWaitingNote(cleanPerson, curWhat) });
  }

  function saveDetail(nextDetail: string) {
    const cleanDetail = nextDetail.trim();
    const curWho = latestRef.current.who;
    latestRef.current = { ...latestRef.current, what: cleanDetail };
    if (curWho && !cleanDetail) {
      setPersonOnly({ itemId: item.id, note: curWho });
    } else {
      setPersonOnly(null);
    }
    return save({ waitingNote: formatWaitingNote(curWho, cleanDetail) });
  }

  const personLimit = Math.min(
    MAX_PERSON_LEN,
    whatValue ? Math.max(0, MAX_NOTE_LEN - whatValue.length - 2) : MAX_NOTE_LEN,
  );
  const detailLimit = whoValue ? Math.max(0, MAX_NOTE_LEN - whoValue.length - 2) : MAX_NOTE_LEN;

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
            {waitingOn === "me" && isItemOpen(item, place.entry) && !isGithubOnly && (
              <button type="button" onClick={props.onReply} className={TOOL_BUTTON}>
                <Reply className="h-3.5 w-3.5" />
                Reply
              </button>
            )}
          </div>
        )}
      </Field>
      {isWaitingOther && (
        <Field label="Who?">
          {(id) => (
            <>
              <SavedInput
                id={id}
                list={people.length > 0 ? peopleListId : undefined}
                limit={personLimit}
                limitLabel="This name"
                value={whoValue}
                placeholder="Name of the person"
                onSave={savePerson}
              />
              {people.length > 0 && (
                <datalist id={peopleListId}>
                  {people.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              )}
            </>
          )}
        </Field>
      )}
      {parts.has("note") && (
        <Field label="What for">
          {(id) =>
            isWaitingOther ? (
              <SavedInput
                id={id}
                wraps
                limit={detailLimit}
                limitLabel="This note"
                value={whatValue}
                placeholder="A quote, a reply or a decision"
                onSave={saveDetail}
              />
            ) : (
              <SavedInput
                id={id}
                wraps
                limit={MAX_NOTE_LEN}
                limitLabel="This note"
                value={waitingNote ?? ""}
                placeholder="A decision, a review or a reply"
                onSave={(text) => save({ waitingNote: text || null })}
              />
            )
          }
        </Field>
      )}
      {parts.has("agent") && (
        <Field label="Agent">
          {(id) => (
            <>
              <div className="flex items-start">
                <SavedInput
                  id={id}
                  limit={MAX_NOTE_LEN}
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

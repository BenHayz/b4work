import type { BootstrapPayload, Item } from "@b4work/contracts";
import {
  agentRefName,
  answerFollowUpMessage,
  chatIdFromT3Link,
  isSilentAgentReturn,
  itemAgentLabel,
  readAgentLastSignAt,
  readAgentStartedAt,
  readHandedIn,
  readOpenQuestions,
  UNSTARTED_HANDOFF_AFTER_MS,
} from "@b4work/contracts/agents";
import { formatLastSignLabel, formatSinceLabel } from "@b4work/contracts/date";
import {
  type ItemLink,
  type ItemLinkKind,
  inferItemLinkKind,
  readItemLinks,
  validateItemLinkUrl,
} from "@b4work/contracts/itemLinks";
import { subtaskStatusName, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import {
  Bot,
  CalendarCheck,
  Copy,
  ExternalLink,
  MessageSquare,
  Play,
  Sparkles,
  Undo2,
} from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { HandOffDialog } from "../item/HandOffDialog.tsx";
import { shortAddress } from "../lib/addresses.ts";
import { areAgentsOn, describeItem, useCopyItem } from "../lib/agents.ts";
import { formatMoment, useTodayDateKey } from "../lib/date.ts";
import { useT3 } from "../lib/t3.ts";
import { useCopyText } from "../lib/useCopyText.ts";
import type { ItemActions } from "../lib/useItemActions.ts";
import { AnswerButtons, hasAnswerButtons, QuestionAnswerButtons } from "./AnswerButtons.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "./buttonStyles.ts";
import { ItemBadges } from "./ItemBadges.tsx";
import { ItemMenu } from "./ItemMenu.tsx";
import { ItemRow, ROW_CONTROL } from "./ItemRow.tsx";
import { githubSenseUrl, ReplyForm } from "./ReplyForm.tsx";

const MAX_LINKS = 3;

/** An item that waits for this person, or for an agent: what about, and what can be done with it. */
export function WaitingRow(props: {
  item: Item;
  bootstrap: BootstrapPayload;
  actions: ItemActions;
  blockerCount?: number;
  /** For a list of one Space. */
  hideSpace?: boolean;
  /** True when the user answered this item and no agent has read or written to it yet. */
  hasUnreadAnswer?: boolean;
  onOpenItem: (itemId: string) => void;
}) {
  const { item, bootstrap, actions } = props;
  const todayKey = useTodayDateKey();
  const copyItem = useCopyItem(bootstrap);
  const copyText = useCopyText();
  const t3 = useT3();
  const [isReplying, setIsReplying] = useState(false);
  const [isHandingOff, setIsHandingOff] = useState(false);
  const labelById = useMemo(
    () => new Map(bootstrap.labels.map((label) => [label.id, label])),
    [bootstrap.labels],
  );
  const entry = bootstrap.spaces.find(({ space }) => space.id === item.spaceId);
  const agentsOn = areAgentsOn(bootstrap, item.spaceId);
  const todayOn = bootstrap.modules.some((m) => m.manifest.id === "today" && m.effectiveEnabled);
  const isWithAgent = item.waitingOn === "agent";
  const isSilentAgent = isSilentAgentReturn(item);
  const hasChat = t3.hasChat(item);
  const isReplyWaiting = isWithAgent && t3.hasWaitingReply(item);
  const githubUrl = githubSenseUrl(item, hasChat);
  // The way into the chat says it already
  const agentRef =
    hasChat && item.agentRef && chatIdFromT3Link(item.agentRef) ? null : item.agentRef;
  const agentStartedAt = readAgentStartedAt(item.meta);
  const agentLastSignAt = readAgentLastSignAt(item.meta);
  const isNotStarted = isWithAgent && !hasChat && !agentRef && agentStartedAt === null;
  const links = readItemLinks(item.meta).filter(({ url }) => url !== item.agentRef);
  const openQuestions = readOpenQuestions(item);
  const hasMultipleQuestions = openQuestions.length > 1;
  const hasAnswers = hasAnswerButtons(item);
  const isHandedIn = readHandedIn(item) !== null;
  const waitingAt =
    typeof item.meta.waitingSince === "string" ? item.meta.waitingSince : item.updatedAt;
  const waitingAgeMs = Date.now() - Date.parse(waitingAt);
  const isUnstartedOverDay =
    isWithAgent &&
    !hasChat &&
    agentStartedAt === null &&
    Number.isFinite(waitingAgeMs) &&
    waitingAgeMs >= UNSTARTED_HANDOFF_AFTER_MS;
  const statusGroup = entry?.statuses.find(({ id }) => id === item.statusId)?.group;
  const rawStartedStatus =
    statusGroup === "backlog" || statusGroup === "todo"
      ? entry?.statuses.find((status) => status.group === "in_progress")
      : null;
  const startedStatus =
    rawStartedStatus && item.parentId !== null && !usesSpaceStatusesForSubtasks(entry?.space)
      ? { ...rawStartedStatus, name: subtaskStatusName("in_progress") }
      : rawStartedStatus;
  const startLabel = t3.isStarting(item) ? "Starting…" : "Work on it";
  const replyButton = {
    type: "button",
    "aria-expanded": isReplying,
    onClick: () => setIsReplying((open) => !open),
  } as const;

  return (
    <div>
      <ItemRow
        item={item}
        onToggleDone={() => actions.toggleDone(item)}
        onOpen={() => props.onOpenItem(item.id)}
        badges={
          <ItemBadges
            item={item}
            closed={false}
            todayKey={todayKey}
            labelById={labelById}
            space={props.hideSpace ? undefined : entry?.space}
            onOpenParent={props.onOpenItem}
            blockerCount={props.blockerCount}
            hideWaitingOn
          />
        }
        details={
          <>
            {hasMultipleQuestions ? (
              <ul aria-label={`Open questions on "${item.title}"`} className="space-y-2">
                {openQuestions.map((q) => (
                  <li key={q.id} className="space-y-1">
                    <p className="b4-bidi text-sm break-words text-ink-secondary">
                      <WaitingNote text={q.question} />
                    </p>
                    {q.answers.length > 0 && (
                      <div
                        className={`${ROW_CONTROL} flex w-fit max-w-full flex-wrap items-center gap-1.5`}
                      >
                        <QuestionAnswerButtons
                          item={item}
                          question={q}
                          agentsOn={agentsOn}
                          isInList
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              item.waitingNote && (
                <p className="b4-bidi text-sm break-words text-ink-secondary">
                  <WaitingNote text={item.waitingNote} />
                </p>
              )
            )}
            {isReplyWaiting && (
              <p className="text-xs text-warning">Not sent yet. T3 Code is closed.</p>
            )}
            <p className="break-words text-ink-muted">
              {agentRef && (
                <>
                  <AgentRef value={agentRef} /> ·{" "}
                </>
              )}
              {links.slice(0, MAX_LINKS).map((link) => (
                <Fragment key={link.id}>
                  <RowLink href={link.url}>{linkName(link)}</RowLink> ·{" "}
                </Fragment>
              ))}
              {isWithAgent && agentStartedAt ? (
                <>
                  since {formatSinceLabel(agentStartedAt)} · last sign{" "}
                  {formatLastSignLabel(agentLastSignAt ?? agentStartedAt)}
                </>
              ) : isSilentAgent && agentStartedAt ? (
                <>since {formatSinceLabel(agentStartedAt)}</>
              ) : (
                <>
                  {isUnstartedOverDay
                    ? "Not started yet · "
                    : isNotStarted
                      ? "No agent has started yet · "
                      : null}
                  {formatMoment(waitingAt)}
                </>
              )}
            </p>
            {hasAnswers && (
              <div
                className={`${ROW_CONTROL} flex w-fit max-w-full flex-wrap items-center gap-1.5 pt-1`}
              >
                <AnswerButtons
                  item={item}
                  agentsOn={agentsOn}
                  isInList
                  onAccept={() => actions.acceptWork(item)}
                />
                {isHandedIn ? (
                  <button
                    {...replyButton}
                    aria-label={`Ask for changes: "${item.title}"`}
                    className={SECONDARY_BUTTON}
                  >
                    Ask for changes
                  </button>
                ) : (
                  <button
                    {...replyButton}
                    aria-label={`Reply to "${item.title}"`}
                    className={QUIET_BUTTON}
                  >
                    Reply…
                  </button>
                )}
              </div>
            )}
          </>
        }
        menu={
          <ItemMenu
            item={item}
            actions={actions}
            canSchedule={todayOn}
            canFocus={todayOn && !bootstrap.activeFocusSession}
            statuses={entry?.statuses}
            extra={[
              // An agent with a chat only goes on when it gets a reply there
              ...(agentsOn && !isWithAgent && !hasChat && !isSilentAgent
                ? [
                    {
                      label: "Hand to an agent",
                      icon: Bot,
                      onSelect: () =>
                        actions.change(
                          item,
                          { waitingOn: "agent" },
                          `Handed "${item.title}" to an agent`,
                        ),
                    },
                  ]
                : []),
              ...(agentsOn
                ? [
                    {
                      label: "Copy as agent prompt",
                      icon: Sparkles,
                      onSelect: () => void copyItem(item),
                    },
                  ]
                : []),
            ]}
          />
        }
      >
        {isWithAgent ? (
          <>
            <button
              type="button"
              aria-label={`Take back "${item.title}"`}
              onClick={() =>
                actions.change(
                  item,
                  { waitingOn: "me", waitingNote: "You took this back." },
                  hasChat
                    ? `Took back "${item.title}". Its agent keeps working in T3 Code.`
                    : `Took back "${item.title}"`,
                  undefined,
                  undefined,
                  hasChat ? { label: "Open in T3", run: () => t3.openChat(item) } : undefined,
                )
              }
              className={QUIET_BUTTON}
            >
              <Undo2 className="h-3.5 w-3.5" />
              Take back
            </button>
            {hasChat ? (
              <button
                type="button"
                title="Open its chat in T3 Code"
                aria-label={`Open in T3: "${item.title}"`}
                onClick={() => t3.openChat(item)}
                className={SECONDARY_BUTTON}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open in T3
              </button>
            ) : (
              <>
                {props.hasUnreadAnswer && (
                  <button
                    type="button"
                    title={`Copy: ${answerFollowUpMessage(item.title)}`}
                    aria-label={`Copy message for agent: "${item.title}"`}
                    onClick={() =>
                      void copyText(
                        answerFollowUpMessage(item.title),
                        "the message for the agent",
                        "Your browser doesn't allow it at this address.",
                      )
                    }
                    className={SECONDARY_BUTTON}
                  >
                    <Copy className="h-3.5 w-3.5" />
                    Copy
                  </button>
                )}
                {isNotStarted && t3.canStart(item) && (
                  <button
                    type="button"
                    aria-label={`${startLabel}: "${item.title}"`}
                    aria-disabled={t3.isStarting(item)}
                    onClick={() => t3.start(item)}
                    className={SECONDARY_BUTTON}
                  >
                    <Play className="h-3.5 w-3.5" />
                    {startLabel}
                  </button>
                )}
              </>
            )}
          </>
        ) : isSilentAgent ? (
          <>
            <button
              type="button"
              aria-label={`Take back "${item.title}"`}
              onClick={() =>
                actions.change(
                  item,
                  { waitingOn: null, waitingNote: null, agentRef: null },
                  `Took back "${item.title}"`,
                )
              }
              className={QUIET_BUTTON}
            >
              <Undo2 className="h-3.5 w-3.5" />
              Take back
            </button>
            {agentsOn && (
              <>
                <button
                  type="button"
                  aria-label={`Hand off "${item.title}"`}
                  onClick={() => setIsHandingOff(true)}
                  className={SECONDARY_BUTTON}
                >
                  <Bot className="h-3.5 w-3.5" />
                  Hand off
                </button>
                <button
                  type="button"
                  aria-label={`Leave it: "${item.title}"`}
                  onClick={() =>
                    actions.change(
                      item,
                      { waitingOn: "agent", waitingNote: null },
                      `Left "${item.title}" with ${itemAgentLabel(item)}`,
                    )
                  }
                  className={QUIET_BUTTON}
                >
                  Leave it
                </button>
              </>
            )}
          </>
        ) : (
          <>
            {todayOn && (
              <button
                type="button"
                aria-label={`Move "${item.title}" to today`}
                onClick={() =>
                  actions.change(
                    item,
                    { scheduledFor: todayKey, waitingOn: null },
                    `Moved "${item.title}" to today`,
                  )
                }
                className={QUIET_BUTTON}
              >
                <CalendarCheck className="h-3.5 w-3.5" />
                Today
              </button>
            )}
            {hasChat && (
              <button
                type="button"
                title="Open its chat in T3 Code"
                aria-label={`Open in T3: "${item.title}"`}
                onClick={() => t3.openChat(item)}
                className={SECONDARY_BUTTON}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open in T3
              </button>
            )}
            {githubUrl ? (
              <a
                href={githubUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Open on GitHub: "${item.title}"`}
                className={SECONDARY_BUTTON}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open on GitHub
              </a>
            ) : (
              !hasAnswers && (
                <button
                  {...replyButton}
                  aria-label={`Reply to "${item.title}"`}
                  className={SECONDARY_BUTTON}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  Reply
                </button>
              )
            )}
          </>
        )}
      </ItemRow>
      {isReplying && !isWithAgent && !isSilentAgent && !githubUrl && (
        <div className="px-3 pt-1 pb-3 sm:pl-10.5">
          <ReplyForm item={item} agentsOn={agentsOn} onClose={() => setIsReplying(false)} />
        </div>
      )}
      {isHandingOff && (
        <HandOffDialog
          item={item}
          startedStatus={startedStatus ?? null}
          saveText={() => Promise.resolve()}
          describe={(handedOff, comment) =>
            describeItem(bootstrap, handedOff, { comments: [comment] })
          }
          onClose={() => setIsHandingOff(false)}
        />
      )}
    </div>
  );
}

const BARE_URL_RE = /https?:\/\/[^\s<>]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?"'\]}`]$/;

/** Splits out trailing sentence punctuation from a bare URL while keeping balanced parentheses. */
function splitUrlToken(token: string): [string, string] {
  let url = token;
  let trailing = "";
  while (url.length > 0) {
    if (TRAILING_PUNCT_RE.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (url.endsWith(")")) {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trailing = `)${trailing}`;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return [url, trailing];
}

/** Renders bare http(s) URLs inside a waiting note as clickable links without HTML injection. */
function WaitingNote({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  BARE_URL_RE.lastIndex = 0;
  for (const match of text.matchAll(BARE_URL_RE)) {
    const start = match.index ?? 0;
    const rawToken = match[0];
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start));
    }
    const [candidate, trailing] = splitUrlToken(rawToken);
    const check = validateItemLinkUrl(candidate);
    if (check.ok) {
      parts.push(
        <a
          key={`${start}-${check.url}`}
          href={check.url}
          target="_blank"
          rel="noopener noreferrer"
          className={`${ROW_CONTROL} text-link hover:underline`}
        >
          {check.url}
        </a>,
      );
      if (trailing) parts.push(trailing);
    } else {
      parts.push(rawToken);
    }
    lastIndex = start + rawToken.length;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return <>{parts}</>;
}

/** The agent that has it, or where it works: a branch, a chat or the address of a pull request. */
function AgentRef({ value }: { value: string }) {
  const address = validateItemLinkUrl(value);
  if (!address.ok) return <>{agentRefName(value)}</>;
  const { url } = address;
  return <RowLink href={url}>{linkName({ url, kind: inferItemLinkKind(url) })}</RowLink>;
}

const LINK_KINDS: Partial<Record<ItemLinkKind, string>> = {
  pr: "Pull request",
  issue: "Issue",
  doc: "Document",
  commit: "Commit",
};

/** The name that someone gave it, or one such as "Pull request 7". */
function linkName({ title, kind, url }: Omit<ItemLink, "id">): string {
  if (title) return title;
  const what = LINK_KINDS[kind];
  if (!what) return shortAddress(url);
  const number = /\/(?:pulls?|merge_requests|issues)\/(\d+)/.exec(url)?.[1];
  return number ? `${what} ${number}` : what;
}

/** A page elsewhere. */
function RowLink(props: { href: string; children: ReactNode }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${ROW_CONTROL} b4-bidi inline-block max-w-72 truncate align-bottom text-link hover:underline`}
    >
      {props.children}
    </a>
  );
}

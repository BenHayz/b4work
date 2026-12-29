import type { Item, SubtaskCount } from "@b4work/contracts";
import { agentRefName, readOpenQuestions, readSuggestedAnswers } from "@b4work/contracts/agents";
import { dayInWords } from "@b4work/contracts/date";

interface ItemListFacts {
  todayKey: string;
  /** For a list with items of several Spaces. */
  spaceName?: string;
  /** Optional project name inside the Space. */
  projectName?: string;
  subtaskCounts?: Record<string, SubtaskCount>;
  activeBlockerCounts?: Record<string, number>;
  activeBlockingCounts?: Record<string, number>;
}

/**
 * An item in the list of a command, such as "  - [a1b2c3] Call the bank (Home): high, due tomorrow",
 * and on following lines what it waits for and any suggested answers.
 */
export function describeItemInList(item: Item, facts: ItemListFacts): string[] {
  const { todayKey, spaceName, projectName } = facts;
  const subtasks = facts.subtaskCounts?.[item.id];
  const waitsFor = facts.activeBlockerCounts?.[item.id];
  const unblocks = facts.activeBlockingCounts?.[item.id];
  const dueKey = item.dueAt?.slice(0, 10);
  const words = [
    item.priority !== "none" && item.priority,
    dueKey && `${dueKey < todayKey ? "was due" : "due"} ${dayInWords(dueKey, todayKey)}`,
    item.scheduledFor && `planned for ${dayInWords(item.scheduledFor, todayKey)}`,
    waitsFor && `blocked by ${waitsFor}`,
    unblocks && `unblocks ${unblocks}`,
    subtasks?.total && `${subtasks.completed} of ${subtasks.total} subtasks done`,
  ].filter(Boolean);
  const itemTitle = item.parentTitle ? `${item.title} · ${item.parentTitle}` : item.title;
  const place = [spaceName, projectName].filter(Boolean).join(" / ");
  const title = `[${item.id.slice(0, 6)}] ${itemTitle}${place ? ` (${place})` : ""}`;
  const lines = [`  - ${title}${words.length > 0 ? `: ${words.join(", ")}` : ""}`];

  if (item.waitingOn) {
    const openQuestions = readOpenQuestions(item);
    if (openQuestions.length > 1) {
      if (item.agentRef) lines.push(`      ${agentRefName(item.agentRef)}`);
      for (const q of openQuestions) {
        lines.push(`      ↳ ${q.question}`);
        if (q.answers.length > 0) {
          const formatted = q.answers.map(
            ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
          );
          lines.push(`        Answers: ${formatted.join(", ")}`);
        }
      }
    } else {
      const question = [item.agentRef && agentRefName(item.agentRef), item.waitingNote].filter(
        Boolean,
      );
      if (question.length > 0) lines.push(`      ↳ ${question.join(": ")}`);
      const answers = readSuggestedAnswers(item).map(
        ({ text, isRecommended }) => `"${text}"${isRecommended ? " (recommended)" : ""}`,
      );
      if (answers.length > 0) lines.push(`      Answers: ${answers.join(", ")}`);
    }
  }

  return lines;
}

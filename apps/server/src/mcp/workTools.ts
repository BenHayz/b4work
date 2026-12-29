import {
  ASK_FIRST_SPACE_ACCESS_MESSAGE,
  agentAccessLevel,
  type BootstrapPayload,
  type Item,
  MAX_ANSWER_LEN,
  MAX_ANSWERS,
  type StartAgentWorkResult,
} from "@b4work/contracts";
import { z } from "zod";
import { describeItem } from "./describe.ts";
import { findItemId, shortId } from "./ids.ts";
import { priority } from "./itemInput.ts";
import { readItem } from "./itemTools.ts";
import { Names } from "./names.ts";
import { defineTool, itemId, line, listOf, name, text } from "./tool.ts";

const agentRef = () =>
  line(500)
    .optional()
    .describe(
      "Where to find you: the address of your chat, or a branch (the bare branch name is enough, such as new-header)",
    );
const details = (about: string) => text(3400).optional().describe(about);
const links = (about: string) =>
  z
    .array(z.object({ url: line(2048), title: line(120).optional() }).strict())
    .max(10)
    .optional()
    .describe(about);

export const startWork = defineTool({
  name: "b4work_start_work",
  title: "Start work on an item",
  about:
    "Tells everyone that you work on this item, and answers with the item and the user's instructions for its Space. Do this before you begin. It fails when another agent has the item or when other items have to be done first: then pick something else.",
  effect: "adds",
  input: {
    itemId: itemId(),
    note: text(4000).optional().describe("What you are going to do"),
    agentRef: agentRef(),
    moveToInProgress: z.boolean().optional().describe("true unless you say otherwise"),
    takeover: z
      .boolean()
      .optional()
      .describe("Take it from another agent. Only when the user asks for it"),
    allowBlocked: z
      .boolean()
      .optional()
      .describe("Start although other items come first. Only when the user asks for it"),
  },
  async run(input, { api, changes }) {
    const id = await findItemId(api, input.itemId);
    const change = await changes.run<StartAgentWorkResult>(
      { commandId: "agents.start_work", payload: { ...input, itemId: id } },
      { apart: true },
    );
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const { result, batchId } = change;
    const names = await Names.load(api);
    const item = await readItem(api, id, names);
    let askFirst = false;
    if (result.item.spaceId !== null) {
      const spaceEntry = names.space(result.item.spaceId);
      const agentsMod = spaceEntry?.modules.find((mod) => mod.manifest.id === "agents");
      askFirst = agentsMod !== undefined && agentAccessLevel(agentsMod) === "ask";
    } else {
      const bootstrap = await api.get<BootstrapPayload>("/api/bootstrap");
      askFirst = bootstrap.agentScope?.globalLevel === "ask";
    }
    return {
      ...item,
      ...(askFirst ? { access: ASK_FIRST_SPACE_ACCESS_MESSAGE } : {}),
      instructions: result.spaceInstructions,
      batchId,
    };
  },
});

export const askHuman = defineTool({
  name: "b4work_ask_human",
  title: "Ask the user",
  about:
    "Asks the user a question about an item, or about a new one. B4Work shows it to them, and their answer becomes a comment on the item. Stop working on the item until then.",
  effect: "adds",
  input: {
    itemId: name().optional().describe("ID of the item, or leave it out and give a title"),
    title: line(240).optional(),
    space: name().optional(),
    priority: priority().optional(),
    question: line(500).describe("One short question, clear without the details"),
    answers: listOf(line(MAX_ANSWER_LEN), MAX_ANSWERS)
      .optional()
      .describe(
        'Short answers that the user can pick with a click, or write another. Put the one you suggest first, with "(Recommended)" at its end',
      ),
    details: details("More about it, such as what each answer means. Markdown"),
    links: links("Such as a pull request or page to look at"),
    agentRef: agentRef(),
  },
  async run({ space, links: addLinks, ...input }, { api, changes }) {
    const names = await Names.load(api);
    const change = await changes.run<Item>({
      commandId: "agents.ask_human",
      payload: {
        ...input,
        itemId: input.itemId && (await findItemId(api, input.itemId)),
        spaceId: space && (await names.findSpace(space)).space.id,
        addLinks,
      },
    });
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const { result, batchId } = change;
    changes.end();
    const waitCommand = `b4work wait ${shortId(result.id)}`;
    return {
      ...describeItem(result, names),
      batchId,
      waitCommand,
      tip: `To wait for the user's answer in the background, run \`${waitCommand}\` in a terminal (exits 0 with the answer, 2 on timeout, 3 if canceled/taken back).`,
    };
  },
});

export const finishWork = defineTool({
  name: "b4work_finish_work",
  title: "Finish work on an item",
  about:
    "Hands in your work or answers a question the user asked on an item, so it shows up under Needs me for them to read or check. If you need their decision before you can go on, such as before sending something, use b4work_ask_human instead.",
  effect: "adds",
  input: {
    itemId: itemId(),
    summary: line(500).describe(
      "What you did, or the short answer to what the user asked, in one line",
    ),
    details: details(
      "What changed and how you checked it, or the full answer to the user's question. Markdown",
    ),
    links: links("Such as the pull request"),
    needsReview: z
      .boolean()
      .optional()
      .describe(
        "true unless there is nothing to check or read here (such as when the user checks a pull request). Keep true when answering a question so the user sees it under Needs me; false marks the item as done",
      ),
    agentRef: agentRef(),
  },
  async run({ links: addLinks, ...input }, { api, changes }) {
    const names = await Names.load(api);
    const change = await changes.run<Item>({
      commandId: "agents.finish_work",
      payload: { ...input, itemId: await findItemId(api, input.itemId), addLinks },
    });
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const { result, batchId } = change;
    changes.end();
    const waitCommand =
      input.needsReview !== false && result.waitingOn === "me"
        ? `b4work wait ${shortId(result.id)}`
        : undefined;
    return {
      ...describeItem(result, names),
      batchId,
      ...(waitCommand
        ? {
            waitCommand,
            tip: `To wait for the user's review in the background, run \`${waitCommand}\` in a terminal (exits 0 on approval or change request, 2 on timeout, 3 if closed/taken back).`,
          }
        : {}),
    };
  },
});

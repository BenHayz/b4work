import type { BootstrapPayload, Item } from "@b4work/contracts";
import { buildItemHandoffPrompt, type ItemPromptInput } from "@b4work/contracts/promptBuilder";
import { itemStatusName, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { useCopyText } from "./useCopyText.ts";

type Workspace = Pick<BootstrapPayload, "modules" | "spaces" | "labels">;

/** Whether agents are on in a Space. What is in no Space follows the setting for everything. */
export function areAgentsOn(
  {
    modules,
    spaces,
  }: {
    modules: readonly Workspace["modules"][number][];
    spaces: readonly Workspace["spaces"][number][];
  },
  spaceId: string | null,
): boolean {
  if (spaceId === null) {
    return modules.some((m) => m.manifest.id === "agents" && m.globalMode === "enabled");
  }
  const entry = spaces.find(({ space }) => space.id === spaceId);
  return Boolean(entry?.modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled));
}

/** An item as text for an agent, or just as Markdown where agents are off. */
export function describeItem(
  workspace: Workspace,
  item: Item,
  more: Partial<ItemPromptInput> = {},
): string {
  const entry = workspace.spaces.find(({ space }) => space.id === item.spaceId);
  return buildItemHandoffPrompt({
    item,
    space: entry?.space ?? null,
    statusName: itemStatusName(
      item,
      entry?.statuses.find((status) => status.id === item.statusId),
      { fullSubtaskStatuses: usesSpaceStatusesForSubtasks(entry?.space) },
    ),
    labelNames: item.labelIds.flatMap(
      (id) => workspace.labels.find((label) => label.id === id)?.name ?? [],
    ),
    includeAgentContext: areAgentsOn(workspace, item.spaceId),
    ...more,
  });
}

/** Copies an item, to paste it into an agent. */
export function useCopyItem(workspace: Workspace) {
  const copy = useCopyText();
  return (item: Item, more?: Partial<ItemPromptInput>) =>
    copy(
      describeItem(workspace, item, more),
      areAgentsOn(workspace, item.spaceId) ? "the agent prompt" : "the item as Markdown",
      "Your browser doesn't allow it at this address.",
    );
}

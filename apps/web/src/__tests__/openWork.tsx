import type { CreateItemInput, Item } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { ItemPanel } from "../item/ItemPanel.tsx";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { AgentWork } from "../modules/agents/AgentWork.tsx";
import { T3Provider } from "../shell/T3Provider.tsx";
import { TODAY } from "./fixtures.tsx";
import type { RealServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

/** What waits for someone or for agents, and an item beside it, with what the server has now. */
export function Work({ itemId }: { itemId?: string }) {
  const [openId, setOpenId] = useState(itemId);
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  return (
    data && (
      <T3Provider bootstrap={data}>
        <AgentWork bootstrap={data} onOpenItem={setOpenId} />
        {openId && (
          <ItemPanel
            key={openId}
            itemId={openId}
            bootstrap={data}
            onOpenItem={setOpenId}
            onClose={() => setOpenId(undefined)}
          />
        )}
      </T3Provider>
    )
  );
}

/** Shows the lists with an item beside them, or without one. */
export async function openWork(item?: Item) {
  const { client } = showAt("/", <Work itemId={item?.id} />);
  if (item) await screen.findByRole("textbox", { name: "Item title" });
  else await screen.findByRole("region", { name: "With agents" });
  return {
    /** What the live connection does when someone else changes something. */
    refresh: () => act(() => client.invalidateQueries()),
  };
}

export const panel = () => within(screen.getByRole("complementary", { name: "Item" }));
export const inPanel = (name: string) => panel().findByRole<HTMLButtonElement>("button", { name });

/** One of the messages that go away by themselves. An item can say the same. */
export const message = (text: string | RegExp) =>
  waitFor(() => {
    const [box] = screen
      .queryAllByText(text)
      .flatMap((found) => found.closest("[role=status], [role=alert]") ?? []);
    if (!(box instanceof HTMLElement)) throw new Error(`"${text}" is not a message`);
    return { role: box.getAttribute("role"), ...within(box) };
  });

/** A Space with T3 Code switched on, and what can happen there. */
export async function switchOnT3(server: RealServer) {
  const { space } = await api.createSpace({ name: "Bakery", template: "project" });
  server.t3.addProject("shop", "Shop");
  server.t3.addProject("blog", "Blog");
  server.t3.addPastChat("past", "claude-opus-5-5");
  await api.updateT3({ enabled: true });

  const addItem = async (title: string, more: Partial<CreateItemInput> = {}) =>
    (await api.createItem({ title, type: "task", spaceId: space.id, ...more })).item;
  const saved = async ({ id }: Item) => (await api.getItem(id)).item;
  const asAgent = (command: string, body: Record<string, unknown>, chatId: string) =>
    server.asAgent("claude-code", "POST", `/api/commands/agents.${command}`, body, chatId);
  return {
    addItem,
    saved,
    /** An item that an agent works on, in a chat of its own. */
    addStarted: async (title: string) => {
      const item = await addItem(title);
      await api.workOnItem(item.id, { projectId: "shop" });
      return { item: await saved(item), chatId: `chat-${server.t3.started.length}` };
    },
    takeOn: ({ id }: Item, chatId: string) => asAgent("start_work", { itemId: id }, chatId),
    ask: ({ id }: Item, chatId: string, question: string, answers?: string[]) =>
      asAgent("ask_human", { itemId: id, question, answers }, chatId),
    handIn: (
      { id }: Item,
      chatId: string,
      summary: string,
      more: { addLinks?: Array<{ url: string }>; agentRef?: string; needsReview?: boolean } = {},
    ) => asAgent("finish_work", { itemId: id, summary, ...more }, chatId),
    /** What T3 Code gets from here on takes until the function that this returns is called. */
    hold: () => {
      let letThrough = () => {};
      const held = new Promise<void>((resolve) => {
        letThrough = resolve;
      });
      server.t3.meanwhile = () => held;
      return () => {
        server.t3.meanwhile = async () => {};
        letThrough();
      };
    },
    /** What the chats got from someone. */
    sent: () => server.t3.sent.map(({ chatId, message }) => [chatId, message.split("\n")[2]]),
  };
}

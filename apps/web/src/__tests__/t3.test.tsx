import type { AgentConnection, Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { T3Card } from "../settings/T3Card.tsx";
import { button, choices, choose, click, pickAction, textbox } from "./openPanel.tsx";
import { inPanel, message, openWork, panel, switchOnT3, Work } from "./openWork.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const CLOSED = "T3 Code isn't open. Open it, and try again.";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

describe("T3 Code in the settings", () => {
  let status: AgentConnection["status"];

  beforeEach(() => {
    server.t3.addProject("shop", "Shop");
    status = "connected";
    vi.spyOn(api, "getAgentConnections").mockImplementation(async () => ({
      agents: [{ id: "codex", name: "Codex and ChatGPT", isInstalled: true, status }],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    }));
  });

  const switchName = "Start agents in T3 Code";
  const theSwitch = () => screen.getByRole<HTMLButtonElement>("switch", { name: switchName });
  const isOn = () => theSwitch().getAttribute("aria-checked") === "true";
  async function openCard(beside?: ReactNode): Promise<void> {
    showAt(
      "/settings/connections",
      <>
        <T3Card />
        {beside}
      </>,
    );
    await screen.findByRole("region", { name: "T3 Code" });
  }

  it("say where to get it, until it is there", async () => {
    server.t3.isInstalled = false;
    await openCard();
    screen.getByText(/^T3 Code isn't on this computer\./);
    expect(screen.queryByRole("switch")).toBeNull();
    server.t3.isInstalled = true;
    click("Check again");
    await waitFor(() => expect(isOn()).toBe(false));
    expect(screen.queryByText(/isn't on this computer/)).toBeNull();
  });

  it("switch it on with the model that people used last", async () => {
    server.t3.addPastChat("1", "claude-opus-5-5");
    server.t3.addPastChat("2", "gpt-6-codex");
    const settings = async () => (await api.getT3()).t3.settings;
    await openCard(<Work />);
    await screen.findByText(/open it and choose Hand off\.$/);
    fireEvent.click(theSwitch());
    await screen.findByText("gpt-6-codex, high");
    expect(isOn()).toBe(true);
    await screen.findByText(/open it and choose Work on it\.$/);

    click("Change the model");
    await screen.findByText(/^These are from your last chats\./);
    const both = ["gpt-6-codex, high", "claude-opus-5-5, high"];
    expect(choices("New chats run with")).toEqual([both[0], both]);
    choose("New chats run with", "claude-opus-5-5, high");
    await waitFor(async () => expect((await settings()).model?.model).toBe("claude-opus-5-5"));
    await screen.findByText("claude-opus-5-5, high");

    expect(choices("Start at most")[0]).toBe("10 agents an hour");
    choose("Start at most", "1 agent an hour");
    await waitFor(async () => expect((await settings()).maxPerHour).toBe(1));

    const syncSwitch = screen.getByRole<HTMLButtonElement>("switch", {
      name: "Sync open pull requests and waiting chats",
    });
    expect(syncSwitch.getAttribute("aria-checked")).toBe("false");
    server.t3.addPastChat("pr-1", "gpt-6-codex", {
      title: "Fix checkout PR",
      pullRequests: [
        {
          url: "https://git.example.com/alex/shop/pulls/42",
          number: 42,
          repository: "alex/shop",
          state: "open",
          watching: false,
        },
      ],
    });
    fireEvent.click(syncSwitch);
    await waitFor(async () => expect((await settings()).syncThreads).toBe(true));
    click("Sync now");
    await screen.findByText(/^(Added 1|Everything is up to date)\.$/);
    await screen.findByText("Fix checkout PR");

    fireEvent.click(theSwitch());
    await waitFor(() => expect(isOn()).toBe(false));
    expect(screen.queryByText("New chats run with")).toBeNull();
    await screen.findByText(/open it and choose Hand off\.$/);
  });

  it("say why it stays off", async () => {
    await openCard();
    const saysWhy = async (reason: string) => {
      const card = within(screen.getByRole("region", { name: "T3 Code" }));
      await waitFor(() => expect(card.getByRole("alert").textContent).toBe(reason));
      expect(screen.getAllByText(reason), "not as a message too").toHaveLength(1);
      expect(isOn()).toBe(false);
    };
    fireEvent.click(theSwitch());
    await saysWhy("Start a chat in T3 Code first. B4Work then uses the same model.");
    server.t3.isOpen = false;
    fireEvent.click(theSwitch());
    await saysWhy(CLOSED);
  });

  it("warn when no agent or the selected model's agent isn't connected", async () => {
    status = "none";
    server.t3.addPastChat("1", "claude-opus-5-5");
    await openCard();
    fireEvent.click(theSwitch());
    await screen.findByText("Connect an agent above too. Otherwise it can't read your items.");

    // Connected to Codex only, while the selected T3 model runs with Claude Code -> warns specifically
    cleanup();
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [
        { id: "claude-code", name: "Claude Code", isInstalled: true, status: "none" },
        { id: "codex", name: "Codex and ChatGPT", isInstalled: true, status: "connected" },
      ],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    });
    await openCard();
    await screen.findByText(
      /Connect Claude Code above too\. New chats run with claude-opus-5-5, so it can't read your items until it's connected\./,
    );
  });

  it("shows open agents and cancelled replies when switching T3 Code off", async () => {
    server.t3.addPastChat("1", "claude-opus-5-5");
    await api.updateT3({
      enabled: true,
      model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [] },
    });
    const { item } = await api.createItem({ title: "Fix gate", type: "task" });
    await api.workOnItem(item.id, { projectId: "shop" });
    server.t3.isOpen = false;
    await api.replyToItem(item.id, { body: "Go ahead", handback: "agent" });

    await openCard();
    fireEvent.click(theSwitch());
    await screen.findByText(/1 reply wasn't sent and came back under Needs me\./);
  });

  it("can be loaded again when that didn't work", async () => {
    server.answerInstead = () => Response.json({ error: "Not now" }, { status: 400 });
    await openCard();
    server.answerInstead = null;
    click("Try again");
    await screen.findByRole("switch", { name: switchName });
  });
});

describe("with T3 Code", () => {
  let bakery: Awaited<ReturnType<typeof switchOnT3>>;
  const addItem: typeof bakery.addItem = (...given) => bakery.addItem(...given);

  beforeEach(async () => {
    bakery = await switchOnT3(server);
  });

  const QUESTION = "Where should the agent work?";
  const dialog = () => within(screen.getByRole("dialog", { name: QUESTION }));
  /** Waits for the question about this item, with the projects to choose from. */
  const askedAbout = async (title: string) => {
    await screen.findByRole("dialog", { name: QUESTION, description: title });
    await waitFor(() => expect(choices("Project in T3 Code")[0]).not.toBe("Loading…"));
  };
  const everything = () =>
    dialog().getByRole<HTMLInputElement>("checkbox", { name: "Use it for everything in Bakery" });
  const start = () => fireEvent.click(dialog().getByRole("button", { name: "Start" }));
  const cancel = () => fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
  const started = () => server.t3.started.map(({ project, title }) => `${title} in ${project}`);
  /** Chooses a project for everything in the Space, with an agent on some other item. */
  const chooseForSpace = async (projectId: string) => {
    const { id } = await addItem("Something else");
    await api.workOnItem(id, { projectId, isForSpace: true });
    await api.updateItem(id, { completedAt: new Date().toISOString() });
    server.t3.started.length = 0;
  };
  const spaceProject = async () =>
    (await api.getT3Projects((await addItem("Bake")).id)).spaceProjectId;

  describe("an item", () => {
    it("gets an agent once someone has said where, and leads to its chat", async () => {
      const item = await addItem("Buy ovens for the shop");
      await openWork(item);
      fireEvent.click(await inPanel("Work on it"));
      await askedAbout("Buy ovens for the shop");
      expect(choices("Project in T3 Code")).toEqual(["Shop", ["Blog", "Shop"]]);
      dialog().getByText("/Users/alex/code/shop");
      choose("Project in T3 Code", "Blog");
      dialog().getByText("/Users/alex/code/blog");
      expect(dialog().queryByText(/An agent has this/)).toBeNull();
      start();
      expect(screen.queryByRole("dialog")).toBeNull();
      const said = await message('Started an agent on "Buy ovens for the shop" in Blog');
      expect(started()).toEqual(["Buy ovens for the shop in blog"]);
      expect(await bakery.saved(item)).toMatchObject({ waitingOn: "agent" });

      fireEvent.click(said.getByRole("button", { name: "Open in T3" }));
      await waitFor(() => expect(server.t3.opened).toEqual(["here/chat-1"]));
      fireEvent.click(await inPanel("Open in T3"));
      await waitFor(() => expect(server.t3.opened).toHaveLength(2));
      expect(panel().queryByRole("button", { name: "Work on it" })).toBeNull();
    });

    it("needs no question in a Space with one project for everything", async () => {
      await openWork(await addItem("Buy ovens"));
      fireEvent.click(await inPanel("Work on it"));
      await askedAbout("Buy ovens");
      expect(choices("Project in T3 Code")[0]).toBe("Choose a project");
      expect(everything().disabled).toBe(true);
      expect(dialog().getByRole<HTMLButtonElement>("button", { name: "Start" }).disabled).toBe(
        true,
      );
      choose("Project in T3 Code", "Shop");
      fireEvent.click(everything());
      choose("Project in T3 Code", "Blog");
      expect(everything().checked, "it was about the other one").toBe(false);
      fireEvent.click(everything());
      start();
      await screen.findByText('Started an agent on "Buy ovens" in Blog');
      cleanup();

      await openWork(await addItem("Fix the shop"));
      fireEvent.click(await inPanel("Work on it"));
      await screen.findByText('Started an agent on "Fix the shop" in Blog');
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("can be done somewhere else, which changes nothing for the rest of the Space", async () => {
      await chooseForSpace("blog");
      const workElsewhere = async (title: string) => {
        await openWork(await addItem(title));
        pickAction("Work on it in another project...");
        await askedAbout(title);
        expect(choices("Project in T3 Code")[0]).toBe("Blog");
        expect(everything().checked).toBe(true);
      };
      await workElsewhere("Paint the shop");
      choose("Project in T3 Code", "Shop");
      expect(everything().checked).toBe(false);
      start();
      await screen.findByText('Started an agent on "Paint the shop" in Shop');
      expect(await spaceProject()).toBe("blog");
      cleanup();

      // Unless someone wants to be asked again
      await workElsewhere("Clean the shop");
      fireEvent.click(everything());
      start();
      await screen.findByText('Started an agent on "Clean the shop" in Blog');
      expect(await spaceProject()).toBeNull();
    });

    it("leaves what someone has said about the Space in the meantime", async () => {
      await openWork(await addItem("Fix the gate"));
      fireEvent.click(await inPanel("Work on it"));
      await askedAbout("Fix the gate");
      choose("Project in T3 Code", "Shop");
      await chooseForSpace("shop");
      start();
      await screen.findByText('Started an agent on "Fix the gate" in Shop');
      expect(await spaceProject()).toBe("shop");
    });

    it("can be done in any project that T3 Code has right now", async () => {
      await openWork(await addItem("Bake a cake"));
      const ask = async () => {
        fireEvent.click(await inPanel("Work on it"));
        await askedAbout("Bake a cake");
        return choices("Project in T3 Code")[1];
      };
      expect(await ask()).toEqual(["Choose a project", "Blog", "Shop"]);
      cancel();
      server.t3.addProject("old", "A shop of old", { isArchived: true });
      expect(await ask()).toEqual(["Choose a project", "Blog", "Shop", "A shop of old"]);
      within(dialog().getByRole("group", { name: "Archived" })).getByText("A shop of old");
      choose("Project in T3 Code", "A shop of old");
      start();
      await screen.findByText('Started an agent on "Bake a cake" in A shop of old');
    });

    it.each(["asked", "not asked", "someone uses the menu"])(
      "is saved before the agent reads it, when %s",
      async (how) => {
        if (how === "not asked") await chooseForSpace("shop");
        const item = await addItem("Buy ovens");
        await openWork(item);
        const title = textbox("Item title");
        title.focus();
        fireEvent.change(title, { target: { value: "Buy two ovens for the shop" } });
        if (how === "someone uses the menu") pickAction("Work on it in another project...");
        else fireEvent.click(await inPanel("Work on it"));
        if (how !== "not asked") {
          await askedAbout("Buy two ovens for the shop");
          start();
        }
        await screen.findByText('Started an agent on "Buy two ovens for the shop" in Shop');
        expect(started()).toEqual(["Buy two ovens for the shop in shop"]);
      },
    );

    it("routed to Personal can remember a project for Personal", async () => {
      await openWork(await addItem("Fix the shop", { spaceId: null }));
      fireEvent.click(await inPanel("Work on it"));
      await askedAbout("Fix the shop");
      expect(dialog().getByRole("checkbox")).toBeTruthy();
      start();
      await screen.findByText('Started an agent on "Fix the shop" in Shop');
    });

    it("doesn't get a second agent without a question", async () => {
      await chooseForSpace("shop");
      const { item } = await bakery.addStarted("Buy ovens");
      await openWork(item);
      await inPanel("Open in T3");
      pickAction("Start a new chat...");
      await askedAbout("Buy ovens");
      dialog().getByText(/^An agent has this already/);
      cancel();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(started()).toHaveLength(1);
      cleanup();

      // The same for one that someone has handed off
      await openWork(await addItem("Fix the shop", { waitingOn: "agent", agentRef: "codex" }));
      fireEvent.click(await inPanel("Work on it"));
      await askedAbout("Fix the shop");
      dialog().getByText(/^An agent has this already/);
      start();
      await screen.findByText('Started an agent on "Fix the shop" in Shop');
      cleanup();

      // But not for one from GitHub, which has its own address there
      const url = "https://github.com/acme/shop/issues/7";
      const issue = { waitingOn: "agent", agentRef: url, meta: { url } } as const;
      await openWork(await addItem("Paint the shop", issue));
      fireEvent.click(await inPanel("Work on it"));
      await screen.findByText('Started an agent on "Paint the shop" in Shop');
      cleanup();

      // Nor for one that an agent had once
      await openWork(await addItem("Clean the shop", { agentRef: "codex" }));
      fireEvent.click(await inPanel("Work on it"));
      await screen.findByText('Started an agent on "Clean the shop" in Shop');
    });

    it("says why no agent could start", async () => {
      await openWork(await addItem("Fix the shop"));
      server.t3.isOpen = false;
      fireEvent.click(await inPanel("Work on it"));
      await screen.findByRole("dialog", { name: QUESTION });
      await dialog().findByText(CLOSED);
      server.t3.isOpen = true;
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      await askedAbout("Fix the shop");
      expect(choices("Project in T3 Code")[0]).toBe("Shop");

      server.t3.isOpen = false;
      start();
      const failed = `Starting an agent on "Fix the shop" didn't work. ${CLOSED}`;
      expect((await message(failed)).role).toBe("alert");
      expect(screen.queryByText(CLOSED), "only once").toBeNull();
      await waitFor(() => expect(button("Work on it").getAttribute("aria-disabled")).toBe("false"));
    });

    it("shows that an agent is on its way, and starts only one", async () => {
      await chooseForSpace("shop");
      await openWork(await addItem("Fix the gate"));
      const work = await inPanel("Work on it");
      work.focus();
      const letThrough = bakery.hold();
      fireEvent.click(work);
      fireEvent.click(work);
      const busy = await inPanel("Starting…");
      expect(busy.getAttribute("aria-disabled")).toBe("true");
      await message('Starting an agent on "Fix the gate"…');
      fireEvent.click(busy);
      letThrough();
      await message('Started an agent on "Fix the gate" in Shop');
      expect(screen.queryByText(/^Starting an agent/), "it is there").toBeNull();
      expect(started()).toHaveLength(1);
      // Those who use the keyboard can go on from there
      expect(document.activeElement).toBe(await inPanel("Open in T3"));
    });

    it("asks in a message when it turns out that B4Work can't tell where", async () => {
      server.t3.addProject("old", "Old");
      await chooseForSpace("old");
      server.t3.projects.pop();
      await openWork(await addItem("Fix the shop"));
      fireEvent.click(await inPanel("Work on it"));
      const said = await message('Where should an agent work on "Fix the shop"?');
      expect(screen.queryByRole("dialog"), "someone may be writing by now").toBeNull();
      fireEvent.click(said.getByRole("button", { name: "Choose" }));
      await askedAbout("Fix the shop");
      start();
      await screen.findByText('Started an agent on "Fix the shop" in Shop');
    });

    it("has nothing to start when it's done, or where agents are off", async () => {
      const item = await addItem("Buy ovens");
      const { refresh } = await openWork(item);
      await inPanel("Work on it");
      const isGone = async () => {
        await refresh();
        await waitFor(() =>
          expect(screen.queryByRole("button", { name: "Work on it" })).toBeNull(),
        );
      };
      const isBack = async () => {
        await refresh();
        await inPanel("Work on it");
      };
      await api.updateItem(item.id, { completedAt: new Date().toISOString() });
      await isGone();
      await api.updateItem(item.id, { completedAt: null });
      await isBack();
      await api.updateItem(item.id, { archivedAt: new Date().toISOString() });
      await isGone();
      await api.updateItem(item.id, { archivedAt: null });
      await isBack();
      await api.setModule("agents", { globalMode: "disabled" });
      await isGone();
      expect(screen.queryByRole("button", { name: "Hand off" })).toBeNull();
    });

    it("hides Work on it, Hand off, and planning actions for a canceled item in OpenItem and ItemMenu (#42)", async () => {
      const item = await addItem("Build the summer house", {
        dueAt: "2026-12-20T23:59:59.000Z",
      });
      const bootstrap = await api.getBootstrap("2026-12-22");
      const entry = bootstrap.spaces.find(({ space }) => space.id === item.spaceId);
      const todoStatus = entry?.statuses.find((s) => s.group === "todo");
      const canceledStatus = entry?.statuses.find((s) => s.group === "canceled");
      if (!todoStatus || !canceledStatus) throw new Error("Missing todo or canceled status");
      await api.updateItem(item.id, { statusId: canceledStatus.id });
      await api.updateItem(item.id, {
        waitingOn: "me",
        waitingNote: "Ready to check: Framed the roof",
      });

      // 1. With T3 Code on: OpenItem hides Work on it, Hand off, menu start/hand-off entries,
      //    Focus, overdue marker, Today/Snooze, Reply jump button, and Looks good / Reply mode
      const { refresh } = await openWork(await bakery.saved(item));
      await waitFor(() => expect(textbox("Item title").value).toBe("Build the summer house"));
      expect(panel().queryByRole("button", { name: "Work on it" })).toBeNull();
      expect(panel().queryByRole("button", { name: "Hand off" })).toBeNull();
      expect(panel().queryByRole("button", { name: "Focus for 25 minutes" })).toBeNull();
      expect(panel().queryByRole("button", { name: "Today" })).toBeNull();
      expect(panel().queryByRole("button", { name: "Reply" })).toBeNull();
      expect(panel().queryByRole("button", { name: "Looks good" })).toBeNull();
      expect(panel().queryByText(/overdue/i)).toBeNull();
      expect(panel().getByRole("textbox", { name: "Write a comment" })).toBeTruthy();
      expect(panel().queryByRole("button", { name: "Reply to the agent" })).toBeNull();
      click("More actions");
      expect(
        screen.queryByRole("menuitem", { name: /Work on it|Hand off|Start a new chat/ }),
      ).toBeNull();
      fireEvent.keyDown(document.body, { key: "Escape" });

      // Reopening restores Work on it and planning controls
      await api.updateItem(item.id, { statusId: todoStatus.id });
      await refresh();
      await inPanel("Work on it");
      expect(panel().getByRole("button", { name: "Focus for 25 minutes" })).toBeTruthy();
      expect(panel().getByRole("button", { name: "Reply" })).toBeTruthy();
      expect(panel().getByRole("button", { name: "Looks good" })).toBeTruthy();

      // 2. With T3 Code off: canceled item hides Hand off too, and reopening restores it
      await api.updateT3({ enabled: false });
      await api.updateItem(item.id, { statusId: canceledStatus.id });
      await refresh();
      await waitFor(() => expect(panel().queryByRole("button", { name: "Hand off" })).toBeNull());
      expect(panel().queryByRole("button", { name: "Work on it" })).toBeNull();
      await api.updateItem(item.id, { statusId: todoStatus.id });
      await refresh();
      await inPanel("Hand off");
      cleanup();

      // 3. In the row menu (ItemMenu) with T3 Code on: canceled item hides Work on it & planning
      await api.updateT3({
        enabled: true,
        model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [] },
      });
      await api.updateItem(item.id, { statusId: canceledStatus.id });
      const { SpaceView } = await import("../shell/SpaceView.tsx");
      const { T3Provider } = await import("../shell/T3Provider.tsx");
      const freshBootstrap = await api.getBootstrap("2026-12-22");
      const freshEntry = freshBootstrap.spaces.find(({ space }) => space.id === item.spaceId);
      if (!freshEntry) throw new Error("Missing bakery space");
      showAt(
        `/s/${freshEntry.space.slug}?view=list`,
        <T3Provider bootstrap={freshBootstrap}>
          <SpaceView
            entry={freshEntry}
            spaces={freshBootstrap.spaces}
            labels={freshBootstrap.labels}
            initialView="list"
            onOpenItem={() => {}}
          />
        </T3Provider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: /^Canceled/ }));
      await screen.findByRole("button", { name: "Build the summer house" });
      click('Actions for "Build the summer house"');
      const menu = within(screen.getByRole("menu"));
      expect(menu.queryByRole("menuitem", { name: "Work on it" })).toBeNull();
      expect(menu.queryByRole("menuitem", { name: "Schedule for today" })).toBeNull();
      expect(menu.queryByRole("menuitem", { name: "Move to Later" })).toBeNull();
      expect(menu.queryByRole("menuitem", { name: "Focus for 25 minutes" })).toBeNull();
      expect(menu.getByRole("menuitemradio", { name: todoStatus.name })).toBeTruthy();
      expect(menu.getByRole("menuitem", { name: "Archive" })).toBeTruthy();
    });

    it("can also be handed off by hand", async () => {
      await openWork(await addItem("Buy ovens"));
      await inPanel("Work on it");
      pickAction("Hand off to an agent...");
      await screen.findByRole("dialog", { name: "Hand off to an agent" });
    });

    it("doesn't lead to its chat while T3 Code is switched off", async () => {
      const { item } = await bakery.addStarted("Buy ovens");
      const { refresh } = await openWork(item);
      await inPanel("Open in T3");
      await api.updateT3({ enabled: false });
      await refresh();
      await inPanel("Hand off");
      expect(screen.queryByRole("button", { name: /T3/ })).toBeNull();
    });
  });

  describe("the lists", () => {
    const handedOver = { waitingOn: "agent" } as const;

    it("start several agents in a row, each where someone says", async () => {
      for (const title of ["Paint the gate", "Buy ovens", "Bake"]) await addItem(title, handedOver);
      await openWork();
      expect(await screen.findAllByText(/^No agent has started yet/)).toHaveLength(3);
      click('Work on it: "Paint the gate"');
      await askedAbout("Paint the gate");
      choose("Project in T3 Code", "Shop");
      start();
      click('Work on it: "Buy ovens"');
      await askedAbout("Buy ovens");
      cancel();
      click('Work on it: "Bake"');
      await askedAbout("Bake");
      choose("Project in T3 Code", "Blog");
      start();
      await screen.findByText('Started an agent on "Bake" in Blog');
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(started()).toEqual(["Paint the gate in shop", "Bake in blog"]);
      expect(await screen.findAllByText(/^No agent has started yet/)).toHaveLength(1);
    });

    it("know what someone has just said about the whole Space", async () => {
      const titles = ["Paint the gate", "Buy ovens", "Bake", "Clean", "Call the bank"];
      for (const title of titles) await addItem(title, handedOver);
      const bank = await addItem("Pay the bank", { ...handedOver, spaceId: null });
      await openWork();
      await screen.findAllByText(/^No agent has started yet/);
      click('Work on it: "Paint the gate"');
      await askedAbout("Paint the gate");
      choose("Project in T3 Code", "Shop");
      fireEvent.click(everything());
      const requests: string[] = [];
      server.answerInstead = (request) => {
        if (request.startsWith("POST")) requests.push(request);
        return undefined;
      };
      const letThrough = bakery.hold();
      start();
      for (const title of titles.slice(1)) click(`Work on it: "${title}"`);
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: /^Starting…/ })).toHaveLength(5),
      );
      // More would leave no room for anything else that the window needs from B4Work
      expect(requests).toHaveLength(3);
      click(`Work on it: "${bank.title}"`);
      await screen.findByRole("dialog", { name: QUESTION, description: bank.title });
      cancel();
      letThrough();
      await waitFor(() => expect(started()).toHaveLength(5));
      expect(started().toSorted()).toEqual(titles.map((title) => `${title} in shop`).toSorted());
      await waitFor(() => expect(screen.queryByRole("button", { name: /^Starting…/ })).toBeNull());
    });

    it("say for each item that no agent could start", async () => {
      await chooseForSpace("shop");
      const titles = ["Paint the gate", "Buy ovens", "Bake", "Clean"];
      for (const title of titles) await addItem(title, handedOver);
      await openWork();
      await screen.findAllByText(/^No agent has started yet/);
      server.t3.isOpen = false;
      for (const title of titles) click(`Work on it: "${title}"`);
      for (const title of titles) {
        await message(`Starting an agent on "${title}" didn't work. ${CLOSED}`);
      }
      await waitFor(() => expect(screen.queryByRole("button", { name: /^Starting…/ })).toBeNull());
    });

    const menuOf = (title: string) => {
      click(`Actions for "${title}"`);
      const entries = within(screen.getByRole("menu")).getAllByRole<HTMLButtonElement>("menuitem");
      const close = () => fireEvent.keyDown(document.body, { key: "Escape" });
      return { entries, names: entries.map(({ textContent }) => textContent), close };
    };

    it("lead to the chats, and don't offer to give away what is in one", async () => {
      const { item, chatId } = await bakery.addStarted("Buy ovens");
      await bakery.ask(item, chatId, "Which color?");
      await addItem("Fix the shop", { waitingOn: "me", priority: "urgent" });
      await openWork();
      await screen.findByText("Which color?");
      click('Open in T3: "Buy ovens"');
      await waitFor(() => expect(server.t3.opened).toEqual(["here/chat-1"]));
      const needsMeButtons = within(screen.getByRole("region", { name: /^Needs me/ }))
        .getAllByRole("button")
        .map(({ textContent }) => textContent);
      expect(needsMeButtons.indexOf("Fix the shop")).toBeLessThan(
        needsMeButtons.indexOf("Buy ovens"),
      );

      const ovens = menuOf("Buy ovens");
      expect(ovens.names).toContain("Open in T3");
      expect(ovens.names).not.toContain("Hand to an agent");
      ovens.close();
      const shop = menuOf("Fix the shop");
      expect(shop.names).toEqual(expect.arrayContaining(["Work on it", "Hand to an agent"]));
    });

    it("say who works on what", async () => {
      const [ovens, gate] = [await bakery.addStarted("Buy ovens"), await addItem("Paint the gate")];
      await api.updateItem(ovens.item.id, { agentRef: "t3code://threads/here/chat-1" });
      await api.updateItem(gate.id, { waitingOn: "agent", agentRef: "codex" });
      await openWork();
      const about = async (title: string) => {
        const takeBack = await screen.findByRole("button", { name: `Take back "${title}"` });
        return takeBack.closest("[class*='group']")?.textContent;
      };
      expect(await about("Paint the gate")).toContain("Codex · ");
      expect(await about("Buy ovens")).toContain("Open in T3");
      expect(await about("Buy ovens"), "the same again").not.toContain("T3 Code · ");
      expect(screen.queryByText(/No agent has started yet/)).toBeNull();
    });

    it("say in the menu that an agent is on its way", async () => {
      await chooseForSpace("shop");
      await addItem("Fix the gate", { waitingOn: "me" });
      await openWork();
      await screen.findByText("Fix the gate");
      const letThrough = bakery.hold();
      const entry = () => {
        const { entries, close } = menuOf("Fix the gate");
        return { work: entries.find(({ textContent }) => textContent === "Work on it"), close };
      };
      const before = entry();
      expect(before.work?.disabled).toBe(false);
      fireEvent.click(before.work as Element);
      await message('Starting an agent on "Fix the gate"…');
      const during = entry();
      expect(during.work?.disabled).toBe(true);
      during.close();
      letThrough();
      await message('Started an agent on "Fix the gate" in Shop');
    });

    it("visibly marks queued and refused T3 replies on the row and in item comments", async () => {
      const { item, chatId } = await bakery.addStarted("Buy ovens");
      await bakery.ask(item, chatId, "Which color?");
      server.t3.isOpen = false;
      await api.replyToItem(item.id, { body: "Blue, please", handback: "agent" });

      const { refresh } = await openWork(item);
      await screen.findAllByText("Not sent yet. T3 Code is closed.");
      expect(panel().getByText("Not sent yet")).toBeTruthy();

      // Refusing a reply marks it as not sent in the comments
      server.t3.isOpen = true;
      server.t3.refusal = "T3 Code said: Thread chat-1 is waiting on 2 questions.";
      await api.replyToItem(item.id, { body: "Actually green", handback: "agent" });
      await refresh();
      await waitFor(() => expect(panel().getAllByText("Didn't reach the agent.")).toHaveLength(2));
      expect(panel().getAllByText("Not sent")).toHaveLength(2);
    });

    it("does not claim T3 Code is closed during the 10-second one-click Undo window", async () => {
      server.letUndoFor(60_000);
      const { item, chatId } = await bakery.addStarted("Buy ovens");
      await bakery.ask(item, chatId, "How many?", ["Two (Recommended)", "Three"]);
      await openWork(item);
      await screen.findByRole("button", { name: 'Two, recommended: "Buy ovens"' });
      click('Two, recommended: "Buy ovens"');
      await message('Answered "Two" on "Buy ovens"');
      await waitFor(() => expect(panel().getByText("Sending soon")).toBeTruthy());
      expect(screen.queryByText("Not sent yet. T3 Code is closed.")).toBeNull();
      expect(panel().queryByText("Not sent yet")).toBeNull();
    });

    it("says that the T3 agent keeps working on Take back and clears the old reply note", async () => {
      const { item } = await bakery.addStarted("Buy ovens");
      await openWork();
      await screen.findByRole("button", { name: 'Take back "Buy ovens"' });
      click('Take back "Buy ovens"');
      const said = await message('Took back "Buy ovens". Its agent keeps working in T3 Code.');
      expect(said.getByRole("button", { name: "Open in T3" })).toBeTruthy();
      expect(await bakery.saved(item)).toMatchObject({
        waitingOn: "me",
        waitingNote: "You took this back.",
      });
    });
  });
});

it("without T3 Code, people hand items off themselves", async () => {
  const { item } = await api.createItem({ title: "Buy ovens", type: "task", waitingOn: "agent" });
  await openWork(item as Item);
  await screen.findByRole("button", { name: "Hand off" });
  await screen.findByText(/^No agent has started yet/);
  expect(screen.queryByRole("button", { name: /Work on it|Start an agent|T3/ })).toBeNull();
  click("More actions");
  expect(screen.queryByRole("menuitem", { name: /project|chat|agent\.\.\./ })).toBeNull();
});

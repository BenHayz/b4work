import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import TodayView from "../modules/today/TodayView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  resetItemMutationStateForTests();
});

it("lets you skip a repeating item on Today, but not a request that waits for an answer", async () => {
  const { id: spaceId } = (await api.createSpace({ name: "Garden", template: "project" })).space;
  await api.createFieldDefinition({ spaceId, label: "Date in", type: "date", options: [] });
  await api.updateSpace(spaceId, { settings: { requests: { arrived: "date_in" } } });
  const dueAt = `${TODAY}T23:59:59.000Z`;
  await api.createItem({
    title: "Water the beds",
    spaceId,
    dueAt,
    repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
  });
  await api.createItem({
    title: "Water quality report",
    spaceId,
    dueAt,
    repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
  });

  const bootstrap = await api.getBootstrap(TODAY);
  const moduleState = bootstrap.modules.find(({ manifest }) => manifest.id === "today");
  if (!moduleState) throw new Error("There is no Today");
  showAt(
    "/today",
    <TodayView bootstrap={bootstrap} moduleState={moduleState} onOpenItem={() => {}} />,
  );

  const canSkip = async (title: string) => {
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^Snooze.*${title}`) }));
    screen.getByRole("menuitem", { name: /^Tomorrow/ });
    const skip = screen.queryByRole("menuitem", { name: "Skip this time" });
    fireEvent.mouseDown(document.body);
    return skip !== null;
  };
  expect(await canSkip("Water the beds")).toBe(true);
  expect(await canSkip("Water quality report")).toBe(false);
});

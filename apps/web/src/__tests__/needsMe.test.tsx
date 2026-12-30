import type { BootstrapPayload, ModuleConfigRecord } from "@b4work/contracts";
import { resolveEffectiveModules } from "@b4work/modules";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { NeedsMe } from "../modules/agents/NeedsMe.tsx";
import { itemPage, makeBootstrap, makeItem, makeSpace } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

const NOW = "2026-12-22T10:00:00.000Z";

function perSpaceAgentsBootstrap(
  spaces: ReadonlyArray<{ id: string; name: string; agentsEnabled: boolean }>,
): BootstrapPayload {
  const globalConfigs: ModuleConfigRecord[] = [
    {
      moduleId: "agents",
      spaceId: null,
      globalMode: "per_space",
      spaceEnabled: null,
      settings: {},
      updatedAt: NOW,
    },
  ];
  return makeBootstrap({
    modules: resolveEffectiveModules(globalConfigs),
    spaces: spaces.map(({ id, name, agentsEnabled }) =>
      makeSpace(id, name, {
        modules: resolveEffectiveModules(globalConfigs, {
          spaceTemplate: "project",
          spaceConfigs: [
            {
              moduleId: "agents",
              spaceId: id,
              globalMode: null,
              spaceEnabled: agentsEnabled,
              settings: {},
              updatedAt: NOW,
            },
          ],
        }),
      }),
    ),
  });
}

describe("NeedsMe Show all routing", () => {
  beforeEach(() => {
    vi.spyOn(api, "listProposals").mockResolvedValue({
      proposals: [],
      diffs: {},
      harmlessIds: [],
    });
    vi.spyOn(api, "listStandingOrders").mockResolvedValue({ standingOrders: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function renderNeedsMe(
    bootstrap: BootstrapPayload,
    items: ReturnType<typeof makeItem>[],
    total: number,
  ) {
    return showAt(
      "/today",
      <NeedsMe
        bootstrap={bootstrap}
        waiting={{
          data: { items, total },
          isError: false,
          refetch: vi.fn(),
        }}
        onOpenItem={vi.fn()}
      />,
    );
  }

  it("links to /agents when global Agents is enabled", async () => {
    const items = [
      makeItem("Waiting 1", { waitingOn: "me" }),
      makeItem("Waiting 2", { waitingOn: "me" }),
    ];
    renderNeedsMe(makeBootstrap(), items, 63);

    const link = await screen.findByRole("link", { name: "Show all 63" });
    expect(link.getAttribute("href")).toBe("/agents");
  });

  it("links to the Space Agents tab when Agents is per_space in exactly one Space and all items belong to it", async () => {
    const bootstrap = perSpaceAgentsBootstrap([
      { id: "work", name: "Work", agentsEnabled: true },
      { id: "personal", name: "Personal", agentsEnabled: false },
    ]);
    const items = [
      makeItem("Review PR", { spaceId: "work", waitingOn: "me" }),
      makeItem("Check copy", { spaceId: "work", waitingOn: "me" }),
    ];

    renderNeedsMe(bootstrap, items, 12);

    const link = await screen.findByRole("link", { name: "Show all 12" });
    expect(link.getAttribute("href")).toBe("/s/work?view=agents");
  });

  it("expands inline with retryable errors instead of linking to /agents when multiple Spaces have Agents enabled in per_space mode", async () => {
    const bootstrap = perSpaceAgentsBootstrap([
      { id: "work", name: "Work", agentsEnabled: true },
      { id: "lab", name: "Lab", agentsEnabled: true },
    ]);
    const initial = [
      makeItem("Work item", { spaceId: "work", waitingOn: "me" }),
      makeItem("Lab item", { spaceId: "lab", waitingOn: "me" }),
    ];
    const allItems = [
      ...initial,
      makeItem("Third waiting item", { spaceId: "lab", waitingOn: "me" }),
    ];
    const listItems = vi
      .spyOn(api, "listItems")
      .mockRejectedValueOnce(new Error("Temporary failure"))
      .mockResolvedValueOnce(itemPage(allItems));

    renderNeedsMe(bootstrap, initial, 3);

    expect(screen.queryByRole("link", { name: "Show all 3" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Show all 3" }));

    await screen.findByText("Could not load the rest of what needs you.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await screen.findByText("Third waiting item");
    await waitFor(() => expect(screen.queryByText("Showing 2 of 3")).toBeNull());
    expect(listItems).toHaveBeenCalledWith({
      spaceId: undefined,
      waitingOn: "me",
      includeCompleted: false,
      urgentFirst: true,
    });
  });

  it("expands inline instead of linking to a single Space when waiting items span multiple Spaces", async () => {
    const bootstrap = perSpaceAgentsBootstrap([
      { id: "work", name: "Work", agentsEnabled: true },
      { id: "personal", name: "Personal", agentsEnabled: true },
    ]);
    const items = [
      makeItem("Work item", { spaceId: "work", waitingOn: "me" }),
      makeItem("Personal item", { spaceId: "personal", waitingOn: "me" }),
    ];

    renderNeedsMe(bootstrap, items, 4);

    expect(screen.queryByRole("link", { name: "Show all 4" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Show all 4" })).toBeTruthy();
  });
});

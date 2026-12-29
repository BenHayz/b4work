import type { SmartView } from "@b4work/contracts";
import {
  EMPTY_SMART_VIEW_FILTER,
  normalizeSmartViewFilter,
  resolveSmartViewFilterToListQuery,
} from "@b4work/contracts/smartViews";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { ViewsPage } from "../shell/ViewsPage.tsx";
import {
  makeBootstrap,
  makeItem,
  makeLabel,
  makeSpace,
  show,
  shownItems,
  smartViewPage,
  TODAY,
} from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";

const SPACES = [makeSpace("app", "App"), makeSpace("home", "Home")];
const LABELS = [makeLabel("bug", "Bug", "app"), makeLabel("errand", "Errand", "home")];

const REPLIES: SmartView = {
  id: "replies",
  name: "Waiting for a reply",
  icon: "filter",
  color: "#6366f1",
  filter: { ...EMPTY_SMART_VIEW_FILTER, waitingOn: ["other"] },
  groupBy: "none",
  sortBy: null,
  sortDir: "asc",
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:00:00.000Z",
};

const ITEMS = [
  makeItem("Ask for a quote", { spaceId: "home", priority: "low", dueAt: "2026-12-30T23:59:59Z" }),
  makeItem("Renew passport", { priority: "high", dueAt: "2026-12-20T23:59:59Z" }),
  makeItem("Crash report", { spaceId: "app", priority: "urgent", labelIds: ["bug"] }),
];

/** The page, with an address that remembers which view shows. */
function openViews({ saved = [REPLIES], viewId }: { saved?: SmartView[]; viewId?: string } = {}) {
  const runSmartView = vi.spyOn(api, "runSmartView").mockResolvedValue(
    smartViewPage(ITEMS, {
      activeBlockingCounts: { "Renew passport": 3 },
    }),
  );
  vi.spyOn(api, "listSmartViews").mockResolvedValue({ smartViews: saved });
  function Page() {
    const [shownId, setShownId] = useState(viewId);
    return (
      <ViewsPage
        bootstrap={makeBootstrap({ spaces: SPACES, labels: LABELS, smartViews: saved })}
        initialViewId={shownId}
        onSelectViewId={setShownId}
        onOpenItem={() => {}}
      />
    );
  }
  show(<Page />);
  return { runSmartView };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const choose = (field: string, value: string) =>
  fireEvent.change(screen.getByLabelText(field), { target: { value } });

describe("Views", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("saves a new view and shows it", async () => {
    openViews({ saved: [] });
    let created: SmartView | null = null;
    const refetch = { finish: () => {} };
    vi.spyOn(api, "listSmartViews").mockImplementation(
      () =>
        new Promise((resolve) => {
          refetch.finish = () => resolve({ smartViews: created ? [created] : [] });
        }),
    );
    const createView = vi.spyOn(api, "createSmartView").mockImplementation(async (input) => {
      created = {
        ...REPLIES,
        ...input,
        filter: normalizeSmartViewFilter(input.filter),
        id: "new",
      };
      return { smartView: created };
    });
    fireEvent.click(button("New view"));
    const form = within(screen.getByLabelText("View name").closest("form") as HTMLElement);
    expect((button("Save view") as HTMLButtonElement).disabled).toBe(true);
    choose("View name", " Bugs to fix ");
    fireEvent.click(
      within(form.getByRole("group", { name: "Spaces" })).getByRole("button", { name: "App" }),
    );
    // Labels of other Spaces would only make the view empty
    expect(
      within(form.getByRole("group", { name: "Labels" })).queryByRole("button", { name: /Errand/ }),
    ).toBeNull();
    fireEvent.click(
      within(form.getByRole("group", { name: "Labels" })).getByRole("button", { name: "Bug" }),
    );
    fireEvent.click(
      within(form.getByRole("group", { name: "Due" })).getByRole("button", {
        name: "In the next 7 days",
      }),
    );
    fireEvent.click(
      within(form.getByRole("group", { name: "Priority" })).getByRole("button", { name: "Urgent" }),
    );
    fireEvent.click(
      within(form.getByRole("group", { name: "Priority" })).getByRole("button", { name: "High" }),
    );
    fireEvent.click(button("Save view"));

    await screen.findByText('Created view "Bugs to fix"');
    expect(createView.mock.lastCall?.[0]).toEqual({
      name: "Bugs to fix",
      filter: {
        ...EMPTY_SMART_VIEW_FILTER,
        spaceIds: ["app"],
        labelIds: ["bug"],
        dueWindows: ["next_7d"],
        priorities: ["urgent", "high"],
      },
    });
    expect(screen.queryByLabelText("View name")).toBeNull();
    // Newly created view is immediately active in the cache before the refetch finishes
    expect(button("Bugs to fix").getAttribute("aria-pressed")).toBe("true");
    refetch.finish();
    await waitFor(() => expect(button("Bugs to fix").getAttribute("aria-pressed")).toBe("true"));
  });

  it("changes a view that was saved, and leaves with Escape", async () => {
    openViews({ viewId: "replies" });
    const updateView = vi.spyOn(api, "updateSmartView").mockImplementation(async (_id, patch) => ({
      smartView: {
        ...REPLIES,
        ...patch,
        filter: patch.filter ? normalizeSmartViewFilter(patch.filter) : REPLIES.filter,
      },
    }));
    fireEvent.click(button('Edit view "Waiting for a reply"'));
    fireEvent.keyDown(screen.getByLabelText("View name"), { key: "Escape" });
    expect(screen.queryByLabelText("View name")).toBeNull();

    fireEvent.click(button('Edit view "Waiting for a reply"'));
    choose("View name", "With someone else");
    fireEvent.click(button("Save changes"));
    await screen.findByText('Updated view "With someone else"');
    expect(updateView).toHaveBeenCalledWith(
      "replies",
      { name: "With someone else", filter: REPLIES.filter },
      { batchId: expect.any(String) },
    );
  });

  it("deletes a view at once, closes its editor if open, and can bring it back", async () => {
    openViews({ viewId: "replies" });
    const deleteView = vi.spyOn(api, "deleteSmartView").mockResolvedValue({ deleted: true });
    const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    fireEvent.click(button('Edit view "Waiting for a reply"'));
    expect(screen.getByLabelText("View name")).toBeTruthy();
    fireEvent.click(button('Delete view "Waiting for a reply"'));
    await screen.findByText('Deleted view "Waiting for a reply"');
    expect(screen.queryByLabelText("View name")).toBeNull();
    expect(button("High priority").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("Undo"));
    await waitFor(() =>
      expect(undoBatch).toHaveBeenCalledWith(deleteView.mock.lastCall?.[1]?.batchId),
    );
  });

  it("says what to do when the Space of a view was deleted", async () => {
    const { runSmartView } = openViews({
      saved: [
        {
          ...REPLIES,
          missingSpace: true,
          filter: { ...REPLIES.filter, spaceIds: ["gone"] },
        },
      ],
      viewId: "replies",
    });
    expect(screen.getByText(/The Space of this view was deleted/)).toBeTruthy();
    expect(runSmartView).not.toHaveBeenCalled();
    const updateView = vi
      .spyOn(api, "updateSmartView")
      .mockResolvedValue({ smartView: { ...REPLIES, name: "Old" } });
    fireEvent.click(button('Edit view "Waiting for a reply"'));
    const dueFieldset = screen.getByRole("group", { name: "Due" }) as HTMLFieldSetElement;
    expect(dueFieldset.disabled).toBe(true);
    choose("View name", "Old");
    fireEvent.click(button("Save changes"));
    // The server would refuse a filter with a Space that is gone
    await waitFor(() => expect(updateView.mock.lastCall?.[1]).toEqual({ name: "Old" }));
  });

  it("keeps each view's own order and grouping independently, persisting saved views", async () => {
    const { runSmartView } = openViews();
    const updateView = vi.spyOn(api, "updateSmartView").mockImplementation(async (_id, patch) => ({
      smartView: { ...REPLIES, ...patch, filter: REPLIES.filter },
    }));
    await screen.findByText("Crash report");
    expect(shownItems()).toEqual(["Ask for a quote", "Renew passport", "Crash report"]);
    choose("Sort view items by", "priority");
    await waitFor(() =>
      expect(shownItems()).toEqual(["Crash report", "Renew passport", "Ask for a quote"]),
    );
    expect(runSmartView).toHaveBeenCalledWith(
      "builtin:high_priority",
      expect.objectContaining({ sortBy: "priority", sortDir: "asc" }),
    );
    fireEvent.click(button("Sort direction: ascending"));
    await waitFor(() =>
      expect(shownItems()).toEqual(["Ask for a quote", "Renew passport", "Crash report"]),
    );
    expect(runSmartView).toHaveBeenCalledWith(
      "builtin:high_priority",
      expect.objectContaining({ sortBy: "priority", sortDir: "desc" }),
    );
    choose("Group view items by", "due");
    const headings = () =>
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(headings()).toEqual(["Overdue1", "Due later1", "No due date1"]);

    // Switching to another built-in view starts with its own independent defaults
    fireEvent.click(button("Started"));
    await screen.findByText("Crash report");
    expect(screen.queryAllByRole("heading", { level: 3 })).toEqual([]);
    expect((screen.getByLabelText("Sort view items by") as HTMLSelectElement).value).toBe("none");

    // Switching to a saved view persists its sort/group on the view via updateSmartView
    fireEvent.click(button("Waiting for a reply"));
    await screen.findByText("Crash report");
    choose("Group view items by", "person");
    await waitFor(() => expect(updateView).toHaveBeenCalledWith("replies", { groupBy: "person" }));
    cleanup();

    // High priority still remembers its own grouping and sort after reopening
    openViews();
    await screen.findByText("Crash report");
    expect(headings()).toEqual(["Overdue1", "Due later1", "No due date1"]);
    choose("Group view items by", "none");
    expect(shownItems()).toEqual(["Ask for a quote", "Renew passport", "Crash report"]);
  });

  it("includes built-in Started and No day yet views (#98)", async () => {
    const { runSmartView } = openViews({ viewId: "builtin:started" });
    await screen.findByText("Crash report");
    expect(button("Started").getAttribute("aria-pressed")).toBe("true");
    expect(runSmartView).toHaveBeenCalledWith(
      "builtin:started",
      expect.objectContaining({ date: "2026-12-22", limit: 200, offset: 0 }),
    );

    fireEvent.click(button("No day yet"));
    await waitFor(() =>
      expect(runSmartView).toHaveBeenCalledWith(
        "builtin:no_day",
        expect.objectContaining({ date: "2026-12-22", limit: 200, offset: 0 }),
      ),
    );
  });

  it("finds items by their title, Space or label", async () => {
    openViews();
    await screen.findByText("Crash report");
    const search = (value: string) => choose("Filter items in view", value);
    search("PASS");
    expect(shownItems()).toEqual(["Renew passport"]);
    search("home");
    expect(shownItems()).toEqual(["Ask for a quote"]);
    search("bug");
    expect(shownItems()).toEqual(["Crash report"]);
    expect(screen.getByText("1 of 3 items")).toBeTruthy();
    search("nothing like this");
    fireEvent.click(button("Clear"));
    expect(shownItems()).toHaveLength(3);
  });

  it("says what an item unblocks, and only mentions agents where they are on", async () => {
    openViews();
    await screen.findByText("Unblocks 3");
    expect(button("With agents")).toBeTruthy();
    cleanup();

    const { modules } = makeBootstrap();
    const withoutAgents = modules.map((module) =>
      module.manifest.id === "agents" ? { ...module, globalMode: "disabled" as const } : module,
    );
    show(<ViewsPage bootstrap={makeBootstrap({ modules: withoutAgents })} onOpenItem={() => {}} />);
    await screen.findByText("Unblocks 3");
    expect(screen.queryByRole("button", { name: "With agents" })).toBeNull();
  });

  it("lets dueWindow override dueAfter and preserves explicit unscheduled=false", () => {
    const overdue = resolveSmartViewFilterToListQuery(
      {
        blockedState: "all",
        dueWindow: "overdue",
        dueAfter: "2026-12-25",
        unscheduled: false,
        includeCompleted: false,
      },
      "2026-12-23",
    );
    expect(overdue.dueBefore).toBe("2026-12-22");
    expect(overdue.dueAfter).toBeUndefined();
    expect(overdue.unscheduled).toBe(false);
  });

  it("includes the built-in Untouched for a long time view and saves Changed: Not changed for 30 days", async () => {
    const { runSmartView } = openViews({ viewId: "builtin:untouched" });
    await screen.findByText("Crash report");
    expect(button("Untouched for a long time").getAttribute("aria-pressed")).toBe("true");
    expect(runSmartView).toHaveBeenCalledWith(
      "builtin:untouched",
      expect.objectContaining({
        date: "2026-12-22",
        limit: 200,
        offset: 0,
      }),
    );
    expect(screen.getAllByText(/Last change Dec 20/).length).toBeGreaterThan(0);

    const createView = vi.spyOn(api, "createSmartView").mockImplementation(async (input) => ({
      smartView: {
        ...REPLIES,
        ...input,
        filter: normalizeSmartViewFilter(input.filter),
        id: "stale-30",
      },
    }));
    fireEvent.click(button("New view"));
    const form = within(screen.getByLabelText("View name").closest("form") as HTMLElement);
    choose("View name", "Stale 30d");
    fireEvent.click(form.getByText("More filters"));
    fireEvent.click(
      within(form.getByRole("group", { name: "Changed" })).getByRole("button", {
        name: "Not changed for 30 days",
      }),
    );
    fireEvent.click(button("Save view"));
    await screen.findByText('Created view "Stale 30d"');
    expect(createView.mock.lastCall?.[0]).toEqual({
      name: "Stale 30d",
      filter: {
        ...EMPTY_SMART_VIEW_FILTER,
        updatedWindow: "not_30d",
      },
    });
  });

  it("shows the local calendar day in the Archived view across time zones (#31)", async () => {
    const nodeEnv = (globalThis as { process?: { env: Record<string, string | undefined> } })
      .process?.env;
    const originalTz = nodeEnv?.TZ;

    try {
      // Sat Dec 26 at 9:20 PM in New York is Sun Dec 27 02:20 UTC
      if (nodeEnv) nodeEnv.TZ = "America/New_York";
      vi.spyOn(api, "runSmartView").mockResolvedValue(
        smartViewPage([
          makeItem("Evening archive", {
            archivedAt: "2026-12-27T02:20:00.000Z",
          }),
        ]),
      );
      vi.spyOn(api, "listSmartViews").mockResolvedValue({ smartViews: [] });
      show(
        <ViewsPage
          bootstrap={makeBootstrap({ spaces: SPACES, labels: LABELS })}
          initialViewId="builtin:archived"
          onOpenItem={() => {}}
        />,
      );
      await screen.findByText("Evening archive");
      expect(screen.getByText(/Archived .*Dec 26/)).toBeTruthy();
      expect(screen.queryByText(/Archived .*Dec 27/)).toBeNull();
      cleanup();
      vi.restoreAllMocks();

      // Sun Dec 27 at 1:30 AM in Sydney is Sat Dec 26 14:30 UTC
      if (nodeEnv) nodeEnv.TZ = "Australia/Sydney";
      vi.spyOn(api, "runSmartView").mockResolvedValue(
        smartViewPage([
          makeItem("Sydney morning archive", {
            archivedAt: "2026-12-26T14:30:00.000Z",
          }),
        ]),
      );
      vi.spyOn(api, "listSmartViews").mockResolvedValue({ smartViews: [] });
      show(
        <ViewsPage
          bootstrap={makeBootstrap({ spaces: SPACES, labels: LABELS })}
          initialViewId="builtin:archived"
          onOpenItem={() => {}}
        />,
      );
      await screen.findByText("Sydney morning archive");
      expect(screen.getByText(/Archived .*Dec 27/)).toBeTruthy();
      expect(screen.queryByText(/Archived .*Dec 26/)).toBeNull();
    } finally {
      if (nodeEnv) {
        if (originalTz === undefined) Reflect.deleteProperty(nodeEnv, "TZ");
        else nodeEnv.TZ = originalTz;
      }
    }
  });
});

describe("ViewsPage server-side sorting and per-Space Agents isolation", () => {
  let server: RealServer;

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await server?.stop();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("hides disabled-Agents Spaces and No Space in per_space mode across With agents, badges, and Waiting on grouping", async () => {
    server = await startServer();
    const openSpace = (await api.createSpace({ name: "Open", template: "project" })).space;
    const closedSpace = (await api.createSpace({ name: "Vault", template: "project" })).space;

    await api.createItem({
      spaceId: openSpace.id,
      title: "Open agent task",
      priority: "high",
      waitingOn: "agent",
    });
    await api.createItem({
      spaceId: closedSpace.id,
      title: "Vault hidden agent task",
      priority: "high",
      waitingOn: "agent",
    });
    await api.createItem({
      spaceId: null,
      title: "Loose hidden agent task",
      priority: "high",
      waitingOn: "agent",
    });

    await api.setModule("agents", { globalMode: "per_space" });
    await api.setModule("agents", { spaceId: openSpace.id, enabled: true });

    const bootstrap = await api.getBootstrap(TODAY);
    function Page() {
      const [shownId, setShownId] = useState("builtin:with_agents");
      return (
        <ViewsPage
          bootstrap={bootstrap}
          initialViewId={shownId}
          onSelectViewId={setShownId}
          onOpenItem={() => {}}
        />
      );
    }

    show(<Page />);
    await screen.findByText("Open agent task");
    expect(screen.queryByText("Vault hidden agent task")).toBeNull();
    expect(screen.queryByText("Loose hidden agent task")).toBeNull();

    // High priority shows all 3 items, but ONLY Open agent task carries the "With an agent" badge
    // and only Open agent task appears in the "Agent" group when grouped by Waiting on.
    fireEvent.click(button("High priority"));
    await screen.findByText("Vault hidden agent task");
    expect(screen.getByText("Loose hidden agent task")).toBeTruthy();
    expect(screen.getAllByText("With an agent")).toHaveLength(1);

    choose("Group view items by", "waitingOn");
    const headings = () =>
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(headings()).toEqual(["Agent1", "Nobody2"]);
  });

  it("sorts >200-item Smart Views server-side so earliest items beyond #200 appear on page 1", async () => {
    server = await startServer();
    const space = (await api.createSpace({ name: "Backlog", template: "project" })).space;
    const seededIds = server.seedItems(space.id, [
      ...Array.from({ length: 204 }, (_, idx) => ({
        title: `M-${String(idx + 1).padStart(3, "0")} Item`,
        priority: "high" as const,
        dueAt: "2027-08-01T23:59:59.000Z",
      })),
      {
        title: "AAA Earliest due",
        priority: "high" as const,
        dueAt: "2026-12-23T23:59:59.000Z",
      },
    ]);
    const earliestId = seededIds.at(-1);

    const bootstrap = await api.getBootstrap(TODAY);
    show(
      <ViewsPage
        bootstrap={bootstrap}
        initialViewId="builtin:high_priority"
        onOpenItem={() => {}}
      />,
    );

    await screen.findByText("M-001 Item");
    expect(screen.queryByText("AAA Earliest due")).toBeNull();

    choose("Sort view items by", "dueAt");
    await screen.findByText("AAA Earliest due");
    expect(shownItems()[0]).toBe(earliestId);

    choose("Sort view items by", "title");
    await waitFor(() => expect(shownItems()[0]).toBe(earliestId));
  });
});

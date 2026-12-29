import type { CreateItemInput } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { WeeklyReviewPage } from "../modules/review/WeeklyReviewPage.tsx";
import TodayView from "../modules/today/TodayView.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";
import { WaitingBadge } from "../ui/ItemBadges.tsx";
import { itemPage, makeBootstrap, makeItem, makeSpace, show, TODAY } from "./fixtures.tsx";
import { choose, openPanel, textbox } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

describe("WaitingBadge (#118)", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the waiting note in lists, stays compact with sr-only text on Kanban, and stays plain when hideNote is set", () => {
    const note = "Mr. Kim: sends the numbers";
    const { rerender } = render(<WaitingBadge waitingOn="other" note={note} />);
    const fullBadge = screen.getByText(`Waiting: ${note}`).closest("span[title]");
    expect(fullBadge?.getAttribute("title")).toBe(note);

    rerender(<WaitingBadge waitingOn="other" note={note} compact />);
    const compactBadge = screen.getByTitle(note);
    expect(compactBadge.textContent).toBe(`Waiting: ${note}`);
    const srOnly = compactBadge.querySelector(".sr-only");
    expect(srOnly?.textContent).toBe(`: ${note}`);

    rerender(<WaitingBadge waitingOn="other" note={note} hideNote />);
    const plainBadge = screen.getByTitle(note);
    expect(plainBadge.textContent).toBe("Waiting");
    expect(plainBadge.querySelector(".sr-only")).toBeNull();

    rerender(<WaitingBadge waitingOn="other" note={null} />);
    expect(screen.getByText("Waiting")).toBeTruthy();
  });

  it("renders waiting notes across Space list, Kanban board (compact), and Table views", async () => {
    const house = makeSpace("house", "House");
    const roof = makeItem("Quote for the roof", {
      spaceId: "house",
      statusId: "todo",
      waitingOn: "other",
      waitingNote: "Mr. Kim: sends the numbers",
    });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([roof]));

    // Space list shows "Waiting: <note>"
    showAt("/s/house", <SpaceView entry={house} initialView="list" onOpenItem={() => {}} />);
    await screen.findByText("Waiting: Mr. Kim: sends the numbers");
    cleanup();

    // Kanban card keeps compact "Waiting" with sr-only note
    showAt("/s/house", <SpaceView entry={house} initialView="kanban" onOpenItem={() => {}} />);
    await screen.findByText("Quote for the roof");
    const kanbanBadge = screen.getByTitle("Mr. Kim: sends the numbers");
    expect(kanbanBadge.querySelector(".sr-only")?.textContent).toBe(": Mr. Kim: sends the numbers");
    cleanup();

    // Table shows the note inside the Waiting column beneath "Someone else"
    showAt("/s/house", <SpaceView entry={house} initialView="table" onOpenItem={() => {}} />);
    await screen.findByText("Mr. Kim: sends the numbers");
    vi.restoreAllMocks();
  });
});

describe("ViewsPage — Waiting on someone else (#118)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("shows the note and waiting duration without duplicating it in the badge, and groups by Person", async () => {
    const house = makeSpace("house", "House");
    const items = [
      makeItem("Quote for the roof", {
        spaceId: "house",
        waitingOn: "other",
        waitingNote: "Mr. Kim: sends the numbers",
        meta: { waitingSince: "2026-12-14T10:00:00" },
      }),
      makeItem("Check the gutters", {
        spaceId: "house",
        waitingOn: "other",
        waitingNote: "Mr. Kim",
        meta: { waitingSince: "2026-12-21T10:00:00" },
      }),
      makeItem("Building permit", {
        spaceId: "house",
        waitingOn: "other",
        waitingNote: "Town office: signs off",
        meta: { waitingSince: "2026-12-22T09:00:00" },
      }),
      makeItem("Paint samples", {
        spaceId: "house",
        waitingOn: "other",
        waitingNote: "The shop sends swatches",
        meta: { waitingSince: "2026-12-19T10:00:00" },
      }),
      makeItem("Garage key", {
        spaceId: "house",
        waitingOn: "other",
        waitingNote: null,
        meta: { waitingSince: "2026-12-14T10:00:00" },
      }),
    ];

    vi.spyOn(api, "runSmartView").mockResolvedValue({
      viewId: "builtin:waiting_other",
      name: "Waiting on someone else",
      builtin: true,
      missingSpace: false,
      ...itemPage(items),
      activeBlockerCounts: {},
    });
    vi.spyOn(api, "listSmartViews").mockResolvedValue({ smartViews: [] });

    function Page() {
      const [viewId, setViewId] = useState("builtin:waiting_other");
      return (
        <ViewsPage
          bootstrap={makeBootstrap({ spaces: [house] })}
          initialViewId={viewId}
          onSelectViewId={setViewId}
          onOpenItem={() => {}}
        />
      );
    }

    show(<Page />);
    await screen.findByText("Quote for the roof");

    // Dedicated line shows note + duration ("for 8 days", "for 1 day", "since today")
    expect(screen.getByText("Mr. Kim: sends the numbers · for 8 days")).toBeTruthy();
    expect(screen.getByText("Mr. Kim · for 1 day")).toBeTruthy();
    expect(screen.getByText("Town office: signs off · since today")).toBeTruthy();
    expect(screen.getByText("The shop sends swatches · for 3 days")).toBeTruthy();
    expect(screen.getByText("Waiting for 8 days")).toBeTruthy();

    // Waiting badges stay plain "Waiting" so the note isn't shown twice
    expect(screen.queryByText(/^Waiting: /)).toBeNull();
    expect(screen.getAllByText("Waiting")).toHaveLength(5);

    // Group by Person puts colon-prefixed names (and matching person-only notes) together,
    // and notes without a name under "Without a name"
    fireEvent.change(screen.getByLabelText("Group view items by"), { target: { value: "person" } });
    const headings = () => screen.getAllByRole("heading", { level: 3 }).map((h3) => h3.textContent);
    expect(headings()).toEqual(["Mr. Kim2", "Town office1", "Without a name2"]);

    // Switching to another view falls back cleanly from "person" to ungrouped
    fireEvent.click(screen.getByRole("button", { name: "High priority" }));
    await waitFor(() => expect(screen.queryAllByRole("heading", { level: 3 })).toEqual([]));
  });
});

describe("Open item, weekly review, and Today for waiting-on-someone-else (#118)", () => {
  let server: RealServer;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await server.stop();
    resetItemMutationStateForTests();
  });

  const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
    (await api.createItem({ title, type: "task", ...input })).item;

  it("shows Who? with workspace suggestions, Ask again on, and preserves waitingSince on typo edits", async () => {
    await addItem("Existing quote", {
      waitingOn: "other",
      waitingNote: "Mr. Kim: sends the numbers",
    });
    await addItem("Door color", {
      waitingOn: "other",
      waitingNote: "Alex: picks paint",
    });
    const item = await server.onDay("2026-12-14", () =>
      addItem("Building permit", {
        waitingOn: "other",
        waitingNote: null,
      }),
    );
    const originalSince = item.meta.waitingSince;

    await openPanel(item.id);
    // Scheduled field is relabeled "Ask again on" while waiting on someone else
    expect(screen.getByLabelText("Ask again on")).toBeTruthy();
    expect(screen.queryByLabelText("Scheduled")).toBeNull();

    // Who? offers previously used person names from the workspace in its datalist
    const whoInput = screen.getByLabelText<HTMLInputElement>("Who?");
    await waitFor(() => {
      const listId = whoInput.getAttribute("list");
      expect(listId).toBeTruthy();
      const options = Array.from(
        document.querySelectorAll<HTMLOptionElement>(`#${CSS.escape(listId ?? "")} option`),
        (opt) => opt.value,
      );
      expect(options).toEqual(["Alex", "Mr. Kim"]);
    });

    // Typing Who? then What for combines into "Town office: signs off" without losing Who?
    whoInput.focus();
    fireEvent.change(whoInput, { target: { value: "Town office" } });
    whoInput.blur();

    const whatInput = textbox("What for");
    whatInput.focus();
    fireEvent.change(whatInput, { target: { value: "sings off" } });
    whatInput.blur();

    await waitFor(async () =>
      expect((await api.getItem(item.id)).item.waitingNote).toBe("Town office: sings off"),
    );

    // Fixing a typo in What for keeps meta.waitingSince intact
    const whatAgain = textbox("What for");
    whatAgain.focus();
    fireEvent.change(whatAgain, { target: { value: "signs off" } });
    whatAgain.blur();

    await waitFor(async () => {
      const updated = (await api.getItem(item.id)).item;
      expect(updated.waitingNote).toBe("Town office: signs off");
      expect(updated.meta.waitingSince).toBe(originalSince);
    });

    // Clearing Waiting on to Nobody clears waitingNote and restores "Scheduled"
    choose("Waiting on", "Nobody");
    await waitFor(async () => {
      const cleared = (await api.getItem(item.id)).item;
      expect(cleared.waitingOn).toBeNull();
      expect(cleared.waitingNote).toBeNull();
    });
    await screen.findByLabelText("Scheduled");
    expect(screen.queryByLabelText("Who?")).toBeNull();
  });

  it("keeps waitingOn: other and waitingNote when clicking Today in Weekly review, while returning agent items", async () => {
    const roof = await server.onDay("2026-12-10", () =>
      addItem("Quote for the roof", {
        waitingOn: "other",
        waitingNote: "Mr. Kim: sends the numbers",
      }),
    );
    const agentTask = await server.onDay("2026-12-10", () =>
      addItem("Compare hosts", {
        waitingOn: "agent",
        waitingNote: "Checking prices",
      }),
    );

    function ReviewScreen() {
      const { data } = useQuery({
        queryKey: queryKeys.bootstrap(TODAY),
        queryFn: () => api.getBootstrap(TODAY),
      });
      return (
        data && (
          <WeeklyReviewPage
            bootstrap={data}
            week="this"
            onChangeWeek={() => {}}
            onOpenItem={() => {}}
          />
        )
      );
    }

    showAt("/review", <ReviewScreen />);
    await screen.findByRole("heading", { name: "Weekly review" });
    const stuckSection = await screen.findByRole("region", { name: "No change for a week" });
    within(stuckSection).getByText("Mr. Kim: sends the numbers");
    // Badge stays plain "Waiting" when the note already has its own line
    expect(within(stuckSection).queryByText(/^Waiting: /)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: 'Move "Quote for the roof" to today' }));
    fireEvent.click(screen.getByRole("button", { name: 'Move "Compare hosts" to today' }));

    await waitFor(async () => {
      expect((await api.getItem(roof.id)).item).toMatchObject({
        scheduledFor: TODAY,
        waitingOn: "other",
        waitingNote: "Mr. Kim: sends the numbers",
      });
      expect((await api.getItem(agentTask.id)).item).toMatchObject({
        scheduledFor: TODAY,
        waitingOn: null,
        waitingNote: null,
      });
    });
  });

  it("surfaces waiting-on-other follow-ups on Today as 'Ask again:' and supports 'waiting for <person>' quick capture", async () => {
    await addItem("Building permit", {
      scheduledFor: TODAY,
      waitingOn: "other",
      waitingNote: "Town office: signs off",
    });
    const doneItem = await addItem("Roof deposit", {
      scheduledFor: TODAY,
      waitingOn: "other",
      waitingNote: "Mr. Kim: receipt",
    });
    await api.updateItem(doneItem.id, { completedAt: `${TODAY}T11:00:00.000Z` });

    function TodayScreen() {
      const { data } = useQuery({
        queryKey: queryKeys.bootstrap(TODAY),
        queryFn: () => api.getBootstrap(TODAY),
      });
      const todayModule = data?.modules.find((m) => m.manifest.id === "today");
      return (
        data &&
        todayModule && (
          <TodayView bootstrap={data} moduleState={todayModule} onOpenItem={() => {}} />
        )
      );
    }

    showAt("/today", <TodayScreen />);
    await screen.findByRole("button", { name: "Ask again: Building permit" });
    expect(screen.getByText("Waiting: Town office: signs off")).toBeTruthy();
    // Completed items don't show the "Ask again:" prefix
    expect(screen.queryByRole("button", { name: "Ask again: Roof deposit" })).toBeNull();
    expect(screen.getByRole("button", { name: "Roof deposit" })).toBeTruthy();

    // Quick capture on Today with trailing "waiting for Mr. Kim"
    const input = screen.getByLabelText("Add something for today");
    fireEvent.change(input, { target: { value: "Get the key back waiting for Mr. Kim" } });
    expect(screen.getByText("Waiting on: Mr. Kim")).toBeTruthy();
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await screen.findByRole("button", { name: "Ask again: Get the key back" });
    expect(screen.getByText("Waiting: Mr. Kim")).toBeTruthy();
    const { items } = await api.listItems({ waitingOn: "other", includeCompleted: false });
    expect(
      items.some(
        (each) =>
          each.title === "Get the key back" &&
          each.waitingOn === "other" &&
          each.waitingNote === "Mr. Kim" &&
          each.scheduledFor === TODAY,
      ),
    ).toBe(true);
  });
});

import type { CreateItemInput } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryView } from "../history/HistoryView.tsx";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import CalendarView from "../modules/calendar/CalendarView.tsx";
import { WeeklyReviewPage } from "../modules/review/WeeklyReviewPage.tsx";
import TodayView from "../modules/today/TodayView.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";
import "../shell/search/SearchWindow.tsx";
import { shownItems, TODAY } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const OVERDUE = shiftDateKey(TODAY, -2);
const LONG_PARENT_TITLE = "Annual Autumn Charity Gala and Regional Culinary Showcase";

let server: RealServer;
let cateringId: string;
let callsLabelId: string;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  cateringId = (await api.createSpace({ name: "Catering", template: "project" })).space.id;
  callsLabelId = (await api.createLabel({ spaceId: cateringId, name: "calls", color: "#3b82f6" }))
    .label.id;
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId: cateringId, ...input })).item;
const dueOn = (dateKey: string) => ({ dueAt: `${dateKey}T23:59:59.000Z` });

async function seedTwoEvents() {
  const museum = await addItem("Museum event");
  const tennis = await addItem("Tennis club event");

  const museumHelpers = await addItem("Book helpers", {
    parentId: museum.id,
    labelIds: [callsLabelId],
    scheduledFor: TODAY,
    ...dueOn(OVERDUE),
  });
  const tennisHelpers = await addItem("Book helpers", {
    parentId: tennis.id,
    labelIds: [callsLabelId],
    scheduledFor: TODAY,
    ...dueOn(OVERDUE),
  });
  const museumConfirm = await addItem("Confirm the date", {
    parentId: museum.id,
    labelIds: [callsLabelId],
    waitingOn: "me",
    waitingNote: "Which hall?",
  });
  const tennisConfirm = await addItem("Confirm the date", {
    parentId: tennis.id,
    labelIds: [callsLabelId],
    waitingOn: "me",
    waitingNote: "Indoor or outdoor?",
  });
  const museumOffer = await addItem("Send offer", { parentId: museum.id });
  const tennisOffer = await addItem("Send offer", { parentId: tennis.id });
  await api.updateItem(museumOffer.id, { completedAt: `${TODAY}T09:00:00.000Z` });
  await api.updateItem(tennisOffer.id, { completedAt: `${TODAY}T09:05:00.000Z` });

  return {
    museum,
    tennis,
    museumHelpers,
    tennisHelpers,
    museumConfirm,
    tennisConfirm,
    museumOffer,
    tennisOffer,
  };
}

function SpaceScreen(props: { initialView: string; onOpenItem: (itemId: string) => void }) {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const entry = data?.spaces.find(({ space }) => space.id === cateringId);
  return (
    data &&
    entry && (
      <SpaceView
        entry={entry}
        spaces={data.spaces}
        labels={data.labels}
        initialView={props.initialView}
        onOpenItem={props.onOpenItem}
      />
    )
  );
}

describe("Subtasks show their parent and Space filters/search find them (#146)", () => {
  it("shows clickable parent badges and accessible names on Today, and preserves the badge across mutations", async () => {
    const { museum, tennis, museumHelpers } = await seedTwoEvents();
    const longEvent = await addItem(LONG_PARENT_TITLE);
    await addItem("Order napkins", { parentId: longEvent.id, scheduledFor: TODAY });

    const onOpenItem = vi.fn();
    function Screen() {
      const { data } = useQuery({
        queryKey: queryKeys.bootstrap(TODAY),
        queryFn: () => api.getBootstrap(TODAY),
      });
      const mod = data?.modules.find((m) => m.manifest.id === "today");
      return data && mod ? (
        <TodayView bootstrap={data} moduleState={mod} onOpenItem={onOpenItem} />
      ) : null;
    }

    showAt("/today", <Screen />);
    const planRegion = within(await screen.findByRole("region", { name: "Plan for today" }));
    const needsRegion = within(screen.getByRole("region", { name: "Needs me" }));

    // Parent badges replace generic "Subtask"
    expect(planRegion.queryByText("Subtask")).toBeNull();
    const museumBadge = planRegion.getByRole("button", { name: "↳ Museum event" });
    const tennisBadge = planRegion.getByRole("button", { name: "↳ Tennis club event" });
    const longBadge = planRegion.getByRole("button", { name: `↳ ${LONG_PARENT_TITLE}` });
    expect(longBadge.getAttribute("title")).toBe(LONG_PARENT_TITLE);

    // Clicking the parent badge opens the parent item (not the subtask)
    fireEvent.click(museumBadge);
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    expect(onOpenItem).toHaveBeenLastCalledWith(museum.id);
    fireEvent.click(tennisBadge);
    expect(onOpenItem).toHaveBeenLastCalledWith(tennis.id);

    // Screen readers hear the parent with the title
    expect(
      planRegion.getByRole("button", { name: "Book helpers, part of Museum event" }),
    ).toBeTruthy();
    expect(
      planRegion.getByRole("button", { name: "Book helpers, part of Tennis club event" }),
    ).toBeTruthy();
    expect(
      needsRegion.getByRole("button", { name: "Confirm the date, part of Museum event" }),
    ).toBeTruthy();
    expect(
      needsRegion.getByRole("button", { name: "Confirm the date, part of Tennis club event" }),
    ).toBeTruthy();

    // Mutating a subtask keeps "↳ Museum event" instead of reverting to "Subtask"
    const museumRow = planRegion
      .getByRole("button", { name: "Book helpers, part of Museum event" })
      .closest<HTMLElement>("[data-kb-item-id]");
    expect(museumRow?.dataset.kbItemId).toBe(museumHelpers.id);
    fireEvent.click(
      within(museumRow as HTMLElement).getByRole("button", {
        name: 'Mark "Book helpers" as complete',
      }),
    );
    await waitFor(() =>
      expect(planRegion.getByRole("button", { name: "↳ Museum event" })).toBeTruthy(),
    );
    expect(planRegion.queryByText("Subtask")).toBeNull();
  });

  it("shows clickable parent badges in Views filtered by a label", async () => {
    const { museum, tennis } = await seedTwoEvents();
    const { smartView } = await api.createSmartView({
      name: "Calls",
      filter: {
        labelId: callsLabelId,
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
      },
    });
    const bootstrap = await api.getBootstrap(TODAY);
    const onOpenItem = vi.fn();

    showAt(
      `/views?view=${smartView.id}`,
      <ViewsPage
        bootstrap={bootstrap}
        initialViewId={smartView.id}
        onSelectViewId={() => {}}
        onOpenItem={onOpenItem}
      />,
    );

    await screen.findByRole("button", { name: "Book helpers, part of Museum event" });
    expect(
      screen.getByRole("button", { name: "Book helpers, part of Tennis club event" }),
    ).toBeTruthy();
    const museumBadges = screen.getAllByRole("button", { name: "↳ Museum event" });
    const tennisBadges = screen.getAllByRole("button", { name: "↳ Tennis club event" });
    expect(museumBadges).toHaveLength(2);
    expect(tennisBadges).toHaveLength(2);
    fireEvent.click(museumBadges[0] as HTMLElement);
    expect(onOpenItem).toHaveBeenCalledWith(museum.id);
    fireEvent.click(tennisBadges[0] as HTMLElement);
    expect(onOpenItem).toHaveBeenCalledWith(tennis.id);
  });

  it("shows parent names in Weekly review done list, Calendar tooltips, ⌘K search, and History", async () => {
    const { museumHelpers, tennisHelpers } = await seedTwoEvents();

    // 1. Weekly review: done list shows "Send offer · Museum event" & "Send offer · Tennis club event"
    const bootstrap = await api.getBootstrap(TODAY);
    const reviewOnOpen = vi.fn();
    showAt(
      "/review",
      <WeeklyReviewPage
        bootstrap={bootstrap}
        week="this"
        onChangeWeek={() => {}}
        onOpenItem={reviewOnOpen}
      />,
    );
    const doneRegion = within(await screen.findByRole("region", { name: "Done this week" }));
    expect(
      doneRegion.getByRole("button", { name: "Send offer, part of Museum event" }),
    ).toBeTruthy();
    expect(
      doneRegion.getByRole("button", { name: "Send offer, part of Tennis club event" }),
    ).toBeTruthy();
    expect(doneRegion.getAllByText("Catering · Today")).toHaveLength(2);

    // 2. Calendar tooltip shows "Book helpers · Museum event · Catering" without nested buttons
    cleanup();
    const calMod = bootstrap.modules.find((m) => m.manifest.id === "calendar");
    if (!calMod) throw new Error("Calendar module missing");
    showAt(
      "/calendar",
      <CalendarView bootstrap={bootstrap} moduleState={calMod} onOpenItem={() => {}} />,
    );
    const museumCalBtn = await screen.findByRole("button", {
      name: "Book helpers, part of Museum event",
    });
    const tennisCalBtn = screen.getByRole("button", {
      name: "Book helpers, part of Tennis club event",
    });
    expect(museumCalBtn.getAttribute("title")).toBe("Book helpers · Museum event · Catering");
    expect(tennisCalBtn.getAttribute("title")).toBe("Book helpers · Tennis club event · Catering");
    expect(
      screen
        .getByRole("button", { name: "Book helpers, part of Museum event, overdue" })
        .getAttribute("title"),
    ).toBe("Book helpers · Museum event · Catering · due on this day");
    expect(museumCalBtn.querySelector("button")).toBeNull();

    // 3. ⌘K search puts parent next to title while keeping Space in the right column
    cleanup();
    await openFrame("/today");
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const searchInput = await screen.findByRole("combobox");
    fireEvent.change(searchInput, { target: { value: "helpers" } });
    const foundGroup = await screen.findByRole("group", { name: "Items, pages and habits" });
    const museumOpt = await within(foundGroup).findByRole("option", {
      name: /Book helpers, part of Museum event/,
    });
    const tennisOpt = within(foundGroup).getByRole("option", {
      name: /Book helpers, part of Tennis club event/,
    });
    // Space stays its own right-hand column ("Catering"), separate from the parent next to the title
    expect(within(museumOpt).getByText("Catering")).toBeTruthy();
    expect(within(tennisOpt).getByText("Catering")).toBeTruthy();
    expect(within(museumOpt).getByText(/Museum event/)).toBeTruthy();
    expect(within(tennisOpt).getByText(/Tennis club event/)).toBeTruthy();

    // 4. History shows parent title on subtask updates
    cleanup();
    await api.updateItem(museumHelpers.id, { priority: "high" });
    await api.updateItem(tennisHelpers.id, { priority: "urgent" });
    showAt("/activity", <HistoryView modules={bootstrap.modules} />);
    const updatedBookHelpers = await screen.findAllByText('Changed "Book helpers"');
    const rows = updatedBookHelpers.map((el) => el.closest("li")?.textContent ?? "");
    expect(rows.some((text) => text.includes("Museum event"))).toBe(true);
    expect(rows.some((text) => text.includes("Tennis club event"))).toBe(true);
  });

  it("includes matching subtasks on Space filter/search in List & Table, keeps status-only & Kanban top-level, and matches Space Overview numbers", async () => {
    const { museum, tennis, museumHelpers, tennisHelpers, museumConfirm, tennisConfirm } =
      await seedTwoEvents();
    const onOpenItem = vi.fn();

    // 1. Space Overview numbers include subtasks in Overdue, keep Todo top-level, and open exact items
    showAt("/s/catering", <SpaceScreen initialView="overview" onOpenItem={onOpenItem} />);
    await screen.findByRole("button", { name: "Overview", pressed: true });
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    const itemsRegion = within(screen.getByRole("region", { name: "Items" }));
    expect(itemsRegion.getByText("2 open items (with their subtasks):")).toBeTruthy();
    expect(itemsRegion.getByRole("button", { name: "Todo 2" })).toBeTruthy();
    expect(itemsRegion.getByRole("button", { name: "Overdue 2" })).toBeTruthy();

    // Space Overview "In the last 7 days" shows parent names on finished subtasks
    const last7Region = within(screen.getByRole("region", { name: "In the last 7 days" }));
    expect(
      last7Region.getByRole("button", { name: "Send offer, part of Museum event" }),
    ).toBeTruthy();
    expect(
      last7Region.getByRole("button", { name: "Send offer, part of Tennis club event" }),
    ).toBeTruthy();

    // Clicking "Overdue 2" opens List with both overdue "Book helpers" subtasks
    fireEvent.click(itemsRegion.getByRole("button", { name: "Overdue 2" }));
    await screen.findByRole("button", { name: "List", pressed: true });
    await waitFor(() =>
      expect(shownItems().sort()).toEqual([museumHelpers.id, tennisHelpers.id].sort()),
    );
    expect(screen.getByRole("button", { name: "↳ Museum event" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "↳ Tennis club event" })).toBeTruthy();

    // Clear filters -> List returns to top-level events only (no subtasks)
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(shownItems().sort()).toEqual([museum.id, tennis.id].sort()));

    // Hiding completed alone does NOT pull in subtasks
    fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    const filterDialog = screen.getByRole("dialog", { name: "Filter items" });
    fireEvent.click(within(filterDialog).getByRole("switch", { name: "Show completed" }));
    await waitFor(() => expect(shownItems().sort()).toEqual([museum.id, tennis.id].sort()));

    // Status filter alone does NOT pull in subtasks
    fireEvent.click(within(filterDialog).getByRole("switch", { name: "Show completed" }));
    fireEvent.click(within(filterDialog).getByRole("button", { name: "Todo" }));
    await waitFor(() => expect(shownItems().sort()).toEqual([museum.id, tennis.id].sort()));
    fireEvent.click(within(filterDialog).getByRole("button", { name: "Todo" }));

    // Label filter ("calls") in List finds all 4 matching subtasks
    fireEvent.click(within(filterDialog).getByRole("button", { name: "calls" }));
    await waitFor(() =>
      expect(shownItems().sort()).toEqual(
        [museumHelpers.id, tennisHelpers.id, museumConfirm.id, tennisConfirm.id].sort(),
      ),
    );

    // Table view with the same label filter ALSO includes subtasks with plain-text badges (no button)
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    await screen.findByRole("button", { name: "Table", pressed: true });
    await waitFor(() =>
      expect(shownItems().sort()).toEqual(
        [museumHelpers.id, tennisHelpers.id, museumConfirm.id, tennisConfirm.id].sort(),
      ),
    );
    expect(screen.getAllByText("↳ Museum event").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "↳ Museum event" })).toBeNull();

    // Kanban board with the same filter stays top-level cards only (0 top-level items have "calls")
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    await screen.findByRole("button", { name: "Board", pressed: true });
    await waitFor(() => expect(screen.queryByText("Book helpers")).toBeNull());

    // Text search ("helpers") in List finds both "Book helpers" subtasks
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    await screen.findByRole("button", { name: "List", pressed: true });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(shownItems().sort()).toEqual([museum.id, tennis.id].sort()));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search items" }), {
      target: { value: "helpers" },
    });
    await waitFor(() =>
      expect(shownItems().sort()).toEqual([museumHelpers.id, tennisHelpers.id].sort()),
    );
  });
});

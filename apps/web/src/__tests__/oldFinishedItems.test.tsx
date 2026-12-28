import { shiftDateKey } from "@b4work/contracts/date";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenItem } from "../item/OpenItem.tsx";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

function localNoonIso(dateKey: string): string {
  const [y = 2026, m = 1, d = 1] = dateKey.split("-").map(Number);
  return new Date(y, m - 1, d, 12, 0, 0).toISOString();
}

let server: RealServer;
let spaceId: string;
let doneStatusId: string;
let febItemId: string;

/** Seeds a long-lived Space with 25 open and 500 finished items. */
async function seedLongLivedSpace() {
  const { space, statuses } = await api.createSpace({ name: "Catering", template: "project" });
  spaceId = space.id;
  const todoId = statuses.find((s) => s.group === "todo")?.id as string;
  doneStatusId = statuses.find((s) => s.group === "done")?.id as string;

  const toSeed: Array<{ title: string; statusId: string; completedAt?: string }> = [];

  // 25 open items
  for (let i = 1; i <= 25; i += 1) {
    toSeed.push({ title: `Open catering job ${i}`, statusId: todoId });
  }

  // 15 finished within the last 14 days (TODAY is 2026-12-22, so cutoff is 2026-12-08)
  for (let i = 1; i <= 15; i += 1) {
    const day = shiftDateKey(TODAY, -(i % 10)); // Dec 13..Dec 22
    toSeed.push({ title: `Recent event ${i}`, statusId: todoId, completedAt: localNoonIso(day) });
  }

  // 1 named February item so we can verify "Done Feb 12" everywhere
  const febIndex = toSeed.length;
  toSeed.push({
    title: "Museum winter gala",
    statusId: todoId,
    completedAt: localNoonIso("2026-02-12"),
  });

  // 484 more older finished items across the year (total 500 finished: 15 recent + 485 older)
  for (let i = 1; i <= 484; i += 1) {
    const day =
      i <= 30
        ? "2026-12-01" // older than 2 weeks, within 1 month
        : i <= 180
          ? "2026-10-15" // 1..3 months ago
          : "2026-05-10"; // > 3 months ago
    toSeed.push({ title: `Older event ${i}`, statusId: todoId, completedAt: localNoonIso(day) });
  }

  const ids = server.seedItems(spaceId, toSeed);
  febItemId = ids[febIndex] as string;
}

function SpaceScreen(props: { initialView?: string; onOpenItem?: (id: string) => void }) {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const entry = data?.spaces.find(({ space }) => space.id === spaceId);
  return (
    data &&
    entry && (
      <SpaceView
        entry={entry}
        spaces={data.spaces}
        labels={data.labels}
        initialView={props.initialView ?? "list"}
        onOpenItem={props.onOpenItem ?? (() => {})}
      />
    )
  );
}

function ItemDetailScreen(props: { itemId: string }) {
  const bootstrap = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const detail = useQuery({
    queryKey: queryKeys.item(props.itemId),
    queryFn: () => api.getItem(props.itemId),
  });
  if (!bootstrap.data || !detail.data) return null;
  return (
    <OpenItem
      detail={detail.data}
      bootstrap={bootstrap.data}
      onOpenItem={() => {}}
      onClose={() => {}}
    />
  );
}

function ArchivedViewsScreen() {
  const bootstrap = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  if (!bootstrap.data) return null;
  return (
    <ViewsPage bootstrap={bootstrap.data} initialViewId="builtin:archived" onOpenItem={() => {}} />
  );
}

beforeEach(async () => {
  server = await startServer();
  await seedLongLivedSpace();
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

describe("Long-lived Space with 25 open and 500 finished items (#145)", () => {
  it("shows open and done counts, hides the pagination bar, keeps Done to the last two weeks across List, Schedule, Board, and Table, and shows Done dates", async () => {
    showAt("/s/catering", <SpaceScreen initialView="list" />);

    await screen.findByText("Open catering job 1");
    // Top right counts open first, then finished next to it
    expect(screen.getByText("25 open · 500 done")).toBeTruthy();
    // No "Showing 200 of 525 items" bar because no open items are missing
    expect(screen.queryByText(/Showing \d+ of \d+ items/)).toBeNull();

    // Done starts collapsed with total 500; expanding shows the 15 recent ones with Done dates + "485 done before December 8 · Show"
    const doneSection = screen.getByRole("region", { name: "Done" });
    expect(within(doneSection).getByRole("heading", { level: 2 }).textContent).toBe("Done500");
    fireEvent.click(within(doneSection).getByRole("button", { name: /^Done/ }));

    await within(doneSection).findByText("Recent event 1");
    expect(within(doneSection).queryByText("Museum winter gala")).toBeNull();
    expect(within(doneSection).getAllByText(/^Done (today|yesterday|Dec \d+)$/).length).toBe(15);
    expect(within(doneSection).getByText("485 done before December 8")).toBeTruthy();

    // Grouped by Schedule: the line belongs inside "Done earlier"
    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "schedule" } });
    const doneEarlier = screen.getByRole("region", { name: "Done earlier" });
    fireEvent.click(within(doneEarlier).getByRole("button", { name: /^Done earlier/ }));
    expect(within(doneEarlier).getByText("485 done before December 8")).toBeTruthy();

    // Grouped by Priority and Waiting on (#45 + #145): older finished items stay inside the collapsed Done section
    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "priority" } });
    const priorityDone = screen.getByRole("region", { name: "Done" });
    expect(within(priorityDone).getByRole("heading", { level: 2 }).textContent).toBe("Done500");
    fireEvent.click(within(priorityDone).getByRole("button", { name: /^Done/ }));
    expect(within(priorityDone).getByText("485 done before December 8")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "waitingOn" } });
    const waitingDone = screen.getByRole("region", { name: "Done" });
    expect(within(waitingDone).getByRole("heading", { level: 2 }).textContent).toBe("Done500");
    fireEvent.click(within(waitingDone).getByRole("button", { name: /^Done/ }));
    expect(within(waitingDone).getByText("485 done before December 8")).toBeTruthy();

    // Switch back to Status and check Board view
    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "status" } });
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    const doneCol = await screen.findByRole("region", { name: "Done column" });
    expect(within(doneCol).getByText("500")).toBeTruthy();
    expect(within(doneCol).queryByText(/of 500/)).toBeNull();
    expect(within(doneCol).getByText("485 done before December 8")).toBeTruthy();
    expect(within(doneCol).getByRole("button", { name: "Actions for Done" })).toBeTruthy();
    expect(within(doneCol).getAllByText(/^Done (today|yesterday|Dec \d+)$/).length).toBeGreaterThan(
      0,
    );
    expect(screen.queryByText(/Showing \d+ of \d+ items/)).toBeNull();

    // Switch to Table view
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    await screen.findByText("485 done before December 8");
    expect(screen.queryByText(/Showing \d+ of \d+ items/)).toBeNull();

    // Clicking Show reveals older finished items without raising a top "Showing 200 of 525" bar
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(screen.queryByText("485 done before December 8")).toBeNull());
    // Switch back to List: all 25 open items are loaded, so still no top bar
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    await screen.findByText("Open catering job 1");
    expect(screen.queryByText(/Showing \d+ of \d+ items/)).toBeNull();
  });

  it("returns all finished items on search, Status: Done filter, and clicking Done 500 on Overview", async () => {
    showAt("/s/catering", <SpaceScreen initialView="overview" />);

    const itemsRegion = await screen.findByRole("region", { name: "Items" });
    // Click "Done 500" on Overview -> opens List with all 500 done items (no 2-week cutoff)
    fireEvent.click(within(itemsRegion).getByRole("button", { name: "Done 500" }));
    await screen.findByRole("button", { name: "List", pressed: true });
    await screen.findByText("500 done");
    expect(screen.queryByText(/done before/)).toBeNull();
    expect(screen.queryByText(/Showing \d+ of \d+ items/)).toBeNull();

    // Clear filter -> back to default 2-week window, then search for February item
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await screen.findByText("25 open · 500 done");

    fireEvent.change(screen.getByLabelText("Search items"), { target: { value: "Museum winter" } });
    await screen.findByText("Museum winter gala");
    expect(screen.getByText("Done Feb 12")).toBeTruthy();
    expect(screen.getByText("1 done")).toBeTruthy();
  });

  it("shows a Done field in the open item and Done Feb 12 next to Archived in Views > Archived", async () => {
    // 1. Open item panel shows Done field with the day it was finished
    showAt("/s/catering", <ItemDetailScreen itemId={febItemId} />);
    const doneDate = await screen.findByText(/Feb 12/);
    expect(doneDate.closest(".group\\/field")?.textContent).toMatch(/^Done.*Feb 12$/);
    cleanup();

    // 2. Archive the February item and verify Views > Archived shows "Done Feb 12" next to Archived
    await api.updateItem(febItemId, { archivedAt: localNoonIso(TODAY) });
    showAt("/views", <ArchivedViewsScreen />);
    await screen.findByText("Museum winter gala");
    expect(screen.getByText("Done Feb 12")).toBeTruthy();
    expect(screen.getByText(/Archived .*Dec 22/)).toBeTruthy();
  });

  it("archives >200 older finished items in one step from the Done status menu with Markdown notice and 1-click Undo", async () => {
    // Configure a Markdown folder so the dialog displays the Write files note
    server.setVaultMirrorDir("/Users/alex/Documents/B4Work-Vault");

    showAt("/s/catering", <SpaceScreen initialView="list" />);
    await screen.findByText("25 open · 500 done");

    // Open Done status menu -> Archive what is done…
    fireEvent.click(screen.getByRole("button", { name: "Actions for Done" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive what is done…" }));

    const dialog = await screen.findByRole("dialog", { name: "Archive what is done" });
    await within(dialog).findByText("Older than a week");
    expect(within(dialog).getByText("Older than a month")).toBeTruthy();
    expect(within(dialog).getByText("Older than three months")).toBeTruthy();
    expect(within(dialog).getByText("All")).toBeTruthy();
    expect(within(dialog).getByText("500 items")).toBeTruthy();
    expect(
      within(dialog).getByText(/Archived items leave your Markdown folder with the next/i),
    ).toBeTruthy();

    // Default choice is "Older than a month" (455 items: 1 Feb + 150 Oct + 304 May -> >200!)
    const archiveBtn = within(dialog).getByRole("button", { name: /^Archive 455 items$/ });
    fireEvent.click(archiveBtn);

    await screen.findByText("Archived 455 items");
    await screen.findByText("25 open · 45 done");
    expect(
      (await api.listItems({ spaceId, statusId: [doneStatusId], archivedOnly: true, limit: 1 }))
        .total,
    ).toBe(455);

    // One-click Undo restores all 455 items
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText("25 open · 500 done");
    expect(
      (await api.listItems({ spaceId, statusId: [doneStatusId], archivedOnly: true, limit: 1 }))
        .total,
    ).toBe(0);
  });
});

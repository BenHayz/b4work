import type { CreateItemInput } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { StatusesSection } from "../space-settings/StatusesSection.tsx";
import { TODAY } from "./fixtures.tsx";
import { openPanel } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let spaceId: string;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  spaceId = (await api.createSpace({ name: "Platform", template: "project" })).space.id;
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId, ...input })).item;

function SpaceScreen(props: { onOpenItem?: (itemId: string) => void }) {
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
        initialView="list"
        onOpenItem={props.onOpenItem ?? (() => {})}
      />
    )
  );
}

describe("Unlimited-depth indented Outline view & top-to-bottom customizable nested items", () => {
  it("expands arbitrary levels, adds a nested child inline, indents/outdents with Option+Arrows, and focuses a branch", async () => {
    const l1 = await addItem("Initiative", { position: "a0" });
    const l2 = await addItem("Feature", { parentId: l1.id });
    const l3 = await addItem("Story", { parentId: l2.id });
    const l4 = await addItem("Task", { parentId: l3.id });
    const secondRoot = await addItem("Sibling root", { position: "a1" });

    showAt("/s/platform", <SpaceScreen />);

    // Switch List Group by -> Outline
    const groupSelect = await screen.findByLabelText("Group by");
    fireEvent.change(groupSelect, { target: { value: "outline" } });

    await screen.findByRole("button", { name: "Initiative" });
    expect(screen.getByRole("button", { name: "Sibling root" })).toBeTruthy();

    // Expand recursively down to Level 4
    fireEvent.click(screen.getByRole("button", { name: 'Expand children of "Initiative"' }));
    await screen.findByRole("button", { name: "Feature" });
    fireEvent.click(screen.getByRole("button", { name: 'Expand children of "Feature"' }));
    await screen.findByRole("button", { name: "Story" });
    fireEvent.click(screen.getByRole("button", { name: 'Expand children of "Story"' }));
    const taskBtn = await screen.findByRole("button", { name: "Task" });
    expect(taskBtn.closest("[data-outline-depth]")?.getAttribute("data-outline-depth")).toBe("3");

    // Add a 5th-level child inline under Task
    fireEvent.click(screen.getByRole("button", { name: 'Add child to "Task"' }));
    const addChildInput = await screen.findByLabelText("Add child to Task");
    fireEvent.change(addChildInput, { target: { value: "Deep subtask" } });
    fireEvent.submit(addChildInput.closest("form") as HTMLFormElement);

    const deepBtn = await screen.findByRole("button", { name: "Deep subtask" });
    expect(deepBtn.closest("[data-outline-depth]")?.getAttribute("data-outline-depth")).toBe("4");

    // Keyboard indent (Option+ArrowRight) on "Sibling root" nests it under "Initiative"
    const siblingBtn = screen.getByRole("button", { name: "Sibling root" });
    fireEvent.keyDown(siblingBtn, { key: "ArrowRight", altKey: true });
    await waitFor(async () => {
      const updated = (await api.getItem(secondRoot.id)).item;
      expect(updated.parentId).toBe(l1.id);
    });
    await waitFor(() => {
      const movedRow = screen
        .getByRole("button", { name: "Sibling root" })
        .closest("[data-outline-depth]");
      expect(movedRow?.getAttribute("data-outline-depth")).toBe("1");
    });

    // Keyboard outdent (Option+ArrowLeft) moves "Sibling root" back to top level
    fireEvent.keyDown(screen.getByRole("button", { name: "Sibling root" }), {
      key: "ArrowLeft",
      altKey: true,
    });
    await waitFor(async () => {
      const updated = (await api.getItem(secondRoot.id)).item;
      expect(updated.parentId).toBeNull();
    });

    // Focus into a nested branch ("Story") and return to full outline
    fireEvent.click(screen.getByRole("button", { name: 'Actions for "Story"' }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Focus on this branch" }));
    const branchNav = await screen.findByRole("navigation", { name: "Focused branch" });
    expect(await within(branchNav).findByRole("button", { name: "Initiative" })).toBeTruthy();
    expect(within(branchNav).getByRole("button", { name: "Feature" })).toBeTruthy();
    expect(within(branchNav).getByRole("button", { name: "Story" })).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Task" })
        .closest("[data-outline-depth]")
        ?.getAttribute("data-outline-depth"),
    ).toBe("0");

    fireEvent.click(within(branchNav).getByRole("button", { name: "All items" }));
    await screen.findByRole("button", { name: "Initiative" });
    expect(l4.id).toBeTruthy();
  });

  it("shows full ancestor breadcrumbs, reparents via Parent picker, and enables full Space statuses on nested items", async () => {
    const qaStatus = (
      await api.createStatus({
        spaceId,
        name: "In QA",
        group: "in_progress",
        color: "#8b5cf6",
      })
    ).status;
    await api.createFieldDefinition({
      spaceId,
      label: "Team",
      type: "text",
      options: [],
    });

    const a = await addItem("Root A");
    const b = await addItem("Branch B", { parentId: a.id });
    const c = await addItem("Leaf C", { parentId: b.id });
    const otherRoot = await addItem("Root D");

    // Toggle "Nested items use this Space's statuses" in Space Settings -> Statuses
    function SettingsScreen() {
      const { data } = useQuery({
        queryKey: queryKeys.bootstrap(TODAY),
        queryFn: () => api.getBootstrap(TODAY),
      });
      const entry = data?.spaces.find(({ space }) => space.id === spaceId);
      return data && entry ? (
        <StatusesSection entry={entry} labels={data.labels} onDeleted={() => {}} />
      ) : null;
    }

    showAt("/s/platform/settings/statuses", <SettingsScreen />);
    const toggle = await screen.findByRole("switch", {
      name: "Nested items use this Space's statuses",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
    cleanup();

    // Open Leaf C in the item panel: shows full ancestor breadcrumbs, full Space status "In QA", and custom field "Team"
    await openPanel(c.id);
    const breadcrumb = await screen.findByRole("navigation", { name: "Parent items" });
    expect(within(breadcrumb).getByRole("button", { name: "Root A" })).toBeTruthy();
    expect(within(breadcrumb).getByRole("button", { name: "Branch B" })).toBeTruthy();

    // Full Space status "In QA" is directly selectable on the nested item
    const statusSelect = screen.getByLabelText("Status") as HTMLSelectElement;
    expect(Array.from(statusSelect.options).some((o) => o.text === "In QA")).toBe(true);
    fireEvent.change(statusSelect, { target: { value: qaStatus.id } });
    await waitFor(async () => {
      expect((await api.getItem(c.id)).item.statusId).toBe(qaStatus.id);
    });

    // Custom field "Team" shows directly on the nested item when full statuses are enabled
    expect(screen.getByLabelText("Team")).toBeTruthy();

    // Reparent Leaf C under Root D via the Part of button
    fireEvent.click(screen.getByLabelText("Part of"));
    const dialog = await screen.findByRole("dialog", { name: "Move under another item" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Root D" }));
    await waitFor(async () => {
      expect((await api.getItem(c.id)).item.parentId).toBe(otherRoot.id);
    });
  });
});

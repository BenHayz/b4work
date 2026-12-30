// @vitest-environment happy-dom
import type { Item, Label, SpaceWithMeta } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { UniversalBulkBar } from "../shell/UniversalBulkBar.tsx";

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

function makeSpace(id: string, name: string, slug: string): SpaceWithMeta {
  return {
    space: {
      id,
      slug,
      name,
      description: "",
      icon: "folder",
      color: "#6366f1",
      template: "project",
      repoPath: null,
      position: 0,
      settings: {},
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    },
    statuses: [
      {
        id: `${id}-todo`,
        spaceId: id,
        group: "todo",
        name: "Todo",
        color: "#6366f1",
        position: 0,
        isDefault: true,
      },
      {
        id: `${id}-done`,
        spaceId: id,
        group: "done",
        name: "Done",
        color: "#22c55e",
        position: 1,
        isDefault: false,
      },
    ],
    fieldDefinitions: [],
    itemCount: 0,
    modules: [
      {
        manifest: {
          id: "calendar",
          name: "Calendar",
          shortDescription: "Calendar",
          description: "Calendar",
          category: "planning",
          scope: "both",
          icon: "calendar",
          version: "1.0.0",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: "Calendar",
          spaceViews: ["calendar"],
        },
        globalMode: "enabled",
        globalEnabled: true,
        spaceOverride: null,
        effectiveEnabled: true,
        settings: {},
      },
    ],
  };
}

function makeItem(overrides: Partial<Item> & { id: string; title: string }): Item {
  return {
    spaceId: "space-default",
    listId: "list-default",
    cycleId: null,
    type: "task",
    description: "",
    statusId: null,
    priority: "none",
    labelIds: [],
    blockedByIds: [],
    waitingOn: null,
    waitingNote: null,
    agentRef: null,
    repeatRule: null,
    scheduledFor: null,
    dueAt: null,
    estimatedMinutes: null,
    daySlot: null,
    parentId: null,
    position: "a0",
    fields: {},
    meta: {},
    source: "user",
    externalRef: null,
    version: 1,
    completedAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Wave 20 (v1.3.0) Web Unit Suite", () => {
  it("Wave 20B: UniversalBulkBar guards cross-Space status/labels, supports Archived Restore, and preserves non-date waitingOn under one shared batchId", async () => {
    const spaceA = makeSpace("sp-a", "Work", "work");
    const spaceB = makeSpace("sp-b", "Home", "home");
    const labels: Label[] = [
      {
        id: "lbl-global",
        spaceId: null,
        name: "Focus",
        color: "#6366f1",
        deletedAt: null,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
      {
        id: "lbl-space-a",
        spaceId: "sp-a",
        name: "WorkOnly",
        color: "#22c55e",
        deletedAt: null,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    ];

    const bulkSpy = vi
      .spyOn(api, "bulkUpdateItems")
      .mockResolvedValue({ batchId: "b-1", updatedCount: 1 });

    const onClear = vi.fn();
    const itemDate = makeItem({
      id: "it-1",
      title: "Deferred Later",
      spaceId: "sp-a",
      waitingOn: "date",
    });
    const itemMe = makeItem({
      id: "it-2",
      title: "Needs Me",
      spaceId: "sp-b",
      waitingOn: "me",
    });

    // 1. Multi-Space selection: hides Status & Cycle, filters Add label to global-only!
    renderWithQuery(
      <UniversalBulkBar
        selectedItems={[itemDate, itemMe]}
        spaces={[spaceA, spaceB]}
        labels={labels}
        agentsEnabled={true}
        todayEnabled={true}
        onClear={onClear}
      />,
    );
    expect(screen.queryByLabelText("Bulk set status")).toBeNull();
    expect(screen.queryByLabelText("Bulk set cycle")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Bulk add label" }));
    const labelOptions = within(screen.getByRole("listbox", { name: "Bulk add label" }))
      .getAllByRole("option")
      .map((o) => o.textContent?.trim());
    expect(labelOptions).toContain("Focus");
    expect(labelOptions).not.toContain("WorkOnly");
    fireEvent.keyDown(document, { key: "Escape" });

    // Scheduling Today sends one atomic bulkUpdateItems call (core clears waitingOn="date" while keeping waitingOn="me")
    fireEvent.click(screen.getByRole("button", { name: "Bulk set schedule" }));
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Bulk set schedule" })).getByRole("option", {
        name: "Today",
      }),
    );
    await waitFor(() => expect(bulkSpy).toHaveBeenCalledTimes(1));
    const [call1] = bulkSpy.mock.calls;
    expect(call1?.[0]?.ids).toEqual(["it-1", "it-2"]);
    expect(call1?.[0]?.patch?.waitingOn).toBeUndefined();
    expect(call1?.[0]?.patch?.scheduledFor).toBeTruthy();
    expect(call1?.[1]?.batchId).toBeTruthy();

    cleanup();
    bulkSpy.mockClear();

    // 2. Archived lens renders Restore button and calls archivedAt: null
    const archivedItem = makeItem({
      id: "it-arch",
      title: "Old Task",
      archivedAt: "2026-12-20T00:00:00.000Z",
    });
    renderWithQuery(
      <UniversalBulkBar
        selectedItems={[archivedItem]}
        spaces={[spaceA]}
        labels={labels}
        isArchivedContext={true}
        onClear={onClear}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore 1 selected items" }));
    await waitFor(() => expect(bulkSpy).toHaveBeenCalledTimes(1));
    expect(bulkSpy.mock.calls[0]?.[0]).toEqual({
      ids: ["it-arch"],
      patch: { archivedAt: null },
    });
  });
});

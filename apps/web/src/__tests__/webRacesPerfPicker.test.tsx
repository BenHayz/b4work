import type { HabitWithProgress, Item, Proposal, SmartView } from "@b4work/contracts";
import { EMPTY_SMART_VIEW_FILTER } from "@b4work/contracts/smartViews";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LabelsField } from "../item/LabelsField.tsx";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import * as groupDrag from "../lib/useGroupDrag.ts";
import type { ItemActions } from "../lib/useItemActions.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { useListKeyboardNav } from "../lib/useListKeyboardNav.ts";
import { useApprovals } from "../modules/agents/useApprovals.ts";
import { AddItemForm } from "../modules/board/AddItemForm.tsx";
import BoardKanbanView from "../modules/board/BoardKanbanView.tsx";
import BoardListView from "../modules/board/BoardListView.tsx";
import { periodOf } from "../modules/calendar/days.ts";
import { SmallCalendar } from "../modules/calendar/SmallCalendar.tsx";
import { HabitsScreen } from "../modules/habits/HabitsView.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";
import { CaptureForm } from "../ui/CaptureForm.tsx";
import { ItemPicker } from "../ui/ItemPicker.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import { itemPage, makeBootstrap, makeItem, makeSpace, show, TODAY } from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHabitEntry(id: string, title: string, position: string): HabitWithProgress {
  return {
    habit: {
      id,
      spaceId: "space-default",
      title,
      description: "",
      targetPerWeek: 5,
      targetHistory: [],
      breaks: [],
      dailyTarget: null,
      unit: "",
      color: "#6366f1",
      position,
      archivedAt: null,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:00:00.000Z",
      deletedAt: null,
    },
    completedToday: false,
    completedThisWeek: 0,
    targetThisWeek: 5,
    daysToSpare: 2,
    onBreak: false,
    activeBreak: null,
    weeksInARow: 0,
    mostWeeksInARow: 0,
    totalCompletions: 0,
    recentDays: [{ dateKey: TODAY, completed: false }],
  };
}

function makeStubActions(): ItemActions {
  return {
    todayKey: TODAY,
    change: () => {},
    toggleDone: () => {},
    acceptWork: () => {},
    schedule: () => {},
    scheduleToday: () => {},
    scheduleTomorrow: () => {},
    unschedule: () => {},
    moveToLater: () => {},
    moveToSpace: () => {},
    makeStandalone: () => {},
    setParent: () => {},
    setStatus: () => {},
    archive: () => {},
    restore: () => {},
    skip: () => {},
    remove: () => {},
    setPriority: () => {},
    startFocus: () => {},
  };
}

function makeProposal(id: string, title = id): Proposal {
  return {
    id,
    spaceId: null,
    threadId: null,
    kind: "command",
    commandId: "items.update",
    title,
    payload: {},
    status: "pending",
    requestedBy: "codex",
    resolvedBy: null,
    idempotencyKey: null,
    tainted: false,
    result: null,
    error: null,
    createdAt: "2026-12-22T10:00:00.000Z",
    resolvedAt: null,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetItemMutationStateForTests();
  resetShortcutStateForTests();
});

describe("Serialized optimistic reorders and surgical rollback", () => {
  it("serializes rapid habit reorders, narrows invalidation, and rolls back only order on the captured pageKey without clobbering check-offs", async () => {
    const entries = [
      makeHabitEntry("h1", "Walk", "a0"),
      makeHabitEntry("h2", "Read", "a1"),
      makeHabitEntry("h3", "Stretch", "a2"),
    ];
    const refetchDef = deferred<{ habits: HabitWithProgress[] }>();
    vi.spyOn(api, "listHabits")
      .mockResolvedValueOnce({ habits: entries })
      .mockImplementation(() => refetchDef.promise);

    const call1 = deferred<{ habits: HabitWithProgress["habit"][] }>();
    const call2 = deferred<{ habits: HabitWithProgress["habit"][] }>();
    const calls: string[][] = [];
    vi.spyOn(api, "reorderHabits").mockImplementation((input) => {
      calls.push([...input.ids]);
      return calls.length === 1 ? call1.promise : call2.promise;
    });

    const { client, rerender } = show(
      <HabitsScreen heading="Habits" spaces={[]} isOnWithoutSpace={true} />,
    );
    await screen.findByText("Walk");

    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    // Trigger two rapid moves on Walk: first down to index 1, then down to index 2 while call1 is in flight
    fireEvent.click(screen.getByRole("button", { name: 'Actions for "Walk"' }));
    fireEvent.click(within(screen.getByRole("menu")).getByText("Move down"));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual(["h2", "h1", "h3"]);

    fireEvent.click(screen.getByRole("button", { name: 'Actions for "Walk"' }));
    fireEvent.click(within(screen.getByRole("menu")).getByText("Move down"));

    // Second reorder MUST wait for first due to scope serialization
    expect(calls).toHaveLength(1);

    // Resolve first reorder -> pending is still 1, so NO invalidation yet; second reorder starts
    await act(async () => {
      call1.resolve({ habits: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(["h2", "h3", "h1"]);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Simulate a concurrent check-off on h1 AND switching spaceId while call2 is still in flight
    const originalPageKey = queryKeys.habitsPage(TODAY, undefined);
    client.setQueryData<{ habits: HabitWithProgress[] }>(originalPageKey, (cur) =>
      cur
        ? {
            habits: cur.habits.map((entry) =>
              entry.habit.id === "h1" ? { ...entry, completedToday: true } : entry,
            ),
          }
        : cur,
    );
    const spaceKey = queryKeys.habitsPage(TODAY, "other-space");
    client.setQueryData<{ habits: HabitWithProgress[] }>(spaceKey, {
      habits: [makeHabitEntry("s1", "Space habit", "a0")],
    });
    rerender(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <HabitsScreen
            heading="Habits"
            spaceId="other-space"
            spaces={[]}
            isOnWithoutSpace={true}
          />
        </ToastProvider>
      </QueryClientProvider>,
    );

    // Fail call2 -> rolls back ONLY ordering on originalPageKey to last confirmed [h2, h1, h3],
    // keeps h1's concurrent completedToday: true, never touches spaceKey, and invalidates only narrowed prefixes
    await act(async () => {
      call2.reject(new Error("boom"));
      await Promise.resolve();
    });

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled());
    const afterOriginal = client.getQueryData<{ habits: HabitWithProgress[] }>(originalPageKey);
    expect(afterOriginal?.habits.map(({ habit }) => habit.id)).toEqual(["h2", "h1", "h3"]);
    expect(afterOriginal?.habits.find(({ habit }) => habit.id === "h1")?.completedToday).toBe(true);
    const afterOther = client.getQueryData<{ habits: HabitWithProgress[] }>(spaceKey);
    expect(afterOther?.habits.map(({ habit }) => habit.id)).toEqual(["s1"]);

    const invalidatedPrefixes = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: readonly unknown[] })?.queryKey,
    );
    expect(invalidatedPrefixes).toEqual([
      queryKeys.habitsPrefix,
      queryKeys.todayPrefix,
      queryKeys.spaceOverviewPrefix,
    ]);
  });

  it("serializes BoardKanbanView drags, suppresses mid-drag invalidation, and rolls back only the failed card without clobbering concurrent edits", async () => {
    const space = makeSpace("app", "App");
    const items = [
      makeItem("Card A", { id: "a", spaceId: "app", statusId: "todo", position: "a0" }),
      makeItem("Card B", { id: "b", spaceId: "app", statusId: "todo", position: "a1" }),
      makeItem("Card C", { id: "c", spaceId: "app", statusId: "doing", position: "a0" }),
    ];
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage(items));

    let capturedDrop: ((id: string, groupId: string, index: number) => void) | null = null;
    const realUseGroupDrag = groupDrag.useGroupDrag;
    vi.spyOn(groupDrag, "useGroupDrag").mockImplementation((opts) => {
      capturedDrop = opts.onDrop;
      return realUseGroupDrag(opts);
    });

    const call1 = deferred<{ items: Item[] }>();
    const call2 = deferred<{ items: Item[] }>();
    const moveBatches: Array<Array<{ id: string; statusId: string }>> = [];
    vi.spyOn(api, "reorderItems").mockImplementation((input) => {
      moveBatches.push(input.moves.map((m) => ({ id: m.id, statusId: m.statusId ?? "" })));
      return moveBatches.length === 1 ? call1.promise : call2.promise;
    });

    const { client } = show(<SpaceView entry={space} initialView="kanban" onOpenItem={() => {}} />);
    await screen.findByText("Card A");
    expect(capturedDrop).not.toBeNull();

    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    // Drag 1: Card A -> doing
    act(() => {
      capturedDrop?.("a", "doing", 0);
    });
    await waitFor(() => expect(moveBatches).toHaveLength(1));
    expect(moveBatches[0]?.[0]).toMatchObject({ id: "a", statusId: "doing" });

    // Drag 2 while Drag 1 is still in flight: Card B -> done
    act(() => {
      capturedDrop?.("b", "done", 0);
    });
    // Serialized: Drag 2 must not start until Drag 1 finishes
    expect(moveBatches).toHaveLength(1);

    // Concurrent SSE / edit updates Card C's title while drags are in flight
    client.setQueriesData(
      { queryKey: queryKeys.spaceItems("app") },
      (page: { items: Item[] } | undefined) =>
        page
          ? {
              ...page,
              items: page.items.map((it) =>
                it.id === "c" ? { ...it, title: "Card C (edited via SSE)" } : it,
              ),
            }
          : page,
    );

    // Drag 1 fails -> Card A rolls back to todo, Card B stays optimistically in done, Card C keeps SSE title,
    // and NO mid-drag invalidation occurs while Drag 2 is still pending!
    await act(async () => {
      call1.reject(new Error("server error"));
      await Promise.resolve();
    });
    await waitFor(() => expect(moveBatches).toHaveLength(2));
    expect(invalidateSpy).not.toHaveBeenCalled();

    const pagesDuringDrag2 = client.getQueriesData<{ items: Item[] }>({
      queryKey: queryKeys.spaceItems("app"),
    });
    const currentItems = pagesDuringDrag2.flatMap(([, page]) => page?.items ?? []);
    expect(currentItems.find((it) => it.id === "a")?.statusId).toBe("todo");
    expect(currentItems.find((it) => it.id === "b")?.statusId).toBe("done");
    expect(currentItems.find((it) => it.id === "c")?.title).toBe("Card C (edited via SSE)");

    // Drag 2 succeeds -> pending hits 0 -> NOW workspace queries invalidate
    await act(async () => {
      call2.resolve({ items: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled());
  });

  it("serializes SubtaskChecklist reorders, delays invalidation until settled, and preserves concurrent ItemDetail edits on rollback", async () => {
    const parent = makeItem("Parent", { id: "p1", spaceId: "app" });
    const s1 = makeItem("Sub 1", {
      id: "s1",
      parentId: "p1",
      spaceId: "app",
      siblingPosition: "a0",
    });
    const s2 = makeItem("Sub 2", {
      id: "s2",
      parentId: "p1",
      spaceId: "app",
      siblingPosition: "a1",
    });
    const s3 = makeItem("Sub 3", {
      id: "s3",
      parentId: "p1",
      spaceId: "app",
      siblingPosition: "a2",
    });

    type Detail = Awaited<ReturnType<typeof api.getItem>>;
    const detail: Detail = {
      item: parent,
      parent: null,
      subtasks: [s1, s2, s3],
      subtaskCounts: {},
      comments: [],
      linkedPages: [],
      blockedBy: [],
      blocking: [],
    };
    const detailRefetch = deferred<Detail>();
    vi.spyOn(api, "getItem")
      .mockResolvedValueOnce(detail)
      .mockImplementation(() => detailRefetch.promise);

    const call1 = deferred<{ items: Item[] }>();
    const call2 = deferred<{ items: Item[] }>();
    const moveBatches: string[][] = [];
    vi.spyOn(api, "reorderItems").mockImplementation((input) => {
      moveBatches.push(input.moves.map((m) => m.id));
      return moveBatches.length === 1 ? call1.promise : call2.promise;
    });

    const { client } = show(<SubtaskChecklist parentItem={parent} onOpenItem={() => {}} />);
    const sub1Btn = await screen.findByRole("button", { name: "Sub 1" });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    // Alt+ArrowDown twice on Sub 1 -> queues two serialized reorders
    fireEvent.keyDown(sub1Btn, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(moveBatches).toHaveLength(1));

    const sub1BtnAfterFirst = screen.getByRole("button", { name: "Sub 1" });
    fireEvent.keyDown(sub1BtnAfterFirst, { key: "ArrowDown", altKey: true });
    expect(moveBatches).toHaveLength(1);

    // Concurrent edit to parent item title & comments while reorders are in flight
    client.setQueryData<Detail>(queryKeys.item("p1"), (cur) =>
      cur
        ? {
            ...cur,
            item: { ...cur.item, title: "Parent (edited)" },
            comments: [
              {
                id: "c1",
                itemId: "p1",
                actorType: "user",
                actorId: "me",
                kind: "note",
                body: "New note",
                threadId: null,
                deletedAt: null,
                editedAt: null,
                createdAt: "2026-12-22T10:00:00.000Z",
                updatedAt: "2026-12-22T10:00:00.000Z",
              },
            ],
          }
        : cur,
    );

    // Resolve first reorder -> pending is still 1 so NO invalidation yet; second starts
    await act(async () => {
      call1.resolve({ items: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(moveBatches).toHaveLength(2));
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Fail second reorder -> restores subtasks to confirmed order [s2, s1, s3] WITHOUT clobbering item/comments!
    await act(async () => {
      call2.reject(new Error("failed"));
      await Promise.resolve();
    });
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled());
    const after = client.getQueryData<Detail>(queryKeys.item("p1"));
    expect(after?.subtasks.map((s) => s.id)).toEqual(["s2", "s1", "s3"]);
    expect(after?.item.title).toBe("Parent (edited)");
    expect(after?.comments).toHaveLength(1);
  });

  it("serializes ViewsPage saveOrderMutation so rapid Group by + Sort by clicks never revert out of order", async () => {
    const view: SmartView = {
      id: "v1",
      name: "My View",
      icon: "filter",
      color: "#6366f1",
      filter: { ...EMPTY_SMART_VIEW_FILTER },
      groupBy: "none",
      sortBy: null,
      sortDir: "asc",
      createdAt: "2026-12-20T09:00:00.000Z",
      updatedAt: "2026-12-20T09:00:00.000Z",
    };
    const items = [makeItem("Alpha", { priority: "low" }), makeItem("Beta", { priority: "high" })];
    vi.spyOn(api, "runSmartView").mockResolvedValue({
      viewId: "v1",
      name: "My View",
      builtin: false,
      missingSpace: false,
      ...itemPage(items),
      activeBlockerCounts: {},
    });
    vi.spyOn(api, "listSmartViews").mockResolvedValue({ smartViews: [view] });

    const call1 = deferred<{ smartView: SmartView }>();
    const call2 = deferred<{ smartView: SmartView }>();
    const patches: Array<Record<string, unknown>> = [];
    vi.spyOn(api, "updateSmartView").mockImplementation((_id, patch) => {
      patches.push({ ...patch });
      return patches.length === 1 ? call1.promise : call2.promise;
    });

    const { client } = show(
      <ViewsPage
        bootstrap={makeBootstrap({ spaces: [makeSpace("app", "App")], smartViews: [view] })}
        initialViewId="v1"
        onSelectViewId={() => {}}
        onOpenItem={() => {}}
      />,
    );
    await screen.findByText("Alpha");

    const cancelSpy = vi.spyOn(client, "cancelQueries");

    // Rapid Group by -> priority, then Sort by -> title
    fireEvent.change(screen.getByLabelText("Group view items by"), {
      target: { value: "priority" },
    });
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: queryKeys.smartViews() });

    fireEvent.change(screen.getByLabelText("Sort view items by"), { target: { value: "title" } });
    // Serialized: call2 must wait until call1 resolves
    expect(patches).toHaveLength(1);

    // Resolve call1 with older snapshot (sortBy still null) -> MUST NOT revert optimistic sortBy: "title"!
    await act(async () => {
      call1.resolve({ smartView: { ...view, groupBy: "priority", sortBy: null, sortDir: "asc" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(patches).toHaveLength(2));
    expect((screen.getByLabelText("Sort view items by") as HTMLSelectElement).value).toBe("title");

    // Resolve call2 -> both groupBy and sortBy are preserved
    await act(async () => {
      call2.resolve({
        smartView: { ...view, groupBy: "priority", sortBy: "title", sortDir: "asc" },
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      const cached = client
        .getQueryData<{ smartViews: SmartView[] }>(queryKeys.smartViews())
        ?.smartViews.find((v) => v.id === "v1");
      expect(cached).toMatchObject({ groupBy: "priority", sortBy: "title", sortDir: "asc" });
    });
  });
});

describe("Synchronous double-submit and approval race guards", () => {
  it("guards useApprovals against synchronous double-approve, approve-vs-reject race, and double approveHarmless", async () => {
    const p1 = makeProposal("p1", "Raise priority");
    const p2 = makeProposal("p2", "Add tag");
    vi.spyOn(api, "listProposals").mockResolvedValue({
      proposals: [p1, p2],
      diffs: {},
      harmlessIds: ["p1", "p2"],
    });

    const approveDef = deferred<{ proposal: Proposal; result: unknown; batchId: string }>();
    const approveSpy = vi.spyOn(api, "approveProposal").mockReturnValue(approveDef.promise);
    const rejectSpy = vi
      .spyOn(api, "rejectProposal")
      .mockResolvedValue({ proposal: { ...p1, status: "rejected" } });
    const approveSafeDef = deferred<{
      batchId: string | null;
      executed: Proposal[];
      failed: Array<{ id: string; error: string }>;
      skipped: Array<{ id: string; reason: string }>;
    }>();
    const approveSafeSpy = vi
      .spyOn(api, "approveSafeProposals")
      .mockReturnValue(approveSafeDef.promise);

    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ToastProvider>{children}</ToastProvider>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useApprovals(), { wrapper });
    await waitFor(() => expect(result.current.isLoaded).toBe(true));

    // Rapid double-approve + immediate reject in the same synchronous tick -> only 1 approve POST
    act(() => {
      result.current.approve(p1);
      result.current.approve(p1);
      result.current.reject(p1);
    });
    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1));
    expect(rejectSpy).toHaveBeenCalledTimes(0);

    // Finish first approval and advance past PAUSE_MS
    await act(async () => {
      approveDef.resolve({ proposal: { ...p1, status: "executed" }, result: {}, batchId: "b1" });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.isBusy).toBe(false));
    now += 1000;

    // Rapid double approveHarmless -> only 1 approve-safe POST
    act(() => {
      result.current.approveHarmless();
      result.current.approveHarmless();
    });
    await waitFor(() => expect(approveSafeSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      approveSafeDef.resolve({ batchId: "b2", executed: [p1, p2], failed: [], skipped: [] });
      await Promise.resolve();
    });
  });

  it("blocks synchronous double-submit and disables submit buttons across SubtaskChecklist, LabelsField, AddCardForm, InlineAdd, AddItemForm, and CaptureForm", async () => {
    const space = makeSpace("app", "App");
    const item = makeItem("Host", { id: "host", spaceId: "app", statusId: "todo" });

    // 1. SubtaskChecklist
    const subDef = deferred<{ item: Item }>();
    const createItemSpy = vi.spyOn(api, "createItem").mockReturnValue(subDef.promise);
    vi.spyOn(api, "getItem").mockResolvedValue({
      item,
      parent: null,
      subtasks: [],
      subtaskCounts: {},
      comments: [],
      linkedPages: [],
      blockedBy: [],
      blocking: [],
    });
    show(<SubtaskChecklist parentItem={item} onOpenItem={() => {}} />);
    const subInput = await screen.findByLabelText("Add subtask to Host");
    const subForm = subInput.closest("form") as HTMLFormElement;
    const subBtn = within(subForm).getByRole<HTMLButtonElement>("button", { name: "Add" });
    fireEvent.change(subInput, { target: { value: "Buy milk" } });
    act(() => {
      fireEvent.submit(subForm);
      fireEvent.submit(subForm);
    });
    await waitFor(() => expect(createItemSpy).toHaveBeenCalledTimes(1));
    expect(subBtn.disabled).toBe(true);
    await act(async () => {
      subDef.resolve({ item: makeItem("Buy milk", { parentId: "host" }) });
      await Promise.resolve();
    });
    cleanup();
    createItemSpy.mockReset();

    // 2. LabelsField
    const labelDef = deferred<{
      label: {
        id: string;
        spaceId: string | null;
        name: string;
        color: string;
        createdAt: string;
        updatedAt: string;
        deletedAt: string | null;
      };
    }>();
    const createLabelSpy = vi.spyOn(api, "createLabel").mockReturnValue(labelDef.promise);
    show(
      <LabelsField
        item={item}
        place={{
          entry: space,
          hasAgents: false,
          hasPages: false,
          hasToday: true,
          lists: [],
          cycles: [],
          branch: null,
        }}
        bootstrap={makeBootstrap({ spaces: [space] })}
        actions={makeStubActions()}
        opensItself={true}
        save={async () => {}}
      />,
    );
    const labelInput = screen.getByLabelText("Find or add a label");
    fireEvent.change(labelInput, { target: { value: "urgent-fix" } });
    const addLabelBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Add “urgent-fix”" });
    act(() => {
      fireEvent.click(addLabelBtn);
      fireEvent.click(addLabelBtn);
      fireEvent.keyDown(labelInput, { key: "Enter" });
    });
    await waitFor(() => expect(createLabelSpy).toHaveBeenCalledTimes(1));
    await act(async () => {
      labelDef.resolve({
        label: {
          id: "lbl-1",
          spaceId: "app",
          name: "urgent-fix",
          color: "#f97316",
          createdAt: "2026-12-22T09:00:00.000Z",
          updatedAt: "2026-12-22T09:00:00.000Z",
          deletedAt: null,
        },
      });
      await Promise.resolve();
    });
    cleanup();

    // 3. AddCardForm (BoardKanbanView)
    const cardDef = deferred<{ item: Item }>();
    createItemSpy.mockReturnValue(cardDef.promise);
    show(
      <BoardKanbanView
        space={space}
        items={[]}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        onOpenItem={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add card to Todo" }));
    const cardInput = screen.getByLabelText("New card in Todo");
    const cardForm = cardInput.closest("form") as HTMLFormElement;
    const cardBtn = within(cardForm).getByRole<HTMLButtonElement>("button", { name: "Add" });
    fireEvent.change(cardInput, { target: { value: "Ship release" } });
    act(() => {
      fireEvent.submit(cardForm);
      fireEvent.submit(cardForm);
    });
    await waitFor(() => expect(createItemSpy).toHaveBeenCalledTimes(1));
    expect(cardBtn.disabled).toBe(true);
    await act(async () => {
      cardDef.resolve({ item: makeItem("Ship release", { spaceId: "app", statusId: "todo" }) });
      await Promise.resolve();
    });
    cleanup();
    createItemSpy.mockReset();

    // 4. InlineAdd (BoardListView)
    const inlineDef = deferred<{ item: Item }>();
    createItemSpy.mockReturnValue(inlineDef.promise);
    show(
      <BoardListView
        space={space}
        items={[item]}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        onOpenItem={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add item to Items" }));
    const inlineInput = screen.getByLabelText("New item in Items");
    const inlineForm = inlineInput.closest("form") as HTMLFormElement;
    const inlineBtn = within(inlineForm).getByRole<HTMLButtonElement>("button", { name: "Add" });
    fireEvent.change(inlineInput, { target: { value: "Draft docs" } });
    act(() => {
      fireEvent.submit(inlineForm);
      fireEvent.submit(inlineForm);
    });
    await waitFor(() => expect(createItemSpy).toHaveBeenCalledTimes(1));
    expect(inlineBtn.disabled).toBe(true);
    await act(async () => {
      inlineDef.resolve({ item: makeItem("Draft docs", { spaceId: "app", statusId: "todo" }) });
      await Promise.resolve();
    });
    cleanup();
    createItemSpy.mockReset();

    // 5. AddItemForm
    const addFormDef = deferred<{ item: Item }>();
    createItemSpy.mockReturnValue(addFormDef.promise);
    show(<AddItemForm entry={space} labels={[]} agentsEnabled={false} />);
    const addFormInput = screen.getByLabelText("Add item to App");
    const addFormEl = addFormInput.closest("form") as HTMLFormElement;
    const addFormBtn = within(addFormEl).getByRole<HTMLButtonElement>("button", {
      name: "Add item",
    });
    fireEvent.change(addFormInput, { target: { value: "Fix bug" } });
    act(() => {
      fireEvent.submit(addFormEl);
      fireEvent.submit(addFormEl);
    });
    await waitFor(() => expect(createItemSpy).toHaveBeenCalledTimes(1));
    expect(addFormBtn.disabled).toBe(true);
    await act(async () => {
      addFormDef.resolve({ item: makeItem("Fix bug", { spaceId: "app" }) });
      await Promise.resolve();
    });
    cleanup();
    createItemSpy.mockReset();

    // 6. CaptureForm
    const capDef = deferred<{ item: Item }>();
    createItemSpy.mockReturnValue(capDef.promise);
    show(
      <CaptureForm
        bootstrap={makeBootstrap({ spaces: [space] })}
        label="Quick capture"
        placeholder="Capture..."
        submitLabel="Save"
        toItem={(parsed) => ({ title: parsed.title, type: "task", spaceId: null })}
        describeOtherPlace={() => null}
      />,
    );
    const capInput = screen.getByLabelText("Quick capture");
    const capForm = capInput.closest("form") as HTMLFormElement;
    const capBtn = within(capForm).getByRole<HTMLButtonElement>("button", { name: "Save" });
    fireEvent.change(capInput, { target: { value: "Call plumber" } });
    act(() => {
      fireEvent.submit(capForm);
      fireEvent.submit(capForm);
    });
    await waitFor(() => expect(createItemSpy).toHaveBeenCalledTimes(1));
    expect(capBtn.disabled).toBe(true);
    await act(async () => {
      capDef.resolve({ item: makeItem("Call plumber") });
      await Promise.resolve();
    });
  });
});

describe("Keyboard nav O(1) DOM lookup and Board memoization", () => {
  it("uses document.querySelector instead of querySelectorAll in useListKeyboardNav and handles missing CSS.escape safely", () => {
    const items = [makeItem("First", { id: "123-first" }), makeItem("Second", { id: 'quote"id' })];

    function ListHost() {
      const { focusedId } = useListKeyboardNav({ items, onOpen: () => {} });
      return (
        <div>
          {items.map((it) => (
            <div
              key={it.id}
              data-kb-item-id={it.id}
              data-kb-focused={focusedId === it.id ? "true" : undefined}
            >
              <button type="button" data-kb-item-trigger="">
                {it.title}
              </button>
            </div>
          ))}
        </div>
      );
    }

    render(<ListHost />);
    const qsaSpy = vi.spyOn(document, "querySelectorAll");
    const qsSpy = vi.spyOn(document, "querySelector");

    // Normal ID with leading digit -> direct O(1) querySelector, zero querySelectorAll scans
    fireEvent.keyDown(window, { key: "j" });
    expect(qsSpy).toHaveBeenCalled();
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe("First");

    // Also works safely when CSS.escape is absent (both normal IDs and IDs containing quotes)
    vi.stubGlobal("CSS", undefined);
    fireEvent.keyDown(window, { key: "j" });
    expect(document.activeElement?.textContent).toBe("Second");
    fireEvent.keyDown(window, { key: "k" });
    expect(document.activeElement?.textContent).toBe("First");
  });

  it("does not loop SortableBridge state updates on re-renders when sortable state is unchanged", async () => {
    const space = makeSpace("app", "App");
    const items = [
      makeItem("Card 1", { id: "c1", spaceId: "app", statusId: "todo", position: "a0" }),
      makeItem("Card 2", { id: "c2", spaceId: "app", statusId: "todo", position: "a1" }),
    ];
    let renders = 0;
    function Host() {
      const [, setTick] = useState(0);
      renders += 1;
      return (
        <>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Rerender
          </button>
          <BoardKanbanView
            space={space}
            items={items}
            subtaskCounts={{}}
            customFieldsEnabled={false}
            onOpenItem={() => {}}
          />
        </>
      );
    }
    show(<Host />);
    await screen.findByText("Card 1");
    const before = renders;
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(renders).toBe(before + 1);
  });
});

describe("SubtaskChecklist inline rename focus and IME composition", () => {
  it("restores focus on Enter/Escape, never steals focus on blur, and ignores IME composing keys", async () => {
    const parent = makeItem("Parent", { id: "p1", spaceId: "app" });
    const sub = makeItem("Initial title", { id: "s1", parentId: "p1", spaceId: "app" });

    vi.spyOn(api, "getItem").mockResolvedValue({
      item: parent,
      parent: null,
      subtasks: [sub],
      subtaskCounts: {},
      comments: [],
      linkedPages: [],
      blockedBy: [],
      blocking: [],
    });
    const updateSpy = vi
      .spyOn(api, "updateItem")
      .mockImplementation(async (_id, patch) => ({ item: { ...sub, ...patch } }));

    // Flush requestAnimationFrame deterministically
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const flushRaf = () => {
      while (rafCallbacks.length > 0) {
        const cb = rafCallbacks.shift();
        cb?.(performance.now());
      }
    };

    show(
      <div>
        <button type="button">Outside target</button>
        <SubtaskChecklist parentItem={parent} onOpenItem={() => {}} />
      </div>,
    );
    await screen.findByRole("button", { name: "Initial title" });
    const outsideBtn = screen.getByRole("button", { name: "Outside target" });

    // 1. IME composing Enter and Escape must NOT commit or cancel rename
    fireEvent.click(screen.getByRole("button", { name: 'Rename "Initial title"' }));
    const editInput1 = screen.getByLabelText('Edit title for "Initial title"');
    fireEvent.change(editInput1, { target: { value: "Composing text" } });
    fireEvent.keyDown(editInput1, { key: "Enter", isComposing: true });
    fireEvent.keyDown(editInput1, { key: "Escape", isComposing: true });
    expect(screen.getByLabelText('Edit title for "Initial title"')).toBeTruthy();
    expect(updateSpy).not.toHaveBeenCalled();

    // 2. Pressing Escape restores focus to the subtask title button
    fireEvent.keyDown(editInput1, { key: "Escape" });
    act(() => flushRaf());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Initial title" }));

    // 3. Pressing Enter commits and restores focus to the subtask title button
    fireEvent.click(screen.getByRole("button", { name: 'Rename "Initial title"' }));
    const editInput2 = screen.getByLabelText('Edit title for "Initial title"');
    fireEvent.change(editInput2, { target: { value: "Renamed via key" } });
    fireEvent.keyDown(editInput2, { key: "Enter" });
    act(() => flushRaf());
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("s1", { title: "Renamed via key" }, undefined),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('[data-subtask-id="s1"] [data-subtask-title]'),
      ),
    );

    // 4. Blurring to an outside button MUST commit WITHOUT stealing focus back!
    fireEvent.click(screen.getByRole("button", { name: /^Rename / }));
    const editInput3 = screen.getByLabelText(/^Edit title for /);
    fireEvent.change(editInput3, { target: { value: "Renamed via blur" } });
    act(() => {
      outsideBtn.focus();
      fireEvent.blur(editInput3);
      flushRaf();
    });
    expect(document.activeElement).toBe(outsideBtn);
    expect(rafCallbacks).toHaveLength(0);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("s1", { title: "Renamed via blur" }, undefined),
    );
  });
});

describe("SmallCalendar and ItemPicker blocked unscheduled items & parent search preservation", () => {
  it("shows blocked unscheduled items in SmallCalendar picker using ItemPicker's own activeBlockerCounts", async () => {
    const blockedUnscheduled = makeItem("Blocked unscheduled", {
      id: "blocked-1",
      spaceId: "app",
      scheduledFor: null,
    });
    const unblockedUnscheduled = makeItem("Ready unscheduled", {
      id: "ready-1",
      spaceId: "app",
      scheduledFor: null,
    });
    vi.spyOn(api, "listItems").mockResolvedValue({
      ...itemPage([blockedUnscheduled, unblockedUnscheduled]),
      activeBlockerCounts: { "blocked-1": 2 },
    });

    const space = makeSpace("app", "App");
    const period = periodOf("month", TODAY);

    show(
      <SmallCalendar
        period={period}
        dateKey={TODAY}
        onShowDay={() => {}}
        days={new Map()}
        context={{
          todayKey: TODAY,
          actions: makeStubActions(),
          index: {
            spaceById: new Map([[space.space.id, space]]),
            labelById: new Map(),
            canceledStatusIds: new Set(),
          },
          hidesSpaces: true,
          hasDayPages: true,
          canFocus: true,
          dailyCapacityMinutes: null,
          adding: {
            draft: null,
            setDraft: () => {},
            entry: space,
            read: () => ({
              title: "",
              hasMetadata: false,
              warnings: [],
              links: [],
              labelIds: [],
              labelNames: [],
            }),
            shows: () => true,
          },
          onOpenItem: () => {},
        }}
        // Scheduled-items blocker map intentionally omits unscheduled item "blocked-1"
        activeBlockerCounts={{}}
        params={{ spaceId: "app" }}
        // Simulates Space "Blocked" filter: only items with activeBlockerCounts[id] > 0 pass
        isShown={(item, blockerCounts) => (blockerCounts[item.id] ?? 0) > 0}
        noneToPlan="No items without a day match the filters."
        onPlan={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pick items for today" }));
    await screen.findByText("Blocked unscheduled");
    expect(screen.queryByText("Ready unscheduled")).toBeNull();
  });

  it("preserves parent Space titleContains in ItemPicker when picker search is empty", async () => {
    const listSpy = vi
      .spyOn(api, "listItems")
      .mockResolvedValue(itemPage([makeItem("Plumbing quote", { id: "q1", spaceId: "app" })]));

    show(
      <ItemPicker
        label="Items to add"
        searchLabel="Search items"
        params={{ spaceId: "app", titleContains: "plumbing", unscheduled: true }}
        canAdd={() => true}
        addButtons={() => <button type="button">Add</button>}
        emptyText="None"
        noMatchText="No match"
        actions={makeStubActions()}
        labelById={new Map()}
        onOpenItem={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByText("Plumbing quote");
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        spaceId: "app",
        titleContains: "plumbing",
        unscheduled: true,
        includeCompleted: false,
        urgentFirst: true,
      }),
    );
  });
});

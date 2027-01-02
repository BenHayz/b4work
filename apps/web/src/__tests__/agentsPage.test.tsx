import type {
  AgentBatchSummary,
  BootstrapPayload,
  Item,
  Proposal,
  ProposalDiffSummary,
  StandingOrder,
  UpdateItemInput,
} from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { useLiveSync } from "../lib/useLiveSync.ts";
import AgentsView from "../modules/agents/AgentsView.tsx";
import SpaceAgentsView from "../modules/agents/SpaceAgentsView.tsx";
import { itemPage, makeBootstrap, makeItem, makeSpace, show } from "./fixtures.tsx";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => navigate,
}));

/** What Codex wants to do. The title is also the id. */
const makeRequest = (title: string, overrides: Partial<Proposal> = {}): Proposal => ({
  id: title,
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
  ...overrides,
});

const makeRule = (id: string, overrides: Partial<StandingOrder> = {}): StandingOrder => ({
  id,
  name: id,
  enabled: true,
  commandId: "items.create",
  spaceId: null,
  actorId: null,
  maxPerHour: 20,
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:00:00.000Z",
  ...overrides,
});

const makeBatch = (summary: string): AgentBatchSummary => ({
  batchId: summary,
  actorType: "agent",
  actorId: "codex",
  threadId: null,
  eventCount: 1,
  undoableCount: 1,
  redoableCount: 0,
  isFullyUndone: false,
  summary,
  firstCreatedAt: "2026-12-22T09:00:00.000Z",
  lastCreatedAt: "2026-12-22T09:00:00.000Z",
  events: [],
});

const raisePriority: ProposalDiffSummary = {
  entityType: "item",
  entityId: "roof",
  entityTitle: "Fix the roof",
  action: "update",
  fields: [{ field: "priority", label: "Priority", before: "low", after: "high" }],
};

const deleteTwo: ProposalDiffSummary = {
  entityType: "item",
  entityId: null,
  entityTitle: "2 items",
  action: "delete",
  fields: [],
  affected: {
    label: "Deletes 2 items",
    total: 2,
    items: [
      { id: "certificates", title: "Renew certificates", context: "Work · scheduled today" },
      { id: "invoices", title: "Send invoices", context: "Work · due 2026-12-24" },
    ],
  },
};

const website = makeSpace("site", "Website");
const bootstrap = makeBootstrap({ spaces: [website] });

describe("the Agents page", () => {
  let requests: Proposal[];
  let diffs: Record<string, ProposalDiffSummary>;
  let harmlessIds: string[];
  let items: Item[];
  let rules: StandingOrder[];
  let batches: AgentBatchSummary[];
  let now: number;

  beforeEach(() => {
    requests = [];
    diffs = {};
    harmlessIds = [];
    items = [];
    rules = [];
    batches = [makeBatch("Added the invoices")];
    now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const answer = (id: string, status: Proposal["status"]): Proposal => {
      requests = requests.map((request) => (request.id === id ? { ...request, status } : request));
      harmlessIds = harmlessIds.filter((harmlessId) => harmlessId !== id);
      return requests.find((request) => request.id === id) as Proposal;
    };
    vi.spyOn(api, "listProposals").mockImplementation(async () => ({
      proposals: requests,
      diffs,
      harmlessIds,
    }));
    vi.spyOn(api, "approveProposal").mockImplementation(async (id) => ({
      proposal: answer(id, "executed"),
      result: {},
      batchId: `approving ${id}`,
    }));
    vi.spyOn(api, "rejectProposal").mockImplementation(async (id) => ({
      proposal: answer(id, "rejected"),
    }));
    vi.spyOn(api, "listItems").mockImplementation(async (params) =>
      itemPage(items.filter((item) => item.waitingOn === params?.waitingOn)),
    );
    vi.spyOn(api, "listBatches").mockImplementation(async () => ({ batches }));
    vi.spyOn(api, "listStandingOrders").mockImplementation(async () => ({ standingOrders: rules }));
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [{ id: "codex", name: "Codex and ChatGPT", isInstalled: true, status: "none" }],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    });
    vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    navigate.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function showPage(shownBootstrap: BootstrapPayload = bootstrap) {
    const onOpenItem = vi.fn();
    const [moduleState] = shownBootstrap.modules.filter(({ manifest }) => manifest.id === "agents");
    if (!moduleState) throw new Error("There is no such module");
    show(
      <AgentsView bootstrap={shownBootstrap} moduleState={moduleState} onOpenItem={onOpenItem} />,
    );
    return { onOpenItem };
  }

  const card = async (title: string) => within(await screen.findByRole("article", { name: title }));
  const waiting = () =>
    screen.queryAllByRole("article").map((article) => article.getAttribute("aria-label"));
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  /** A new answer doesn't count right after the last one. */
  const waitAMoment = () => {
    now += 1000;
  };

  describe("a request", () => {
    it("says in one sentence what it would really do, and opens the item", async () => {
      requests = [makeRequest("Tidy up a bit", { threadId: "roof-chat" })];
      diffs = { "Tidy up a bit": raisePriority };
      const { onOpenItem } = showPage();

      const request = await card("Tidy up a bit");
      expect(request.getByText(/^Codex · Tue, Dec 22/)).toBeTruthy();
      expect(request.getByText(/^Changes the item/).textContent).toBe(
        "Changes the item Fix the roof",
      );
      expect(request.getByText(/^Priority:/).textContent).toBe("Priority: low → high");
      fireEvent.click(request.getByRole("button", { name: "Fix the roof" }));
      expect(onOpenItem).toHaveBeenCalledWith("roof");
    });

    it("opens a page, and has nothing to open for what isn't there yet", async () => {
      requests = [
        makeRequest("Rewrite", { commandId: "pages.update" }),
        makeRequest("Plan", { commandId: "items.create" }),
      ];
      diffs = {
        Rewrite: { ...raisePriority, entityType: "page", entityId: "notes", entityTitle: "Notes" },
        Plan: { ...raisePriority, action: "create", entityId: null, entityTitle: "Buy tiles" },
      };
      showPage();

      fireEvent.click((await card("Rewrite")).getByRole("button", { name: "Notes" }));
      expect(navigate).toHaveBeenCalledWith({ to: "/pages", search: { page: "notes" } });
      const plan = await card("Plan");
      expect(plan.getByText('Adds the item "Buy tiles"')).toBeTruthy();
      expect(plan.queryByRole("button", { name: "Buy tiles" })).toBeNull();
    });

    it("names each item that it touches, and opens it", async () => {
      requests = [makeRequest("Clean up", { payload: { ids: ["certificates", "invoices"] } })];
      diffs = { "Clean up": deleteTwo };
      const { onOpenItem } = showPage();

      const request = await card("Clean up");
      expect(request.getAllByText("Deletes 2 items")).toHaveLength(1);
      const list = within(request.getByRole("list", { name: "Items affected by Clean up" }));
      expect(list.getByText("Work · scheduled today")).toBeTruthy();
      fireEvent.click(list.getByRole("button", { name: "Send invoices" }));
      expect(onOpenItem).toHaveBeenCalledWith("invoices");
    });

    it("keeps a long list short until asked for all of it", async () => {
      const many = Array.from({ length: 200 }, (_, index) => ({
        id: `task-${index}`,
        title: `Task ${index}`,
        context: "Work",
      }));
      requests = [makeRequest("Clean up")];
      diffs = {
        "Clean up": {
          ...deleteTwo,
          affected: { label: "Removes this label from 205 items", total: 205, items: many },
        },
      };
      showPage();

      const list = within(await screen.findByRole("list", { name: "Items affected by Clean up" }));
      expect(list.getAllByRole("listitem")).toHaveLength(5);
      click("Show 200 of 205");
      expect(list.getAllByRole("listitem")).toHaveLength(200);
      click("Show fewer");
      expect(list.getAllByRole("listitem")).toHaveLength(5);
    });

    it("warns when approving would fail, and when it would change nothing", async () => {
      requests = [makeRequest("Clean up"), makeRequest("Remove it"), makeRequest("Raise it")];
      diffs = {
        "Clean up": {
          ...deleteTwo,
          affected: {
            label: "Deletes 2 items",
            total: 2,
            items: [
              { id: "invoices", title: null, context: null },
              { id: "certificates", title: "Renew certificates", context: "Work" },
            ],
          },
        },
        "Remove it": { ...raisePriority, action: "delete", entityTitle: null },
        "Raise it": { ...raisePriority, fields: [] },
      };
      showPage();

      const cleanUp = await card("Clean up");
      expect(cleanUp.getByText("1 item no longer exists, so approving will fail.")).toBeTruthy();
      expect(
        (await card("Remove it")).getByText("This item no longer exists, so approving will fail."),
      ).toBeTruthy();
      const raiseIt = await card("Raise it");
      expect(raiseIt.getByText("Nothing would change.")).toBeTruthy();
      expect(raiseIt.getByRole("button", { name: "Fix the roof" })).toBeTruthy();
    });

    it("shows all of what the agent sent when the card has only a part of it", async () => {
      const waitingNote = "Asked for a new offer. ".repeat(10);
      requests = [
        makeRequest("Clean up", { payload: { ids: ["certificates", "invoices"] } }),
        makeRequest("Wait for it", { payload: { id: "roof", waitingNote } }),
        makeRequest("Something new", { commandId: "agents.dance" }),
      ];
      diffs = { "Clean up": deleteTwo, "Wait for it": raisePriority };
      showPage();

      // The card has names for these IDs
      const cleanUp = await card("Clean up");
      expect(cleanUp.queryByText("ids")).toBeNull();
      fireEvent.click(cleanUp.getByRole("button", { name: "Show everything: Clean up" }));
      expect(cleanUp.getByText("ids")).toBeTruthy();

      const waitForIt = await card("Wait for it");
      expect(waitForIt.getByText("waitingNote").nextSibling?.textContent).toBe(waitingNote);
      fireEvent.click(waitForIt.getByRole("button", { name: "Show less: Wait for it" }));
      expect(waitForIt.queryByText("waitingNote")).toBeNull();

      const somethingNew = await card("Something new");
      expect(somethingNew.getByText("agents.dance")).toBeTruthy();
      expect(somethingNew.getByRole("button", { name: "Show less: Something new" })).toBeTruthy();
    });

    it("shows honest headlines, consequences, full URLs, and done toasts for archives, moves, and links (#255)", async () => {
      requests = [
        makeRequest("Small corrections", {
          commandId: "items.bulk_update",
          payload: {
            ids: ["t1", "t2"],
            patch: { archivedAt: "2026-12-26T10:00:00.000Z", priority: "high" },
          },
        }),
        makeRequest("Move bench", {
          commandId: "items.update",
          payload: { id: "bench", spaceId: "household" },
        }),
        makeRequest("Add link B", {
          commandId: "items.update",
          payload: {
            id: "invoice",
            addLinks: [{ url: "https://example.com/b", title: "Link B" }],
          },
        }),
        makeRequest("Hidden URL", {
          commandId: "items.update",
          payload: {
            id: "invoice",
            addLinks: [{ url: "https://example.com/short" }],
          },
        }),
      ];
      diffs = {
        "Small corrections": {
          entityType: "item",
          entityId: null,
          entityTitle: "28 items",
          action: "archive",
          fields: [
            { field: "archivedAt", label: "State", before: null, after: "Archived" },
            { field: "priority", label: "Priority", before: null, after: "high" },
          ],
          affected: {
            label: "Archives 28 items, 28 of them open",
            total: 28,
            items: [{ id: "t1", title: "Task 1", context: "Workshop · Todo" }],
          },
        },
        "Move bench": {
          entityType: "item",
          entityId: "bench",
          entityTitle: "Repair the bench",
          action: "update",
          fields: [{ field: "spaceId", label: "Space", before: "Workshop", after: "Household" }],
          affected: {
            label: "Moves 3 subtasks too",
            total: 3,
            items: [
              { id: "s1", title: "Sand top", context: "Workshop · subtask of Repair the bench" },
            ],
          },
          notes: ["The labels “customer” and “urgent parts” stay in Workshop"],
        },
        "Add link B": {
          entityType: "item",
          entityId: "invoice",
          entityTitle: "Pay the invoice",
          action: "update",
          fields: [
            {
              field: "addLinks",
              label: "Link",
              before: null,
              after: "Link B (https://example.com/b)",
            },
          ],
        },
        "Hidden URL": {
          entityType: "item",
          entityId: "invoice",
          entityTitle: "Pay the invoice",
          action: "update",
          fields: [],
        },
      };
      showPage();

      const archive = await card("Small corrections");
      expect(archive.getByText("Archives 28 items, 28 of them open")).toBeTruthy();
      expect(archive.getByText(/^Priority:/).textContent).toBe("Priority: high");
      expect(archive.queryByText(/^State:/)).toBeNull();

      const move = await card("Move bench");
      expect(move.getByText(/^Space:/).textContent).toBe("Space: Workshop → Household");
      expect(
        move.getByText(
          "Moves 3 subtasks too. The labels “customer” and “urgent parts” stay in Workshop",
        ),
      ).toBeTruthy();

      // Full URL is visible on the card under "Link" (not hidden behind Show everything)
      const addLink = await card("Add link B");
      expect(addLink.getByText(/^Link:/).textContent).toBe("Link: Link B (https://example.com/b)");
      expect(addLink.queryByText("addLinks")).toBeNull();

      // A short URL missing from the summary opens Show everything automatically instead of being treated as an ID
      const hiddenUrl = await card("Hidden URL");
      expect(hiddenUrl.getByText("addLinks")).toBeTruthy();

      // Approving the misleadingly titled archive reports what actually happened
      click("Approve: Small corrections");
      await screen.findByText("Archived 28 items");
    });

    it("renders line-by-line folded diffs for multi-hunk page and item note proposals while keeping raw payload behind Show everything (#252)", async () => {
      const logBeforeLines = [
        "Phone of the shop: 0113 496 0099",
        "Door code: ask Robin",
        ...Array.from({ length: 14 }, (_, i) => `Unchanged middle line ${i + 1}`),
        "## 2026-01-10 - Noa",
        "Removed day one.",
        "Removed day two.",
        "Removed day three.",
        "## 2026-01-14 - Robin",
        "Kept day.",
        "## 2026-01-15 - Noa",
        "Removed ending line.",
      ];
      const logBefore = logBeforeLines.join("\n");
      const logAfter = [
        "Phone of the shop: 0113 496 0055",
        "Door code: ask Robin",
        ...Array.from({ length: 14 }, (_, i) => `Unchanged middle line ${i + 1}`),
        "## 2026-01-14 - Robin",
        "Kept day.",
      ].join("\n");

      const vanBefore = [
        "Due 6 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
        "- [ ] Leave the key at the office",
        "The deposit of 200 comes back only with the paper that is in the glove box.",
      ].join("\n");
      const vanAfter = [
        "Due 7 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
      ].join("\n");

      requests = [
        makeRequest("Correct the phone number", {
          commandId: "pages.update",
          payload: { id: "log-a", contentMd: logAfter, mode: "replace", expectedVersion: 1 },
        }),
        makeRequest("The van is due an hour later", {
          commandId: "items.update",
          payload: { id: "van", description: vanAfter },
        }),
      ];
      diffs = {
        "Correct the phone number": {
          entityType: "page",
          entityId: "log-a",
          entityTitle: "Log A",
          action: "update",
          fields: [
            {
              field: "contentMd",
              label: "Content",
              before: null,
              after: "3 places changed, 7 lines removed, 1 added",
            },
          ],
          textDiffs: [
            {
              field: "contentMd",
              label: "Content",
              summary: "3 places changed, 7 lines removed, 1 added",
              before: logBefore,
              after: logAfter,
            },
          ],
        },
        "The van is due an hour later": {
          entityType: "item",
          entityId: "van",
          entityTitle: "Return the van",
          action: "update",
          fields: [
            {
              field: "description",
              label: "Notes",
              before: null,
              after: "2 places changed, 3 lines removed, 1 added",
            },
          ],
          textDiffs: [
            {
              field: "description",
              label: "Notes",
              summary: "2 places changed, 3 lines removed, 1 added",
              before: vanBefore,
              after: vanAfter,
            },
          ],
        },
      };
      showPage();

      // Page proposal: summary visible immediately, long diff starts folded with "Show all changes",
      // unchanged stretch folded, and raw contentMd/expectedVersion tucked behind "Show everything"
      const logCard = await card("Correct the phone number");
      expect(logCard.getByText(/^Content:/).textContent).toBe(
        "Content: 3 places changed, 7 lines removed, 1 added",
      );
      expect(logCard.getByText("Phone of the shop: 0113 496 0099")).toBeTruthy();
      expect(logCard.getByText("Phone of the shop: 0113 496 0055")).toBeTruthy();
      expect(logCard.getByText(/lines without changes/)).toBeTruthy();
      expect(logCard.queryByText("Removed ending line.")).toBeNull();
      expect(logCard.queryByText("contentMd")).toBeNull();
      expect(logCard.queryByText("expectedVersion")).toBeNull();

      // Clicking "Show all changes" reveals the removed ending too
      fireEvent.click(logCard.getByRole("button", { name: "Show all changes" }));
      expect(logCard.getByText("Removed ending line.")).toBeTruthy();
      expect(logCard.getByRole("button", { name: "Show fewer changes" })).toBeTruthy();

      // Raw payload stays hidden until "Show everything" is explicitly clicked
      expect(logCard.queryByText("contentMd")).toBeNull();
      fireEvent.click(
        logCard.getByRole("button", { name: "Show everything: Correct the phone number" }),
      );
      expect(logCard.getByText("contentMd")).toBeTruthy();
      expect(logCard.getByText("expectedVersion")).toBeTruthy();

      // Item notes proposal: shows the removed deposit line immediately, raw description hidden
      const vanCard = await card("The van is due an hour later");
      expect(vanCard.getByText(/^Notes:/).textContent).toBe(
        "Notes: 2 places changed, 3 lines removed, 1 added",
      );
      expect(
        vanCard.getByText(
          "The deposit of 200 comes back only with the paper that is in the glove box.",
        ),
      ).toBeTruthy();
      expect(vanCard.queryByText("description")).toBeNull();
    });

    it("warns on stale pages before clicking Approve and offers Ask the agent to look again (#252)", async () => {
      requests = [
        makeRequest("Update door code", {
          commandId: "pages.update",
          payload: {
            id: "log-a",
            contentMd: "Phone: 0113 496 0099\nDoor code: ask Noa",
            mode: "replace",
            expectedVersion: 1,
          },
        }),
      ];
      diffs = {
        "Update door code": {
          entityType: "page",
          entityId: "log-a",
          entityTitle: "Log A",
          action: "update",
          fields: [],
          stale: true,
        },
      };
      showPage();

      const staleCard = await card("Update door code");
      expect(
        staleCard.getByText(/has changed since the agent read it, so approving will fail\./)
          .textContent,
      ).toBe("Log A has changed since the agent read it, so approving will fail.");
      fireEvent.click(staleCard.getByRole("button", { name: "Log A" }));
      expect(navigate).toHaveBeenCalledWith({ to: "/pages", search: { page: "log-a" } });
      expect(staleCard.queryByRole("button", { name: "Approve: Update door code" })).toBeNull();
      expect(
        staleCard.queryByRole("button", { name: "Auto-approve: Update door code" }),
      ).toBeNull();
      expect(staleCard.queryByText("contentMd")).toBeNull();

      // Clicking "Ask the agent to look again" rejects with the retry reason
      fireEvent.click(
        staleCard.getByRole("button", { name: "Ask the agent to look again: Update door code" }),
      );
      await waitFor(() =>
        expect(api.rejectProposal).toHaveBeenCalledWith(
          "Update door code",
          "Log A has changed since you read it. Read it again, then make your change.",
        ),
      );
      await screen.findByText('Asked the agent to look again at "Update door code"');
    });

    it("refreshes when something that it describes changes elsewhere", async () => {
      const listeners = new Map<string, (event: MessageEvent<string>) => void>();
      vi.stubGlobal(
        "EventSource",
        class {
          addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
            listeners.set(type, listener);
          }
          removeEventListener() {}
          close() {}
        },
      );
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      renderHook(() => useLiveSync(() => {}), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      const refreshedBy = async (entityType: string) => {
        invalidate.mockClear();
        const data = JSON.stringify({ entityType, action: `${entityType}.updated`, entityId: "x" });
        listeners.get("change")?.(new MessageEvent("change", { data }));
        await waitFor(() => expect(invalidate).toHaveBeenCalled());
        return invalidate.mock.calls.some(([filters]) => filters?.queryKey?.[0] === "proposals");
      };

      const kinds = ["proposal", "item", "space", "status", "label", "cycle", "field_def"];
      for (const kind of kinds) expect(await refreshedBy(kind), kind).toBe(true);
      for (const kind of ["focus_session", "routine"])
        expect(await refreshedBy(kind), kind).toBe(false);
    });
  });

  describe("answering", () => {
    it("approves and rejects, and offers to undo what was approved", async () => {
      requests = [makeRequest("Raise it"), makeRequest("Remove it")];
      showPage();

      await card("Raise it");
      click("Approve: Raise it");
      await screen.findByText('Approved "Raise it"');
      expect(waiting()).toEqual(["Remove it"]);
      click("Undo");
      await waitFor(() => expect(api.undoBatch).toHaveBeenCalledWith("approving Raise it"));

      waitAMoment();
      click("Reject: Remove it");
      await screen.findByText('Rejected "Remove it"');
      await screen.findByText("Nothing needs you right now.");
      const earlier = screen.getByText("Earlier approvals").closest("details") as HTMLElement;
      expect(
        within(earlier)
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      ).toEqual([
        expect.stringMatching(/^Raise itApproved · Codex · /),
        expect.stringMatching(/^Remove itRejected · Codex · /),
      ]);
    });

    it("doesn't take the second click of a double click for the next request", async () => {
      requests = [makeRequest("First"), makeRequest("Second")];
      showPage();

      await card("First");
      click("Approve: First");
      await waitFor(() => expect(waiting()).toEqual(["Second"]));
      click("Approve: Second");
      click("Reject: Second");
      expect(api.approveProposal).toHaveBeenCalledTimes(1);
      expect(api.rejectProposal).not.toHaveBeenCalled();

      waitAMoment();
      click("Approve: Second");
      await waitFor(() => expect(waiting()).toEqual([]));
    });

    it("asks once more before it approves something that is based on text from outside", async () => {
      requests = [makeRequest("From an email", { tainted: true, payload: { title: "Pay now" } })];
      diffs = { "From an email": { ...raisePriority, action: "create", entityTitle: "Pay now" } };
      showPage();

      const request = await card("From an email");
      expect(
        request.getByText(/^This is based on text from outside, such as an email\./),
      ).toBeTruthy();
      expect(request.getByText("title").nextSibling?.textContent).toBe("Pay now");
      click("Approve: From an email");
      click("Yes, approve: From an email");
      expect(api.approveProposal, "a double click").not.toHaveBeenCalled();
      click("Cancel");
      click("Approve: From an email");
      waitAMoment();
      click("Yes, approve: From an email");
      await screen.findByText('Added "Pay now"');
    });

    it("shows the basedOn source email title link, sender, and snippet in place of a raw UUID (#143)", async () => {
      const targetId = "ba155202-09f6-43d4-a160-a6012fa02863";
      const sourceEmailId = "email-source-1";
      requests = [
        makeRequest("Delete old offer", {
          commandId: "items.delete",
          tainted: true,
          basedOnItemId: sourceEmailId,
          payload: { id: targetId },
        }),
      ];
      diffs = {
        "Delete old offer": {
          entityType: "item",
          entityId: targetId,
          entityTitle: "Old offer for the school",
          action: "delete",
          fields: [{ field: "deletedAt", label: "State", before: "Active", after: "Deleted" }],
          basedOn: {
            itemId: sourceEmailId,
            title: "Clean up old school offer",
            sender: "Alex Doe <alex@example.com>",
            snippet: "You can delete the old offer for the school.",
          },
        },
      };
      const { onOpenItem } = showPage();

      const request = await card("Delete old offer");
      expect(request.getByText("Old offer for the school")).toBeTruthy();
      expect(request.getByText(/From Alex Doe <alex@example\.com>/)).toBeTruthy();
      expect(request.getByText("You can delete the old offer for the school.")).toBeTruthy();
      // Raw target UUID is NOT dumped on the card by default when basedOn explains the request
      expect(request.queryByText(targetId)).toBeNull();

      fireEvent.click(request.getByRole("button", { name: "Clean up old school offer" }));
      expect(onOpenItem).toHaveBeenCalledWith(sourceEmailId);

      // Raw payload remains available behind Show everything
      fireEvent.click(request.getByRole("button", { name: "Show everything: Delete old offer" }));
      expect(request.getByText(targetId)).toBeTruthy();
    });

    it("says why something that was approved did not work", async () => {
      requests = [makeRequest("Remove it")];
      vi.mocked(api.approveProposal).mockResolvedValue({
        proposal: makeRequest("Remove it", { status: "failed", error: "Item not found" }),
        result: null,
        batchId: "nothing",
      });
      showPage();
      await card("Remove it");
      click("Approve: Remove it");
      await screen.findByText('Approved "Remove it", but it failed: Item not found');
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("says when approving an agent request ends a repeating item (#32)", async () => {
      requests = [makeRequest("Archive watering", { commandId: "items.update" })];
      diffs = {
        "Archive watering": {
          entityType: "item",
          entityId: "plants-1",
          entityTitle: "Water the plants",
          action: "archive",
          fields: [{ field: "archivedAt", label: "State", before: "Active", after: "Archived" }],
          notes: ["It won't repeat again"],
        },
      };
      vi.mocked(api.approveProposal).mockResolvedValue({
        proposal: makeRequest("Archive watering", { status: "executed" }),
        result: { id: "plants-1" },
        batchId: "b-plants",
        endedRepeat: true,
        endedRepeatCount: 1,
      });
      showPage();
      const request = await card("Archive watering");
      expect(request.getByText("It won't repeat again")).toBeTruthy();
      click("Approve: Archive watering");
      await screen.findByText('Archived "Water the plants". It won\'t come back.');
    });

    it("shows the human-oriented message directly when approving races with a page edit (#252)", async () => {
      requests = [makeRequest("New phone number", { commandId: "pages.update" })];
      vi.mocked(api.approveProposal).mockResolvedValue({
        proposal: makeRequest("New phone number", {
          commandId: "pages.update",
          status: "failed",
          error:
            "Log A has changed in the meantime, so nothing was changed. The agent has to ask again.",
        }),
        result: null,
        batchId: "nothing",
      });
      showPage();
      await card("New phone number");
      click("Approve: New phone number");
      await screen.findByText(
        "Log A has changed in the meantime, so nothing was changed. The agent has to ask again.",
      );
    });

    it("approves the harmless ones in one go", async () => {
      requests = ["One", "Two", "Three", "Risky"].map((title) => makeRequest(title));
      harmlessIds = ["One", "Two", "Three"];
      const approveAll = vi.spyOn(api, "approveSafeProposals").mockResolvedValue({
        batchId: "all of them",
        executed: [makeRequest("One"), makeRequest("Two")],
        skipped: [{ id: "Three", reason: "It is answered already" }],
        failed: [],
      });
      showPage();

      await card("One");
      click("Approve the 3 harmless ones");
      await screen.findByText("Approved 2 requests, but not 1");
      expect(approveAll).toHaveBeenCalledWith({ proposalIds: ["One", "Two", "Three"] });
      click("Undo");
      await waitFor(() => expect(api.undoBatch).toHaveBeenCalledWith("all of them"));
    });

    it("needs no button for all of them when there is only one", async () => {
      requests = [makeRequest("One"), makeRequest("Risky")];
      harmlessIds = ["One"];
      showPage();
      await card("One");
      expect(screen.queryByRole("button", { name: /harmless/ })).toBeNull();
    });
  });

  describe("auto-approving requests", () => {
    const addTask = (overrides: Partial<Proposal> = {}) =>
      makeRequest("Add a task", { commandId: "items.create", spaceId: "site", ...overrides });

    it("says accurately what the rule does, and then also approves the request", async () => {
      requests = [addTask(), makeRequest("Delete it", { commandId: "items.delete" })];
      harmlessIds = ["Add a task"];
      const create = vi
        .spyOn(api, "createStandingOrder")
        .mockImplementation(async (input) => ({ standingOrder: makeRule("new", input) }));
      showPage();

      expect((await card("Delete it")).queryByText("Auto-approve…")).toBeNull();
      fireEvent.click(
        (await card("Add a task")).getByRole("button", { name: "Auto-approve: Add a task" }),
      );
      const dialog = within(screen.getByRole("dialog", { name: "Approve requests like this?" }));
      const sentence = () => dialog.getByText(/ without asking\.$/).textContent;
      expect(sentence()).toBe("Codex may add items in Website without asking.");
      expect(
        dialog.getByText(
          /Deleting, finishing or archiving items, overwriting existing descriptions or pages, new or changed labels, habits, cycles, custom fields and Spaces, changes to more than 25 items, and requests based on text from outside/,
        ),
      ).toBeTruthy();
      fireEvent.change(dialog.getByLabelText("Who"), { target: { value: "" } });
      expect(sentence()).toBe("Agents may add items in Website without asking.");
      fireEvent.change(dialog.getByLabelText("Where"), { target: { value: "" } });
      expect(sentence()).toBe("Agents may add items anywhere without asking.");

      const allow = dialog.getByRole<HTMLButtonElement>("button", {
        name: "Auto-approve and approve",
      });
      const limitBox = dialog.getByRole<HTMLInputElement>("textbox");
      expect(limitBox.inputMode).toBe("numeric");
      fireEvent.change(limitBox, { target: { value: "500" } });
      expect(allow.disabled).toBe(true);
      expect(dialog.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 200.");
      fireEvent.change(limitBox, { target: { value: "5" } });
      expect(dialog.queryByRole("alert")).toBeNull();
      fireEvent.click(allow);
      await screen.findByText('Approved "Add a task"');
      expect(create).toHaveBeenCalledWith({
        name: "Agents may add items anywhere without asking",
        commandId: "items.create",
        actorId: null,
        spaceId: null,
        maxPerHour: 5,
        enabled: true,
      });
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("doesn't offer it for what is auto-approved already", async () => {
      requests = [addTask()];
      harmlessIds = ["Add a task"];
      rules = [makeRule("tasks", { spaceId: "site" })];
      showPage();
      await screen.findByRole("switch", {
        name: "Agents may add items in Website without asking",
      });
      expect((await card("Add a task")).queryByText("Auto-approve…")).toBeNull();
    });

    it("switches a rule on again instead of adding another one", async () => {
      requests = [addTask()];
      harmlessIds = ["Add a task"];
      const off = { spaceId: "site", actorId: "codex", maxPerHour: 5, enabled: false };
      rules = [makeRule("tasks", off)];
      const update = vi.spyOn(api, "updateStandingOrder").mockImplementation(async (id, input) => ({
        standingOrder: { ...makeRule(id), ...input } as StandingOrder,
      }));
      showPage();
      await screen.findByText("Off, so B4Work asks you");
      fireEvent.click(
        (await card("Add a task")).getByRole("button", { name: "Auto-approve: Add a task" }),
      );
      click("Auto-approve and approve");
      await screen.findByText('Approved "Add a task"');
      expect(update).toHaveBeenCalledWith(
        "tasks",
        expect.objectContaining({ maxPerHour: 5, enabled: true }),
      );
    });

    it("says how much a rule was used, and changes or removes it", async () => {
      rules = [
        makeRule("tasks", { spaceId: "site", actorId: "codex" }),
        makeRule("daily", { commandId: "pages.upsert_daily_log", maxPerHour: 5 }),
        makeRule("habits", { commandId: "habits.log", maxPerHour: 1 }),
      ];
      vi.mocked(api.listStandingOrders).mockImplementation(async () => ({
        standingOrders: rules,
        statsByOrderId: {
          tasks: {
            lastHourCount: 2,
            last24hCount: 3,
            totalApproved: 12,
            lastTriggeredAt: "2026-12-22T09:00:00.000Z",
          },
          daily: {
            lastHourCount: 5,
            last24hCount: 5,
            totalApproved: 5,
            lastTriggeredAt: "2026-12-22T11:59:00.000Z",
          },
        },
      }));
      const update = vi.spyOn(api, "updateStandingOrder").mockImplementation(async (id, input) => {
        rules = rules.map((rule) =>
          rule.id === id ? ({ ...rule, ...input } as StandingOrder) : rule,
        );
        return { standingOrder: rules.find((rule) => rule.id === id) as StandingOrder };
      });
      vi.spyOn(api, "deleteStandingOrder").mockImplementation(async (id) => {
        rules = rules.filter((rule) => rule.id !== id);
        return { deleted: true };
      });
      showPage();

      const allowed = within(await screen.findByRole("region", { name: "Approved for you" }));
      expect(allowed.getByText(/^Up to 20 times an hour · Used 12 times, last /)).toBeTruthy();
      expect(allowed.getByText("Up to 1 time an hour · Not used yet")).toBeTruthy();
      expect(
        allowed.getByText("Done 5 times in the last hour, so B4Work asks you again for now"),
      ).toBeTruthy();

      fireEvent.click(
        allowed.getByRole("switch", {
          name: "Agents may add to the daily log without asking",
        }),
      );
      await allowed.findByText("Off, so B4Work asks you");

      click("Change: Codex may add items in Website without asking");
      const dialog = within(screen.getByRole("dialog", { name: "Change auto-approval rule" }));
      fireEvent.change(dialog.getByLabelText("Where"), { target: { value: "" } });
      fireEvent.click(dialog.getByRole("button", { name: "Save" }));
      await allowed.findByText("Codex may add items anywhere without asking");
      expect(update).toHaveBeenLastCalledWith("tasks", {
        name: "Codex may add items anywhere without asking",
        commandId: "items.create",
        actorId: "codex",
        spaceId: null,
        maxPerHour: 20,
        enabled: true,
      });

      click("Remove: Agents may check off habits anywhere without asking");
      await waitFor(() => expect(allowed.getAllByRole("switch")).toHaveLength(2));
    });
  });

  describe("items", () => {
    const question = makeItem("Which colour?", {
      spaceId: "site",
      waitingOn: "me",
      waitingNote: "Red or blue?",
      agentRef: "https://example.com/pull/7",
      version: 3,
    });

    it("sends a reply to the agent, below the item", async () => {
      items = [question];
      const reply = vi
        .spyOn(api, "replyToItem")
        .mockResolvedValue({ item: question, comment: {} as never, batchId: "the reply" });
      showPage();

      const row = await screen.findByText("Which colour?");
      expect(screen.getByText("Red or blue?")).toBeTruthy();
      expect(screen.getByRole("link", { name: "example.com/pull/7" })).toBeTruthy();
      expect(row).toBeTruthy();
      click('Reply to "Which colour?"');
      const text = screen.getByRole("textbox", { name: 'Reply to "Which colour?"' });
      const send = screen.getByRole<HTMLButtonElement>("button", { name: "Reply to the agent" });
      expect(send.disabled).toBe(true);
      fireEvent.change(text, { target: { value: " Blue " } });
      fireEvent.click(send);
      await screen.findByText("Answered. Tell the agent to go on");
      expect(reply).toHaveBeenCalledWith("Which colour?", {
        body: "Blue",
        handback: "agent",
        expectedVersion: 3,
      });
      expect(screen.queryByRole("textbox")).toBeNull();
      click("Undo");
      await waitFor(() => expect(api.undoBatch).toHaveBeenCalledWith("the reply"));
    });

    it.each([
      ["Reply and take over", "clear", 'Replied to "Which colour?"'],
      ["Reply and finish", "complete", 'Replied, and completed "Which colour?"'],
    ])("can also say what happens then: %s", async (button, handback, message) => {
      items = [question];
      const reply = vi
        .spyOn(api, "replyToItem")
        .mockResolvedValue({ item: question, comment: {} as never, batchId: "the reply" });
      showPage();
      await screen.findByText("Which colour?");
      click('Reply to "Which colour?"');
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Blue" } });
      click(button);
      await screen.findByText(message);
      expect(reply.mock.calls[0]?.[1]).toMatchObject({ body: "Blue", handback });
    });

    it("shows what agents have, and takes it back", async () => {
      items = [
        makeItem("Draw the plan", { spaceId: "site", waitingOn: "agent", agentRef: "claude-code" }),
        makeItem("Paint the wall", { spaceId: "site", waitingOn: "agent" }),
      ];
      const update = vi
        .spyOn(api, "updateItem")
        .mockImplementation(async (id: string, patch: UpdateItemInput) => {
          items = items.map((item) =>
            item.id === id ? { ...item, waitingOn: patch.waitingOn ?? null } : item,
          );
          return { item: items.find((item) => item.id === id) as Item };
        });
      showPage();

      const withAgents = within(await screen.findByRole("region", { name: /^With agents/ }));
      expect(await withAgents.findByText(/^Claude Code · /)).toBeTruthy();
      expect(withAgents.getByText(/^No agent has started yet · /)).toBeTruthy();
      click('Take back "Draw the plan"');
      await screen.findByText('Took back "Draw the plan"');
      expect(update.mock.calls[0]?.slice(0, 2)).toEqual([
        "Draw the plan",
        { waitingOn: "me", waitingNote: "You took this back." },
      ]);
      const needsMe = within(screen.getByRole("region", { name: /^Needs me/ }));
      await needsMe.findByText("Draw the plan");
    });

    it("linkifies bare http(s) URLs in waitingNote safely and shows Open on GitHub only for untouched GitHub PR reviews", async () => {
      items = [
        makeItem("Enable feature flag", {
          spaceId: "site",
          waitingOn: "me",
          waitingNote:
            "Turn on the setting in (https://github.com/example/shop/issues/12), see `https://github.com/example/shop/issues/15` and https://en.wikipedia.org/wiki/Foo_(bar). Ignore javascript:alert(1).",
          meta: {
            links: [
              {
                id: "lnk-1",
                url: "https://github.com/example/shop/pull/14",
                title: "Pull request 14",
                kind: "pr",
              },
            ],
          },
        }),
        makeItem("Review PR #12: Fix rounding", {
          spaceId: "site",
          source: "sense",
          externalRef: "gh:pr:acme/shop#12",
          waitingOn: "me",
          waitingNote: "GitHub review requested in acme/shop",
          agentRef: "https://github.com/acme/shop/pull/12",
          meta: {
            connector: "github",
            kind: "pr_review",
            repo: "acme/shop",
            number: 12,
            url: "https://github.com/acme/shop/pull/12",
          },
        }),
        makeItem("Issue #7: Fix footer", {
          spaceId: "site",
          source: "sense",
          externalRef: "gh:issue:acme/shop#7",
          waitingOn: "me",
          waitingNote: "Which breakpoint should we use?",
          agentRef: "https://github.com/acme/shop/issues/7",
          meta: {
            connector: "github",
            kind: "issue",
            repo: "acme/shop",
            number: 7,
            url: "https://github.com/acme/shop/issues/7",
          },
        }),
        makeItem("Review PR #19: Agent asked", {
          spaceId: "site",
          source: "sense",
          externalRef: "gh:pr:acme/shop#19",
          waitingOn: "me",
          waitingNote: "Should I merge once checks are green?",
          agentRef: "https://github.com/acme/shop/pull/19",
          meta: {
            connector: "github",
            kind: "pr_review",
            repo: "acme/shop",
            number: 19,
            url: "https://github.com/acme/shop/pull/19",
          },
        }),
      ];
      showPage();

      await screen.findByText("Enable feature flag");
      const issueLink = screen.getByRole<HTMLAnchorElement>("link", {
        name: "https://github.com/example/shop/issues/12",
      });
      expect(issueLink.href).toBe("https://github.com/example/shop/issues/12");
      expect(issueLink.target).toBe("_blank");
      const backtickLink = screen.getByRole<HTMLAnchorElement>("link", {
        name: "https://github.com/example/shop/issues/15",
      });
      expect(backtickLink.href).toBe("https://github.com/example/shop/issues/15");
      const wikiLink = screen.getByRole<HTMLAnchorElement>("link", {
        name: "https://en.wikipedia.org/wiki/Foo_(bar)",
      });
      expect(wikiLink.href).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
      // Existing RowLink pill still works and javascript: is never linkified
      expect(screen.getByRole("link", { name: "Pull request 14" })).toBeTruthy();
      expect(screen.queryByRole("link", { name: /javascript:/i })).toBeNull();

      // Untouched GitHub PR review offers Open on GitHub instead of local agent Reply
      const ghLink = screen.getByRole<HTMLAnchorElement>("link", {
        name: 'Open on GitHub: "Review PR #12: Fix rounding"',
      });
      expect(ghLink.href).toBe("https://github.com/acme/shop/pull/12");
      expect(
        screen.queryByRole("button", { name: 'Reply to "Review PR #12: Fix rounding"' }),
      ).toBeNull();

      // GitHub issues and synced PRs with an agent question keep local Reply UI!
      expect(screen.getByRole("button", { name: 'Reply to "Issue #7: Fix footer"' })).toBeTruthy();
      expect(
        screen.getByRole("button", { name: 'Reply to "Review PR #19: Agent asked"' }),
      ).toBeTruthy();
    });

    it("shows when an agent asked rather than when another field changed", async () => {
      const askedAt = "2026-12-20T09:15:00.000Z";
      const editedAt = "2026-12-22T16:40:00.000Z";
      items = [
        makeItem("Asked earlier", {
          spaceId: "site",
          waitingOn: "me",
          waitingNote: "Which color?",
          agentRef: "claude-code",
          updatedAt: editedAt,
          meta: { waitingSince: askedAt },
        }),
        makeItem("Legacy waiting", {
          spaceId: "site",
          waitingOn: "me",
          waitingNote: "Old question",
          agentRef: "codex",
          updatedAt: editedAt,
        }),
      ];
      showPage();

      await screen.findByText("Asked earlier");
      expect(screen.getByText(`Claude Code · ${formatMoment(askedAt)}`)).toBeTruthy();
      expect(screen.getByText(`Codex · ${formatMoment(editedAt)}`)).toBeTruthy();
    });
  });

  describe("the page itself", () => {
    it("starts with connecting an agent while none has done anything", async () => {
      batches = [];
      showPage();
      await screen.findByRole("button", { name: "Connect Codex and ChatGPT" });
      expect(screen.getByRole("heading", { name: "Connect an agent" })).toBeTruthy();
      expect(screen.queryByText("Nothing needs you right now.")).toBeNull();
      expect(screen.queryByRole("heading", { name: "What agents did" })).toBeNull();
    });

    it("says that all is well when nothing waits", async () => {
      showPage();
      await screen.findByText("Nothing needs you right now.");
      expect(screen.getByText(/^Nothing right now\. To give an item to an agent, /)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Undo: Added the invoices" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Connect an agent" })).toBeTruthy();
      expect(screen.queryByText("Approved for you")).toBeNull();
    });

    it("says when the server can't be reached", async () => {
      vi.mocked(api.listProposals).mockRejectedValue(new Error("offline"));
      showPage();
      await screen.findByText("Could not load what needs you.");
    });

    it("shows the part of one Space in its tab", async () => {
      items = [makeItem("Which colour?", { spaceId: "site", waitingOn: "me" })];
      vi.spyOn(api, "getBootstrap").mockResolvedValue(bootstrap);
      show(
        <SpaceAgentsView
          space={website}
          items={[]}
          subtaskCounts={{}}
          customFieldsEnabled
          onOpenItem={vi.fn()}
        />,
      );

      await screen.findByText("Which colour?");
      expect(screen.queryByText("Website")).toBeNull();
      expect(api.listProposals).toHaveBeenCalledWith({
        status: "all",
        spaceId: "site",
        limit: 100,
      });
      expect(api.listItems).toHaveBeenCalledWith(
        expect.objectContaining({ spaceId: "site", waitingOn: "agent" }),
      );
      expect(api.listBatches).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "site" }));
      expect(api.listStandingOrders).toHaveBeenCalledWith({ spaceId: "site", includeGlobal: true });
    });

    it("lets the user untick, rename, and reschedule steps in a plan approval card before approving (#138)", async () => {
      requests = [
        makeRequest("Plan the opening party", {
          commandId: "items.create_plan",
          payload: {
            items: [
              { key: "guests", spaceId: "site", title: "Guest list", scheduledFor: "2026-03-18" },
              {
                key: "invites",
                spaceId: "site",
                title: "Send invitations",
                scheduledFor: "2026-03-24",
                blockedByKeys: ["guests"],
                subtasks: [
                  { key: "text", title: "Write the text" },
                  { key: "posters", title: "Print posters" },
                ],
              },
              { key: "band", spaceId: "site", title: "Hire a band", scheduledFor: "2026-03-25" },
            ],
          },
        }),
      ];
      diffs = {
        "Plan the opening party": {
          entityType: "item",
          entityId: null,
          entityTitle: "5 items",
          action: "create",
          fields: [],
          plan: {
            spaceName: "Website",
            totalItems: 5,
            items: [
              {
                key: "guests",
                title: "Guest list",
                spaceName: "Website",
                statusName: "Todo",
                priority: null,
                scheduledFor: "2026-03-18",
                dueOn: null,
                blockedByKeys: [],
                existingBlockedByTitles: [],
                subtasks: [],
              },
              {
                key: "invites",
                title: "Send invitations",
                spaceName: "Website",
                statusName: "Todo",
                priority: "high",
                scheduledFor: "2026-03-24",
                dueOn: null,
                blockedByKeys: ["guests"],
                existingBlockedByTitles: [],
                subtasks: [
                  {
                    key: "text",
                    title: "Write the text",
                    priority: null,
                    scheduledFor: null,
                    dueOn: null,
                    blockedByKeys: [],
                    existingBlockedByTitles: [],
                  },
                  {
                    key: "posters",
                    title: "Print posters",
                    priority: null,
                    scheduledFor: null,
                    dueOn: null,
                    blockedByKeys: [],
                    existingBlockedByTitles: [],
                  },
                ],
              },
              {
                key: "band",
                title: "Hire a band",
                spaceName: "Website",
                statusName: "Todo",
                priority: null,
                scheduledFor: "2026-03-25",
                dueOn: null,
                blockedByKeys: [],
                existingBlockedByTitles: [],
                subtasks: [],
              },
            ],
          },
        },
      };
      vi.mocked(api.approveProposal).mockResolvedValue({
        proposal: makeRequest("Plan the opening party", { status: "executed" }),
        result: { addedCount: 3, proposedCount: 5 },
        batchId: "batch-plan",
        addedCount: 3,
        proposedCount: 5,
      });

      showPage();
      const planCard = await card("Plan the opening party");
      expect(planCard.getByText("Adds a plan of 5 items in Website")).toBeTruthy();
      expect(
        planCard.getByText(
          (_, element) => element?.tagName === "SPAN" && element.textContent === "after Guest list",
        ),
      ).toBeTruthy();
      expect(
        planCard.getByRole("button", { name: "Approve: Plan the opening party" }).textContent,
      ).toBe("Add 5 items");

      // Rename step 1 and verify "after ..." updates live
      fireEvent.change(planCard.getByRole("textbox", { name: "Title for step 1" }), {
        target: { value: "Finalize guest list" },
      });
      expect(
        planCard.getByText(
          (_, element) =>
            element?.tagName === "SPAN" && element.textContent === "after Finalize guest list",
        ),
      ).toBeTruthy();

      // Untick "Hire a band" and subtask "Print posters" -> button says "Add 3 of 5 items"
      fireEvent.click(planCard.getByRole("checkbox", { name: "Include step 3: Hire a band" }));
      fireEvent.click(planCard.getByRole("checkbox", { name: "Include subtask: Print posters" }));
      expect(
        planCard.getByRole("button", { name: "Approve: Plan the opening party" }).textContent,
      ).toBe("Add 3 of 5 items");

      // Reschedule "Send invitations" to March 20
      const dayInput = planCard.getByLabelText("Day for Send invitations") as HTMLInputElement;
      fireEvent.change(dayInput, { target: { value: "2026-03-20" } });

      fireEvent.click(planCard.getByRole("button", { name: "Approve: Plan the opening party" }));
      await waitFor(() =>
        expect(api.approveProposal).toHaveBeenCalledWith("Plan the opening party", {
          planEdits: [
            { key: "guests", title: "Finalize guest list" },
            { key: "invites", scheduledFor: "2026-03-20" },
            { key: "posters", included: false },
            { key: "band", included: false },
          ],
        }),
      );
      await screen.findByText("Added 3 of 5 items");
    });

    it("shows inline aria-invalid title validation for blank and >240-char plan steps and subtasks (#284 [d088bc37])", async () => {
      requests = [
        makeRequest("Plan launch tasks", {
          commandId: "items.create_plan",
          payload: {
            items: [
              {
                key: "step1",
                spaceId: "site",
                title: "Write launch post",
                subtasks: [{ key: "sub1", title: "Proofread copy" }],
              },
            ],
          },
        }),
      ];
      diffs = {
        "Plan launch tasks": {
          entityType: "item",
          entityId: null,
          entityTitle: "2 items",
          action: "create",
          fields: [],
          plan: {
            spaceName: "Website",
            totalItems: 2,
            items: [
              {
                key: "step1",
                title: "Write launch post",
                spaceName: "Website",
                statusName: "Todo",
                priority: null,
                scheduledFor: null,
                dueOn: null,
                blockedByKeys: [],
                existingBlockedByTitles: [],
                subtasks: [
                  {
                    key: "sub1",
                    title: "Proofread copy",
                    priority: null,
                    scheduledFor: null,
                    dueOn: null,
                    blockedByKeys: [],
                    existingBlockedByTitles: [],
                  },
                ],
              },
            ],
          },
        },
      };

      showPage();
      const planCard = await card("Plan launch tasks");
      const approveBtn = planCard.getByRole("button", {
        name: "Approve: Plan launch tasks",
      }) as HTMLButtonElement;
      const stepInput = planCard.getByRole("textbox", {
        name: "Title for step 1",
      }) as HTMLInputElement;
      const subInput = planCard.getByRole("textbox", {
        name: "Title for subtask Proofread copy",
      }) as HTMLInputElement;

      expect(approveBtn.disabled).toBe(false);
      expect(stepInput.getAttribute("aria-invalid")).toBeNull();

      // Blank included step title flags aria-invalid, shows inline alert, and disables Approve
      fireEvent.change(stepInput, { target: { value: "   " } });
      expect(stepInput.getAttribute("aria-invalid")).toBe("true");
      expect(stepInput.getAttribute("aria-describedby")).toBeTruthy();
      expect(planCard.getByRole("alert").textContent).toContain(
        "Enter a title, or untick this step.",
      );
      expect(approveBtn.disabled).toBe(true);

      // >240-char step title flags aria-invalid, shows length alert, and keeps Approve disabled
      fireEvent.change(stepInput, { target: { value: "A".repeat(245) } });
      expect(stepInput.getAttribute("aria-invalid")).toBe("true");
      expect(planCard.getByRole("alert").textContent).toContain(
        "up to 240 characters (5 too many)",
      );
      expect(approveBtn.disabled).toBe(true);

      // Fixing step title clears alert and re-enables Approve
      fireEvent.change(stepInput, { target: { value: "Write launch post" } });
      expect(stepInput.getAttribute("aria-invalid")).toBeNull();
      expect(approveBtn.disabled).toBe(false);

      // Blank and >240-char subtask title also validates inline and disables Approve
      fireEvent.change(subInput, { target: { value: "" } });
      expect(subInput.getAttribute("aria-invalid")).toBe("true");
      expect(subInput.getAttribute("aria-describedby")).toBeTruthy();
      expect(planCard.getByRole("alert").textContent).toContain(
        "Enter a title, or untick this subtask.",
      );
      expect(approveBtn.disabled).toBe(true);

      fireEvent.change(subInput, { target: { value: "B".repeat(242) } });
      expect(subInput.getAttribute("aria-invalid")).toBe("true");
      expect(planCard.getByRole("alert").textContent).toContain(
        "up to 240 characters (2 too many)",
      );
      expect(approveBtn.disabled).toBe(true);

      // Unticking the invalid subtask suppresses its error and re-enables Approve
      fireEvent.click(planCard.getByRole("checkbox", { name: "Include subtask: Proofread copy" }));
      expect(subInput.getAttribute("aria-invalid")).toBeNull();
      expect(approveBtn.disabled).toBe(false);
    });

    it("shows one-card Space setup summary and full unclipped instructions without raw JSON dump (#147)", async () => {
      const fullInstructions =
        "In Catering you may draft menus and texts, but never change a price without asking.\nAlways keep guest counts up to date.";
      requests = [
        makeRequest("Set up Catering", {
          commandId: "spaces.create",
          payload: {
            name: "Catering",
            statuses: [
              { name: "Inquiry", group: "backlog" },
              { name: "Offer sent", group: "todo" },
              { name: "Booked", group: "in_progress" },
              { name: "Done", group: "done" },
              { name: "Canceled", group: "canceled" },
            ],
            fields: [
              { label: "Guests", type: "number" },
              { label: "Location", type: "text" },
            ],
            templates: [{ name: "Catering event", title: "Event", subtasks: ["Step 1", "Step 2"] }],
            instructions: fullInstructions,
          },
        }),
      ];
      diffs = {
        "Set up Catering": {
          entityType: "space",
          entityId: null,
          entityTitle: "Catering",
          entityScope:
            ", with 5 statuses, 2 fields, a template with 2 steps and instructions for agents",
          action: "create",
          fields: [
            {
              field: "statuses",
              label: "Statuses",
              before: null,
              after: "Inquiry, Offer sent, Booked, Done, Canceled",
            },
            {
              field: "fields",
              label: "Custom fields",
              before: null,
              after: "Guests (number), Location (text)",
            },
            {
              field: "instructions",
              label: "Instructions for agents",
              before: null,
              after: "In Catering you may draft menus...",
            },
          ],
          fullTexts: [
            {
              field: "instructions",
              label: "Instructions for agents",
              caption: "Every agent in this Space will follow these instructions.",
              text: fullInstructions,
            },
          ],
        },
      };

      showPage();
      const setupCard = await card("Set up Catering");
      expect(
        setupCard.getByText(/Adds the Space "Catering", with 5 statuses, 2 fields/),
      ).toBeTruthy();
      expect(setupCard.getByText(fullInstructions, { normalizer: (text) => text })).toBeTruthy();
      expect(
        setupCard.getByText("Every agent in this Space will follow these instructions."),
      ).toBeTruthy();
      // Raw JSON stays tucked behind Show everything
      expect(setupCard.queryByText("statuses")).toBeNull();
    });

    it("hides With agents items from Spaces where Agents is disabled and No Space under per_space", async () => {
      const openSpace = makeSpace("open", "Open");
      const closedSpace = makeSpace("closed", "Closed");
      const closedWithAgentsOff = {
        ...closedSpace,
        modules: closedSpace.modules.map((m) =>
          m.manifest.id === "agents"
            ? { ...m, globalMode: "per_space" as const, effectiveEnabled: false }
            : m,
        ),
      };
      const openPerSpace = {
        ...openSpace,
        modules: openSpace.modules.map((m) =>
          m.manifest.id === "agents"
            ? { ...m, globalMode: "per_space" as const, effectiveEnabled: true }
            : m,
        ),
      };
      const perSpaceBootstrap = makeBootstrap({
        spaces: [openPerSpace, closedWithAgentsOff],
        modules: makeBootstrap().modules.map((m) =>
          m.manifest.id === "agents" ? { ...m, globalMode: "per_space" as const } : m,
        ),
      });
      items = [
        makeItem("Open agent work", { spaceId: "open", waitingOn: "agent" }),
        makeItem("Closed agent work", { spaceId: "closed", waitingOn: "agent" }),
      ];

      showPage(perSpaceBootstrap);
      const section = within(await screen.findByRole("region", { name: /^With agents/ }));
      await section.findByText("Open agent work");
      expect(section.queryByText("Closed agent work")).toBeNull();
      expect(section.getByRole("heading", { name: /With agents/ }).textContent).toContain("1");
    });
  });
});

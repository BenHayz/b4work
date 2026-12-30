import type { EveningDraft, Page } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import TodayDailyLogSection from "../modules/pages/TodayDailyLogSection.tsx";
import { makeBootstrap, makePage, TODAY } from "./fixtures.tsx";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

const BATCH = { batchId: expect.any(String) };
const NO_BATCH = { batchId: undefined };

describe("The daily log on Today", () => {
  let saved: Page | null;
  let save: MockInstance<typeof api.upsertDailyLog>;
  let load: MockInstance<typeof api.listPages>;

  const textOf = (contentMd: string): Page =>
    makePage("Daily log", {
      kind: "daily_log",
      dateKey: TODAY,
      contentMd,
      version: (saved?.version ?? 0) + 1,
    });
  function open(dateKey = TODAY) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TodayDailyLogSection
            dateKey={dateKey}
            todayKey={TODAY}
            bootstrap={makeBootstrap()}
            onOpenItem={vi.fn()}
          />
        </ToastProvider>
      </QueryClientProvider>,
    );
    return client;
  }
  const button = (name: string) => screen.getByRole("button", { name });
  const editor = () => screen.getByLabelText("Daily log, as Markdown");
  const write = (value: string) => fireEvent.change(editor(), { target: { value } });
  const startWriting = async (name = "Write in the daily log") => {
    fireEvent.click(await screen.findByRole("button", { name }));
    fireEvent.click(await screen.findByRole("button", { name: "Markdown" }));
  };

  beforeEach(() => {
    saved = null;
    load = vi
      .spyOn(api, "listPages")
      .mockImplementation(async () => ({ pages: saved ? [saved] : [] }));
    save = vi.spyOn(api, "upsertDailyLog").mockImplementation(async ({ contentMd }) => {
      saved = textOf(contentMd ?? saved?.contentMd ?? "");
      return { page: saved };
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    navigate.mockReset();
    vi.restoreAllMocks();
  });

  it("saves by itself, and on request in a version of its own", async () => {
    saved = textOf("Slept well");
    open();
    await startWriting("Edit the daily log");
    write("Slept well and ran");
    expect(screen.getByText("Saving...")).toBeTruthy();
    await screen.findByText("Saved");
    expect(save).toHaveBeenLastCalledWith(
      {
        dateKey: TODAY,
        spaceId: "space-default",
        contentMd: "Slept well and ran",
        autosave: true,
        expectedVersion: 1,
      },
      NO_BATCH,
    );

    write("Slept well and ran 5 km");
    fireEvent.keyDown(editor(), { key: "s", metaKey: true });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]?.[0]).toEqual({
      dateKey: TODAY,
      spaceId: "space-default",
      contentMd: "Slept well and ran 5 km",
      expectedVersion: 2,
    });

    // Leaving the page saves what a pause would have saved
    await screen.findByText("Saved");
    write("Slept well and ran 5 km. Tired");
    cleanup();
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save.mock.calls[2]?.[0]).toMatchObject({
      contentMd: "Slept well and ran 5 km. Tired",
      autosave: true,
    });
  });

  it("says when it could not save, and keeps the text", async () => {
    open();
    await startWriting();
    save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    write("Baked bread");
    await screen.findByText(/^Not saved\. B4Work does not answer right now/);
    fireEvent.click(button("Try again"));
    await screen.findByText("Saved");
    expect(saved?.contentMd).toBe("Baked bread");
  });

  it("adds a recap, which Undo takes back without what was there before", async () => {
    vi.spyOn(api, "getEveningDraft").mockResolvedValue({
      draft: { draftMd: "## Recap" } as EveningDraft,
    });
    const undo = vi.spyOn(api, "undoBatch").mockImplementation(async () => {
      saved = textOf("Slept well");
      return { events: [] };
    });
    open();
    await startWriting();
    write("Slept well");
    fireEvent.click(button("Draft a recap"));
    await screen.findByText("Added a recap of the day");
    expect(save.mock.calls.map(([input]) => input.contentMd)).toEqual([
      "Slept well",
      "Slept well\n\n---\n\n## Recap",
    ]);
    expect(save.mock.calls[1]?.[1]).toEqual(BATCH);

    fireEvent.click(button("Undo"));
    await waitFor(() => expect(undo).toHaveBeenCalledWith(save.mock.calls[1]?.[1]?.batchId));
    await waitFor(() => expect((editor() as HTMLTextAreaElement).value).toBe("Slept well"));
  });

  it("opens in Pages, also when there is none yet", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Open in Pages" }));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({ to: "/pages", search: { page: "Daily log" } }),
    );
    expect(save).toHaveBeenCalledOnce();
  });

  it("only offers a recap once there is something to look back on", async () => {
    open("2026-12-23");
    expect((await screen.findByLabelText("Write in the daily log")).textContent).toBe(
      "Notes for this day",
    );
    expect(screen.queryByRole("button", { name: "Draft a recap" })).toBeNull();
    cleanup();
    open("2026-12-21");
    expect((await screen.findByLabelText("Write in the daily log")).textContent).toBe(
      "How was the day?",
    );
    expect(button("Draft a recap")).toBeTruthy();
  });

  it("only shows an error while there is nothing else to show", async () => {
    load.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    saved = textOf("Slept well");
    const client = open();
    await screen.findByText("Could not load the daily log.");
    fireEvent.click(button("Try again"));
    await screen.findByText("Slept well");

    load.mockRejectedValue(new TypeError("Failed to fetch"));
    await act(async () => {
      await client.refetchQueries();
      await new Promise((resolve) => setTimeout(resolve)); // The page hears about it a moment later
    });
    expect(load).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Slept well")).toBeTruthy();
    expect(screen.queryByText(/Could not load/)).toBeNull();
  });
});

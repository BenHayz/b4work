import type { FocusSession } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { planFocusExtension } from "@b4work/contracts/focus";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ApiError, api } from "../lib/api.ts";
import { computeFocusCountdown, formatCountdownMmSs } from "../lib/focusFormat.ts";
import { formatDocumentTitle } from "../lib/useDocumentTitle.ts";
import { useNotifications } from "../lib/useNotifications.ts";
import { FocusMenu } from "../modules/today/FocusMenu.tsx";
import { FocusTimerButton } from "../shell/FocusTimerButton.tsx";
import { FocusWindow } from "../shell/FocusWindow.tsx";
import { AddFocusDialog, StartFocusDialog } from "../ui/FocusDialogs.tsx";
import { FocusSessions } from "../ui/FocusSessions.tsx";
import { makeBootstrap, makeFocusSession, makeItem, show } from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const BATCH = { batchId: expect.any(String) };

describe("The focus timer", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("says how long something took, and how much is left", () => {
    expect([0, 25, 60, 95].map(formatDuration)).toEqual(["0m", "25m", "1h", "1h 35m"]);
    expect([0, 65, 7200].map(formatCountdownMmSs)).toEqual(["00:00", "01:05", "120:00"]);
    const session = makeFocusSession({ startedAt: "2026-12-22T10:00:00.000Z" });
    const at = (time: string) => computeFocusCountdown(session, Date.parse(time));
    expect(at("2026-12-22T10:10:00.000Z")).toMatchObject({
      remainingSec: 900,
      isDone: false,
      canExtend: true,
    });
    expect(at("2026-12-22T10:32:00.000Z")).toMatchObject({
      remainingSec: 0,
      isDone: true,
      canExtend: true,
    });
    // Such as when nobody stopped it overnight (past the 240-minute maximum)
    expect(at("2026-12-23T08:00:00.000Z")).toMatchObject({
      remainingSec: 0,
      isDone: true,
      canExtend: false,
    });
  });

  it("is on every page while it runs, and opens its window", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    show(
      <FocusTimerButton session={makeFocusSession({ label: "Sketch the menu" })} onOpen={onOpen} />,
    );
    const timer = button("Focus timer: Sketch the menu, 20 minutes left");
    expect(timer.textContent).toBe("Sketch the menu20:00");
    act(() => vi.advanceTimersByTime(61_000));
    expect(timer.textContent).toBe("Sketch the menu18:59");
    act(() => vi.advanceTimersByTime(19 * 60_000));
    expect(button("Focus timer: Sketch the menu, time is up").textContent).toMatch(/Time is up$/);
    fireEvent.click(timer);
    expect(onOpen).toHaveBeenCalled();
  });

  describe("in its window", () => {
    const item = makeItem("Sketch the menu", {
      description: "Start with the **soups**",
      meta: { links: [{ id: "l1", url: "https://example.com/menu", title: "Old menu" }] },
    });
    const session = makeFocusSession({ itemId: item.id, label: item.title });
    const onClose = vi.fn();
    const onOpenItem = vi.fn();
    let finish: MockInstance<typeof api.completeFocus>;

    const open = (shown: FocusSession = session) =>
      show(<FocusWindow session={shown} onClose={onClose} onOpenItem={onOpenItem} />);
    const noteField = () =>
      screen.getByLabelText("What did you get done? (optional)") as HTMLInputElement;

    beforeEach(() => {
      onClose.mockReset();
      onOpenItem.mockReset();
      vi.spyOn(api, "getItem").mockResolvedValue({
        item,
        subtasks: [makeItem("Ask the cook", { parentId: item.id })],
        parent: null,
        blockedBy: [],
        blocking: [],
        comments: [],
      });
      finish = vi.spyOn(api, "completeFocus").mockResolvedValue({
        session: { ...session, status: "completed", actualMinutes: 5 },
      });
    });

    it("shows the time and what it is about", async () => {
      open();
      expect(screen.getByRole("dialog", { name: "Sketch the menu" })).toBeTruthy();
      expect(screen.getByRole("timer").textContent).toBe("20:00");
      expect(screen.getByText("25 minutes planned")).toBeTruthy();
      expect((await screen.findByText("soups")).tagName).toBe("STRONG");
      expect(button('Mark "Ask the cook" as complete')).toBeTruthy();
      expect(screen.getByRole("link", { name: "Old menu" }).getAttribute("href")).toBe(
        "https://example.com/menu",
      );
      fireEvent.click(button("Open the item"));
      expect(onClose).toHaveBeenCalled();
      expect(onOpenItem).toHaveBeenCalledWith(item.id);
    });

    it("can last longer, up to four hours", async () => {
      const extend = vi
        .spyOn(api, "extendFocus")
        .mockResolvedValue({ session: { ...session, plannedMinutes: 40 }, addedMinutes: 15 });
      const { unmount } = open();
      fireEvent.click(button("+15 minutes"));
      await screen.findByText("Added 15 minutes to the timer");
      expect(extend).toHaveBeenCalledWith(session.id, 15, BATCH);
      expect(onClose).not.toHaveBeenCalled();
      unmount();

      open({ ...session, plannedMinutes: 240 });
      expect(button("+5 minutes").disabled).toBe(true);
      expect(button("+15 minutes").disabled).toBe(true);
    });

    it("adds from now when time is up, updates the countdown and suggested minutes, and caps at 240m (#37)", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false });
      vi.setSystemTime(new Date("2026-12-22T10:32:00.000Z"));

      // Harness mirroring AppShell's live session update after api.extendFocus resolves
      let latestSession: FocusSession | null = null;
      let applySession: ((next: FocusSession) => void) | null = null;
      vi.spyOn(api, "extendFocus").mockImplementation(async (_id, addMinutes) => {
        if (!latestSession) throw new Error("No active session in harness");
        const { nextPlannedMinutes, addedMinutes } = planFocusExtension(
          latestSession,
          addMinutes,
          Date.now(),
        );
        const updated = { ...latestSession, plannedMinutes: nextPlannedMinutes };
        latestSession = updated;
        applySession?.(updated);
        return { session: updated, addedMinutes };
      });

      function LiveFocusHarness({ initial }: { initial: FocusSession }) {
        const [current, setCurrent] = useState(initial);
        latestSession = current;
        applySession = setCurrent;
        return <FocusWindow session={current} onClose={onClose} onOpenItem={onOpenItem} />;
      }

      // 1) Active timer with 01:59 left -> +5 minutes gives 06:59 and 30 minutes planned
      const activeView = show(
        <LiveFocusHarness
          initial={makeFocusSession({
            itemId: item.id,
            label: "Draft the letter",
            plannedMinutes: 25,
            startedAt: new Date(Date.now() - (23 * 60 + 1) * 1000).toISOString(),
          })}
        />,
      );
      expect(screen.getByRole("timer").textContent).toBe("01:59");
      await act(async () => {
        fireEvent.click(button("+5 minutes"));
        await Promise.resolve();
      });
      expect(screen.getByText("Added 5 minutes to the timer")).toBeTruthy();
      expect(screen.getByRole("timer").textContent).toBe("06:59");
      expect(screen.getByText("30 minutes planned")).toBeTruthy();
      activeView.unmount();

      // 2) Expired 25m timer started 32m ago -> +5 minutes shows 05:00 and suggests 37m 5m later
      const expiredView = show(
        <LiveFocusHarness
          initial={makeFocusSession({
            itemId: item.id,
            label: "Draft the letter",
            plannedMinutes: 25,
            startedAt: new Date(Date.now() - 32 * 60_000).toISOString(),
          })}
        />,
      );
      expect(screen.getByRole("timer").textContent).toBe("00:00");
      expect(screen.getByText("Time is up")).toBeTruthy();
      expect(screen.getByLabelText("Minutes").getAttribute("placeholder")).toBe("25");

      await act(async () => {
        fireEvent.click(button("+5 minutes"));
        await Promise.resolve();
      });
      expect(screen.getByText("Added 5 minutes to the timer")).toBeTruthy();
      expect(screen.getByRole("timer").textContent).toBe("05:00");
      expect(screen.getByText("37 minutes planned")).toBeTruthy();

      act(() => vi.advanceTimersByTime(5 * 60_000));
      expect(screen.getByRole("timer").textContent).toBe("00:00");
      expect(screen.getByText("Time is up")).toBeTruthy();
      expect(screen.getByLabelText("Minutes").getAttribute("placeholder")).toBe("37");
      expiredView.unmount();

      // 3) Forgotten timer started 60m ago -> +15 minutes immediately shows 15:00
      const forgottenView = show(
        <LiveFocusHarness
          initial={makeFocusSession({
            itemId: item.id,
            label: "Draft the letter",
            plannedMinutes: 25,
            startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
          })}
        />,
      );
      await act(async () => {
        fireEvent.click(button("+15 minutes"));
        await Promise.resolve();
      });
      expect(screen.getByText("Added 15 minutes to the timer")).toBeTruthy();
      expect(screen.getByRole("timer").textContent).toBe("15:00");
      expect(screen.getByText("75 minutes planned")).toBeTruthy();
      forgottenView.unmount();

      // 4) Near-cap active (230m + 15m -> Added 10m) and near-cap expired (235m + 15m -> Added 5m)
      const capActiveView = show(
        <LiveFocusHarness
          initial={makeFocusSession({
            itemId: item.id,
            label: "Long focus",
            plannedMinutes: 230,
            startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          })}
        />,
      );
      await act(async () => {
        fireEvent.click(button("+15 minutes"));
        await Promise.resolve();
      });
      expect(screen.getByText("Added 10 minutes to the timer")).toBeTruthy();
      expect(button("+5 minutes").disabled).toBe(true);
      expect(button("+15 minutes").disabled).toBe(true);
      capActiveView.unmount();

      const capExpiredView = show(
        <LiveFocusHarness
          initial={makeFocusSession({
            itemId: item.id,
            label: "Late focus",
            plannedMinutes: 25,
            startedAt: new Date(Date.now() - 235 * 60_000).toISOString(),
          })}
        />,
      );
      await act(async () => {
        fireEvent.click(button("+15 minutes"));
        await Promise.resolve();
      });
      expect(screen.getByText("Added 5 minutes to the timer")).toBeTruthy();
      expect(screen.getByRole("timer").textContent).toBe("05:00");
      expect(button("+5 minutes").disabled).toBe(true);
      expect(button("+15 minutes").disabled).toBe(true);
      capExpiredView.unmount();

      // 5) Forgotten timer >= 240m disables +5/+15 even though plannedMinutes is still 25
      open(
        makeFocusSession({
          itemId: item.id,
          label: "Overnight",
          plannedMinutes: 25,
          startedAt: new Date(Date.now() - 240 * 60_000).toISOString(),
        }),
      );
      expect(button("+5 minutes").disabled).toBe(true);
      expect(button("+15 minutes").disabled).toBe(true);
    });

    it("saves the time that has passed, with a note that it keeps until then", async () => {
      const { unmount } = open();
      expect(screen.getByLabelText("Minutes").getAttribute("placeholder")).toBe("5");
      fireEvent.change(noteField(), { target: { value: "Soups are done " } });
      unmount();

      // Another timer has a note of its own
      open({ ...session, id: "next" }).unmount();
      open();
      expect(noteField().value).toBe("Soups are done ");
      fireEvent.click(button("Stop and save"));
      await screen.findByText("Added 5m of focus");
      expect(finish).toHaveBeenCalledWith(session.id, { note: "Soups are done" }, BATCH);
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("lets the user correct the minutes, within reason", async () => {
      open();
      const minutes = screen.getByLabelText<HTMLInputElement>("Minutes");
      expect(minutes.type).toBe("text");
      expect(minutes.inputMode).toBe("numeric");
      const save = (value: string) => {
        fireEvent.change(minutes, { target: { value } });
        fireEvent.click(button("Stop and save"));
      };
      save("0");
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      save("999");
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      save("abc");
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      expect(finish).not.toHaveBeenCalled();
      save("12");
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(finish).toHaveBeenCalledWith(session.id, { actualMinutes: 12 }, BATCH);
    });

    it("completes the item too, and undoes both at once", async () => {
      const update = vi.spyOn(api, "updateItem").mockResolvedValue({ item });
      const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
      open();
      fireEvent.click(await screen.findByRole("button", { name: "Save and complete item" }));
      await screen.findByText('Added 5m of focus and completed "Sketch the menu"');
      expect(update).toHaveBeenCalledWith(item.id, { completedAt: expect.any(String) }, BATCH);
      const batchId = finish.mock.calls[0]?.[2]?.batchId;
      expect(update.mock.calls[0]?.[2]?.batchId).toBe(batchId);
      fireEvent.click(button("Undo"));
      await waitFor(() => expect(undo).toHaveBeenCalledWith(batchId));
    });

    it("can stop without counting the time", async () => {
      const cancel = vi
        .spyOn(api, "cancelFocus")
        .mockResolvedValue({ session: { ...session, status: "canceled" } });
      open();
      fireEvent.click(button("Discard"));
      await screen.findByText("Stopped the timer. The time doesn't count.");
      expect(cancel).toHaveBeenCalledWith(session.id, BATCH);
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("stays open and says why when something goes wrong", async () => {
      finish.mockRejectedValue(new Error("B4Work is not running"));
      open();
      fireEvent.click(button("Stop and save"));
      expect((await screen.findByRole("alert")).textContent).toBe("B4Work is not running");
      expect(onClose).not.toHaveBeenCalled();
    });

    it("renders gracefully without fetching or showing item actions when unlinked or when the item returns 404", async () => {
      const getItemSpy = vi.mocked(api.getItem);
      getItemSpy.mockClear();

      // 1. Unlinked session (itemId: null) skips api.getItem and still saves cleanly
      const unlinkedView = open({ ...session, itemId: null });
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Save and complete item" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Open the item" })).toBeNull();
      fireEvent.click(button("Stop and save"));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      unlinkedView.unmount();

      // 2. Session whose linked item returns 404 hides item actions/card and shows a calm note
      onClose.mockReset();
      getItemSpy.mockRejectedValue(new ApiError("Item not found", 404, "NOT_FOUND"));
      open();
      expect(
        await screen.findByText(
          "The linked item is no longer available. Your timer is still active.",
        ),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Save and complete item" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Open the item" })).toBeNull();
      fireEvent.click(button("Stop and save"));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    });
  });

  describe("dialogs validate minutes explicitly", () => {
    it("refuses out-of-range or non-numeric minutes in StartFocusDialog and AddFocusDialog", async () => {
      const start = vi.spyOn(api, "startFocus").mockResolvedValue({
        session: makeFocusSession({ plannedMinutes: 30 }),
      });
      const log = vi.spyOn(api, "logManualFocus").mockResolvedValue({
        session: makeFocusSession({ actualMinutes: 20, status: "completed" }),
      });
      const onClose = vi.fn();

      const first = show(<StartFocusDialog onClose={onClose} />);
      const startMinutes = screen.getByLabelText<HTMLInputElement>("Minutes");
      expect(startMinutes.type).toBe("text");
      expect(startMinutes.inputMode).toBe("numeric");
      fireEvent.change(startMinutes, { target: { value: "0" } });
      fireEvent.click(button("Start"));
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      fireEvent.change(startMinutes, { target: { value: "250" } });
      fireEvent.click(button("Start"));
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      expect(start).not.toHaveBeenCalled();
      fireEvent.change(startMinutes, { target: { value: "30" } });
      fireEvent.click(button("Start"));
      await waitFor(() => expect(start).toHaveBeenCalledWith({ plannedMinutes: 30 }, BATCH));
      first.unmount();

      show(<AddFocusDialog spaces={[]} dateKey="2026-12-22" onClose={onClose} />);
      const addMinutes = screen.getByLabelText<HTMLInputElement>("Minutes");
      expect(addMinutes.type).toBe("text");
      expect(addMinutes.inputMode).toBe("numeric");
      fireEvent.change(addMinutes, { target: { value: "12.5" } });
      fireEvent.click(button("Add"));
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 240.");
      expect(log).not.toHaveBeenCalled();
      fireEvent.change(addMinutes, { target: { value: "20" } });
      fireEvent.click(button("Add"));
      await waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          { dateKey: "2026-12-22", actualMinutes: 20, spaceId: null },
          BATCH,
        ),
      );
    });
  });

  describe("makes a sound at the end", () => {
    const play = vi.fn();

    class FakeAudio {
      currentTime = 0;
      destination = {};
      resume = async () => {};
      suspend = async () => {};
      createOscillator = () => ({
        frequency: {},
        connect: (to: object) => to,
        start: play,
        stop() {},
      });
      createGain = () => ({
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect: (to: object) => to,
      });
    }

    beforeEach(() => {
      play.mockReset();
      vi.stubGlobal("AudioContext", FakeAudio);
    });

    const waitUntilTheEnd = async (windows = 1) => {
      vi.useFakeTimers();
      const bootstrap = makeBootstrap({ activeFocusSession: makeFocusSession() });
      for (let i = 0; i < windows; i += 1) renderHook(() => useNotifications(bootstrap, vi.fn()));
      await act(() => vi.advanceTimersByTimeAsync(20 * 60_000 + 500));
    };

    it("if the user wants one", async () => {
      show(<FocusWindow session={makeFocusSession()} onClose={vi.fn()} onOpenItem={vi.fn()} />);
      const sound = screen.getByRole("switch", { name: "Sound at the end" });
      expect(sound.getAttribute("aria-checked")).toBe("false");
      await waitUntilTheEnd();
      expect(play).not.toHaveBeenCalled();

      // Turning it on is also a chance to hear it
      fireEvent.click(sound);
      expect(play).toHaveBeenCalledTimes(2);
      cleanup();
      await waitUntilTheEnd();
      expect(play).toHaveBeenCalledTimes(4);
    });

    it("only in one of the open windows", async () => {
      // As an older version has stored it
      window.localStorage.setItem("b4work-focus-chime", "on");
      const held = new Set<string>();
      const request = async (name: string, _options: object, run: (lock: unknown) => unknown) => {
        if (held.has(name)) return run(null);
        held.add(name);
        await run({ name });
      };
      const locks = { value: { request } };
      vi.stubGlobal("navigator", Object.create(navigator, { locks }));
      await waitUntilTheEnd(3);
      expect(play).toHaveBeenCalledTimes(2);
    });

    it("follows a pause and moves the end chime back by the break duration (#115)", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-22T10:10:00.000Z"));
      window.localStorage.setItem("b4work-focus-chime", "on");

      // 25m timer started at 10:00, paused at 10:10 (15m remaining)
      const running = makeFocusSession({
        startedAt: "2026-12-22T10:00:00.000Z",
        plannedMinutes: 25,
      });
      const paused = makeFocusSession({
        startedAt: "2026-12-22T10:00:00.000Z",
        plannedMinutes: 25,
        status: "paused",
        pausedAt: "2026-12-22T10:10:00.000Z",
        pausedMs: 0,
      });

      const { rerender } = renderHook(
        ({ session }: { session: FocusSession | null }) =>
          useNotifications(makeBootstrap({ activeFocusSession: session }), vi.fn()),
        { initialProps: { session: running as FocusSession | null } },
      );

      // Pause immediately; advancing 20 minutes (past the original 10:25 end) MUST NOT chime
      rerender({ session: paused });
      await act(() => vi.advanceTimersByTimeAsync(20 * 60_000));
      expect(play).not.toHaveBeenCalled();

      // Resume at 10:30 with 20m break -> new end is 10:45 (15m left)
      const resumed = makeFocusSession({
        startedAt: "2026-12-22T10:00:00.000Z",
        plannedMinutes: 25,
        status: "running",
        pausedAt: null,
        pausedMs: 20 * 60_000,
      });
      rerender({ session: resumed });
      await act(() => vi.advanceTimersByTimeAsync(14 * 60_000));
      expect(play).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(61_000));
      expect(play).toHaveBeenCalledTimes(2);
    });
  });

  describe("pause, overtime capture, and open-ended sessions (#115)", () => {
    it("pauses and resumes from the sidebar button and freezes the displayed time", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-22T10:10:00.000Z"));
      const running = makeFocusSession({
        label: "Draft memo",
        startedAt: "2026-12-22T10:00:00.000Z",
        plannedMinutes: 25,
      });
      const paused: FocusSession = {
        ...running,
        status: "paused",
        pausedAt: "2026-12-22T10:10:00.000Z",
      };
      const pauseSpy = vi.spyOn(api, "pauseFocus").mockResolvedValue({ session: paused });
      const resumeSpy = vi
        .spyOn(api, "resumeFocus")
        .mockResolvedValue({ session: { ...running, pausedMs: 10 * 60_000 } });

      const view = show(<FocusTimerButton session={running} onOpen={vi.fn()} />);
      await act(async () => {
        fireEvent.click(button("Pause focus timer"));
        await Promise.resolve();
      });
      expect(pauseSpy).toHaveBeenCalledWith(running.id, BATCH);
      view.unmount();

      // While paused, advancing 10 minutes keeps the remaining time frozen at 15:00
      show(<FocusTimerButton session={paused} onOpen={vi.fn()} />);
      expect(button("Focus timer: Draft memo, paused, 15 minutes left").textContent).toContain(
        "Paused · 15:00",
      );
      act(() => vi.advanceTimersByTime(10 * 60_000));
      expect(button("Focus timer: Draft memo, paused, 15 minutes left").textContent).toContain(
        "Paused · 15:00",
      );
      await act(async () => {
        fireEvent.click(button("Resume focus timer"));
        await Promise.resolve();
      });
      expect(resumeSpy).toHaveBeenCalledWith(paused.id, BATCH);
    });

    it("shows honest overtime choices when time is up and lets the user save either planned or elapsed minutes", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-22T11:10:00.000Z"));
      const onClose = vi.fn();
      const overtime = makeFocusSession({
        label: "Write docs",
        plannedMinutes: 25,
        startedAt: "2026-12-22T10:00:00.000Z", // 70 minutes elapsed
      });
      const finish = vi.spyOn(api, "completeFocus").mockResolvedValue({
        session: { ...overtime, status: "completed", actualMinutes: 70 },
      });

      const first = show(<FocusWindow session={overtime} onClose={onClose} onOpenItem={vi.fn()} />);
      expect(screen.getByText("Time is up")).toBeTruthy();
      expect(screen.getByText("25 minutes planned, 70 since you started.")).toBeTruthy();
      expect(screen.getByLabelText("Minutes").getAttribute("placeholder")).toBe("25");
      expect(button("Save 25 minutes")).toBeTruthy();
      expect(button("Save 70 minutes")).toBeTruthy();

      await act(async () => {
        fireEvent.click(button("Save 70 minutes"));
        await Promise.resolve();
      });
      expect(finish).toHaveBeenCalledWith(overtime.id, { actualMinutes: 70 }, BATCH);
      expect(onClose).toHaveBeenCalledTimes(1);
      first.unmount();

      // Forgotten 8-hour timer shows 8h elapsed, offers Save 25, never offers 480
      const overnight = makeFocusSession({
        label: "Overnight timer",
        plannedMinutes: 25,
        startedAt: "2026-12-22T03:10:00.000Z", // 8h = 480m
      });
      show(<FocusWindow session={overnight} onClose={vi.fn()} onOpenItem={vi.fn()} />);
      expect(screen.getByText("25 minutes planned, 8h since you started.")).toBeTruthy();
      expect(button("Save 25 minutes")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Save 480 minutes" })).toBeNull();
    });

    it("starts open-ended sessions from FocusMenu and counts up with a 3-hour check-in", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-22T13:05:00.000Z"));
      const startSpy = vi.spyOn(api, "startFocus").mockResolvedValue({
        session: makeFocusSession({ plannedMinutes: null, label: "Focus session" }),
      });

      const menuView = show(
        <FocusMenu
          bootstrap={makeBootstrap()}
          dateKey="2026-12-22"
          running={null}
          onOpenTimer={vi.fn()}
        />,
      );
      fireEvent.click(button("Focus"));
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Until I stop" }));
        await Promise.resolve();
      });
      expect(startSpy).toHaveBeenCalledWith({ plannedMinutes: null }, BATCH);
      menuView.unmount();

      // Open-ended session running for 3h 05m shows count-up time and check-in prompt
      const longOpen = makeFocusSession({
        label: "Deep research",
        plannedMinutes: null,
        startedAt: "2026-12-22T10:00:00.000Z",
      });
      const checkInSpy = vi.spyOn(api, "checkInFocus").mockResolvedValue({
        session: { ...longOpen, checkedInAt: "2026-12-22T13:05:00.000Z" },
      });

      show(<FocusWindow session={longOpen} onClose={vi.fn()} onOpenItem={vi.fn()} />);
      expect(screen.getByRole("timer").textContent).toBe("185:00");
      expect(screen.getByText("Still focusing?")).toBeTruthy();
      expect(screen.getByText("It has been 3h 5m since you started.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "+5 minutes" })).toBeNull();
      expect(screen.queryByRole("switch", { name: "Sound at the end" })).toBeNull();
      expect(screen.getByLabelText("Minutes").getAttribute("placeholder")).toBe("180");

      await act(async () => {
        fireEvent.click(button("Still here"));
        await Promise.resolve();
      });
      expect(checkInSpy).toHaveBeenCalledWith(longOpen.id);
    });

    it("shows break time inside a single completed session row and updates tab titles cleanly", () => {
      const completedWithBreak = makeFocusSession({
        label: "Write report",
        status: "completed",
        actualMinutes: 35,
        pausedMs: 10 * 60_000,
      });
      show(<FocusSessions sessions={[completedWithBreak]} nameOf={(s) => s.label} />);
      expect(screen.getByText("35m")).toBeTruthy();
      expect(screen.getByText("Write report")).toBeTruthy();
      expect(screen.getByText("with a break of 10m")).toBeTruthy();

      const paused = makeFocusSession({
        label: "Ship v1.9",
        plannedMinutes: 25,
        status: "paused",
        startedAt: "2026-12-22T10:00:00.000Z",
        pausedAt: "2026-12-22T10:10:00.000Z",
      });
      expect(
        formatDocumentTitle({
          pathname: "/today",
          bootstrap: makeBootstrap({ activeFocusSession: paused }),
          nowMs: Date.parse("2026-12-22T10:25:00.000Z"),
        }),
      ).toBe("(Paused 15:00) Ship v1.9 · B4Work");

      const openEnded = makeFocusSession({
        label: "Explore code",
        plannedMinutes: null,
        startedAt: "2026-12-22T10:00:00.000Z",
      });
      expect(
        formatDocumentTitle({
          pathname: "/today",
          bootstrap: makeBootstrap({ activeFocusSession: openEnded }),
          nowMs: Date.parse("2026-12-22T10:15:00.000Z"),
        }),
      ).toBe("(15:00) Explore code · B4Work");
      expect(
        formatDocumentTitle({
          pathname: "/today",
          bootstrap: makeBootstrap({ activeFocusSession: openEnded }),
          nowMs: Date.parse("2026-12-22T13:05:00.000Z"),
        }),
      ).toBe("Still focusing? · B4Work");
    });
  });
});

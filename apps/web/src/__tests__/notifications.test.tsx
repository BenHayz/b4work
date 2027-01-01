import type { Alert, BootstrapPayload, FocusSession } from "@b4work/contracts";
import { resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import * as listeningTab from "../lib/listeningTab.ts";
import {
  takeBackNotification,
  tellUser,
  turnOffNotifications,
  turnOnNotifications,
} from "../lib/notifications.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { useLiveSync } from "../lib/useLiveSync.ts";
import { useNotifications } from "../lib/useNotifications.ts";
import { writeStored } from "../lib/useStoredState.ts";
import { NotificationsHint } from "../modules/agents/NotificationsHint.tsx";
import { NotificationsCard } from "../settings/NotificationsCard.tsx";
import { makeBootstrap, makeSpace, show } from "./fixtures.tsx";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

/** What a browser has for notifications. It keeps the ones that it has shown. */
class FakeNotification {
  static permission: NotificationPermission;
  /** What the user says when the browser asks. */
  static answer: NotificationPermission;
  static asked: number;
  static shown: FakeNotification[];
  static async requestPermission() {
    FakeNotification.asked += 1;
    FakeNotification.permission = FakeNotification.answer;
    return FakeNotification.answer;
  }

  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(title: string, options: NotificationOptions) {
    this.title = title;
    this.options = options;
    FakeNotification.shown.push(this);
  }
}

/** Locks for all windows of a browser, as far as B4Work uses them. */
class FakeLocks {
  #held = new Set<string>();
  async request(name: string, _options: LockOptions, run: (lock: unknown) => Promise<void>) {
    if (this.#held.has(name)) return run(null);
    this.#held.add(name);
    await run({ name });
    this.#held.delete(name);
  }
}

const QUESTION: Alert = {
  id: "event-1",
  topic: "item:gate",
  title: 'Claude Code asks about "Fix the gate"',
  text: "Blue or green?",
  itemId: "gate",
  spaceId: null,
};

describe("Notifications", () => {
  let hasFocus: boolean;
  const shownTitles = () => FakeNotification.shown.map(({ title }) => title);
  const theSwitch = () => screen.getByRole("switch", { name: "Show notifications" });
  const isOn = () => theSwitch().getAttribute("aria-checked") === "true";

  beforeEach(() => {
    Object.assign(FakeNotification, { permission: "default", answer: "granted" });
    Object.assign(FakeNotification, { asked: 0, shown: [] });
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: new FakeLocks() } }));
    hasFocus = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
  });

  afterEach(() => {
    cleanup();
    navigate.mockReset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  function allow() {
    FakeNotification.permission = "granted";
    writeStored("b4work-notifications", true);
  }

  describe("in the settings", () => {
    const showCard = (bootstrap = makeBootstrap()) =>
      show(<NotificationsCard bootstrap={bootstrap} />);

    it("are off until the user turns them on, and then show what they look like", async () => {
      showCard();
      expect(isOn()).toBe(false);
      expect(FakeNotification.asked).toBe(0);

      fireEvent.click(theSwitch());
      await waitFor(() => expect(isOn()).toBe(true));
      expect(shownTitles()).toEqual(["Notifications are on"]);
      fireEvent.click(screen.getByRole("button", { name: "Show an example" }));
      expect(shownTitles()).toHaveLength(2);

      fireEvent.click(theSwitch());
      expect(isOn()).toBe(false);
      expect(screen.queryByRole("button", { name: "Show an example" })).toBeNull();
      // The browser asks once and remembers the answer
      fireEvent.click(theSwitch());
      await waitFor(() => expect(isOn()).toBe(true));
      expect(FakeNotification.asked).toBe(1);
    });

    it("say what to do when the browser blocks them, and work once it doesn't", async () => {
      FakeNotification.answer = "denied";
      showCard();
      fireEvent.click(theSwitch());
      await screen.findByText(/^Your browser blocks notifications from B4Work/);
      expect(isOn()).toBe(false);
      expect(FakeNotification.shown).toEqual([]);

      FakeNotification.permission = "granted";
      fireEvent.focus(window);
      await waitFor(() => expect(isOn()).toBe(true));
    });

    it("stay off when the browser's question is closed without an answer", async () => {
      FakeNotification.answer = "default";
      showCard();
      fireEvent.click(theSwitch());
      await waitFor(() => expect(FakeNotification.asked).toBe(1));
      expect(isOn()).toBe(false);
      expect(screen.queryByText(/blocks notifications/)).toBeNull();
    });

    it("say why they aren't there at an address without https", () => {
      vi.stubGlobal("isSecureContext", false);
      showCard();
      expect((theSwitch() as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText(/only allow notifications on the computer that/)).toBeTruthy();
    });

    it("say so when the browser has them and doesn't let a page use them, as on phones", async () => {
      vi.stubGlobal(
        "Notification",
        class {
          static permission = "granted";
          constructor() {
            throw new TypeError("Illegal constructor");
          }
        },
      );
      // It remembers that for as long as the page is open
      vi.resetModules();
      const { NotificationsCard: FreshCard } = await import("../settings/NotificationsCard.tsx");
      show(<FreshCard bootstrap={makeBootstrap()} />);
      fireEvent.click(theSwitch());
      await screen.findByText("This browser can't show notifications.");
      expect((theSwitch() as HTMLButtonElement).disabled).toBe(true);
    });

    it("say that a closed window is no problem in the desktop app", () => {
      vi.stubGlobal("b4workDesktop", {});
      allow();
      showCard();
      screen.getByText(/^Also while the window is closed.* allow them for B4Work in the settings/);
      expect(screen.queryByText(/browser/)).toBeNull();
    });

    it("only speak of what this workspace has", () => {
      const without = (...off: string[]) =>
        makeBootstrap({
          modules: resolveEffectiveModules([]).map((entry) =>
            off.includes(entry.manifest.id)
              ? { ...entry, globalMode: "disabled" as const, effectiveEnabled: false }
              : entry,
          ),
        });
      const { unmount } = showCard(without("agents"));
      expect(screen.getByText("Your computer tells you when a focus timer ends.")).toBeTruthy();
      unmount();
      showCard(without("agents", "today"));
      expect(screen.queryByText("Notifications")).toBeNull();
    });

    it("keeps the morning and timed-item reminders off by default, explains when notifications are off, and saves changes when on", async () => {
      const saveSpy = vi.spyOn(api, "updateReminderSettings").mockImplementation(async (patch) => ({
        morningReminderEnabled: patch.morningReminderEnabled ?? false,
        morningReminderTime: patch.morningReminderTime ?? "09:00",
        calendarFeedReminders: patch.calendarFeedReminders ?? false,
        timedItemReminderEnabled: patch.timedItemReminderEnabled ?? false,
      }));

      // Notifications off: both reminder switches are off and disabled with explanation
      const { unmount } = showCard();
      const morningSwitch = screen.getByRole("switch", {
        name: "Morning reminder",
      }) as HTMLButtonElement;
      expect(morningSwitch.getAttribute("aria-checked")).toBe("false");
      expect(morningSwitch.disabled).toBe(true);
      const timedSwitch = screen.getByRole("switch", {
        name: "Before items with a time",
      }) as HTMLButtonElement;
      expect(timedSwitch.getAttribute("aria-checked")).toBe("false");
      expect(timedSwitch.disabled).toBe(true);
      expect(
        screen.getByText("Turn on notifications above to get a morning reminder."),
      ).toBeTruthy();
      expect(screen.queryByLabelText("Morning reminder time")).toBeNull();
      unmount();

      // Notifications on: user can enable morning reminder, pick a start time, and toggle timed-item alerts
      allow();
      showCard();
      const enabledSwitch = screen.getByRole("switch", {
        name: "Morning reminder",
      }) as HTMLButtonElement;
      expect(enabledSwitch.disabled).toBe(false);
      fireEvent.click(enabledSwitch);
      await waitFor(() => expect(saveSpy).toHaveBeenCalledWith({ morningReminderEnabled: true }));
      const timeInput = await screen.findByLabelText<HTMLInputElement>("Morning reminder time");
      expect(timeInput.value).toBe("09:00");
      fireEvent.change(timeInput, { target: { value: "08:15" } });
      await waitFor(() => expect(saveSpy).toHaveBeenCalledWith({ morningReminderTime: "08:15" }));
      const enabledTimedSwitch = screen.getByRole("switch", {
        name: "Before items with a time",
      }) as HTMLButtonElement;
      expect(enabledTimedSwitch.disabled).toBe(false);
      fireEvent.click(enabledTimedSwitch);
      await waitFor(() => expect(saveSpy).toHaveBeenCalledWith({ timedItemReminderEnabled: true }));
    });
  });

  it("are offered once on the Agents page", async () => {
    const { unmount } = show(<NotificationsHint />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications" }));
    await waitFor(() => expect(screen.queryByText(/Your computer can tell you/)).toBeNull());
    expect(shownTitles()).toEqual(["Notifications are on"]);
    unmount();

    window.localStorage.clear();
    show(<NotificationsHint />);
    fireEvent.click(screen.getByRole("button", { name: "No, thanks" }));
    expect(screen.queryByText(/Your computer can tell you/)).toBeNull();
    cleanup();
    show(<NotificationsHint />);
    expect(screen.queryByText(/Your computer can tell you/)).toBeNull();
  });

  describe("when something needs the user", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      allow();
    });

    it("come from the computer, and a click opens it in B4Work", async () => {
      const open = vi.fn();
      const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
      tellUser(QUESTION, open);
      await vi.runAllTimersAsync();
      const [notification] = FakeNotification.shown;
      expect(notification?.title).toBe('Claude Code asks about "Fix the gate"');
      expect(notification?.options).toMatchObject({ body: "Blue or green?", tag: "item:gate" });

      notification?.onclick?.();
      expect(focus).toHaveBeenCalled();
      expect(open).toHaveBeenCalled();
      expect(notification?.close).toHaveBeenCalled();
    });

    it("bring the window of the desktop app back with a click", async () => {
      const showWindow = vi.fn(async () => {});
      vi.stubGlobal("b4workDesktop", { showWindow });
      vi.spyOn(window, "focus").mockImplementation(() => {});
      tellUser(QUESTION);
      await vi.runAllTimersAsync();
      expect(showWindow).not.toHaveBeenCalled();
      FakeNotification.shown[0]?.onclick?.();
      expect(showWindow).toHaveBeenCalledOnce();
    });

    it("are messages in the app while the user looks at it", () => {
      hasFocus = true;
      const open = vi.fn();
      render(<ToastProvider>{null}</ToastProvider>);
      act(() => void tellUser({ ...QUESTION, text: "Blue ".repeat(60) }, open));
      const message = screen.getByRole("status").textContent ?? "";
      expect(message).toMatch(/^Claude Code asks about "Fix the gate": (Blue )+Blue…Open$/);
      expect(message.length).toBeLessThan(170);
      // Long enough to read it
      act(() => vi.advanceTimersByTime(10_000));
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(open).toHaveBeenCalled();
      expect(FakeNotification.shown).toEqual([]);
    });

    it("come once, however many windows are open", async () => {
      tellUser(QUESTION);
      tellUser(QUESTION);
      await vi.runAllTimersAsync();
      expect(FakeNotification.shown).toHaveLength(1);

      // The window that the user looks at goes first
      const next = { ...QUESTION, id: "event-2" };
      render(<ToastProvider>{null}</ToastProvider>);
      tellUser(next);
      hasFocus = true;
      act(() => void tellUser(next));
      expect(screen.getAllByRole("status")).toHaveLength(1);
      hasFocus = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeNotification.shown).toHaveLength(1);
    });

    it("don't come when they are off", async () => {
      writeStored("b4work-notifications", false);
      tellUser(QUESTION);
      hasFocus = true;
      render(<ToastProvider>{null}</ToastProvider>);
      act(() => void tellUser(QUESTION));
      await vi.runAllTimersAsync();
      expect(FakeNotification.shown).toEqual([]);
      expect(screen.queryByRole("status")).toBeNull();
    });
  });

  it("follow the live updates, and go away once the user has answered in the app", async () => {
    vi.useFakeTimers();
    allow();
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
    renderHook(() => useLiveSync(tellUser), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });
    const send = (type: string, data: object) =>
      act(async () => {
        listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(data) }));
        await vi.advanceTimersByTimeAsync(500);
      });

    await send("alert", QUESTION);
    const [notification] = FakeNotification.shown;
    expect(notification?.title).toBe(QUESTION.title);
    const change = { seq: 2, action: "item.updated", entityType: "item", entityId: "gate" };
    await send("change", { ...change, actorType: "agent" });
    expect(notification?.close).not.toHaveBeenCalled();
    await send("change", { ...change, actorType: "user" });
    expect(notification?.close).toHaveBeenCalledOnce();
    takeBackNotification("item:gate");
    expect(notification?.close).toHaveBeenCalledOnce();
  });

  it("advertises ?alerts=1 on /api/stream only when notifications are actively on, and reconnects when toggled", async () => {
    const opened: Array<{ url: string; closed: boolean }> = [];
    vi.stubGlobal(
      "EventSource",
      class {
        url: string;
        entry: { url: string; closed: boolean };
        constructor(url: string) {
          this.url = url;
          this.entry = { url, closed: false };
          opened.push(this.entry);
        }
        addEventListener() {}
        removeEventListener() {}
        close() {
          this.entry.closed = true;
        }
      },
    );

    const { unmount } = renderHook(() => useLiveSync(tellUser), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });

    // Notifications start off -> connects without ?alerts=1
    expect(opened.map((s) => s.url)).toEqual(["/api/stream"]);

    // Turning notifications on closes the silent stream and reconnects with ?alerts=1
    await act(async () => {
      await turnOnNotifications();
    });
    expect(opened[0]?.closed).toBe(true);
    expect(opened.map((s) => s.url)).toEqual(["/api/stream", "/api/stream?alerts=1"]);

    // Turning notifications off closes the alert stream and reconnects without ?alerts=1
    act(() => {
      turnOffNotifications();
    });
    expect(opened[1]?.closed).toBe(true);
    expect(opened.map((s) => s.url)).toEqual([
      "/api/stream",
      "/api/stream?alerts=1",
      "/api/stream",
    ]);
    unmount();

    // Non-secure HTTP context or blocked permission never sends ?alerts=1 even if preference is true
    opened.length = 0;
    writeStored("b4work-notifications", true);
    FakeNotification.permission = "denied";
    const blocked = renderHook(() => useLiveSync(tellUser), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });
    expect(opened.map((s) => s.url)).toEqual(["/api/stream"]);
    blocked.unmount();

    opened.length = 0;
    FakeNotification.permission = "granted";
    vi.stubGlobal("isSecureContext", false);
    const insecure = renderHook(() => useLiveSync(tellUser), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });
    expect(opened.map((s) => s.url)).toEqual(["/api/stream"]);
    insecure.unmount();
  });

  describe("in the app", () => {
    const openItem = vi.fn();
    const mountNotifications = (bootstrap: BootstrapPayload) =>
      renderHook((props) => useNotifications(props, openItem), { initialProps: bootstrap });

    beforeEach(() => {
      vi.useFakeTimers();
      allow();
      openItem.mockReset();
    });

    it("open the item, or else the page with the request", async () => {
      const garden = makeSpace("garden", "Garden");
      const request = { ...QUESTION, itemId: null, spaceId: "garden" };
      const click = async (bootstrap: BootstrapPayload, alert: Alert) => {
        mountNotifications(bootstrap).result.current(alert);
        await vi.runAllTimersAsync();
        FakeNotification.shown.at(-1)?.onclick?.();
      };
      await click(makeBootstrap(), QUESTION);
      expect(openItem).toHaveBeenCalledWith("gate");

      await click(makeBootstrap({ spaces: [garden] }), { ...request, id: "event-2" });
      expect(navigate).toHaveBeenLastCalledWith({ to: "/agents" });

      const modules = resolveEffectiveModules([]).map((entry) =>
        entry.manifest.id === "agents" ? { ...entry, globalMode: "per_space" as const } : entry,
      );
      await click(makeBootstrap({ modules, spaces: [garden] }), { ...request, id: "event-3" });
      expect(navigate).toHaveBeenLastCalledWith({
        to: "/s/$slug",
        params: { slug: "garden" },
        search: { view: "agents" },
      });

      const morning: Alert = {
        id: "morning-reminder:2026-12-27",
        topic: "morning-reminder",
        title: "Due today",
        text: "Pay the rent, and 2 more",
        itemId: null,
        spaceId: null,
        route: "/today",
      };
      await click(makeBootstrap(), morning);
      expect(navigate).toHaveBeenLastCalledWith({ to: "/today" });
    });

    it("come when a focus timer ends, also after it was made longer", async () => {
      const activeFocusSession = {
        id: "f1",
        label: "Fix the gate",
        startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
        plannedMinutes: 25,
      } as FocusSession;
      const { rerender } = mountNotifications(makeBootstrap({ activeFocusSession }));
      vi.advanceTimersByTime(4 * 60_000);
      const longer = { ...activeFocusSession, plannedMinutes: 30 };
      rerender(makeBootstrap({ activeFocusSession: longer }));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(FakeNotification.shown).toEqual([]);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(shownTitles()).toEqual(["Focus time is over"]);
      expect(FakeNotification.shown[0]?.options.body).toBe("Fix the gate");
      cleanup();

      // It ended while B4Work was closed
      mountNotifications(makeBootstrap({ activeFocusSession: longer }));
      await vi.runAllTimersAsync();
      expect(FakeNotification.shown).toHaveLength(1);
    });

    it("don't come from a tab that can't know whether the timer still runs", async () => {
      vi.spyOn(listeningTab, "isListening").mockReturnValue(false);
      const activeFocusSession = {
        id: "f1",
        label: "Fix the gate",
        startedAt: new Date().toISOString(),
        plannedMinutes: 25,
      } as FocusSession;
      mountNotifications(makeBootstrap({ activeFocusSession }));
      await vi.advanceTimersByTimeAsync(26 * 60_000);
      expect(FakeNotification.shown).toEqual([]);
    });

    it("leave the number of things that wait on the icon of the installed app", () => {
      const setAppBadge = vi.fn(async () => {});
      vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { setAppBadge }));
      const counts = { ...makeBootstrap().counts, needsMe: 2, pendingProposals: 1 };
      const { rerender } = mountNotifications(makeBootstrap({ counts }));
      expect(setAppBadge).toHaveBeenLastCalledWith(3);
      rerender(makeBootstrap());
      expect(setAppBadge).toHaveBeenLastCalledWith(0);

      // Per-Space Agents mode with Today disabled still counts both needsMe and pendingProposals
      const garden = makeSpace("garden", "Garden");
      const perSpaceModules = resolveEffectiveModules([]).map((entry) => {
        if (entry.manifest.id === "today") {
          return { ...entry, globalMode: "disabled" as const, effectiveEnabled: false };
        }
        if (entry.manifest.id === "agents") {
          return { ...entry, globalMode: "per_space" as const, effectiveEnabled: false };
        }
        return entry;
      });
      const gardenWithAgents = {
        ...garden,
        modules: resolveEffectiveModules([]).map((entry) =>
          entry.manifest.id === "agents"
            ? { ...entry, globalMode: "per_space" as const, effectiveEnabled: true }
            : entry,
        ),
      };
      rerender(
        makeBootstrap({
          modules: perSpaceModules,
          spaces: [gardenWithAgents],
          counts: { ...makeBootstrap().counts, needsMe: 2, pendingProposals: 3 },
        }),
      );
      expect(setAppBadge).toHaveBeenLastCalledWith(5);

      // Loading window (bootstrap undefined) does not flash 0 to setAppBadge or showCount
      const showCount = vi.fn(async () => {});
      vi.stubGlobal("b4workDesktop", { showCount });
      setAppBadge.mockClear();
      renderHook(() => useNotifications(undefined, openItem));
      expect(setAppBadge).not.toHaveBeenCalled();
      expect(showCount).not.toHaveBeenCalled();
    });
  });
});

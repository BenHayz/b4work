import type {
  BootstrapPayload,
  PrQueueEntry,
  PrQueueSettings,
  PrQueueSnapshot,
} from "@b4work/contracts";
import { DEFAULT_PR_QUEUE_SETTINGS } from "@b4work/contracts";
import { ONBOARDING_PRESETS, resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { PrReviewSummaryCard } from "../modules/today/PrReviewSummaryCard.tsx";
import { PrReviewQueuePanel } from "../shell/PrReviewQueuePanel.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: (props: { children: ReactNode; to: string; search?: Record<string, string> }) => (
    <a href={props.to}>{props.children}</a>
  ),
}));

function makeBootstrap(overrides: Partial<BootstrapPayload> = {}): BootstrapPayload {
  return {
    version: "1.8.0",
    isFirstRun: false,
    todayDateKey: "2026-12-22",
    modules: resolveEffectiveModules([]),
    presets: ONBOARDING_PRESETS,
    spaceTemplates: [],
    activeCommands: [],
    spaces: [],
    labels: [],
    pins: [],
    recentEvents: [],
    activeFocusSession: null,
    prReviewQueueEnabled: true,
    counts: {
      intake: 0,
      today: 0,
      todayAttention: 0,
      needsMe: 0,
      waitingOnAgents: 0,
      pendingProposals: 0,
      later: 0,
      openItems: 0,
      pages: 0,
    },
    ...overrides,
  } as unknown as BootstrapPayload;
}

function makeEntry(overrides: Partial<PrQueueEntry> = {}): PrQueueEntry {
  const number = overrides.number ?? 12;
  const repo = overrides.repo ?? "acme/app";
  const url = `https://github.com/${repo}/pull/${number}`;
  return {
    canonicalUrl: url,
    url,
    repo,
    number,
    title: `PR #${number}`,
    author: "alex",
    involvement: "review_requested",
    isDraft: false,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    additions: 20,
    deletions: 5,
    changedFiles: 2,
    baseRefName: "main",
    headRefName: `feat/pr-${number}`,
    ciState: "success",
    mergeable: "mergeable",
    mergeStateStatus: "CLEAN",
    reviewDecision: "review_required",
    unresolvedThreads: 0,
    labels: [],
    milestoneTitle: null,
    milestoneDueOn: null,
    bucket: "quick_win",
    score: 400,
    readyToMerge: false,
    blocksCount: 0,
    stackedChildNumbers: [],
    stackParent: null,
    reasons: [{ code: "quick_win", label: "Quick win · +20/-5", tone: "positive" }],
    notReadyReasons: [],
    snoozedUntil: null,
    t3Thread: null,
    space: null,
    ...overrides,
  };
}

function renderWithProviders(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>{node}</ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PrReviewQueuePanel and Today summary", () => {
  it("offers an opt-in enable button when the queue is switched off", async () => {
    vi.spyOn(api, "getPrQueue").mockResolvedValue({
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: false },
      queue: null,
    });
    const update = vi.spyOn(api, "updatePrQueueSettings").mockResolvedValue({
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
    });

    renderWithProviders(<PrReviewQueuePanel bootstrap={makeBootstrap()} todayKey="2026-12-22" />);

    const btn = await screen.findByRole("button", { name: /Turn on PR review queue/i });
    fireEvent.click(btn);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ enabled: true }));
  });

  it("renders ranked tiers, collapses not-ready PRs by default, and wires T3, Focus, and Snooze actions", async () => {
    const enabledSettings: PrQueueSettings = { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true };
    const snapshot: PrQueueSnapshot = {
      fetchedAt: "2026-12-22T12:00:00.000Z",
      viewerLogin: "alex",
      t3Connected: true,
      truncated: false,
      totalAvailable: 3,
      counts: {
        total: 3,
        ready: 2,
        unblock: 1,
        quickWin: 1,
        deepReview: 0,
        needsWork: 1,
        snoozed: 0,
        ciFailing: 1,
        ciPending: 0,
        conflicting: 0,
        agentWorking: 0,
        drafts: 0,
        stacked: 0,
      },
      entries: [
        makeEntry({
          number: 50,
          repo: "acme/core",
          title: "Security hotfix",
          bucket: "unblock",
          reasons: [{ code: "t3_waiting", label: "Waiting for you in T3", tone: "urgent" }],
          t3Thread: {
            threadId: "thread-50",
            environmentId: "env-1",
            title: "Security hotfix",
            link: "t3code://threads/env-1/thread-50",
            status: "waiting",
            isWorking: false,
            waitingForInput: true,
          },
          space: {
            spaceId: "sp-core",
            spaceName: "Core",
            spaceSlug: "core",
            spaceColor: "#346bf1",
            targetDate: null,
          },
        }),
        makeEntry({
          number: 51,
          repo: "acme/docs",
          title: "Fix docs typo",
          bucket: "quick_win",
        }),
        makeEntry({
          number: 52,
          repo: "acme/core",
          title: "Failing build PR",
          bucket: "needs_work",
          ciState: "failure",
          reasons: [{ code: "not_ready", label: "CI failing", tone: "warning" }],
          notReadyReasons: ["CI failing"],
        }),
      ],
    };

    vi.spyOn(api, "getPrQueue").mockResolvedValue({ settings: enabledSettings, queue: snapshot });
    const openT3 = vi.spyOn(api, "openPrQueueT3").mockResolvedValue({ opened: true });
    const snooze = vi.spyOn(api, "snoozePrInQueue").mockResolvedValue({
      snooze: { canonicalUrl: "https://github.com/acme/core/pull/50", until: "2026-12-23" },
    });
    const startFocus = vi.spyOn(api, "startFocus").mockResolvedValue({
      session: { id: "focus-1" } as unknown as Awaited<
        ReturnType<typeof api.startFocus>
      >["session"],
    });

    renderWithProviders(<PrReviewQueuePanel bootstrap={makeBootstrap()} todayKey="2026-12-22" />);

    expect(await screen.findByText("Security hotfix")).toBeTruthy();
    expect(screen.getByText("Fix docs typo")).toBeTruthy();
    // Not ready yet is collapsed by default
    expect(screen.queryByText("Failing build PR")).toBeNull();

    // Expand Not ready yet
    fireEvent.click(screen.getByRole("button", { name: /Not ready yet/i }));
    expect(screen.getByText("Failing build PR")).toBeTruthy();

    // Open in T3
    fireEvent.click(screen.getByRole("button", { name: /Open in T3/i }));
    await waitFor(() =>
      expect(openT3).toHaveBeenCalledWith({ threadId: "thread-50", environmentId: "env-1" }),
    );

    // Focus button launches a Focus session in the matched Space without creating any item
    const focusButtons = screen.getAllByRole("button", { name: /^Focus$/i });
    const firstFocus = focusButtons[0];
    expect(firstFocus).toBeDefined();
    if (firstFocus) fireEvent.click(firstFocus);
    await waitFor(() =>
      expect(startFocus).toHaveBeenCalledWith({
        spaceId: "sp-core",
        label: "Review #50: Security hotfix",
        plannedMinutes: 25,
      }),
    );

    // Snooze button snoozes until tomorrow
    const snoozeButtons = screen.getAllByRole("button", { name: /^Snooze$/i });
    const firstSnooze = snoozeButtons[0];
    expect(firstSnooze).toBeDefined();
    if (firstSnooze) fireEvent.click(firstSnooze);
    await waitFor(() =>
      expect(snooze).toHaveBeenCalledWith({
        url: "https://github.com/acme/core/pull/50",
        until: "2026-12-23",
      }),
    );
  });

  it("renders Today summary card only when enabled and ready PRs exist", async () => {
    const spy = vi.spyOn(api, "getPrQueue").mockResolvedValue({
      settings: { ...DEFAULT_PR_QUEUE_SETTINGS, enabled: true },
      queue: {
        fetchedAt: "2026-12-22T12:00:00.000Z",
        viewerLogin: "alex",
        t3Connected: false,
        truncated: false,
        totalAvailable: 5,
        counts: {
          total: 5,
          ready: 3,
          unblock: 1,
          quickWin: 2,
          deepReview: 0,
          needsWork: 2,
          snoozed: 0,
          ciFailing: 1,
          ciPending: 0,
          conflicting: 0,
          agentWorking: 0,
          drafts: 1,
          stacked: 0,
        },
        entries: [],
      },
    });

    const { rerender } = renderWithProviders(
      <PrReviewSummaryCard enabled={false} todayKey="2026-12-22" />,
    );
    expect(spy).not.toHaveBeenCalled();

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <PrReviewSummaryCard enabled todayKey="2026-12-22" />
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/3 pull requests ready to review/i)).toBeTruthy();
    expect(screen.getByText(/1 unblock & urgent · 2 quick wins/i)).toBeTruthy();
  });
});

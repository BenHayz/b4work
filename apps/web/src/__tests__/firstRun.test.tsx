import type { BootstrapPayload, FirstSteps } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { GeneralSettings } from "../settings/GeneralSettings.tsx";
import { FirstStepsCard, SETUP_AGENT_PROMPT } from "../shell/FirstStepsCard.tsx";
import { SampleButton } from "../shell/SampleButton.tsx";
import { WelcomeDialog } from "../shell/WelcomeDialog.tsx";
import { makeBootstrap, makeSpace, show } from "./fixtures.tsx";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
  Link: (props: { children: ReactNode; to: string; params?: Record<string, string> }) => (
    <a href={props.to.replace(/\$(\w+)/, (_match, name) => props.params?.[name] ?? "")}>
      {props.children}
    </a>
  ),
}));

const firstSteps = (...done: string[]): FirstSteps => ({
  hidden: false,
  steps: (["add_item", "complete_item", "open_space", "open_settings"] as const).map((id) => ({
    id,
    done: done.includes(id),
  })),
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("The welcome dialog", () => {
  const start = () => {
    const onDone = vi.fn();
    show(<WelcomeDialog bootstrap={makeBootstrap({ isFirstRun: true })} onDone={onDone} />);
    return onDone;
  };

  it("starts with the simple setup unless you pick another one", async () => {
    const bootstrap = makeBootstrap();
    const complete = vi.spyOn(api, "completeOnboarding").mockResolvedValue({ bootstrap });
    const onDone = start();
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "Welcome to B4Work" });
    expect(dialog.open).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: /^Simple/ }).checked).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: /Check for updates automatically/ })
        .checked,
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(bootstrap));
    expect(complete).toHaveBeenCalledWith({
      presetId: "custom",
      seedStarterSpaces: true,
      addSample: false,
      autoCheckUpdates: false,
    });
  });

  it("sets up what you choose, and says so when that fails", async () => {
    const complete = vi
      .spyOn(api, "completeOnboarding")
      .mockRejectedValue(new Error("The disk is full"));
    start();
    fireEvent.click(screen.getByRole("radio", { name: /^Everything/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /two Spaces/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /sample project/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Check for updates automatically/ }));
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));

    await screen.findByText(/The disk is full/);
    expect(complete).toHaveBeenCalledWith({
      presetId: "life_os",
      seedStarterSpaces: false,
      addSample: true,
      autoCheckUpdates: true,
    });
  });

  it("stays open, and shows the way to a backup", () => {
    start();
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    dialog.close();
    expect(dialog.open).toBe(true);
    const link = screen.getByRole("link", { name: "Restore a backup instead" });
    expect(link.getAttribute("href")).toBe("/settings/backups");
    expect(screen.getByRole("button", { name: "Find backups in a folder…" })).toBeTruthy();
  });

  it("lets someone find and restore a backup from a folder without copying into it, then explains what did not come along", async () => {
    const usbDir = "/Volumes/USB/B4Work Backups";
    const remoteAt = new Date(2026, 11, 20, 9, 0, 0).toISOString();
    vi.spyOn(api, "getBackupOffsite").mockResolvedValue({
      offsite: {
        config: { dir: null, autoCopy: true, lastSyncedAt: null, lastError: null },
        destinations: [],
        syncedFilenames: [],
        onlyOffsite: [],
        totalLocalCount: 0,
        syncedCount: 0,
        totalFiles: 0,
        syncedFiles: 0,
        destinationAccessible: false,
        canPickFolder: false,
      },
    });
    const browse = vi.spyOn(api, "browseBackups").mockResolvedValue({
      dir: usbDir,
      backups: [
        {
          filename: "b4work-2026-12-20-090000.sqlite",
          sizeBytes: 872_000,
          createdAt: remoteAt,
          computerName: "Alex's old laptop",
          source: "folder",
          locationKey: "folder:Alex's old laptop/b4work-2026-12-20-090000.sqlite",
        },
      ],
    });
    const syncOffsite = vi.spyOn(api, "syncBackupOffsite");
    const updateOffsite = vi.spyOn(api, "updateBackupOffsite");
    vi.spyOn(api, "verifyBackup").mockResolvedValue({
      verification: {
        ok: true,
        filePath: "b4work-2026-12-20-090000.sqlite",
        sizeBytes: 872_000,
        integrityOk: true,
        foreignKeysOk: true,
        fts5Ok: true,
        schemaValid: true,
        counts: {
          spaces: 2,
          items: 8,
          pages: 61,
          habits: 0,
          cycles: 0,
          standingOrders: 0,
          focusSessions: 0,
          events: 40,
        },
        errors: [],
      },
    });
    const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
      restore: {
        at: new Date(2026, 11, 25, 21, 30, 0).toISOString(),
        backupFilename: "b4work-2026-12-20-090000.sqlite",
        backupComputerName: "Alex's old laptop",
        safetyCopyFilename: null,
        notBroughtAlong: ["email", "t3", "mirror"],
      },
      counts: {
        spaces: 2,
        items: 8,
        pages: 61,
        habits: 0,
        cycles: 0,
        standingOrders: 0,
        focusSessions: 0,
        events: 40,
      },
      notBroughtAlong: ["email", "t3", "mirror"],
    });

    start();
    fireEvent.click(screen.getByRole("button", { name: "Find backups in a folder…" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Folder to look in" }), {
      target: { value: usbDir },
    });
    fireEvent.click(screen.getByRole("button", { name: "Look in folder" }));
    await waitFor(() => expect(browse).toHaveBeenCalledWith(usbDir));
    expect(syncOffsite).not.toHaveBeenCalled();
    expect(updateOffsite).not.toHaveBeenCalled();

    expect(await screen.findByText(/From Alex's old laptop/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Restore the backup from / }));
    await screen.findByText(/This backup has 2 Spaces, 8 items, and 61 pages\./);
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));

    await waitFor(() =>
      expect(restore).toHaveBeenCalledWith("b4work-2026-12-20-090000.sqlite", {
        source: "folder",
        computerName: "Alex's old laptop",
        dir: usbDir,
      }),
    );

    // Post-restore confirmation displays missing features with direct links + Connect your agents here too.
    expect(await screen.findByRole("heading", { name: "Backup restored" })).toBeTruthy();
    const notice = screen.getByText(/were set up on the other computer\./);
    expect(notice.textContent).toContain(
      "Email, T3 Code and the Markdown folder were set up on the other computer. Set them up here. Connect your agents here too.",
    );
    expect(screen.getByRole("link", { name: "Email" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
    expect(screen.getByRole("link", { name: "T3 Code" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
    expect(screen.getByRole("link", { name: "the Markdown folder" }).getAttribute("href")).toBe(
      "/settings/data",
    );
    expect(screen.getByRole("link", { name: "Connect your agents" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
    expect(syncOffsite).not.toHaveBeenCalled();
  });
});

describe("The first steps on Today", () => {
  const showCard = (overrides: Partial<BootstrapPayload>) => {
    const onAddItem = vi.fn();
    show(<FirstStepsCard bootstrap={makeBootstrap(overrides)} onAddItem={onAddItem} />);
    return onAddItem;
  };
  const card = () => screen.queryByRole("region", { name: /First steps/ });

  it("lead to what they are about, and show what is done", () => {
    const onAddItem = showCard({
      firstSteps: firstSteps("complete_item"),
      spaces: [makeSpace("home", "Home"), makeSpace("sample", "Sample Project")],
      sample: { spaceId: "sample" },
    });
    expect(card()?.textContent).toContain("1 of 4 done");
    expect(screen.getByText("Finish something").textContent).toContain("(done)");

    fireEvent.click(screen.getByRole("button", { name: /Add something to do/ }));
    expect(onAddItem).toHaveBeenCalled();
    const hrefOf = (name: RegExp) => screen.getByRole("link", { name }).getAttribute("href");
    expect(hrefOf(/Open a Space/)).toBe("/s/sample");
    expect(hrefOf(/Make it yours/)).toBe("/settings/modules");
  });

  it("only offer a sample project while there is nothing else to look at", () => {
    showCard({ firstSteps: firstSteps() });
    expect(screen.getByRole("button", { name: "Add a sample project" })).toBeTruthy();
    cleanup();

    const { counts } = makeBootstrap();
    showCard({ firstSteps: firstSteps(), counts: { ...counts, openItems: 3 } });
    expect(screen.queryByRole("button", { name: /sample project/ })).toBeNull();
  });

  it("offers the copyable setup sentence once an agent is connected (#147)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // Hidden when no agent is connected yet
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [{ id: "claude-code", name: "Claude Code", isInstalled: true, status: "none" }],
      server: { command: "node", args: ["b4work", "mcp"] },
    });
    showCard({
      firstSteps: {
        hidden: false,
        steps: [
          { id: "add_item", done: false },
          { id: "connect_agent", done: false },
        ],
      },
    });
    await waitFor(() => expect(api.getAgentConnections).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Ask your agent to set B4Work up")).toBeNull();
    cleanup();

    // Shown once an agent connection is configured (even before its first write), with a working Copy button
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [{ id: "claude-code", name: "Claude Code", isInstalled: true, status: "connected" }],
      server: { command: "node", args: ["b4work", "mcp"] },
    });
    showCard({
      firstSteps: {
        hidden: false,
        steps: [
          { id: "add_item", done: false },
          { id: "connect_agent", done: false },
        ],
      },
    });
    await screen.findByText("Ask your agent to set B4Work up");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SETUP_AGENT_PROMPT));
  });

  it("can be hidden, with a way back", async () => {
    const update = vi.spyOn(api, "updateFirstSteps").mockResolvedValue({ firstSteps: null });
    showCard({ firstSteps: firstSteps() });
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(update.mock.calls.map(([input]) => input)).toEqual([
        { hidden: true },
        { hidden: false },
      ]),
    );
  });

  it("don't show when they are hidden, or in a workspace from before there were any", () => {
    showCard({ firstSteps: { hidden: true, steps: [] }, sample: { spaceId: "sample" } });
    expect(card()).toBeNull();
    showCard({ firstSteps: null });
    expect(card()).toBeNull();
  });

  it("can be switched on in the settings", async () => {
    const update = vi.spyOn(api, "updateFirstSteps").mockResolvedValue({ firstSteps: null });
    vi.spyOn(api, "listRoutines").mockResolvedValue({ routines: [], runs: [] });
    show(<GeneralSettings bootstrap={makeBootstrap({ firstSteps: null })} />);
    const control = screen.getByRole("switch", { name: "Show the first steps on Today" });
    expect(control.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(control);
    await waitFor(() => expect(update.mock.calls[0]?.[0]).toEqual({ hidden: false }));
  });
});

describe("The sample project", () => {
  beforeEach(() => navigate.mockClear());

  it("opens from the message after you added it", async () => {
    vi.spyOn(api, "addSample").mockResolvedValue({ batchId: "added", spaceSlug: "sample-2" });
    show(<SampleButton sample={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Add a sample project" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open it" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/s/$slug", params: { slug: "sample-2" } });
  });

  it("goes with one click, which you can undo", async () => {
    vi.spyOn(api, "removeSample").mockResolvedValue({
      batchId: "removed",
      keptSpaceName: null,
      kept: [],
      removedCount: 12,
    });
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    const onSpaceRemoved = vi.fn();
    show(<SampleButton sample={{ spaceId: "sample" }} onSpaceRemoved={onSpaceRemoved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove the sample project" }));

    await screen.findByText("Removed the sample project");
    expect(onSpaceRemoved).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith("removed"));
  });

  it("says when its Space stays, because it holds something of yours", async () => {
    vi.spyOn(api, "removeSample").mockResolvedValue({
      batchId: "b",
      keptSpaceName: "Bakery",
      kept: [],
      removedCount: 11,
    });
    const onSpaceRemoved = vi.fn();
    show(<SampleButton sample={{ spaceId: "sample" }} onSpaceRemoved={onSpaceRemoved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove the sample project" }));
    await screen.findByText(/Bakery stays, because you added something to it/);
    expect(onSpaceRemoved).not.toHaveBeenCalled();
  });

  it("names one changed example that stayed", async () => {
    vi.spyOn(api, "removeSample").mockResolvedValue({
      batchId: "kept-1",
      keptSpaceName: null,
      kept: [{ id: "h1", type: "habit", title: "Go for a walk" }],
      removedCount: 14,
    });
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    const onSpaceRemoved = vi.fn();
    show(<SampleButton sample={{ spaceId: "sample" }} onSpaceRemoved={onSpaceRemoved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove the sample project" }));

    await screen.findByText("Removed the examples. 1 that you changed stays: Go for a walk");
    expect(onSpaceRemoved).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith("kept-1"));
  });

  it("names up to three changed examples that stayed", async () => {
    vi.spyOn(api, "removeSample").mockResolvedValue({
      batchId: "kept-3",
      keptSpaceName: "Sample Project",
      kept: [
        { id: "i1", type: "item", title: "Choose photos of my bicycles" },
        { id: "p1", type: "page", title: "My shop: what is left" },
        { id: "h1", type: "habit", title: "Go for a walk" },
      ],
      removedCount: 12,
    });
    const onSpaceRemoved = vi.fn();
    show(<SampleButton sample={{ spaceId: "sample" }} onSpaceRemoved={onSpaceRemoved} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove the sample project" }));

    await screen.findByText(
      "Removed the examples. 3 that you changed stay: Choose photos of my bicycles, My shop: what is left, Go for a walk",
    );
    expect(onSpaceRemoved).not.toHaveBeenCalled();
  });

  it("summarizes when more than three changed examples stayed", async () => {
    vi.spyOn(api, "removeSample").mockResolvedValue({
      batchId: "kept-5",
      keptSpaceName: "Sample Project",
      kept: [
        { id: "i1", type: "item", title: "First" },
        { id: "i2", type: "item", title: "Second" },
        { id: "p1", type: "page", title: "Third" },
        { id: "h1", type: "habit", title: "Fourth" },
        { id: "h2", type: "habit", title: "Fifth" },
      ],
      removedCount: 10,
    });
    show(<SampleButton sample={{ spaceId: "sample" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove the sample project" }));

    await screen.findByText(
      "Removed the examples. 5 that you changed stay: First, Second, Third, and 2 more",
    );
  });
});

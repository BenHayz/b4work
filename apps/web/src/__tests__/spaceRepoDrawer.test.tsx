import type { Item, SpaceGitCommit, SpaceGitStatus } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { SpaceRepoBar } from "../shell/SpaceRepoDrawer.tsx";
import drawerSource from "../shell/SpaceRepoDrawer.tsx?raw";
import { itemPage, makeItem } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

function makeRepo(overrides: Partial<SpaceGitStatus> = {}): SpaceGitStatus {
  return {
    configured: true,
    available: true,
    repoName: "demo-app",
    branch: "new-header",
    headShort: "abc1234",
    detached: false,
    unborn: false,
    upstream: "origin/new-header",
    ahead: 2,
    behind: 1,
    stagedCount: 1,
    unstagedCount: 1,
    untrackedCount: 1,
    conflictedCount: 0,
    dirty: true,
    changedFiles: [
      {
        path: "src/components/navigation/header/parts/with-long-name.tsx",
        status: "modified",
      },
      { path: "assets/logo.png", status: "staged" },
      { path: "notes.txt", status: "untracked" },
    ],
    totalChangedFiles: 3,
    diffSummary: {
      staged: {
        filesChanged: 1,
        insertions: 0,
        deletions: 0,
        files: [{ path: "assets/logo.png", insertions: 0, deletions: 0, binary: true }],
      },
      unstaged: {
        filesChanged: 1,
        insertions: 12,
        deletions: 3,
        files: [
          {
            path: "src/components/navigation/header/parts/with-long-name.tsx",
            insertions: 12,
            deletions: 3,
            binary: false,
          },
        ],
      },
      totalInsertions: 12,
      totalDeletions: 3,
    },
    worktrees: [
      {
        name: "demo-app",
        displayPath: ".",
        branch: "new-header",
        headShort: "abc1234",
        isMain: true,
        isCurrent: true,
        isBare: false,
        isDetached: false,
        isLocked: false,
        isPrunable: false,
      },
      {
        name: "wt-agent",
        displayPath: "../wt-agent",
        branch: "item/fe1223",
        headShort: "def5678",
        isMain: false,
        isCurrent: false,
        isBare: false,
        isDetached: false,
        isLocked: false,
        isPrunable: false,
      },
      {
        name: "wt-detached",
        displayPath: "../wt-detached",
        branch: null,
        headShort: "ed75ace3",
        isMain: false,
        isCurrent: false,
        isBare: false,
        isDetached: true,
        isLocked: false,
        isPrunable: false,
      },
    ],
    recentCommits: Array.from(
      { length: 8 },
      (_, idx): SpaceGitCommit => ({
        hash: `commit-hash-${idx + 1}`,
        shortHash: `a1b2c3${idx + 1}`,
        subject: `Commit number ${idx + 1} with a long enough subject to inspect on hover`,
        authorName: "Alex",
        authoredAt: new Date(Date.now() - (idx + 1) * 3_600_000).toISOString(),
      }),
    ),
    error: null,
    checkedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    ...overrides,
  };
}

describe("SpaceRepoBar (issue #44)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("suppresses duplicate Track when an open item already matches (including 'branch ...'), opens it on click, and hides Track after creating one", async () => {
    const items: Item[] = [
      makeItem("Finish fe1223 work", {
        id: "it-fe1223",
        agentRef: "branch item/fe1223",
        waitingOn: "agent",
      }),
    ];
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({ repo: makeRepo() });
    vi.spyOn(api, "listItems").mockImplementation(async () => itemPage([...items]));
    const createSpy = vi.spyOn(api, "createItem").mockImplementation(async (input) => {
      const created = makeItem(input.title, {
        id: "it-new-header",
        agentRef: input.agentRef ?? null,
      });
      items.push(created);
      return { item: created };
    });
    const onOpenItem = vi.fn();

    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/demo-app"
        agentsEnabled
        settingsPath="/s/work/settings/general"
        onOpenItem={onOpenItem}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /new-header/ }));

    // Agent item with "branch item/fe1223" shows under item/fe1223 and suppresses Track there
    const agentItemButton = await screen.findByRole("button", { name: /Finish fe1223 work/ });
    expect(screen.queryByRole("button", { name: "Track item/fe1223" })).toBeNull();

    // Clicking the existing open item opens it
    fireEvent.click(agentItemButton);
    expect(onOpenItem).toHaveBeenCalledWith("it-fe1223");

    // Branch without an open item shows Track with accessible name starting with "Track"
    const trackNewHeader = await screen.findByRole("button", { name: "Track new-header" });
    expect(trackNewHeader.textContent).toContain("Track");
    fireEvent.click(trackNewHeader);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          spaceId: "work",
          title: "Work on new-header",
          agentRef: "new-header",
        }),
      );
    });

    // Once created, Track disappears and the created item shows in its place (no duplicate possible)
    await screen.findByRole("button", { name: "Work on new-header" });
    expect(screen.queryByRole("button", { name: "Track new-header" })).toBeNull();
  });

  it("hides Track on detached HEAD worktrees, labels them 'At commit <sha>', and copies the commit", async () => {
    const repo = makeRepo({
      branch: null,
      detached: true,
      headShort: "ed75ace3",
      ahead: 0,
      behind: 0,
    });
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({ repo });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/demo-app"
        settingsPath="/s/work/settings/general"
        onOpenItem={() => {}}
      />,
    );

    const pill = await screen.findByRole("button", { name: /At commit ed75ace3/ });
    expect(pill.textContent).not.toContain("detached @");
    fireEvent.click(pill);

    // Wait for linked items to load, verify no Track button for the detached worktree
    await screen.findByRole("button", { name: "Track new-header" });
    expect(screen.queryByRole("button", { name: /Track ed75ace3|Track wt-detached/i })).toBeNull();
    expect(screen.queryByText(/detached @/i)).toBeNull();

    // Copy button on detached worktree says "Copy commit ed75ace3" (never "Copy branch")
    expect(screen.queryByRole("button", { name: "Copy branch ed75ace3" })).toBeNull();
    const copyCommitBtn = screen.getByRole("button", { name: "Copy commit ed75ace3" });
    fireEvent.click(copyCommitBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("ed75ace3"));
    await screen.findByText("Copied the commit ed75ace3");
  });

  it("uses plain language for unborn repositories", async () => {
    const repo = makeRepo({
      branch: "main",
      headShort: null,
      unborn: true,
      dirty: false,
      changedFiles: [],
      totalChangedFiles: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      ahead: 0,
      behind: 0,
      recentCommits: [],
      worktrees: [],
    });
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({ repo });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));

    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/empty-repo"
        settingsPath="/s/work/settings/general"
        onOpenItem={() => {}}
      />,
    );

    const pill = await screen.findByRole("button", { name: /No commits yet/ });
    expect(pill.textContent).not.toContain("(unborn)");
    fireEvent.click(pill);

    expect(screen.getByText("No worktrees found.")).toBeTruthy();
    expect(screen.getByText("There are no commits in it yet.")).toBeTruthy();
  });

  it("refetches when the panel opens and on window focus, and displays when it was checked", async () => {
    const initialRepo = makeRepo({
      totalChangedFiles: 3,
      checkedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    });
    const freshRepo = makeRepo({
      totalChangedFiles: 4,
      checkedAt: new Date().toISOString(),
    });
    const repoSpy = vi
      .spyOn(api, "getSpaceRepo")
      .mockResolvedValueOnce({ repo: initialRepo })
      .mockResolvedValue({ repo: freshRepo });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));

    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/demo-app"
        settingsPath="/s/work/settings/general"
        onOpenItem={() => {}}
      />,
    );

    const pill = await screen.findByRole("button", { name: /new-header/ });
    expect(screen.getByText("Checked 12 minutes ago")).toBeTruthy();
    expect(repoSpy).toHaveBeenCalledTimes(1);

    // Opening the panel triggers a refetch and updates checked time
    fireEvent.click(pill);
    await waitFor(() => expect(repoSpy).toHaveBeenCalledTimes(2));
    await screen.findByText("Checked just now");
    expect(screen.getByText("4 changed")).toBeTruthy();

    // Regaining window focus triggers another refetch
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(repoSpy).toHaveBeenCalledTimes(3));

    // Refresh button uses plain-language label
    expect(screen.getByRole("button", { name: "Check folder again" })).toBeTruthy();
  });

  it("renders all counted commits with dates, middle-truncated paths with tooltips, binary counts, and accessible lists & labels", async () => {
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({ repo: makeRepo() });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));

    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/demo-app"
        settingsPath="/s/work/settings/general"
        onOpenItem={() => {}}
      />,
    );

    const pill = await screen.findByRole("button", { name: /new-header/ });

    // Screen-reader text for ahead/behind, raw arrows aria-hidden
    expect(within(pill).getByText("2 commits ahead")).toBeTruthy();
    expect(within(pill).getByText("1 commit behind")).toBeTruthy();
    expect(within(pill).getByText("↑2").getAttribute("aria-hidden")).toBe("true");
    expect(within(pill).getByText("↓1").getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(pill);

    // Sentence-case headings
    expect(screen.getByRole("heading", { name: "Worktrees (3)" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Changed files (3)" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Recent commits (8)" })).toBeTruthy();

    // Binary staged file does not print misleading (+0/-0)
    expect(screen.getByText("Staged: 1 (binary)")).toBeTruthy();
    expect(screen.queryByText(/\(\+0\/-0\)/)).toBeNull();

    // Changed files is a keyboard-focusable semantic <ul> list
    const changedFilesList = screen.getByRole("list", { name: "Changed files" });
    expect(changedFilesList.tagName).toBe("UL");
    expect(changedFilesList.getAttribute("tabindex")).toBe("0");
    expect(within(changedFilesList).getAllByRole("listitem")).toHaveLength(3);

    // Long file path preserves filename at the end and exposes full path in title
    const fullLongPath = "src/components/navigation/header/parts/with-long-name.tsx";
    const pathEl = within(changedFilesList).getByTitle(fullLongPath);
    expect(pathEl.textContent?.endsWith("with-long-name.tsx")).toBe(true);
    expect(pathEl.textContent).toContain("…");

    // Recent commits is a semantic <ul> listing ALL 8 commits (matching the count in the heading) with dates and full subject tooltips
    const commitsList = screen.getByRole("list", { name: "Recent commits" });
    expect(commitsList.tagName).toBe("UL");
    const commitItems = within(commitsList).getAllByRole("listitem");
    expect(commitItems).toHaveLength(8);
    expect(commitsList.querySelectorAll("time")).toHaveLength(8);
    expect(
      within(commitsList).getByTitle(
        "Commit number 8 with a long enough subject to inspect on hover",
      ),
    ).toBeTruthy();

    // Source file and rendered DOM use no fixed tiny pixel font sizes (text-[9px] / text-[10px])
    expect(document.body.innerHTML).not.toMatch(/text-\[(?:9|10)px\]/);
    expect(drawerSource).not.toMatch(/text-\[(?:9|10)px\]/);
    expect(drawerSource).not.toMatch(/text-\[\d+px\]/);
  });
});

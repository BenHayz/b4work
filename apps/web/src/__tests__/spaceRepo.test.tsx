import type { SpaceGitStatus } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { SpaceRepoBar } from "../shell/SpaceRepoDrawer.tsx";
import { itemPage, makeItem } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

const REPO: SpaceGitStatus = {
  configured: true,
  available: true,
  repoName: "b4work",
  branch: "feat/overview",
  headShort: "abc1234",
  detached: false,
  unborn: false,
  upstream: "origin/feat/overview",
  ahead: 0,
  behind: 0,
  stagedCount: 0,
  unstagedCount: 0,
  untrackedCount: 0,
  conflictedCount: 0,
  dirty: false,
  changedFiles: [],
  totalChangedFiles: 0,
  worktrees: [
    {
      name: "b4work",
      displayPath: ".",
      branch: "feat/overview",
      headShort: "abc1234",
      isMain: true,
      isCurrent: true,
      isBare: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
    },
  ],
  recentCommits: [],
  error: null,
  checkedAt: "2026-12-22T12:00:00.000Z",
};

describe("the folder of a Space", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows which item an agent does on a branch, and copies the name of the branch", async () => {
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({ repo: REPO });
    vi.spyOn(api, "listItems").mockResolvedValue(
      itemPage([makeItem("Write the overview", { agentRef: "feat/overview", waitingOn: "agent" })]),
    );
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    showAt(
      "/s/work",
      <SpaceRepoBar
        spaceId="work"
        repoPath="/tmp/repo"
        agentsEnabled
        settingsPath="/s/work/settings/general"
        onOpenItem={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /feat\/overview/ }));
    await screen.findByText("Write the overview");
    screen.getByLabelText("With an agent");

    const copy = () =>
      fireEvent.click(screen.getByRole("button", { name: "Copy branch feat/overview" }));
    copy();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("feat/overview"));

    // Browsers only have it at secure addresses
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    copy();
    await screen.findByText('Could not copy the branch "feat/overview". It is feat/overview.');
  });
});

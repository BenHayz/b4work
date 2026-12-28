import { describe, expect, it } from "vitest";
import { matchesWorktreeBranch, truncateMiddlePath } from "../shell/SpaceRepoDrawer.tsx";

describe("the branch of a checkout", () => {
  it("is the same with and without the name of the remote", () => {
    expect(matchesWorktreeBranch("feat/pins", "feat/pins")).toBe(true);
    expect(matchesWorktreeBranch("origin/feat/pins", "feat/pins")).toBe(true);
    expect(matchesWorktreeBranch("refs/heads/feat/pins", "feat/pins")).toBe(true);
    expect(matchesWorktreeBranch("refs/remotes/origin/feat/pins", "feat/pins")).toBe(true);
    expect(matchesWorktreeBranch("  origin/main  ", "main")).toBe(true);
    expect(matchesWorktreeBranch("feat/other", "feat/pins")).toBe(false);
    expect(matchesWorktreeBranch(null, "main")).toBe(false);
    expect(matchesWorktreeBranch("main", null)).toBe(false);
  });

  it("matches agent refs prefixed with branch or worktree words (case-insensitive)", () => {
    expect(matchesWorktreeBranch("branch item/fe1223", "item/fe1223")).toBe(true);
    expect(matchesWorktreeBranch("Branch: new-header", "new-header")).toBe(true);
    expect(matchesWorktreeBranch("BRANCH   feat/foo", "feat/foo")).toBe(true);
    expect(matchesWorktreeBranch("worktree feat/foo", "feat/foo")).toBe(true);
    expect(matchesWorktreeBranch("worktree: feat/foo", "feat/foo")).toBe(true);
    expect(matchesWorktreeBranch("Worktree: origin/feat/foo", "feat/foo")).toBe(true);
    expect(matchesWorktreeBranch("branch refs/heads/new-header", "new-header")).toBe(true);
    expect(
      matchesWorktreeBranch("  branch:   refs/remotes/origin/item/fe1223 ", "item/fe1223"),
    ).toBe(true);
  });

  it("does not mis-match branch names that start with branch/ or empty prefixes", () => {
    expect(matchesWorktreeBranch("branch/v1.4", "v1.4")).toBe(false);
    expect(matchesWorktreeBranch("branch/v1.4", "branch/v1.4")).toBe(true);
    expect(matchesWorktreeBranch("worktree/demo", "demo")).toBe(false);
    expect(matchesWorktreeBranch("branch", "branch")).toBe(true);
    expect(matchesWorktreeBranch("branch:   ", "main")).toBe(false);
    expect(matchesWorktreeBranch("worktree   ", "main")).toBe(false);
  });
});

describe("middle path truncation", () => {
  it("keeps short paths intact and preserves filenames on long paths", () => {
    expect(truncateMiddlePath("src/app.ts")).toBe("src/app.ts");

    const longPath = "src/components/navigation/header/parts/with-long-name.tsx";
    const shortened = truncateMiddlePath(longPath, 42);
    expect(shortened.length).toBeLessThanOrEqual(42);
    expect(shortened.startsWith("src/…/")).toBe(true);
    expect(shortened.endsWith("with-long-name.tsx")).toBe(true);

    const longFilename = "src/a/super-extremely-long-component-filename-for-navigation.tsx";
    const shortenedName = truncateMiddlePath(longFilename, 40);
    expect(shortenedName.length).toBeLessThanOrEqual(40);
    expect(shortenedName.startsWith("…/")).toBe(true);
    expect(shortenedName.endsWith(".tsx")).toBe(true);
  });
});

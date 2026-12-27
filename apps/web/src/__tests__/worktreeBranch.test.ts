import { describe, expect, it } from "vitest";
import { matchesWorktreeBranch } from "../shell/SpaceRepoDrawer.tsx";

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
});

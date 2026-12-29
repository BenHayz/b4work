// @vitest-environment happy-dom
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItemComments } from "../item/ItemComments.tsx";
import { api } from "../lib/api.ts";
import { hasUnloadBlocker, registerUnloadBlocker } from "../lib/beforeUnload.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { configureAppUpdateForTests, useAppUpdate } from "../lib/useAppUpdate.ts";
import { useTextDraft } from "../lib/useTextDraft.ts";
import { AboutSettings } from "../settings/AboutSettings.tsx";
import { AppShell } from "../shell/AppShell.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

function AboutInShell() {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  if (!data) return null;
  return (
    <AppShell
      bootstrap={data}
      syncStatus="connected"
      onRetryBootstrap={() => {}}
      onOpenItem={() => {}}
      onCloseItem={() => {}}
      focusWindowOpen={false}
      onOpenFocusWindow={() => {}}
      onCloseFocusWindow={() => {}}
    >
      <AboutSettings />
    </AppShell>
  );
}

describe("Settings About: changelog, 1-click updates, and sidebar card", () => {
  let server: RealServer;
  let reloadSpy: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(async () => {
    localStorage.clear();
    reloadSpy = vi.fn<() => void>();
    configureAppUpdateForTests({ onReload: reloadSpy });
    server = await startServer();
    await api.completeOnboarding({ presetId: "custom", seedStarterSpaces: false });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    configureAppUpdateForTests();
    await server.stop();
  });

  it("shows bundled changelog entries, checks for updates, and renders 1-click update actions in Settings and Sidebar", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/example/b4work/releases/tag/v9.9.0",
        publishedAt: "2027-02-01T12:00:00Z",
        body: "- New calm 1-click updater",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    showAt("/settings/about", <AboutInShell />);
    await screen.findByRole("heading", { name: "What's new" });
    expect(
      screen
        .getByRole("switch", { name: "Check for updates automatically" })
        .getAttribute("aria-checked"),
    ).toBe("false");

    // Clicking Check for updates fetches the release and surfaces inline release notes + 1-click buttons
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");
    await screen.findByText("New calm 1-click updater");
    expect(screen.getByRole("button", { name: "Update to v9.9.0" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open release" }).getAttribute("href")).toBe(
      "https://github.com/example/b4work/releases/tag/v9.9.0",
    );

    // Sidebar surfaces the compact update card with direct Update now + Notes + Dismiss
    const sidebarLink = await screen.findByRole("link", { name: "Update available · v9.9.0" });
    expect(sidebarLink).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update now" })).toBeTruthy();

    // Dismissing the sidebar card hides it without hiding the Settings card notice
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update v9.9.0" }));
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Update available · v9.9.0" })).toBeNull();
    });
    expect(screen.getByText("B4Work 9.9.0 is available")).toBeTruthy();
  });

  it("runs a 1-click update, surfaces errors with Retry, and reloads once a newer daemon answers", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/example/b4work/releases/tag/v9.9.0",
        publishedAt: "2027-02-01T12:00:00Z",
        body: "- Faster workspace",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    // First attempt fails download so we verify inline error + Retry
    let failFirst = true;
    let launchedVersion: string | null = null;
    server.configureUpdateInstall({
      downloadTarball: async ({ onProgress }) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Could not download the release from GitHub.");
        }
        onProgress(55);
        return server.makeReleaseTarball("9.9.0");
      },
      launchInstaller: async ({ targetVersion }) => {
        launchedVersion = targetVersion;
      },
    });

    showAt("/settings/about", <AboutInShell />);
    await screen.findByRole("heading", { name: "What's new" });
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");

    fireEvent.click(screen.getByRole("button", { name: "Update to v9.9.0" }));
    await screen.findByText("Update did not finish");
    expect(screen.getByText("Could not download the release from GitHub.")).toBeTruthy();

    // Retry succeeds and hands off to the detached installer
    fireEvent.click(screen.getAllByRole("button", { name: "Retry update" })[0] as HTMLElement);
    await waitFor(() => {
      expect(launchedVersion).toBe("9.9.0");
    });
    await screen.findByRole("progressbar", { name: "Update progress" });

    // Simulate the upgraded daemon answering /api/about with version 9.9.0 while an unsaved draft exists
    const removeBlocker = registerUnloadBlocker(() => true);
    server.answerInstead = (request) => {
      if (request !== "GET /api/about") return undefined;
      return new Response(
        JSON.stringify({
          version: "9.9.0",
          dataDir: "/tmp/b4work",
          changelog: [],
          update: {
            state: "up_to_date",
            currentVersion: "9.9.0",
            repository: "example/b4work",
            repositorySource: "package",
            autoCheck: false,
            checkedAt: null,
            latestVersion: null,
            tag: null,
            releaseUrl: null,
            publishedAt: null,
            notesMd: null,
            installCommand: null,
            message: null,
            install: {
              supported: true,
              unsupportedReason: null,
              phase: "idle",
              targetVersion: null,
              progressPercent: null,
              error: null,
              updatedAt: null,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // With an unsaved draft active, B4Work waits and offers an explicit Reload button instead of dropping work
    await screen.findByText("B4Work v9.9.0 is ready");
    expect(reloadSpy).not.toHaveBeenCalled();

    removeBlocker();
    fireEvent.click(screen.getByRole("button", { name: "Reload to v9.9.0" }));
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("shows a quiet post-update toast when B4Work has upgraded since the last visit", async () => {
    window.localStorage.setItem("b4work-seen-version", "1.0.0");
    showAt("/settings/about", <AboutInShell />);
    await screen.findByText(/Updated to B4Work v\d/);
    expect(await screen.findByRole("button", { name: "What's new" })).toBeTruthy();
  });

  it("lets the user toggle automatic checks and disables 1-click install on a custom repository", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/alex/b4work-fork/releases/tag/v9.9.0",
        publishedAt: null,
        body: "- Fork build",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    showAt("/settings/about", <AboutInShell />);
    const autoSwitch = await screen.findByRole("switch", {
      name: "Check for updates automatically",
    });
    fireEvent.click(autoSwitch);
    await waitFor(() => {
      expect(autoSwitch.getAttribute("aria-checked")).toBe("true");
    });

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const repoInput = screen.getByLabelText("GitHub release repository");
    fireEvent.change(repoInput, { target: { value: "not a repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("alert");

    fireEvent.change(repoInput, { target: { value: "alex/b4work-fork" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("alex/b4work-fork");

    // Checking on the custom repository shows the terminal command instead of a 1-click Update button
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy update command" })).toBeTruthy();
  });

  it("defers auto-update reload on unsaved TextDrafts and comment edits and never reloads on fresh useAppUpdate mounts", async () => {
    const { item } = await api.createItem({ title: "Draft guard item" });
    await api.addItemComment(item.id, { kind: "note", body: "Original comment" });

    let draftWrite: ((text: string) => void) | null = null;
    let draftRename: ((title: string) => void) | null = null;

    function DraftHarness() {
      const queryClient = useQueryClient();
      const [saved] = useState(() => ({ title: "My Page", contentMd: "Initial", version: 1 }));
      const { draft } = useTextDraft("page:guard", saved, {
        store: () => ({
          load: async () => saved,
          saveText: async (contentMd) => ({ ...saved, contentMd, version: 2 }),
          saveTitle: async (title) => ({ ...saved, title, version: 2 }),
        }),
        reopen: () => {},
      });
      draftWrite = draft.writeText;
      draftRename = draft.writeTitle;
      const [mountSecond, setMountSecond] = useState(false);
      const [mountThird, setMountThird] = useState(false);
      const { version, pendingReloadVersion } = useAppUpdate();
      return (
        <div>
          <span data-testid="loaded-version">{version ?? "loading"}</span>
          <span data-testid="pending-1">{pendingReloadVersion ?? "none"}</span>
          <button
            type="button"
            onClick={() => void queryClient.invalidateQueries({ queryKey: queryKeys.about() })}
          >
            Refetch about
          </button>
          <button type="button" onClick={() => setMountSecond(true)}>
            Mount second hook
          </button>
          <button type="button" onClick={() => setMountThird(true)}>
            Mount third hook
          </button>
          {mountSecond && <SecondUpdateMount id="pending-2" />}
          {mountThird && <SecondUpdateMount id="pending-3" />}
          <ItemComments
            item={item}
            agentsOn={false}
            hasChat={false}
            boxRef={{ current: null }}
            onAccept={() => {}}
            onOpenItem={() => {}}
          />
        </div>
      );
    }

    function SecondUpdateMount({ id }: { id: string }) {
      const { pendingReloadVersion } = useAppUpdate();
      return <span data-testid={id}>{pendingReloadVersion ?? "none"}</span>;
    }

    showAt("/settings/about", <DraftHarness />);
    await screen.findByText("Original comment");
    await waitFor(() => {
      expect(screen.getByTestId("loaded-version").textContent).not.toBe("loading");
    });
    expect(hasUnloadBlocker()).toBe(false);

    // 1. Short unsaved TextDraft blocks auto-update reload while keeping manual keepalive close clean
    act(() => draftWrite?.("Initial plus short unsaved edit"));
    expect(hasUnloadBlocker()).toBe(true);
    const shortClose = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(shortClose);
    expect(shortClose.defaultPrevented).toBe(false);

    // Unsaved title rename (!draft.canClose) blocks BOTH auto-reload and manual beforeunload
    act(() => draftRename?.("Renamed title"));
    const renameClose = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(renameClose);
    expect(renameClose.defaultPrevented).toBe(true);

    // 2. Clear draft edits and verify EditComment alone blocks both beforeunload and auto-reload
    act(() => {
      draftWrite?.("Initial");
      draftRename?.("My Page");
    });
    expect(hasUnloadBlocker()).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Edit this comment" }));
    const editBox = await screen.findByRole("textbox", { name: "Edit comment" });
    expect(hasUnloadBlocker()).toBe(false);
    fireEvent.change(editBox, { target: { value: "Edited unsaved comment" } });
    expect(hasUnloadBlocker()).toBe(true);
    const commentClose = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(commentClose);
    expect(commentClose.defaultPrevented).toBe(true);

    // 3. Upgrade arrives while EditComment is dirty -> defers reload instead of reloading
    server.answerInstead = (request) => {
      if (request !== "GET /api/about") return undefined;
      return new Response(
        JSON.stringify({
          version: "9.9.1",
          dataDir: "/tmp/b4work",
          changelog: [],
          update: {
            state: "up_to_date",
            currentVersion: "9.9.1",
            repository: "example/b4work",
            repositorySource: "package",
            autoCheck: false,
            checkedAt: null,
            latestVersion: null,
            tag: null,
            releaseUrl: null,
            publishedAt: null,
            notesMd: null,
            installCommand: null,
            message: null,
            install: {
              supported: true,
              unsupportedReason: null,
              phase: "idle",
              targetVersion: null,
              progressPercent: null,
              error: null,
              updatedAt: null,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    fireEvent.click(screen.getByRole("button", { name: "Refetch about" }));
    await waitFor(() => {
      expect(screen.getByTestId("pending-1").textContent).toBe("9.9.1");
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    // Mounting a fresh useAppUpdate hook (like Cmd+K or Settings -> About) shares pendingReloadVersion
    fireEvent.click(screen.getByRole("button", { name: "Mount second hook" }));
    expect(screen.getByTestId("pending-2").textContent).toBe("9.9.1");
    expect(reloadSpy).not.toHaveBeenCalled();

    // Even after clearing the unload blocker, mounting another fresh useAppUpdate NEVER surprise-reloads
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(hasUnloadBlocker()).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Mount third hook" }));
    expect(screen.getByTestId("pending-3").textContent).toBe("9.9.1");
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USUAL_ADD_KEYS } from "@b4work/contracts/desktop";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fileTitleOf, kindOf, shouldUseExplicitPageTitle } from "../addresses.ts";
import { authenticateDesktopSession } from "../session.ts";
import { openStore } from "../store.ts";
import { terminalPath } from "../terminalPath.ts";
import { isOlder } from "../versions.ts";

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "b4work-desktop-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the desktop app", () => {
  it("replaces a B4Work that is older than its own, and no other", () => {
    const pairs = [
      ["1.6.0", "1.7.0"],
      ["1.9.0", "1.10.0"],
      ["1.9.9", "2.0.0"],
    ] as const;
    for (const [older, newer] of pairs) {
      expect(isOlder(older, newer), `${older} is older than ${newer}`).toBe(true);
      expect(isOlder(newer, older), `${newer} is older than ${older}`).toBe(false);
    }
    expect(isOlder("1.7.0", "1.7.0")).toBe(false);
  });

  it("opens every address where it belongs", () => {
    const home = "http://127.0.0.1:4310";
    const kinds = {
      "http://127.0.0.1:4310/today?item=1": "page",
      "http://127.0.0.1:4310/files/3fa9/plan.png": "file",
      "https://example.com/files/plan.png": "outside",
      "http://127.0.0.1:4311/today": "outside",
      "http://127.0.0.1:4310@example.com/": "outside",
      "mailto:alex@example.com": "outside",
      "tel:+15551234567": "outside",
      "message://%3Cabc123@example.com%3E": "outside",
      "message:%3Cabc123@example.com%3E": "outside",
      "obsidian://open?vault=Notes&file=Kitchen%2FPlan": "outside",
      "notion://www.notion.so/workspace/Page-123": "outside",
      "message:": null,
      "message://": null,
      "obsidian://": null,
      "notion://": null,
      "ssh://host.example.com": null,
      "file:///Applications/Calculator.app": null,
      "javascript:alert(1)": null,
      "some words": null,
    };
    for (const [address, kind] of Object.entries(kinds)) {
      expect(kindOf(address, home), address).toBe(kind);
    }
  });

  it("extracts decoded filenames from /files/ addresses for standalone file window titles", () => {
    const id = "3fa9c2e17b04d8153fa9c2e17b04d815";
    const cases: ReadonlyArray<readonly [string, string | null]> = [
      [`http://127.0.0.1:4310/files/${id}/notes.txt`, "notes.txt"],
      [`http://127.0.0.1:4310/files/${id}/plan.svg`, "plan.svg"],
      [`http://127.0.0.1:4310/files/${id}/offer.pdf?download=1#page=2`, "offer.pdf"],
      [`http://127.0.0.1:4310/files/${id}/Floor%20plan%20%28v2%29.svg`, "Floor plan (v2).svg"],
      [`http://127.0.0.1:4310/files/${id}/%C3%9Cbersicht.md`, "Übersicht.md"],
      [`http://127.0.0.1:4310/files/${id}/a+b.txt`, "a+b.txt"],
      [`/files/${id}/plan.svg`, "plan.svg"],
      ["http://127.0.0.1:4310/files/3fa9/plan.png", "plan.png"],
      [`http://127.0.0.1:4310/files/${id}/%E0%A4%A.txt`, "%E0%A4%A.txt"],
      [`http://127.0.0.1:4310/files/${id}/report%20%E2%80%AEfdp.txt`, "report fdp.txt"],
      [`http://127.0.0.1:4310/files/${id}/`, null],
      ["http://127.0.0.1:4310/files/", null],
      [`http://127.0.0.1:4310/files/${id}/..`, null],
      [`http://127.0.0.1:4310/files/${id}/..%2Fsecret.txt`, null],
      [`http://127.0.0.1:4310/files/${id}/%20%20`, null],
      ["http://127.0.0.1:4310/today", null],
      ["https://example.com/notes.txt", null],
      ["not a url", null],
    ];
    for (const [address, expected] of cases) {
      expect(fileTitleOf(address), address).toBe(expected);
    }

    expect(shouldUseExplicitPageTitle("offer.pdf", true)).toBe(true);
    expect(shouldUseExplicitPageTitle("photo.png (600×400)", true)).toBe(true);
    expect(shouldUseExplicitPageTitle("127.0.0.1:4310/files/id/notes.txt", false)).toBe(false);
    expect(shouldUseExplicitPageTitle("", true)).toBe(false);
    expect(shouldUseExplicitPageTitle("   \u200b  ", true)).toBe(false);
  });

  it("remembers what someone has chosen, also after its file got damaged", () => {
    const file = join(folder, "settings.json");
    const usual = { addKeys: USUAL_ADD_KEYS, theme: "system" };
    expect(openStore(file).read()).toEqual(usual);
    openStore(file).change({ theme: "dark" });
    openStore(file).change({ addKeys: null });
    expect(openStore(file).read()).toEqual({ addKeys: null, theme: "dark" });

    writeFileSync(file, readFileSync(file, "utf8").slice(0, 20));
    expect(openStore(file).read()).toEqual(usual);
  });

  it("authenticates the Electron session cookie from daemon.token without exposing the raw token", async () => {
    const dbDir = mkdtempSync(join(folder, "session-"));
    const dbPath = join(dbDir, "state.sqlite");
    const daemonToken = "desktop-test-daemon-token-1234567890";
    const sessionValue = "a".repeat(64);
    const setCookie = vi.fn(async () => {});
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:4399/api/auth/session");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ token: daemonToken });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": `b4work_token=${sessionValue}; HttpOnly; SameSite=Strict; Path=/`,
        },
      });
    });

    // No daemon.token file and no env var: no-op without calling fetch
    expect(
      await authenticateDesktopSession({
        url: "http://127.0.0.1:4399",
        dbPath,
        cookies: { set: setCookie },
        env: {},
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(setCookie).not.toHaveBeenCalled();

    // With daemon.token present, sets HttpOnly SameSite=Strict cookie with the opaque session ID
    writeFileSync(join(dbDir, "daemon.token"), `${daemonToken}\n`, { mode: 0o600 });
    expect(
      await authenticateDesktopSession({
        url: "http://127.0.0.1:4399/",
        dbPath,
        cookies: { set: setCookie },
        env: {},
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).toBe(true);
    expect(setCookie).toHaveBeenCalledWith({
      url: "http://127.0.0.1:4399",
      name: "b4work_token",
      value: sessionValue,
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
  });
});

describe.skipIf(process.platform === "win32")("where the terminal looks for programs", () => {
  /** A shell that does this before it runs the command that it gets. */
  function shell(script: string): string {
    const file = join(folder, "shell");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it("is what the shell of this person says, without its greeting", async () => {
    const path = "/Users/alex/.local/bin:/usr/bin";
    const talkative = shell(`echo "Welcome back"\nPATH=${path}\neval "$2"\necho "Bye"`);
    expect(await terminalPath(talkative)).toBe(path);
  });

  it("is where most people have their programs when the shell doesn't say it", async () => {
    const path = `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin`;
    expect(await terminalPath(shell("exit 1"))).toBe(path);
    expect(await terminalPath(join(folder, "no-such-shell"))).toBe(path);
  });
});

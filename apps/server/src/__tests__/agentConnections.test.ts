import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentServer } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentPlace, agentConnections, agentServerFor } from "../agentConnections.ts";
import { createApp } from "../app.ts";
import { runConnectCommand } from "../cli-connect.ts";
import { CLI_PATH } from "../paths.ts";

const isWindows = process.platform === "win32";
const COMMAND = "/Users/alex/.b4work/app/b4work.mjs";
const server = { command: process.execPath, args: [COMMAND, "mcp"] };

describe("connecting agents", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "b4work agents-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const connector = (place: Partial<AgentPlace> = {}, own: AgentServer = server) =>
    agentConnections(own, {
      platform: "darwin",
      home,
      env: {},
      programFolders: [join(home, "bin")],
      ...place,
    });
  const statusOf = (id: string, place?: Partial<AgentPlace>) =>
    connector(place)
      .list()
      .find((agent) => agent.id === id)?.status;
  const read = (file: string) => readFileSync(join(home, file), "utf8");
  function write(file: string, text: string): string {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  it("finds the agents that have been used on this computer", () => {
    write(".cursor/argv.json", "{}");
    write(".gemini/config/mcp_config.json", "");
    const found = connector()
      .list()
      .filter((agent) => agent.isInstalled)
      .map((agent) => agent.id);
    expect(found).toEqual(["cursor", "antigravity"]);
  });

  it("adds B4Work to an agent's settings, and leaves the rest alone", async () => {
    const before = `{
    // Mine
    "mcpServers": {
        // Our handbook
        "docs": { "command": "npx", "args": ["-y", "docs-mcp"] }, // Often used
    },
    "theme": "dark"
}
`;
    write(".cursor/mcp.json", before);
    expect(await connector().connect("cursor")).toMatchObject({ status: "connected" });
    expect(read(".cursor/mcp.json")).toBe(`{
    // Mine
    "mcpServers": {
        "b4work": {
            "command": ${JSON.stringify(process.execPath)},
            "args": [
                "${COMMAND}",
                "mcp"
            ]
        },
        // Our handbook
        "docs": { "command": "npx", "args": ["-y", "docs-mcp"] }, // Often used
    },
    "theme": "dark"
}
`);
    expect(await connector().disconnect("cursor")).toMatchObject({ status: "none" });
    expect(read(".cursor/mcp.json")).toBe(before);
  });

  it("takes B4Work out of a list that someone wrote by hand", async () => {
    const b4work = JSON.stringify(server);
    for (const [before, after] of [
      [`{"mcpServers":{"b4work":${b4work}}}`, '{"mcpServers":{}}'],
      [
        `{ "mcpServers": { "a": {}, /* Mine */ "b4work": ${b4work} } }`,
        '{ "mcpServers": { "a": {} /* Mine */ } }',
      ],
      [
        `{\r\n\t"mcpServers": {\r\n\t\t"a": {}, // Mine\r\n\t\t"b4work": ${b4work}\r\n\t}\r\n}`,
        '{\r\n\t"mcpServers": {\r\n\t\t"a": {} // Mine\r\n\t}\r\n}',
      ],
    ] as const) {
      write(".cursor/mcp.json", before);
      await connector().disconnect("cursor");
      expect(read(".cursor/mcp.json")).toBe(after);
    }
  });

  it("starts the settings of an agent that has none", async () => {
    write(".gemini/config/mcp_config.json", "");
    for (const id of ["antigravity", "copilot", "claude-desktop"]) await connector().connect(id);
    expect(JSON.parse(read(".gemini/config/mcp_config.json"))).toEqual({
      mcpServers: { b4work: server },
    });
    expect(JSON.parse(read(".copilot/mcp-config.json"))).toEqual({
      mcpServers: { b4work: { type: "local", tools: ["*"], ...server } },
    });
    expect(
      JSON.parse(read("Library/Application Support/Claude/claude_desktop_config.json")),
    ).toEqual({ mcpServers: { b4work: server } });
  });

  it("knows the settings of Codex", async () => {
    const before = `model = "large"

[mcp_servers.docs]
command = "npx"
args = [
  "-y",
  "docs-mcp",
]

# Work
[projects."/Users/alex/code"]
trust_level = "trusted"
`;
    write(".codex/config.toml", before);
    const own = { ...server, env: { B4WORK_DB_PATH: "/Users/alex/other.sqlite" } };
    await connector({}, own).connect("codex");
    expect(read(".codex/config.toml")).toBe(`${before}
[mcp_servers.b4work]
command = ${JSON.stringify(process.execPath)}
args = ["${COMMAND}", "mcp"]
env = { B4WORK_DB_PATH = "/Users/alex/other.sqlite" }
`);
    // Codex adds what the user allows there, and other settings can follow
    const more = '\n[mcp_servers.b4work.tools.search]\napproval_mode = "approve"\n';
    const next = '\n# Later\n[tui]\ntheme = "dark"\n';
    write(".codex/config.toml", `${read(".codex/config.toml")}${more}${next}`);
    expect(
      connector({}, own)
        .list()
        .find((agent) => agent.id === "codex")?.status,
    ).toBe("connected");
    // A copy using the default database sees another B4Work and refuses to touch it silently
    expect(statusOf("codex")).toBe("other");
    const elsewhere = resolve("/Users/alex"); // With a drive on Windows
    await expect(connector().disconnect("codex")).rejects.toThrow(
      `Codex and ChatGPT: connected to the B4Work in ${elsewhere}, not this one. B4Work left those settings as they were.`,
    );
    await connector({}, own).disconnect("codex");
    expect(read(".codex/config.toml")).toBe(`${before}${next}`);
  });

  it("leaves settings alone that it can't read or change", async () => {
    for (const [id, file, text, status, reason] of [
      ["cursor", ".cursor/mcp.json", '{ "mcpServers": { ', "none", "it isn't valid JSON."],
      ["cursor", ".cursor/mcp.json", '["mcpServers"]', "none", "it isn't valid JSON."],
      ["codex", ".codex/config.toml", "[mcp_servers", "none", "it isn't valid TOML."],
      [
        "codex",
        ".codex/config.toml",
        'mcp_servers = { b4work = { command = "/old" } }\n',
        "outdated",
        "it is written in a way that B4Work doesn't know.",
      ],
    ] as const) {
      write(file, text);
      expect(statusOf(id)).toBe(status);
      const { name } =
        connector()
          .list()
          .find((agent) => agent.id === id) ?? {};
      await expect(connector().connect(id)).rejects.toThrow(
        `B4Work left the settings of ${name} as they were, because it couldn't change ${join(home, file)}: ${reason}`,
      );
      await expect(connector().disconnect(id)).rejects.toThrow(
        `B4Work left the settings of ${name} as they were, because it couldn't change ${join(home, file)}: ${reason}`,
      );
      expect(read(file)).toBe(text);
    }
    await expect(connector().connect("abacus")).rejects.toThrow(/doesn't know "abacus"/);
  });

  it.skipIf(isWindows)(
    "writes new settings with 0600 permissions and ignores predictable temp symlinks",
    async () => {
      mkdirSync(join(home, ".cursor"), { recursive: true });
      const decoy = write("decoy.txt", "untouched");
      symlinkSync(decoy, join(home, ".cursor/mcp.json.b4work-new"));

      await connector().connect("cursor");
      expect(statSync(join(home, ".cursor/mcp.json")).mode & 0o777).toBe(0o600);
      expect(readFileSync(decoy, "utf8")).toBe("untouched");
    },
  );

  it.skipIf(isWindows)("keeps a link to the settings, and who can read them", async () => {
    const real = write("dotfiles/cursor.json", "{}");
    chmodSync(real, 0o640);
    mkdirSync(join(home, ".cursor"));
    symlinkSync(real, join(home, ".cursor/mcp.json"));
    await connector().connect("cursor");
    expect(lstatSync(join(home, ".cursor/mcp.json")).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(readFileSync(real, "utf8")).toContain(COMMAND);
  });

  it("notices a connection that leads elsewhere, and replaces it", async () => {
    for (const old of [
      { command: process.execPath, args: ["/Users/alex/old/cli.ts", "mcp"] },
      { ...server, command: join(home, "node-that-is-gone") },
    ]) {
      write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: old } }));
      expect(statusOf("cursor")).toBe("outdated");
      await connector().connect("cursor");
      expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({ mcpServers: { b4work: server } });
    }
    // Someone may have added more to it by hand
    const own = { ...server, command: "node", env: { B4WORK_AGENT_ID: "alex" } };
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: own } }));
    await connector().connect("cursor");
    expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({ mcpServers: { b4work: own } });
  });

  it("refuses to overwrite or disconnect an agent connected to another B4Work unless replaced", async () => {
    // Installed B4Work entry (default DB in <home>/.b4work/state.sqlite)
    const liveFile = write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: server } }));
    const devServer: AgentServer = {
      command: process.execPath,
      args: ["/Users/alex/repo/apps/server/src/cli.ts", "mcp"],
      env: { B4WORK_DB_PATH: join(home, "dev-copy", "dev.sqlite") },
    };
    const dev = connector({}, devServer);
    expect(dev.list().find((agent) => agent.id === "cursor")).toEqual({
      id: "cursor",
      name: "Cursor",
      isInstalled: true,
      status: "other",
      otherDataDir: join(home, ".b4work"),
    });

    // Fail closed on both connect and disconnect without replace: true
    await expect(dev.connect("cursor")).rejects.toThrow(
      `Cursor: already connected to the B4Work in ${join(home, ".b4work")}. B4Work left those settings as they were.`,
    );
    await expect(dev.disconnect("cursor")).rejects.toThrow(
      `Cursor: connected to the B4Work in ${join(home, ".b4work")}, not this one. B4Work left those settings as they were.`,
    );
    expect(JSON.parse(readFileSync(liveFile, "utf8"))).toEqual({ mcpServers: { b4work: server } });

    // Also detects --db passed in args
    const argServer: AgentServer = {
      command: process.execPath,
      args: [COMMAND, "mcp", "--db", join(home, "second", "state.sqlite")],
    };
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: argServer } }));
    expect(
      connector()
        .list()
        .find((agent) => agent.id === "cursor"),
    ).toMatchObject({
      status: "other",
      otherDataDir: join(home, "second"),
    });
    await expect(connector().connect("cursor")).rejects.toThrow(join(home, "second"));

    // Explicit replace: true allows switching or disconnecting
    expect(await dev.connect("cursor", { replace: true })).toMatchObject({ status: "connected" });
    expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({ mcpServers: { b4work: devServer } });
    // Now live copy sees dev copy as "other" and also refuses without replace: true
    expect(
      connector()
        .list()
        .find((agent) => agent.id === "cursor"),
    ).toMatchObject({
      status: "other",
      otherDataDir: join(home, "dev-copy"),
    });
    await expect(connector().disconnect("cursor")).rejects.toThrow(join(home, "dev-copy"));
    expect(await connector().disconnect("cursor", { replace: true })).toMatchObject({
      status: "none",
    });
    expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({ mcpServers: {} });
  });

  it("refuses a source checkout from overwriting a working installed release entry", async () => {
    const installedScript = write(".b4work/app/b4work.mjs", "// installed");
    const installedServer: AgentServer = {
      command: process.execPath,
      args: [installedScript, "mcp"],
    };
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: installedServer } }));

    const sourceServer: AgentServer = {
      command: process.execPath,
      args: ["/Users/alex/repo/apps/server/src/cli.ts", "mcp"],
    };
    const fromSource = connector({}, sourceServer);
    expect(fromSource.list().find((agent) => agent.id === "cursor")).toMatchObject({
      status: "other",
      otherDataDir: join(home, ".b4work"),
    });
    await expect(fromSource.connect("cursor")).rejects.toThrow(/left those settings as they were/);
    await expect(fromSource.disconnect("cursor")).rejects.toThrow(
      /left those settings as they were/,
    );
    expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({
      mcpServers: { b4work: installedServer },
    });
  });

  it("knows where the Claude app keeps its settings on Windows and Linux", async () => {
    const windows = { platform: "win32" as const, env: { APPDATA: join(home, "Roaming") } };
    await connector(windows).connect("claude-desktop");
    expect(existsSync(join(home, "Roaming/Claude/claude_desktop_config.json"))).toBe(true);

    const store = join("AppData/Local/Packages/Claude_abc123/LocalCache/Roaming/Claude");
    mkdirSync(join(home, store), { recursive: true });
    await connector(windows).connect("claude-desktop");
    expect(existsSync(join(home, store, "claude_desktop_config.json"))).toBe(true);

    await connector({ platform: "linux" }).connect("claude-desktop");
    expect(existsSync(join(home, ".config/Claude/claude_desktop_config.json"))).toBe(true);
  });

  describe("Claude Code", () => {
    /** Stands in for the real one, which works on `.claude.json` in the same way. */
    function installClaude(): Partial<AgentPlace> {
      const script = write(
        "claude.js",
        `const { existsSync, readFileSync, writeFileSync } = require("node:fs");
         const file = ${JSON.stringify(join(home, ".claude.json"))};
         const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
         const servers = (settings.mcpServers ??= {});
         const [mcp, action, name, scope, user, ...rest] = process.argv.slice(2);
         if ([mcp, name, scope, user].join(" ") !== "mcp b4work --scope user") process.exit(2);
         if (action === "remove") delete servers[name];
         else if (servers[name]) {
           console.error("MCP server b4work already exists in user config");
           process.exit(1);
         } else {
           const [command, ...args] = rest.slice(rest.indexOf("--") + 1);
           const env = rest[0] === "-e" ? Object.fromEntries([rest[1].split("=")]) : {};
           servers[name] = { type: "stdio", command, args, env };
         }
         writeFileSync(file, JSON.stringify(settings));`,
      );
      const program = write(
        isWindows ? "bin/claude.cmd" : "bin/claude",
        isWindows
          ? `@"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      );
      chmodSync(program, 0o755);
      return { env: { ...process.env, HOME: home, USERPROFILE: home } };
    }

    it("is asked to change its own settings", async () => {
      const place = installClaude();
      write(".claude.json", '{"projects":{"/Users/alex/code":{}}}');
      const own = { ...server, env: { B4WORK_DB_PATH: join(home, "other.sqlite") } };
      expect(await connector(place, own).connect("claude-code")).toEqual({
        id: "claude-code",
        name: "Claude Code",
        isInstalled: true,
        status: "connected",
      });
      expect(JSON.parse(read(".claude.json"))).toEqual({
        projects: { "/Users/alex/code": {} },
        mcpServers: { b4work: { type: "stdio", ...own } },
      });

      const moved = { ...own, args: ["/Users/alex/new/b4work.mjs", "mcp"] };
      await connector(place, moved).connect("claude-code");
      expect(JSON.parse(read(".claude.json")).mcpServers.b4work.args).toEqual(moved.args);
      // Another DB copy cannot silently remove or overwrite Claude Code's entry
      await expect(connector(place, server).connect("claude-code")).rejects.toThrow(
        /left those settings as they were/,
      );
      await expect(connector(place, server).disconnect("claude-code")).rejects.toThrow(
        /left those settings as they were/,
      );
      expect(JSON.parse(read(".claude.json")).mcpServers.b4work.args).toEqual(moved.args);
      await connector(place, moved).disconnect("claude-code");
      expect(JSON.parse(read(".claude.json")).mcpServers).toEqual({});
    });

    it("can be told by the user when B4Work doesn't find it", async () => {
      write(".claude.json", "{}");
      const own = connector({}, { command: "/opt/node 22/node", args: [COMMAND, "mcp"] });
      expect(own.list().find(({ id }) => id === "claude-code")).toMatchObject({
        isInstalled: true,
        status: "none",
      });
      await expect(own.connect("claude-code")).rejects.toThrow(
        `In a terminal, run: claude mcp add b4work --scope user -- "/opt/node 22/node" ${COMMAND} mcp`,
      );

      // Outdated entry with missing claude CLI instructs remove && add (not remove alone)
      write(
        ".claude.json",
        JSON.stringify({
          mcpServers: { b4work: { command: process.execPath, args: ["/old/cli.ts", "mcp"] } },
        }),
      );
      await expect(own.connect("claude-code")).rejects.toThrow(
        `In a terminal, run: claude mcp remove b4work --scope user && claude mcp add b4work --scope user -- "/opt/node 22/node" ${COMMAND} mcp`,
      );
      await expect(own.disconnect("claude-code")).rejects.toThrow(
        "In a terminal, run: claude mcp remove b4work --scope user",
      );

      // Malformed .claude.json surfaces a clean CONFLICT parse error on both connect and disconnect
      const broken = '{ "mcpServers": {';
      write(".claude.json", broken);
      await expect(own.connect("claude-code")).rejects.toThrow(
        `B4Work left the settings of Claude Code as they were, because it couldn't change ${join(home, ".claude.json")}: it isn't valid JSON.`,
      );
      await expect(own.disconnect("claude-code")).rejects.toThrow(
        `B4Work left the settings of Claude Code as they were, because it couldn't change ${join(home, ".claude.json")}: it isn't valid JSON.`,
      );
      expect(read(".claude.json")).toBe(broken);
    });

    it("says why it didn't do that", async () => {
      const place = installClaude();
      write("claude.js", 'console.error("Not today"); process.exit(1);');
      await expect(connector(place).connect("claude-code")).rejects.toThrow(
        "Claude Code didn't do that. Not today",
      );
    });
  });

  it("works from the terminal", async () => {
    write(".cursor/argv.json", "{}");
    const run = async (options: Parameters<typeof runConnectCommand>[1]) => {
      const lines: string[] = [];
      await runConnectCommand(connector(), options, (text) => lines.push(text));
      return lines.join("\n");
    };
    expect(await run({})).toMatch(
      /^Agents on this computer\n(.*\n)* +cursor +Cursor +not connected\n/,
    );
    expect(await run({ name: "cursor" })).toBe(
      "Connected: Cursor. After a restart, ask for example: What needs me in B4Work? You can also pick ready-made commands (Daily briefing, Sort Intake, Plan a cycle, Weekly review, Work on an item) or attach a Space, item, or page to a chat.",
    );
    expect(await run({})).toMatch(/ cursor +Cursor +connected\n/);
    expect(JSON.parse(await run({ json: true }))).toMatchObject({
      agents: expect.arrayContaining([expect.objectContaining({ id: "cursor" })]),
      server,
    });
    expect(await run({ name: "cursor", disconnect: true })).toBe(
      "Disconnected: Cursor. After a restart, B4Work won't be available there anymore.",
    );
    expect(statusOf("cursor")).toBe("none");

    // Compound agent names ("Codex and ChatGPT") read naturally with no singular/plural mismatch
    write(".codex/config.toml", "");
    expect(await run({ name: "codex" })).toBe(
      "Connected: Codex and ChatGPT. After a restart, ask for example: What needs me in B4Work? You can also pick ready-made commands (Daily briefing, Sort Intake, Plan a cycle, Weekly review, Work on an item) or attach a Space, item, or page to a chat.",
    );
    expect(await run({ name: "codex", disconnect: true })).toBe(
      "Disconnected: Codex and ChatGPT. After a restart, B4Work won't be available there anymore.",
    );

    // Another B4Work in the CLI refuses without --replace, and works with --replace
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: server } }));
    const dev = connector(
      {},
      { ...server, env: { B4WORK_DB_PATH: join(home, "dev", "dev.sqlite") } },
    );
    const runDev = async (options: Parameters<typeof runConnectCommand>[1]) => {
      const lines: string[] = [];
      await runConnectCommand(dev, options, (text) => lines.push(text));
      return lines.join("\n");
    };
    expect(await runDev({})).toMatch(
      new RegExp(
        `connected to another B4Work \\(${join(home, ".b4work").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`,
      ),
    );
    await expect(runDev({ name: "cursor" })).rejects.toThrow(/--replace/);
    await expect(runDev({ name: "cursor", disconnect: true })).rejects.toThrow(/--replace/);
    expect(await runDev({ name: "cursor", replace: true })).toMatch(/^Connected: Cursor\./);
    expect(await runDev({ name: "cursor", disconnect: true })).toMatch(/^Disconnected: Cursor\./);
  });

  it("is up to the user, not to an agent", async () => {
    const core = new B4WorkCore(":memory:");
    const tokens = { authToken: "the-user-token-0123", agentToken: "the-agent-token-0123" };
    const devServer: AgentServer = {
      ...server,
      env: { B4WORK_DB_PATH: join(home, "dev", "dev.sqlite") },
    };
    const app = createApp(core, { ...tokens, agentConnector: connector({}, devServer) });
    const path = "/api/agents/connections";
    const request = (method: string, url: string, token: string) =>
      app.request(url, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });

    for (const [method, url] of [
      ["GET", path],
      ["PUT", `${path}/cursor`],
      ["DELETE", `${path}/cursor`],
    ] as const) {
      expect((await request(method, url, tokens.agentToken)).status).toBe(403);
    }
    expect(existsSync(join(home, ".cursor"))).toBe(false);

    // Existing entry from live B4Work returns 409 unless ?replace=true
    write(".cursor/mcp.json", JSON.stringify({ mcpServers: { b4work: server } }));
    expect((await request("PUT", `${path}/cursor`, tokens.authToken)).status).toBe(409);
    expect((await request("DELETE", `${path}/cursor`, tokens.authToken)).status).toBe(409);
    expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({ mcpServers: { b4work: server } });

    const connected = await request("PUT", `${path}/cursor?replace=true`, tokens.authToken);
    expect(connected.status).toBe(200);
    expect(await connected.json()).toMatchObject({ agent: { id: "cursor", status: "connected" } });
    const list = await (await request("GET", path, tokens.authToken)).json();
    expect(list).toMatchObject({ server: devServer });
    expect((await request("PUT", `${path}/abacus`, tokens.authToken)).status).toBe(404);
    await request("DELETE", `${path}/cursor`, tokens.authToken);
    expect(statusOf("cursor")).toBe("none");
    core.close();
  });

  it.skipIf(isWindows)(
    "agentServerFor handles symlinked homes and sets B4WORK_ALLOW_INSTALLED for source checkouts",
    () => {
      const realHome = join(home, "real-home");
      const linkHome = join(home, "link-home");
      mkdirSync(join(realHome, ".b4work"), { recursive: true });
      symlinkSync(realHome, linkHome);
      const symlinkedDb = join(linkHome, ".b4work", "state.sqlite");

      // Source checkout without installed b4work.mjs: recognizes usual DB through symlink and passes B4WORK_ALLOW_INSTALLED
      const sourceServer = agentServerFor(symlinkedDb, {
        home: realHome,
        isSourceCheckout: true,
      });
      expect(sourceServer.args).toEqual([CLI_PATH, "mcp"]);
      expect(sourceServer.env).toEqual({ B4WORK_ALLOW_INSTALLED: "1" });

      // Built release without installed app/b4work.mjs: recognizes usual DB and omits env
      const releaseServer = agentServerFor(symlinkedDb, {
        home: realHome,
        isSourceCheckout: false,
      });
      expect(releaseServer.args).toEqual([CLI_PATH, "mcp"]);
      expect(releaseServer.env).toBeUndefined();

      // Once installed app/b4work.mjs exists: points at installed script with no env
      const installedCmd = join(realHome, ".b4work", "app", "b4work.mjs");
      mkdirSync(dirname(installedCmd), { recursive: true });
      writeFileSync(installedCmd, "// installed");
      const installedServer = agentServerFor(symlinkedDb, {
        home: realHome,
        isSourceCheckout: true,
      });
      expect(installedServer.args).toEqual([join(linkHome, ".b4work", "app", "b4work.mjs"), "mcp"]);
      expect(installedServer.env).toBeUndefined();

      // Non-usual DB path still passes B4WORK_DB_PATH without B4WORK_ALLOW_INSTALLED
      const customDb = join(realHome, "dev", "dev.sqlite");
      const customServer = agentServerFor(customDb, {
        home: realHome,
        isSourceCheckout: true,
      });
      expect(customServer.env).toEqual({ B4WORK_DB_PATH: resolve(customDb) });
    },
  );
});

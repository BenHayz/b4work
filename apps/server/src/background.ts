import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** What runs in the background. */
export interface Job {
  /** The Node program. */
  node: string;
  /** The `b4work` command to run with it. */
  command: string;
  /** Where programs such as `git` are. An app that the system starts doesn't know that by itself. */
  path: string;
  log: string;
  /** Explicit environment overrides for manual/custom-DB starts (omitted for registered installed-app starts). */
  env?: Readonly<Record<string, string | undefined>>;
}

const STRIPPED_LAUNCH_ENV_VARS = [
  "B4WORK_PORT",
  "B4WORK_HOST",
  "B4WORK_TOKEN",
  "B4WORK_URL",
  "B4WORK_DB_PATH",
] as const;

/**
 * Builds the environment passed to `thisComputer.launch()`. Strips ambient `B4WORK_*` connection
 * overrides by default so registered installed-app starts on Windows and non-systemd Linux never
 * inherit a caller shell's custom port, host, token, URL, or DB path.
 */
export function buildLaunchEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_LAUNCH_ENV_VARS) {
    delete env[key];
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

/** How B4Work keeps running without a window. Every system has its own way to do that. */
export interface Background {
  /** False where the user has to start B4Work: on a Linux without systemd. */
  startsAtLogin: boolean;
  isRegistered(): boolean;
  /** Has the system start B4Work at login from now on. Returns how to take that back. */
  register(): () => void;
  unregister(): void;
  start(): void;
  /** Whether what was started has ended by itself, for example because of an error. */
  hasFailed(): boolean;
  stop(): Promise<void>;
}

/** The parts of the computer that an installation changes, so that tests can bring their own. */
export interface Computer {
  platform: NodeJS.Platform;
  home: string;
  /** Runs a program of the system. */
  run(program: string, args: string[]): { ok: boolean; output: string };
  /** Starts a job that goes on when this process ends. */
  launch(job: Job): ChildProcess;
}

export const thisComputer: Computer = {
  platform: process.platform,
  home: homedir(),
  run(program, args) {
    const { status, stdout, stderr, error } = spawnSync(program, args, {
      encoding: "utf8",
      windowsHide: true,
    });
    return { ok: status === 0, output: error?.message ?? stdout + stderr };
  },
  launch({ node, command, log, env }) {
    mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
    const output = openSync(log, "a");
    const child = spawn(node, [command, "serve"], {
      cwd: homedir(),
      detached: true,
      env: buildLaunchEnv(process.env, env),
      stdio: ["ignore", output, output],
      windowsHide: true,
    });
    closeSync(output);
    child.unref();
    return child;
  },
};

export function backgroundOf(computer: Computer, job: Job): Background {
  if (computer.platform === "darwin") return launchd(computer, job);
  if (computer.platform === "win32") return windows(computer, job);
  const hasSystemd = computer.run("systemctl", ["--user", "show-environment"]).ok;
  return hasSystemd ? systemd(computer, job) : startedByHand(computer, job);
}

/** Writes a file, and returns how to make it what it was. */
export function replaceFile(path: string, content: string): () => void {
  const previous = existsSync(path) ? readFileSync(path) : null;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return () => (previous ? writeFileSync(path, previous) : rmSync(path, { force: true }));
}

function mustRun(computer: Computer, program: string, args: string[]): void {
  const { ok, output } = computer.run(program, args);
  if (!ok)
    throw new Error(`This command failed: ${[program, ...args].join(" ")}\n${output}`.trim());
}

function launchd(computer: Computer, job: Job): Background {
  const label = "com.b4work.daemon";
  const file = join(computer.home, "Library/LaunchAgents", `${label}.plist`);
  const domain = `gui/${userInfo().uid}`;
  const text = (value: string) =>
    `<string>${value.replace(/[&<>]/g, (sign) => `&#${sign.charCodeAt(0)};`)}</string>`;

  return {
    startsAtLogin: true,
    isRegistered: () => existsSync(file),
    register: () =>
      replaceFile(
        file,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(label)}
  <key>ProgramArguments</key>
  <array>
    ${text(job.node)}
    ${text(job.command)}
    ${text("serve")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>${text(job.path)}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key>${text(job.log)}
  <key>StandardErrorPath</key>${text(job.log)}
</dict>
</plist>
`,
      ),
    unregister: () => rmSync(file, { force: true }),
    start: () => mustRun(computer, "launchctl", ["bootstrap", domain, file]),
    hasFailed() {
      const { output } = computer.run("launchctl", ["list", label]);
      return output.includes("LastExitStatus") && !/"(PID" = |LastExitStatus" = 0;)/.test(output);
    },
    async stop() {
      computer.run("launchctl", ["bootout", `${domain}/${label}`]);
      // It takes a moment, and until then macOS doesn't accept the job again
      const isLoaded = () => computer.run("launchctl", ["print", `${domain}/${label}`]).ok;
      for (let i = 0; i < 100 && isLoaded(); i += 1) await sleep(100);
    },
  };
}

function systemd(computer: Computer, job: Job): Background {
  const unit = "b4work.service";
  const file = join(computer.home, ".config/systemd/user", unit);
  const systemctl = (...args: string[]) => computer.run("systemctl", ["--user", ...args]);
  // These signs mean something to systemd, and $ does so in commands only
  const plain = (value: string) => value.replaceAll("%", "%%");
  const quoted = (value: string) => `"${plain(value).replace(/["\\]/g, "\\$&")}"`;
  const argument = (value: string) => quoted(value).replaceAll("$", "$$$$");

  const unregister = () => {
    systemctl("disable", unit);
    rmSync(file, { force: true });
    systemctl("daemon-reload");
  };
  return {
    startsAtLogin: true,
    isRegistered: () => existsSync(file),
    register() {
      const isNew = !existsSync(file);
      const putBack = replaceFile(
        file,
        // With the usual limit, systemd refuses to start it a sixth time in ten seconds
        `[Unit]
Description=B4Work
StartLimitIntervalSec=0

[Service]
ExecStart=${argument(job.node)} ${argument(job.command)} serve
Environment=${quoted(`PATH=${job.path}`)}
Restart=always
RestartSec=10
StandardOutput=append:${plain(job.log)}
StandardError=append:${plain(job.log)}

[Install]
WantedBy=default.target
`,
      );
      try {
        mustRun(computer, "systemctl", ["--user", "daemon-reload"]);
        mustRun(computer, "systemctl", ["--user", "enable", unit]);
      } catch (err) {
        putBack();
        systemctl("daemon-reload");
        throw err;
      }
      return () => {
        if (isNew) return unregister();
        putBack();
        systemctl("daemon-reload");
      };
    },
    unregister,
    start: () => mustRun(computer, "systemctl", ["--user", "restart", unit]),
    hasFailed() {
      return /=(auto-restart|failed)/.test(systemctl("show", "--property=SubState", unit).output);
    },
    stop: async () => void systemctl("stop", unit),
  };
}

/** Nothing watches over the process here. `stopApp` ends one that was started earlier. */
export function startedByHand(computer: Computer, job: Job): Background {
  let child: ChildProcess | null = null;
  const hasEnded = () => child !== null && (child.exitCode !== null || child.signalCode !== null);
  return {
    startsAtLogin: false,
    isRegistered: () => existsSync(job.command),
    register: () => () => {},
    unregister: () => {},
    start() {
      child = computer.launch(job);
    },
    hasFailed: hasEnded,
    async stop() {
      if (!child || hasEnded()) return;
      child.ref();
      child.kill();
      await once(child, "exit");
    },
  };
}

function parseWindowsRunValue(output: string): { type: string; value: string } | null {
  const match = /^\s*B4Work\s+(REG_(?:EXPAND_)?SZ)\s+(.+?)\r?$/m.exec(output);
  if (!match?.[1] || !match[2]) return null;
  return { type: match[1], value: match[2].trimEnd() };
}

/** Uses the list of programs that start at login. A scheduled task would need an administrator. */
function windows(computer: Computer, job: Job): Background {
  const entry = ["HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "B4Work"];
  const isRegistered = () => computer.run("reg", ["query", ...entry]).ok;
  const unregister = () => void computer.run("reg", ["delete", ...entry, "/f"]);
  return {
    ...startedByHand(computer, job),
    startsAtLogin: true,
    isRegistered,
    register() {
      const existing = computer.run("reg", ["query", ...entry]);
      const isNew = !existing.ok;
      const previous = existing.ok ? parseWindowsRunValue(existing.output) : null;
      const command = `"${job.node}" "${job.command}" start --no-wait`;
      mustRun(computer, "reg", ["add", ...entry, "/t", "REG_SZ", "/d", command, "/f"]);
      return () => {
        if (isNew) {
          unregister();
          return;
        }
        if (previous && previous.value !== command) {
          computer.run("reg", ["add", ...entry, "/t", previous.type, "/d", previous.value, "/f"]);
        }
      };
    },
    unregister,
  };
}

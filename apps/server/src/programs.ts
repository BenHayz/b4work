import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";

const isWindows = process.platform === "win32";
/** Windows tells by these which files are programs, and commands leave them out. */
const WINDOWS_ENDINGS = [".exe", ".cmd", ".bat"];

/** Where programs are. B4Work doesn't start from a terminal, so it may not know these from there. */
export const PROGRAM_FOLDERS: readonly string[] = [
  ...(process.env.PATH ?? "").split(delimiter),
  join(homedir(), ".local/bin"),
  dirname(process.execPath),
  ...(isWindows
    ? [join(process.env.APPDATA ?? homedir(), "npm")]
    : ["/opt/homebrew/bin", "/usr/local/bin"]),
];

/**
 * Finds a program the way a terminal does. Returns its full path, because the daemon may look in
 * fewer places than the user's terminal.
 */
export function findProgram(
  name: string,
  folders: readonly string[] = (process.env.PATH ?? "").split(delimiter),
): string | null {
  const isPath = name.includes("/") || (isWindows && name.includes("\\"));
  const places = isPath
    ? [resolve(name)]
    : folders.filter(Boolean).map((dir) => resolve(dir, name));
  const isComplete = !isWindows || WINDOWS_ENDINGS.includes(extname(name).toLowerCase());
  const endings = isComplete ? [""] : WINDOWS_ENDINGS;
  const files = places.flatMap((place) => endings.map((ending) => place + ending));
  return files.find(isProgram) ?? null;
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** What people call the program at this path. */
export function programName(path: string): string {
  const ending = WINDOWS_ENDINGS.find((end) => path.toLowerCase().endsWith(end)) ?? "";
  return basename(path).slice(0, ending ? -ending.length : undefined);
}

/** Characters that `cmd.exe` interprets or expands even inside double quotes or `.bat`/`.cmd` arguments. */
export const WINDOWS_CMD_UNSAFE = /["%\r\n\0!&|<>^()]/;

const MAX_SHIM_BYTES = 16_384;
const WINDOWS_DP0_PREFIX = /^(?:%dp0%|%~dp0)[\\/]+/i;
const DIRECT_NODE_SHIM_LINE = /^@?"([^"\r\n]+)"\s+"([^"\r\n]+)"\s+%\*$/i;
const NPM_SHIM_EXEC_LINE =
  /^(?:@?endlocal\s*&\s*(?:goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*)?)?"%_prog%"\s+"((?:%dp0%|%~dp0)[\\/][^"\r\n]+)"\s+%\*$/i;
const LEGACY_SHIM_LOCAL_NODE_LINE =
  /^"(?:%dp0%|%~dp0)[\\/]?node\.exe"\s+"((?:%dp0%|%~dp0)[\\/][^"\r\n]+)"\s+%\*$/i;
const LEGACY_SHIM_PATH_NODE_LINE = /^node\s+"((?:%dp0%|%~dp0)[\\/][^"\r\n]+)"\s+%\*$/i;
const NPM_SHIM_BOILERPLATE = [
  /^@?echo\s+off$/i,
  /^@?goto\s+start$/i,
  /^:(?:find_dp0|start)$/i,
  /^@?set\s+dp0=%~dp0$/i,
  /^@?exit\s+\/b$/i,
  /^@?setlocal$/i,
  /^@?call\s+:find_dp0$/i,
  /^@?if\s+exist\s+"(?:%dp0%|%~dp0)[\\/]?node\.exe"\s*\($/i,
  /^@?set\s+"?_prog=(?:%dp0%|%~dp0)[\\/]?node\.exe"?$/i,
  /^@?set\s+"?_prog=node"?$/i,
  /^@?set\s+pathext=%pathext:;\.js;=;%$/i,
  /^\)\s*else\s*\($/i,
  /^\)$/,
];

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function expandDp0Path(shimDir: string, rawPath: string): string {
  if (!WINDOWS_DP0_PREFIX.test(rawPath)) return rawPath;
  const relative = rawPath.replace(WINDOWS_DP0_PREFIX, "");
  return resolve(shimDir, ...relative.split(/[/\\]+/));
}

function resolveNodeExecutable(shimDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const localNode = join(shimDir, "node.exe");
  if (isWindows && isProgram(localNode)) return localNode;
  const pathValue = env.PATH ?? env.Path ?? process.env.PATH ?? "";
  return findProgram("node", pathValue.split(delimiter)) ?? process.execPath;
}

/**
 * Resolves a standard npm/pnpm `.cmd` shim (or single-line Node `.cmd` wrapper) directly to its
 * underlying Node executable and JS entrypoint so Windows can spawn `node` directly without
 * routing untrusted arguments through `cmd.exe`.
 */
export function resolveWindowsNodeShim(
  shimPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } | null {
  if (!/\.(?:bat|cmd)$/i.test(shimPath)) return null;
  let content: string;
  try {
    const st = statSync(shimPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SHIM_BYTES) return null;
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }

  const lines = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const shimDir = dirname(resolve(shimPath));

  const validateScript = (rawScript: string): string | null => {
    const scriptPath = expandDp0Path(shimDir, rawScript);
    if (/\.(?:bat|cmd|exe)$/i.test(scriptPath)) return null;
    return isRegularFile(scriptPath) ? scriptPath : null;
  };

  // 1. Direct single-line wrapper: `@"<node>" "<script>" %*` (optionally after `@echo off`)
  const bodyLines = /^@?echo\s+off$/i.test(lines[0] ?? "") ? lines.slice(1) : lines;
  if (bodyLines.length === 1) {
    const direct = DIRECT_NODE_SHIM_LINE.exec(bodyLines[0] ?? "");
    if (direct) {
      const [, rawExe = "", rawScript = ""] = direct;
      const isNodeExe = rawExe === process.execPath || /(?:^|[/\\])node(?:\.exe)?$/i.test(rawExe);
      const scriptPath = isNodeExe ? validateScript(rawScript) : null;
      if (scriptPath) {
        const expandedExe = expandDp0Path(shimDir, rawExe);
        const command =
          expandedExe === process.execPath || isProgram(expandedExe)
            ? expandedExe
            : resolveNodeExecutable(shimDir, env);
        return { command, args: [scriptPath] };
      }
    }
  }

  // 2. Modern npm/pnpm cmd-shim: strict boilerplate lines + final `"%_prog%" "%dp0%\..." %*` line
  const lastLine = lines.at(-1) ?? "";
  const npmExec = NPM_SHIM_EXEC_LINE.exec(lastLine);
  if (npmExec) {
    const prefixOk = lines
      .slice(0, -1)
      .every((line) => NPM_SHIM_BOILERPLATE.some((pattern) => pattern.test(line)));
    const scriptPath = prefixOk ? validateScript(npmExec[1] ?? "") : null;
    if (scriptPath) {
      return { command: resolveNodeExecutable(shimDir, env), args: [scriptPath] };
    }
  }

  // 3. Legacy npm cmd-shim: IF EXIST "%~dp0\node.exe" (...) ELSE (node "%~dp0\..." %*)
  let localScript: string | null = null;
  let pathScript: string | null = null;
  let legacyOk = true;
  for (const line of lines) {
    const localMatch = LEGACY_SHIM_LOCAL_NODE_LINE.exec(line);
    if (localMatch) {
      if (localScript !== null) {
        legacyOk = false;
        break;
      }
      localScript = localMatch[1] ?? "";
      continue;
    }
    const pathMatch = LEGACY_SHIM_PATH_NODE_LINE.exec(line);
    if (pathMatch) {
      if (pathScript !== null) {
        legacyOk = false;
        break;
      }
      pathScript = pathMatch[1] ?? "";
      continue;
    }
    if (!NPM_SHIM_BOILERPLATE.some((pattern) => pattern.test(line))) {
      legacyOk = false;
      break;
    }
  }
  if (legacyOk && localScript && localScript === pathScript) {
    const scriptPath = validateScript(localScript);
    if (scriptPath) {
      return { command: resolveNodeExecutable(shimDir, env), args: [scriptPath] };
    }
  }

  return null;
}

/** Validates and formats arguments for a Windows `cmd.exe /d /s /c` invocation of a `.bat`/`.cmd` script. */
export function buildWindowsCmdArgs(program: string, args: readonly string[]): string[] {
  // Only the shell of Windows runs these, and to it these characters mean something
  const parts = [program, ...args];
  const unsafe = parts.find((part) => WINDOWS_CMD_UNSAFE.test(part));
  if (unsafe !== undefined) {
    throw new Error(`Windows can't pass this on to ${program}: ${unsafe}`);
  }
  // One backslash before a quote would make that a part of the argument
  const line = parts.map((part) => `"${part.replace(/\\+$/, "$&$&")}"`).join(" ");
  return ["/d", "/s", "/c", `"${line}"`];
}

/** Starts a program, also one that is a script on Windows, such as everything that npm installs. */
export function startProgram(
  program: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  if (!isWindows || !/\.(?:bat|cmd)$/i.test(program)) return spawn(program, args, options);

  const nodeShim = resolveWindowsNodeShim(program, options.env);
  if (nodeShim) {
    return spawn(nodeShim.command, [...nodeShim.args, ...args], options);
  }

  const cmdArgs = buildWindowsCmdArgs(program, args);
  return spawn(process.env.ComSpec ?? "cmd.exe", cmdArgs, {
    ...options,
    windowsVerbatimArguments: true,
  });
}

export interface ProgramResult {
  ok: boolean;
  /** Null when it didn't start, or was stopped. */
  exitCode: number | null;
  /** Whether it was stopped, such as for taking too long or being killed. Nobody knows how far it got. */
  wasStopped: boolean;
  /** True only when B4Work stopped it because it exceeded its timeout. */
  timedOut: boolean;
  /** All that it printed, for people to read. */
  output: string;
  /** Without what it printed as an error, for programs that answer in JSON. */
  answer: string;
}

/** Runs a program to its end, and returns what it printed, or why it didn't start. */
export async function runProgram(
  program: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    /** What it reads. Unlike arguments, other programs can't see this. */
    input?: string;
  } = {},
): Promise<ProgramResult> {
  const { env = process.env, timeout = 30_000, input } = options;
  let child: ChildProcess;
  try {
    child = startProgram(program, args, {
      env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    const { message } = err as Error;
    return {
      ok: false,
      exitCode: null,
      wasStopped: false,
      timedOut: false,
      output: message,
      answer: "",
    };
  }
  let output = "";
  let answer = "";
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    output += text;
    answer += text;
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    output += text;
  });
  // A program that doesn't read its input closes it early
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  return new Promise((done) => {
    const finish = (
      exitCode: number | null,
      problem = "",
      wasStopped = false,
      timedOut = false,
    ) => {
      clearTimeout(timer);
      const said = [output.trim(), problem].filter(Boolean).join("\n");
      done({ ok: exitCode === 0, exitCode, wasStopped, timedOut, output: said, answer });
    };
    const timer = setTimeout(() => {
      const { exitCode, signalCode } = child;
      const isRunning = exitCode === null && signalCode === null;
      child.kill();
      // What it has started in turn may go on, and would keep this waiting
      child.stdout?.destroy();
      child.stderr?.destroy();
      const problem = isRunning ? `It didn't answer within ${timeout / 1000} seconds.` : "";
      finish(exitCode, problem, isRunning, isRunning);
    }, timeout);
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code, signal) =>
      finish(code, signal ? `It was stopped with ${signal}.` : "", signal !== null, false),
    );
  });
}

/** Opens an address like a click on it does. Returns whether that worked, as far as one can tell. */
export async function openAddress(address: string): Promise<boolean> {
  const [program = "", ...args] =
    process.platform === "darwin"
      ? ["open", address]
      : isWindows
        ? ["rundll32", "url.dll,FileProtocolHandler", address]
        : ["xdg-open", address];
  const child = spawn(program, args, { detached: true, stdio: "ignore" });
  child.unref();
  return new Promise((done) => {
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
    // On some computers it goes on until the user closes what it opened
    setTimeout(() => done(true), 3_000).unref();
  });
}

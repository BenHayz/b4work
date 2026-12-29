import { execFile } from "node:child_process";
import { userInfo } from "node:os";

const MARK = "-- PATH --";
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

/** Ensures standard system directories remain present in `PATH` without reordering user entries. */
export function ensureSystemPathDirs(rawPath: string): string {
  const entries = rawPath.split(":").filter((dir) => dir.length > 0);
  const seen = new Set(entries);
  for (const dir of SYSTEM_DIRS) {
    if (!seen.has(dir)) {
      entries.push(dir);
      seen.add(dir);
    }
  }
  return entries.join(":");
}

/**
 * Where the terminal of this user looks for programs. An app that is opened with a click only knows
 * the folders of the system, and most people have git, agents and other tools elsewhere.
 */
export function terminalPath(shell = userInfo().shell ?? "/bin/zsh"): Promise<string> {
  const usual = process.env.PATH ?? SYSTEM_DIRS.join(":");
  return new Promise((resolve) => {
    // Use `/usr/bin/printenv PATH` rather than `$PATH` so shells where `PATH` is a list (like
    // `fish`) still print the exported colon-separated PATH identically across zsh, bash, fish,
    // tcsh, and nu. Markers isolate the value from any shell startup greeting.
    const command = `printf '%s' "${MARK}"; /usr/bin/printenv PATH; printf '%s' "${MARK}"`;
    const child = execFile(shell, ["-ilc", command], { timeout: 10_000 }, (_, stdout) => {
      const betweenMarks = stdout.split(MARK)[1];
      const extracted = betweenMarks?.replace(/^[\r\n]+|[\r\n]+$/g, "");
      resolve(ensureSystemPathDirs(extracted || `${usual}:/opt/homebrew/bin:/usr/local/bin`));
    });
    child.stdin?.end(); // Nobody is there to answer a question
  });
}

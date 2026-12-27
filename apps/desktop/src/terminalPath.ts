import { execFile } from "node:child_process";
import { userInfo } from "node:os";

const MARK = "-- PATH --";

/**
 * Where the terminal of this user looks for programs. An app that is opened with a click only knows
 * the folders of the system, and most people have git, agents and other tools elsewhere.
 */
export function terminalPath(shell = userInfo().shell ?? "/bin/zsh"): Promise<string> {
  const usual = process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  return new Promise((resolve) => {
    // Shells may also print a greeting, so the marks say which part is the answer
    const command = `printf '%s' "${MARK}$PATH${MARK}"`;
    const child = execFile(shell, ["-ilc", command], { timeout: 10_000 }, (_, stdout) => {
      const path = stdout.split(MARK)[1];
      resolve(path || `${usual}:/opt/homebrew/bin:/usr/local/bin`);
    });
    child.stdin?.end(); // Nobody is there to answer a question
  });
}

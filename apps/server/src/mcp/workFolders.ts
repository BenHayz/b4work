import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export function isInside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/**
 * The folders that an agent can add files from: the ones it works in, and those for temporary
 * files. B4Work can read whatever the user can, but many agents can't, and it must not become a way
 * around their limits. An agent that can read a file elsewhere can also copy it here.
 */
export async function findWorkFolders(
  server: McpServer,
  startedIn: string,
  tempFolders: readonly string[] = [tmpdir(), "/tmp"],
): Promise<string[]> {
  const home = await realFolder(homedir());
  const work = await realFolders([startedIn, ...(await readRoots(server))]);
  return [
    ...new Set([
      // Everything is in the home folder, also what an agent never works on
      ...work.filter((folder) => !home || !isInside(home, folder)),
      ...(await realFolders(tempFolders)),
    ]),
  ];
}

/** Some agents say which folders they work in. */
async function readRoots({ server }: McpServer): Promise<string[]> {
  if (!server.getClientCapabilities()?.roots) return [];
  const { roots } = await server.listRoots().catch(() => ({ roots: [] }));
  return roots.flatMap(({ uri }) => (uri.startsWith("file:") ? fileURLToPath(uri) : []));
}

async function realFolders(paths: readonly string[]): Promise<string[]> {
  return (await Promise.all(paths.map(realFolder))).flatMap((path) => path ?? []);
}

/** Without symbolic links, and with the letter case of the disk, so that two paths can be compared. */
async function realFolder(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}

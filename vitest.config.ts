import { defineConfig } from "vitest/config";

// Keep local Vitest runs gentle on workstations when parallel checkouts are open;
// GitHub Actions runs uncapped across sharded runners.
const rawLocalMaxWorkers = process.env.VITEST_MAX_WORKERS?.trim();
const localMaxWorkers = rawLocalMaxWorkers
  ? /^\d+$/.test(rawLocalMaxWorkers)
    ? Number(rawLocalMaxWorkers)
    : rawLocalMaxWorkers
  : 2;
const maxWorkers = process.env.CI ? undefined : localMaxWorkers;

export default defineConfig({
  test: {
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    projects: [
      {
        test: {
          name: "node",
          include: [
            "packages/**/src/**/*.test.ts",
            "apps/server/src/**/*.test.ts",
            "apps/desktop/src/**/*.test.ts",
            "scripts/**/*.test.mjs",
          ],
          environment: "node",
          // Many of these start real CLI, MCP and daemon processes, which is slow on a busy machine.
          testTimeout: 60_000,
          setupFiles: ["tests/setup/clock.mts", "tests/setup/noInstalledPort.mts"],
        },
      },
      {
        test: {
          name: "web",
          include: ["apps/web/src/**/*.test.{ts,tsx}"],
          environment: "happy-dom",
          setupFiles: [
            "tests/setup/clock.mts",
            "tests/setup/noNetwork.mts",
            "tests/setup/webPage.mts",
          ],
          testTimeout: 30_000,
        },
      },
    ],
  },
});

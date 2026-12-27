import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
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

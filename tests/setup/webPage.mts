import { configure } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";
import { configureAppUpdateForTests } from "../../apps/web/src/lib/useAppUpdate.ts";
import { resetLiveSyncStateForTests } from "../../apps/web/src/lib/useLiveSync.ts";
import { resetOpenDraftsForTests } from "../../apps/web/src/lib/useTextDraft.ts";

// A busy machine can take seconds for what is done in a moment otherwise
configure({ asyncUtilTimeout: 10_000 });

/**
 * Newer Node versions bring a `localStorage` of their own, which is switched off and hides the one of
 * the test page. Every test starts with a working one that is empty.
 */
beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: new Storage(), configurable: true });
});

afterEach(() => {
  resetLiveSyncStateForTests();
  configureAppUpdateForTests();
  resetOpenDraftsForTests();
});

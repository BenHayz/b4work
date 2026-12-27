import { configure } from "@testing-library/react";
import { beforeEach } from "vitest";

// A busy machine can take seconds for what is done in a moment otherwise
configure({ asyncUtilTimeout: 10_000 });

/**
 * Newer Node versions bring a `localStorage` of their own, which is switched off and hides the one of
 * the test page. Every test starts with a working one that is empty.
 */
beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: new Storage(), configurable: true });
});

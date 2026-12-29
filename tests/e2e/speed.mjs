import assert from "node:assert/strict";
import { test } from "node:test";
import { fillBigWorkspace } from "../setup/bigWorkspace.mts";
import { startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

/**
 * Both are several times what it takes, because this has to pass on a slow computer too. What is
 * counted instead is the same everywhere: what a page builds, and what it loads.
 */
const MOST_MS_FOR_THE_SERVER = 300;
const MOST_MS_FOR_THE_PAGE = 500;

const PAGES = [
  ...["today", "intake", "calendar", "habits", "pages", "metrics", "agents", "views", "review"],
  ...["activity", "activity?section=trash"],
  ...["overview", "list", "kanban", "table", "calendar", "cycles", "pages"].map(
    (view) => `s/website?view=${view}`,
  ),
];

/** The best of three tries, because anything on the computer can get in the way of one of them. */
async function bestOf3(measure) {
  const found = [];
  for (let tries = 0; tries < 3; tries += 1) found.push(await measure());
  return Math.round(Math.min(...found));
}

test("two years of work and 10,000 items don't slow B4Work down", async (t) => {
  const { api, baseUrl, context, page } = await startApp(t, { fill: fillBigWorkspace });
  const loads = [];
  context.on("request", (request) => {
    const { pathname, search } = new URL(request.url());
    const isLoad = request.method() === "GET" && pathname.startsWith("/api/");
    if (isLoad && pathname !== "/api/stream") loads.push(pathname + search);
  });

  await t.test("the server answers whatever the pages ask in a moment", async () => {
    const paths = [...PAGES];
    const open = async (tab) => {
      for (let path = paths.pop(); path !== undefined; path = paths.pop()) {
        await tab.goto(`${baseUrl}/${path}`, { waitUntil: "networkidle" });
      }
      await tab.close();
    };
    // Browsers allow six connections, and every tab keeps one for live updates
    await Promise.all([1, 2, 3].map(async () => open(await context.newPage())));

    const slow = [];
    for (const path of new Set(loads)) {
      const ms = await bestOf3(async () => {
        const start = performance.now();
        await api("GET", path);
        return performance.now() - start;
      });
      if (ms > MOST_MS_FOR_THE_SERVER) slow.push(`${path} took ${ms} ms`);
    }
    assert.deepEqual(slow, []);
  });

  // The browser knows how long it took from a click or a key until the screen showed its effect
  await context.addInitScript(() => {
    window.slowestAnswer = 0;
    new PerformanceObserver((list) => {
      for (const { duration } of list.getEntries()) {
        window.slowestAnswer = Math.max(window.slowestAnswer, duration);
      }
    }).observe({ type: "event", durationThreshold: 16 });
  });
  const answersInTime = async (what, act) => {
    const ms = await bestOf3(async () => {
      await page.evaluate(() => {
        window.slowestAnswer = 0;
      });
      await act();
      await page.waitForTimeout(200); // It says so a little later
      return page.evaluate(() => window.slowestAnswer);
    });
    assert.ok(ms <= MOST_MS_FOR_THE_PAGE, `${what} took ${ms} ms`);
  };

  for (const view of ["list", "kanban", "table"]) {
    await t.test(`a thousand items stay quick in the view "${view}"`, async () => {
      const rows = page.locator("[data-kb-item-id], [data-card-id]");
      const doneButton = 'button[aria-label^="Mark "]'; // Only in a row that is complete
      await page.goto(`${baseUrl}/s/website?view=${view}`);
      await rows.first().waitFor();
      if (view === "list") await page.getByRole("button", { name: /^Done/ }).click();
      const showOlder = page.getByRole("button", { name: "Show", exact: true });
      if ((await showOlder.count()) > 0) {
        await showOlder.first().click();
        await showOlder.first().waitFor({ state: "hidden" });
      }
      await page
        .getByRole("button", { name: "Loading..." })
        .waitFor({ state: "hidden" })
        .catch(() => {});

      while ((await rows.count()) < 950) {
        const before = await rows.count();
        const topMore = page.getByRole("button", { name: /^Load more/ });
        const sectionMore =
          view === "list"
            ? page
                .getByRole("region", { name: "Done" })
                .getByRole("button", { name: /^Load \d+ more$/ })
            : view === "kanban"
              ? page
                  .getByRole("region", { name: "Done column" })
                  .getByRole("button", { name: /^\d+ more$/ })
              : page.getByRole("button", { name: /^Load next \d+$/ });
        if ((await topMore.count()) > 0) {
          await topMore.click();
        } else if ((await sectionMore.count()) > 0) {
          await sectionMore.click();
        } else {
          break;
        }
        await waitUntil(
          () => rows.count(),
          (count) => count > before,
        );
      }

      // Clicking "N more" at the bottom of the Done column scrolls that column down; reset to top
      // so the virtualization assertions below measure from the start of the board.
      if (view === "kanban") {
        await page.getByRole("region", { name: "Done column" }).evaluate((section) => {
          for (const el of section.querySelectorAll("*")) {
            if (el.scrollTop > 0) el.scrollTop = 0;
          }
        });
      }

      // Every item is there, but only those near the screen have more than their title
      assert.ok((await rows.count()) > 900); // Canceled work is closed
      await waitUntil(
        () => page.locator(doneButton).count(),
        (complete) => complete > 0 && complete < 200,
      );

      const loadedAgain = await bestOf3(async () => {
        loads.length = 0;
        await page.locator(doneButton).nth(2).click();
        await waitUntil(
          () => loads.length,
          (count) => count > 0,
        );
        await page.waitForTimeout(500);
        return loads.length - new Set(loads).size;
      });
      assert.equal(loadedAgain, 0, "A change loads something twice");

      await answersInTime("Completing an item", () => page.locator(doneButton).nth(2).click());
      const search = page.getByLabel("Search items");
      await answersInTime("Searching", async () => {
        await search.click();
        await page.keyboard.type("home");
        for (const _ of "home") await page.keyboard.press("Backspace");
      });
      assert.equal(await search.inputValue(), "");

      const last = rows.last();
      assert.equal(await last.locator(doneButton).count(), 0);
      await last.scrollIntoViewIfNeeded();
      await last.locator(doneButton).waitFor();
    });
  }
});

test("opening search, add, or the daily log on a fresh load never loses or misroutes early letters", async (t) => {
  const { baseUrl, context } = await startApp(t, { preset: "life_os" });

  await t.test("fresh load -> ⌘K and immediate typing lands in Search", async () => {
    const tab = await context.newPage();
    try {
      await tab.goto(`${baseUrl}/today`);
      await tab.getByRole("heading", { name: "Today", exact: true }).waitFor();
      await tab.keyboard.press("ControlOrMeta+k");
      await tab.keyboard.type("call the bank", { delay: 20 });

      const search = tab.getByRole("dialog", { name: "Search", exact: true });
      await search.waitFor();
      assert.equal(await tab.getByRole("dialog", { name: "Add an item" }).count(), 0);
      assert.equal(await search.getByRole("combobox").inputValue(), "call the bank");
      assert.match(tab.url(), /\/today/);
    } finally {
      await tab.close();
    }
  });

  await t.test("fresh load -> C and immediate typing lands in Add", async () => {
    const tab = await context.newPage();
    try {
      await tab.goto(`${baseUrl}/today`);
      await tab.getByRole("heading", { name: "Today", exact: true }).waitFor();
      await tab.keyboard.press("c");
      await tab.keyboard.type("call the bank", { delay: 20 });

      const add = tab.getByRole("dialog", { name: "Add an item", exact: true });
      await add.waitFor();
      assert.equal(await add.getByRole("combobox").inputValue(), "call the bank");
    } finally {
      await tab.close();
    }
  });

  await t.test(
    "fresh load -> click Daily log and immediate typing lands in Daily log",
    async () => {
      const tab = await context.newPage();
      try {
        await tab.goto(`${baseUrl}/today`);
        const dailyLog = tab.getByRole("button", { name: "Write in the daily log" });
        await dailyLog.waitFor();
        await dailyLog.click();
        await tab.keyboard.type("call the bank", { delay: 20 });

        const editor = tab.locator(".ProseMirror");
        await editor.waitFor();
        await waitUntil(
          () => editor.innerText(),
          (text) => text.includes("call the bank"),
        );
        assert.equal(await tab.getByRole("dialog", { name: "Add an item" }).count(), 0);
      } finally {
        await tab.close();
      }
    },
  );
});

test("first click on preloaded pages opens in under 200 ms without the 300 ms Suspense wait", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  await api("POST", "/api/items", { title: "Launch homepage", spaceId: space.id });

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Today", exact: true }).waitFor();
  // Let idle load-ahead finish fetching lightweight route chunks
  await page.waitForTimeout(400);

  const MOST_MS_FOR_FIRST_OPEN = 200;
  const openFirstTime = async (label, click, ready) => {
    const start = performance.now();
    await click();
    await ready();
    const ms = Math.round(performance.now() - start);
    assert.ok(
      ms < MOST_MS_FOR_FIRST_OPEN,
      `First open of ${label} took ${ms} ms (expected < ${MOST_MS_FOR_FIRST_OPEN} ms)`,
    );
  };

  const sidebar = page.locator("aside");
  await openFirstTime(
    "Intake",
    () => sidebar.getByRole("link", { name: /^Intake/ }).click(),
    () => page.getByRole("heading", { name: "Intake & Later", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Habits",
    () => sidebar.getByRole("link", { name: /^Habits/ }).click(),
    () => page.getByRole("heading", { name: "Habits", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Pages",
    () => sidebar.getByRole("link", { name: /^Pages/ }).click(),
    () => page.getByRole("heading", { name: "Pages", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Views",
    () => sidebar.getByRole("link", { name: /^Views/ }).click(),
    () => page.getByRole("heading", { name: "Views", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Settings",
    () => sidebar.getByRole("link", { name: /^Settings/ }).click(),
    () => page.getByRole("heading", { name: "Settings", exact: true }).waitFor(),
  );
  await openFirstTime(
    "History",
    () => sidebar.getByRole("link", { name: /^History/ }).click(),
    () => page.getByRole("heading", { name: "History", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Space (Website list)",
    () => sidebar.getByRole("link", { name: /^Website/ }).click(),
    async () => {
      await page.getByRole("heading", { name: "Website", exact: true }).waitFor();
      await page.getByRole("button", { name: "Launch homepage", exact: true }).waitFor();
    },
  );
  await openFirstTime(
    "Space Overview",
    () => page.getByRole("button", { name: "Overview", exact: true }).click(),
    () => page.getByRole("heading", { name: "Up next", exact: true }).waitFor(),
  );
  await openFirstTime(
    "Space Board",
    () => page.getByRole("button", { name: "Board", exact: true }).click(),
    () => page.locator("[data-card-id]").first().waitFor(),
  );
  await openFirstTime(
    "Item panel",
    () => page.getByRole("button", { name: "Launch homepage", exact: true }).click(),
    () => page.getByRole("button", { name: "Close the item" }).waitFor(),
  );
  await page.getByRole("button", { name: "Close the item" }).click();
  await openFirstTime(
    "Search window",
    () => page.keyboard.press("ControlOrMeta+k"),
    () => page.getByRole("dialog", { name: "Search", exact: true }).waitFor(),
  );
});

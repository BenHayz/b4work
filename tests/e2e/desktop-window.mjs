import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";

// In the desktop app, pressing the top of a page moves the window. Whatever lies there and doesn't
// say otherwise can't be pressed any more, and nobody would notice that in a browser.

/** Looks at the page the way the app does: the last box in the document that has a point decides. */
function lookAtHandles() {
  const exceptions = [...document.styleSheets]
    .flatMap((sheet) => [...sheet.cssRules])
    .filter((rule) => rule.style?.getPropertyValue("app-region") === "no-drag")
    .map((rule) => rule.selectorText)
    .join(", ");
  const boxes = [...document.querySelectorAll("*")].flatMap((element) => {
    const style = getComputedStyle(element);
    const isHandle = style.getPropertyValue("app-region") === "drag";
    if (style.visibility !== "visible" || !(isHandle || element.matches(exceptions))) return [];
    const { left, top, right, bottom } = element.getBoundingClientRect();
    // Whole pixels, because half of one can't be pressed
    const edges = { left: Math.floor(left), top: Math.floor(top) };
    return [{ isHandle, ...edges, right: Math.ceil(right), bottom: Math.ceil(bottom) }];
  });
  const isHandleAt = (x, y) =>
    boxes.findLast((box) => x >= box.left && x < box.right && y >= box.top && y < box.bottom)
      ?.isHandle;

  const pressedInVain = new Set();
  const free = new Set();
  for (const { isHandle, left, right, top, bottom } of boxes) {
    if (!isHandle) continue;
    for (let y = Math.max(0, top) + 2; y < Math.min(bottom, innerHeight); y += 4) {
      for (let x = Math.max(0, left) + 2; x < Math.min(right, innerWidth); x += 4) {
        if (!isHandleAt(x, y)) continue;
        const pressed = document
          .elementFromPoint(x, y)
          ?.closest(
            'a, button, input, select, textarea, label, summary, [tabindex]:not([tabindex="-1"]), [draggable]',
          );
        // What darkens the page behind an open item is large enough
        if (!pressed || pressed.ariaHidden) free.add(`${x} ${y}`);
        else pressedInVain.add(pressed.ariaLabel ?? pressed.textContent);
      }
    }
  }
  return { pressedInVain: [...pressedInVain], hasHandle: free.size > 100 };
}

async function checkHandles(page, where) {
  const { pressedInVain, hasHandle } = await page.evaluate(lookAtHandles);
  assert.deepEqual(pressedInVain, [], `${where}: pressing these would move the window`);
  assert.ok(hasHandle, `${where}: there is nothing to move the window with`);
}

/** Opens B4Work the way the desktop app does, with something on every page. */
async function startInWindow(t) {
  const app = await startApp(t, { preset: "life_os" });
  await app.page.addInitScript(() => {
    const answer = async () => ({});
    window.b4workDesktop = new Proxy(
      {},
      {
        get: (_, name) => {
          if (name === "onCommand") {
            return (listener) => {
              window.__desktopCommand = listener;
              return () => {};
            };
          }
          if (typeof name === "string" && name.startsWith("on")) return () => () => {};
          return answer;
        },
      },
    );
  });
  const { space } = await app.api("POST", "/api/spaces", { name: "Garden", template: "project" });
  const items = [];
  for (let i = 1; i <= 30; i += 1) {
    const about = { title: `Plant tree ${i}`, spaceId: i % 2 ? space.id : null };
    const { item } = await app.api("POST", "/api/items", { ...about, scheduledFor: "2026-12-22" });
    items.push(item);
  }
  await app.page.setViewportSize({ width: 1280, height: 700 });
  return { ...app, item: items[0], open: (path) => app.page.goto(`${app.baseUrl}${path}`) };
}

test("every page can be used in the window of the desktop app, and moves it", async (t) => {
  const { open, page } = await startInWindow(t);
  const pages = ["/today", "/intake", "/calendar", "/habits", "/pages", "/metrics", "/agents"];
  pages.push("/views", "/review", "/activity", "/settings/general", "/s/garden/settings");
  for (const view of ["overview", "list", "kanban", "table", "calendar", "pages"]) {
    pages.push(`/s/garden?view=${view}`);
  }
  for (const path of pages) {
    await open(path);
    await page.locator("main h1, main h2").first().waitFor();
    await checkHandles(page, path);
    // The handle at the top goes away with the page
    for (const top of [12, 400]) {
      await page.evaluate((y) => document.querySelector("main").scrollTo(0, y), top);
      await checkHandles(page, `${path}, scrolled to ${top}`);
    }
  }
});

test("what opens on top of a page can be used in the window of the desktop app too", async (t) => {
  const { item, open, page } = await startInWindow(t);
  const press = (name) => page.getByRole("button", { name }).click();

  await open(`/today?item=${item.id}`);
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.getByRole("textbox", { name: "Title" }).waitFor();
  await checkHandles(page, "An item beside the page");
  await panel.getByRole("button", { name: "More actions" }).click();
  await checkHandles(page, "The menu of an item");
  await page.keyboard.press("Escape");
  await page.keyboard.press("?");
  await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
  await checkHandles(page, "A dialog");
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });

  await press("Collapse sidebar");
  await checkHandles(page, "Without the sidebar");
  await press("Search or add an item");
  await page.getByRole("dialog", { name: "Search" }).waitFor();
  await checkHandles(page, "The search");
  await page.keyboard.press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });

  await page.evaluate(() => window.__desktopCommand("find"));
  const findBox = page.getByRole("searchbox", { name: "Find on page" });
  await findBox.waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Find on page",
  );
  await checkHandles(page, "The find bar");
  await page.keyboard.press("Escape");
  await findBox.waitFor({ state: "detached" });

  await page.setViewportSize({ width: 640, height: 480 });
  const overlayPanel = page.getByRole("dialog", { name: "Item", exact: true });
  await overlayPanel.waitFor();
  await checkHandles(page, "An item in a narrow window");
  await overlayPanel.getByRole("button", { name: "Close the item" }).click();
  await checkHandles(page, "A narrow window");
  await press("Open navigation menu");
  await checkHandles(page, "The navigation in a narrow window");
  await open("/s/garden?view=list");
  await press("Filter");
  await page.getByRole("dialog", { name: "Filter items" }).waitFor();
  await checkHandles(page, "The filters in a narrow window");
});

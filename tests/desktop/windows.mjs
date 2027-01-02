import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../e2e/support/app.mjs";
import { startDesktop, until } from "./support/desktop.mjs";

/** Opens the app for a B4Work that runs already. */
async function open(t) {
  const server = await startServer(t, { preset: "life_os" });
  const desktop = await startDesktop(server);
  const main = await desktop.pageAt("/today");
  await main.getByRole("heading", { name: /^Today/ }).waitFor();
  return { ...server, ...desktop, main };
}

/** What there is to read or press where macOS has the three buttons of a window. */
function underButtons(zoom = 1) {
  const found = new Set();
  for (let x = 14; x < 78; x += 4) {
    for (let y = 14; y < 38; y += 4) {
      const element = document.elementFromPoint(x / zoom, y / zoom);
      const pressed = element.closest("a, button, input");
      if (pressed) found.add(pressed.ariaLabel ?? pressed.textContent);
      else if (element.childElementCount === 0) found.add(element.textContent);
    }
  }
  return [...found].filter(Boolean);
}

test("the window has room for its buttons, whatever is open", async (t) => {
  const { app, main } = await open(t);
  assert.deepEqual(await main.evaluate(underButtons), []);
  await main.getByRole("button", { name: "Collapse sidebar" }).click();
  assert.deepEqual(await main.evaluate(underButtons), []);

  await main.getByRole("button", { name: "Expand sidebar" }).click();
  const win = await app.browserWindow(main);
  await win.evaluate((win) => win.webContents.setZoomFactor(0.5));
  assert.deepEqual(await main.evaluate(underButtons, 0.5), []);
  await win.evaluate((win) => win.webContents.setZoomFactor(1));

  await win.evaluate((win) => win.setSize(100, 100)); // It only gets as small as it may
  await main.getByRole("button", { name: "Open navigation menu" }).click();
  assert.deepEqual(await main.evaluate(underButtons), []);
  await main.keyboard.press("Escape");
  await main.getByRole("button", { name: "Search or add an item" }).click();
  await main.getByRole("dialog", { name: "Search" }).waitFor();
  assert.deepEqual(await main.evaluate(underButtons), []);
});

test("the small window adds an item and goes away", async (t) => {
  const { api, app, isShown, main, pageAt } = await open(t);
  const add = await pageAt("/add");
  const field = add.getByRole("combobox", { name: "Add an item" });
  // The same as pressing the keys
  const press = () => app.evaluate(({ app }) => app.dock.getMenu().items[0].click());
  await field.waitFor();
  assert.equal(await isShown(add), false);
  await api("POST", "/api/spaces", { name: "Garden", template: "project" });

  await press();
  assert.equal(await isShown(add), true);
  await field.fill("Buy flowers today #garden");
  await add.getByRole("option", { name: /to Garden for today/ }).waitFor();
  await field.press("Enter");
  await until("the small window is gone", async () => !(await isShown(add)));
  await main.getByText("Buy flowers").waitFor();

  await press();
  assert.equal(await field.inputValue(), "");
  await field.fill("Something else");
  await press();
  assert.equal(await isShown(add), false);
  await press();
  assert.equal(await field.inputValue(), "Something else");
});

test("a window that someone closes goes on, and is there again with a click", async (t) => {
  const { app, isShown, main, openAgain } = await open(t);
  const win = await app.browserWindow(main);
  const close = () => win.evaluate((win) => win.close());
  await app.evaluate(({ app }) => void app.emit("activate", {}, false));
  assert.equal(await isShown(main), true);
  await main.getByRole("button", { name: "Collapse sidebar" }).click();
  await close();
  assert.equal(await isShown(main), false);

  assert.equal(openAgain().status, 0);
  await until("the window is back", () => isShown(main));
  await main.getByRole("button", { name: "Expand sidebar" }).waitFor();

  // A click in the Dock leads to it as well, also while the small window is open
  await close();
  await app.evaluate(({ app }) => app.dock.getMenu().items[0].click());
  await app.evaluate(({ app }) => void app.emit("activate", {}, true));
  assert.equal(await isShown(main), true);
});

const quit = (app) => app.evaluate(({ app }) => app.quit());

/** Has a page say that something in it isn't saved. */
async function holdOpen(page) {
  await page.getByRole("heading", { name: /^Today/ }).click(); // It only may after someone used it
  await page.evaluate(() => addEventListener("beforeunload", (event) => event.preventDefault()));
}

test("the app asks before it quits when something isn't saved", async (t) => {
  const { answerWith, app, asked, isShown, main } = await open(t);
  await holdOpen(main);
  await quit(app);
  await until("it has asked", async () => (await asked()).length > 0);
  assert.match((await asked())[0], /^Some of your changes aren't saved yet/);
  // The app stays open, so closing the window only hides it again
  const win = await app.browserWindow(main);
  await win.evaluate((win) => win.close());
  assert.equal(await isShown(main), false);
  assert.equal(await main.getByRole("heading", { name: /^Today/ }).count(), 1);

  await answerWith(1);
  const isClosed = app.waitForEvent("close");
  await quit(app);
  await isClosed;
});

test("everything is there again when someone doesn't quit after all", async (t) => {
  const { app, asked, choose, isShown, openAgain, pageAt } = await open(t);
  const count = app.windows().length;
  await choose("File", "New Window");
  const another = await until("there is one more window", () => app.windows()[count]);
  await holdOpen(another);
  const before = app.windows();
  await quit(app);
  await until("it has asked", async () => (await asked()).length > 0);

  // The other windows were closed before this one asked
  openAgain();
  const main = await pageAt("/today", before);
  await until("someone sees it", () => isShown(main));
  await app.evaluate(({ app }) => app.dock.getMenu().items[0].click());
  const add = await pageAt("/add", before);
  await add.getByRole("combobox", { name: "Add an item" }).waitFor();
  assert.equal(await isShown(add), true);
});

test("the menus lead to what they say", async (t) => {
  const { app, baseUrl, choose, dbPath, isShown, main, opened } = await open(t);
  const closeDialog = async () => {
    await main.keyboard.press("Escape");
    // Until it's gone, menus do nothing. That takes a hundredth of a second
    await main.locator("dialog").waitFor({ state: "detached" });
  };
  await choose("File", "Add an Item…");
  await main.getByRole("dialog", { name: "Add an item" }).waitFor();
  await closeDialog();
  await choose("B4Work", "Settings…");
  await main.waitForURL(/\/settings/);
  await choose("Help", "Keyboard Shortcuts");
  await main.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
  await closeDialog();
  await choose("Edit", "Find…");
  const findBox = main.getByRole("searchbox", { name: "Find on page" });
  await findBox.waitFor();
  await until("find box is focused", () => findBox.evaluate((el) => document.activeElement === el));
  await findBox.fill("Settings");
  assert.equal(await findBox.inputValue(), "Settings");
  await main.getByText(/^\d+\/\d+$/).waitFor();
  await choose("Edit", "Find Next");
  await choose("Edit", "Find Previous");
  await main.keyboard.press("Escape");
  await findBox.waitFor({ state: "detached" });
  await choose("File", "Open in Browser");
  await until("the browser got the address", async () => (await opened())[0]?.startsWith(baseUrl));

  const count = app.windows().length;
  await choose("File", "New Window");
  const another = await until("there is one more window", () => app.windows()[count]);
  await another.getByRole("button", { name: "Collapse sidebar" }).waitFor();
  assert.match(main.url(), /\/settings/);

  // Without B4Work, there is nothing to show in one more window. The usual one can start it.
  await (await app.browserWindow(main)).evaluate((win) => win.close());
  process.kill(JSON.parse(readFileSync(`${dbPath}.pid`, "utf8")).pid);
  await choose("File", "New Window");
  await until("the usual window is there", () => isShown(main));
  await until("the empty one is gone", () => app.windows().length === count + 1);
});

/** Parses `#rrggbb` or `rgb()/rgba()` CSS colors into 0..255 RGBA channels. */
function parseColor(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/i.exec(
    value.trim(),
  );
  assert.ok(rgb, `Could not parse color: ${value}`);
  return {
    r: Number(rgb[1]),
    g: Number(rgb[2]),
    b: Number(rgb[3]),
    a: rgb[4] === undefined ? 1 : Number(rgb[4]),
  };
}

/** Composites `top` over an opaque `base` color. */
function compositeOver(base, top) {
  const a = top.a;
  return {
    r: top.r * a + base.r * (1 - a),
    g: top.g * a + base.g * (1 - a),
    b: top.b * a + base.b * (1 - a),
    a: 1,
  };
}

/** WCAG 2.1 contrast ratio between two opaque RGB colors. */
function contrastRatio(first, second) {
  const luminance = ({ r, g, b }) => {
    const linear = [r, g, b].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const [brighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (brighter + 0.05) / (darker + 0.05);
}

test("links open where they belong", async (t) => {
  const { app, baseUrl, main, opened } = await open(t);
  await main.evaluate(() => {
    window.open("https://example.com/a");
    window.open("mailto:alex@example.com");
    window.open("file:///Applications");
  });
  // A page that wants to go elsewhere stays
  await main.evaluate(() => location.assign("https://example.com/b"));
  await until("all links are open", async () => (await opened()).length === 3);
  assert.deepEqual(await opened(), [
    "https://example.com/a",
    "mailto:alex@example.com",
    "https://example.com/b",
  ]);
  assert.match(main.url(), /\/today$/);

  // Switch to dark mode so standalone file windows prove they stay light and readable
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark";
  });
  await until("the app uses dark colors", () =>
    app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors),
  );

  // Someone else may have made a file, so it doesn't get to use the app
  const openAttached = async (name, body) => {
    const address = await main.evaluate(
      async ([fileName, content]) => {
        const response = await fetch(`/api/files?name=${encodeURIComponent(fileName)}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: content,
        });
        const { file } = await response.json();
        window.open(file.address);
        return file.address;
      },
      [name, body],
    );
    const page = await until(`${name} is open`, () =>
      app.windows().find((winPage) => winPage.url() === `${baseUrl}${address}`),
    );
    await page.waitForLoadState("load");
    return page;
  };

  const svgFile = await openAttached(
    "plan.svg",
    "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='60'><path d='M0 30H120' stroke='#000'/></svg>",
  );
  assert.equal(await svgFile.evaluate(() => typeof window.b4workDesktop), "undefined");
  const svgWindow = await app.browserWindow(svgFile);
  await until(
    "plan.svg has its filename as title",
    async () => (await svgWindow.evaluate((win) => win.getTitle())) === "plan.svg",
  );
  assert.equal(
    (await svgWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase(),
    "#ffffff",
  );

  const textFile = await openAttached("notes.txt", "Floor plan notes");
  assert.equal(await textFile.evaluate(() => typeof window.b4workDesktop), "undefined");
  await textFile.getByText("Floor plan notes").waitFor();
  const textWindow = await app.browserWindow(textFile);
  await until(
    "notes.txt has its filename as title",
    async () => (await textWindow.evaluate((win) => win.getTitle())) === "notes.txt",
  );
  const textWindowBg = (await textWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase();
  assert.equal(textWindowBg, "#ffffff");

  // Compare text color against the effective background behind the text
  const textColors = await textFile.evaluate(() => {
    const target = document.querySelector("pre") ?? document.body;
    return {
      text: getComputedStyle(target).color,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      rootBg: getComputedStyle(document.documentElement).backgroundColor,
    };
  });
  const fg = parseColor(textColors.text);
  const bg = compositeOver(
    compositeOver(parseColor(textWindowBg), parseColor(textColors.rootBg)),
    parseColor(textColors.bodyBg),
  );
  assert.ok(
    contrastRatio(fg, bg) >= 7,
    `Expected high contrast for dark-mode text file, got text=${textColors.text}, bodyBg=${textColors.bodyBg}, rootBg=${textColors.rootBg}, windowBg=${textWindowBg}`,
  );

  // Toggling themes while file windows are open keeps them light while page windows still switch
  const mainWindow = await app.browserWindow(main);
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "light";
  });
  await until(
    "the main window switches to its light background",
    async () =>
      (await mainWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase() === "#f5f7f8",
  );
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark";
  });
  await until(
    "the main window switches back to its dark background",
    async () =>
      (await mainWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase() === "#0a0a0a",
  );
  assert.equal(
    (await textWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase(),
    "#ffffff",
  );
  assert.equal(
    (await svgWindow.evaluate((win) => win.getBackgroundColor())).toLowerCase(),
    "#ffffff",
  );
});

test("the app remembers what someone chooses in the settings", async (t) => {
  const { app, asked, dataDir, main, pickFolderWith } = await open(t);
  const stored = () => JSON.parse(readFileSync(join(dataDir, "desktop/settings.json"), "utf8"));
  const { addKeys } = stored();
  const works = (keys) =>
    app.evaluate(({ globalShortcut }, keys) => globalShortcut.isRegistered(keys), keys);
  assert.equal(await works(addKeys), true);

  await main.getByRole("link", { name: "Settings" }).click();
  await main.getByRole("radio", { name: "Light" }).click();
  await until("menus are light too", () =>
    app.evaluate(({ nativeTheme }) => nativeTheme.themeSource === "light"),
  );
  await main.getByRole("switch", { name: "Add from any app" }).click();
  await until("the keys are off", async () => !(await works(addKeys)));
  await main.getByRole("radio", { name: "Left today" }).click();
  await until("the menu bar number choice is saved", () => stored().menuBarBadge === "today");
  assert.deepEqual(stored(), { addKeys: null, theme: "light", menuBarBadge: "today" });

  // Choosing a backup copy folder opens the desktop app's own dialog, never server-side osascript (#34)
  const chosenCopiesDir = join(dataDir, "backup-copies");
  await pickFolderWith(chosenCopiesDir);
  await main.getByRole("link", { name: "Backups" }).click();
  await main.getByRole("button", { name: "Choose…" }).click();
  await until("the folder field gets the chosen path", async () => {
    const value = await main.getByRole("textbox", { name: "Folder for copies" }).inputValue();
    return value === chosenCopiesDir;
  });
  assert.ok(
    (await asked()).some((entry) => entry.includes("Choose folder for B4Work backup copies")),
  );
});

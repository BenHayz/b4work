import assert from "node:assert/strict";

/** Switches choices on or off in the menu with all the filters of a Space. */
export async function chooseFilters(page, ...names) {
  await page.getByRole("button", { name: /^Filter( \d+)?$/ }).click();
  const menu = page.getByRole("dialog", { name: "Filter items" });
  for (const name of names) {
    const choice = { name, exact: true };
    await menu.getByRole("button", choice).or(menu.getByRole("switch", choice)).click();
  }
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
}

/** Picks something from the menu of a row, such as a status or "Archive". */
export async function pickFromRowMenu(page, title, name) {
  await page.getByRole("button", { name: `Actions for "${title}"` }).click();
  const choice = { name, exact: true };
  await page.getByRole("menuitem", choice).or(page.getByRole("menuitemradio", choice)).click();
}

/** Undoing says nothing once it is done, so this asks the server until it has the old values. */
export async function waitUntil(read, isReady, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (isReady(value)) return value;
    assert.ok(Date.now() < deadline, `Still not right: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

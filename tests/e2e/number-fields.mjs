import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

/** Starts the app with a Space that has an "Agreed price" number field and one item set to 300. */
async function startWithPriceField(t, extraItems = 0) {
  const app = await startApp(t, { preset: "builder_pm" });
  const { spaces } = await app.api("GET", "/api/bootstrap");
  const { space } = spaces.find((s) => s.space.slug === "work");
  await app.api("PATCH", "/api/modules/custom_fields", { spaceId: space.id, enabled: true });
  await app.api("POST", `/api/spaces/${space.id}/fields`, {
    spaceId: space.id,
    label: "Agreed price",
    type: "number",
  });
  const created = await app.api("POST", "/api/items", {
    spaceId: space.id,
    title: "Order flour",
    fields: { agreed_price: 300 },
  });
  for (let i = 1; i <= extraItems; i += 1) {
    await app.api("POST", "/api/items", {
      spaceId: space.id,
      title: `Task ${i}`,
      fields: { agreed_price: i * 100 },
    });
  }
  const readItem = async () => (await app.api("GET", `/api/items/${created.item.id}`)).item;
  const openTable = () =>
    app.page.goto(`${app.baseUrl}/s/work?view=table`, { waitUntil: "networkidle" });
  return { ...app, item: created.item, readItem, openTable };
}

test("scrolling over a focused number field never changes the amount in table or panel", async (t) => {
  const { openTable, page, readItem } = await startWithPriceField(t, 30);
  await openTable();

  const tableInput = page.getByLabel('Agreed price for "Order flour"');
  await tableInput.waitFor();
  assert.equal(await tableInput.inputValue(), "300");
  assert.equal(await tableInput.getAttribute("type"), "text");
  assert.equal(await tableInput.getAttribute("inputmode"), "decimal");

  const styles = await tableInput.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { textAlign: cs.textAlign, fontVariantNumeric: cs.fontVariantNumeric };
  });
  assert.equal(styles.textAlign, "right");
  assert.match(styles.fontVariantNumeric, /tabular-nums/);

  // Focus the cell in the table and spin the mouse wheel six times over it
  const scrollPos = () =>
    page.evaluate(() => {
      const main = document.querySelector("main");
      return window.scrollY + (main ? main.scrollTop : 0);
    });
  const scrollBefore = await scrollPos();
  await tableInput.click();
  const box = await tableInput.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 6; i += 1) {
    await page.mouse.wheel(0, 120);
  }
  await waitUntil(scrollPos, (pos) => pos > scrollBefore);
  // Clicking somewhere else would have saved 294 with a native <input type="number">
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelector("main")?.scrollTo(0, 0);
  });
  await page.getByRole("columnheader", { name: "Title" }).click();
  assert.equal(await tableInput.inputValue(), "300");
  assert.equal((await readItem()).fields.agreed_price, 300);

  // Open the item panel and spin the wheel four times over the focused panel field
  await page.getByRole("button", { name: "Order flour", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();
  const panelInput = panel.getByLabel("Agreed price");
  await panelInput.click();
  const panelBox = await panelInput.boundingBox();
  assert.ok(panelBox);
  await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.wheel(0, 120);
  }
  await panel.getByLabel("Item title").click();
  assert.equal(await panelInput.inputValue(), "300");
  assert.equal((await readItem()).fields.agreed_price, 300);
});

test("invalid text stays with a message without touching 300, and formatted amounts save accurately", async (t) => {
  const { openTable, page, readItem } = await startWithPriceField(t);
  await openTable();

  await page.getByRole("button", { name: "Order flour", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();
  const panelInput = panel.getByLabel("Agreed price");

  // Every bad entry from Issue #246 is refused without changing 300, and Escape restores 300
  const invalidCases = [
    ["ca. 500", "“ca. 500” isn't a number. It's still 300."],
    ["abc", "“abc” isn't a number. It's still 300."],
    ["1/2", "“1/2” isn't a number. It's still 300."],
    ["5 hundred", "“5 hundred” isn't a number. It's still 300."],
    ["1,2,3", "“1,2,3” isn't a number. It's still 300."],
    ["1234567890123456", "“1234567890123456” has too many digits. It's still 300."],
  ];
  for (const [typed, message] of invalidCases) {
    await panelInput.click();
    await panelInput.fill(typed);
    await panelInput.press("Enter");
    // Focus stays in the field so Escape still reverts back to 300
    await panelInput.and(page.locator(":focus")).waitFor();
    assert.equal(await panelInput.inputValue(), typed);
    assert.equal(await panel.getByRole("alert").textContent(), message);
    assert.equal((await readItem()).fields.agreed_price, 300);
    await panelInput.press("Escape");
    assert.equal(await panelInput.inputValue(), "300");
    assert.equal(await panel.getByRole("alert").count(), 0);
    // Panel stayed open because Escape reverted the field
    assert.equal(await panel.isVisible(), true);
  }

  // Blurring invalid text leaves it visible with the error without touching 300, and Escape recovers
  await panelInput.click();
  await panelInput.fill("ca. 500");
  await panel.getByLabel("Item title").click();
  assert.equal(await panelInput.inputValue(), "ca. 500");
  assert.equal(
    await panel.getByRole("alert").textContent(),
    "“ca. 500” isn't a number. It's still 300.",
  );
  assert.equal((await readItem()).fields.agreed_price, 300);
  await panelInput.click();
  await panelInput.press("Escape");
  assert.equal(await panelInput.inputValue(), "300");
  assert.equal(await panel.getByRole("alert").count(), 0);

  // Valid locale/currency/unit entries save the exact parsed number
  const validCases = [
    ["1.250,50", 1250.5],
    ["12,5", 12.5],
    ["1,250.50", 1250.5],
    ["1 250,50", 1250.5],
    ["€ 300", 300],
    ["500 €", 500],
    ["10x", 10],
    ["5 kg", 5],
    ["12500", 12500],
    ["2026", 2026],
  ];
  for (const [typed, expected] of validCases) {
    await panelInput.click();
    await panelInput.fill(typed);
    await panelInput.press("Enter");
    await waitUntil(readItem, (item) => item.fields.agreed_price === expected);
    if (expected === 12500) {
      const grouped = await page.evaluate(() =>
        new Intl.NumberFormat(undefined, { useGrouping: true }).format(12500),
      );
      assert.equal(await panelInput.inputValue(), grouped);
    } else if (expected === 2026) {
      // Four-digit numbers stay ungrouped so years never read "2,026"
      assert.equal(await panelInput.inputValue(), "2026");
    }
  }

  // Close the panel and test compact error + valid save + intentional clear in Table view
  await panel.getByRole("button", { name: "Close the item" }).click();
  await panel.waitFor({ state: "detached" });

  const tableInput = page.getByLabel('Agreed price for "Order flour"');
  assert.equal(await tableInput.inputValue(), "2026");
  await tableInput.click();
  await tableInput.fill("ca. 500");
  await tableInput.press("Enter");
  await tableInput.and(page.locator(":focus")).waitFor();
  assert.equal(await page.getByRole("alert").textContent(), "Not a number (still 2026)");
  assert.equal((await readItem()).fields.agreed_price, 2026);
  await tableInput.press("Escape");
  assert.equal(await tableInput.inputValue(), "2026");

  await tableInput.click();
  await tableInput.fill("12,5");
  await tableInput.press("Enter");
  await waitUntil(readItem, (item) => item.fields.agreed_price === 12.5);

  await tableInput.click();
  await tableInput.fill("");
  await tableInput.press("Enter");
  await waitUntil(readItem, (item) => item.fields.agreed_price === undefined);
});

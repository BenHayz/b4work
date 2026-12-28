import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";

const HEBREW_MIXED_TITLE = "לתקן את האופניים של Sam (גלגל אחורי).";
const HEBREW_START_WORD = "לתקן";
const HEBREW_MID_WORD = "גלגל";
const HEBREW_LAST_WORD = "אחורי";
const HEBREW_WAITING_NOTE = "דני: שולח חלקים (v2).";
const HEBREW_SPACE_NAME = "בית";
const ARABIC_PARAGRAPH = "إصلاح الدراجة مع Sam قبل يوم الجمعة.";
const ENGLISH_PARAGRAPH = "English note stays left-to-right.";
const HEBREW_QUOTE = "הערה חשובה לגבי Sam.";
const ENGLISH_QUOTE = "English quote stays on the left.";

const RTL_NOTES_MD = [
  ARABIC_PARAGRAPH,
  "",
  ENGLISH_PARAGRAPH,
  "",
  "1. לבדוק צמיג אחורי",
  "2. להחליף פנימית",
  "",
  "- [ ] شراء عجلة جديدة",
  "- [x] فحص الفرامل",
  "",
  `> ${HEBREW_QUOTE}`,
  "",
  `> ${ENGLISH_QUOTE}`,
  "",
  "| חלק | מצב |",
  "| --- | --- |",
  "| גלגל | תקין |",
].join("\n");

/** Measures client bounding rects of specific substrings inside an element's text nodes. */
async function measureTextSubstrings(locator, substrings) {
  return locator.evaluate((root, words) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      nodes.push(current);
    }
    const boxes = {};
    for (const word of words) {
      for (const node of nodes) {
        const idx = node.textContent.indexOf(word);
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + word.length);
          const rect = range.getBoundingClientRect();
          boxes[word] = {
            top: rect.top,
            left: rect.left,
            right: rect.right,
            width: rect.width,
          };
          break;
        }
      }
    }
    return boxes;
  }, substrings);
}

test("Arabic and Hebrew RTL text renders naturally across titles, inputs, Markdown, editor, and toasts (#83)", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm" });
  const { spaces } = await api("GET", "/api/bootstrap");
  const work = spaces.find((s) => s.space.slug === "work");
  assert.ok(work, "expected Work Space");
  const todoId = work.statuses.find((s) => s.group === "todo")?.id;
  assert.ok(todoId, "expected todo status");

  // Create a Hebrew destination Space so we can test RTL -> RTL Space move toasts too
  await api("POST", "/api/spaces", { name: HEBREW_SPACE_NAME, icon: "home", color: "#0f766e" });

  // Create an item with mixed Hebrew + English title, waiting note, and Arabic/Hebrew Markdown notes
  const { item } = await api("POST", "/api/items", {
    spaceId: work.space.id,
    statusId: todoId,
    title: HEBREW_MIXED_TITLE,
    description: RTL_NOTES_MD,
    waitingOn: "other",
    waitingNote: HEBREW_WAITING_NOTE,
  });

  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });

  // 1. List row title: unicode-bidi: plaintext & visual right-to-left order (not swapped, "." at left end)
  const titleButton = page.getByRole("button", { name: HEBREW_MIXED_TITLE, exact: true });
  await titleButton.waitFor();
  const titleSpan = titleButton.locator(".b4-bidi");
  const titleUnicodeBidi = await titleSpan.evaluate((el) => getComputedStyle(el).unicodeBidi);
  assert.equal(titleUnicodeBidi, "plaintext");

  const titleBoxes = await measureTextSubstrings(titleSpan, [
    HEBREW_START_WORD,
    "Sam",
    HEBREW_MID_WORD,
    ".",
  ]);
  const startBox = titleBoxes[HEBREW_START_WORD];
  const samBox = titleBoxes.Sam;
  const midBox = titleBoxes[HEBREW_MID_WORD];
  const dotBox = titleBoxes["."];
  assert.ok(startBox && samBox && midBox && dotBox);
  assert.ok(
    startBox.left > samBox.left,
    `expected Hebrew start "${HEBREW_START_WORD}" (${startBox.left}) to be right of "Sam" (${samBox.left})`,
  );
  assert.ok(
    samBox.left > midBox.left,
    `expected "Sam" (${samBox.left}) to be right of second Hebrew half "${HEBREW_MID_WORD}" (${midBox.left})`,
  );
  assert.ok(
    dotBox.left < midBox.left,
    `expected trailing "." (${dotBox.left}) to sit at the left end, left of "${HEBREW_MID_WORD}" (${midBox.left})`,
  );

  // 2. Waiting badge isolates Hebrew waiting note in <bdi>
  const row = page.locator(`[data-kb-item-id="${item.id}"]`);
  const waitingBdi = row.locator("bdi.b4-bidi").filter({ hasText: HEBREW_WAITING_NOTE });
  assert.equal(await waitingBdi.count(), 1);
  assert.equal(await waitingBdi.evaluate((el) => getComputedStyle(el).unicodeBidi), "plaintext");

  // 3. Quick-add input has dir="auto" and flips computed direction while typing Hebrew vs English
  const addInput = page.getByLabel("Add item to Work");
  assert.equal(await addInput.getAttribute("dir"), "auto");
  await addInput.fill("לקנות חלב.");
  assert.equal(await addInput.evaluate((el) => getComputedStyle(el).direction), "rtl");
  await addInput.fill("Buy milk.");
  assert.equal(await addInput.evaluate((el) => getComputedStyle(el).direction), "ltr");
  await addInput.fill("");

  // 4. Open item panel: title input dir="auto" -> rtl, and rendered Markdown notes (.b4-document)
  await titleButton.click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();

  const titleInput = panel.getByLabel("Item title");
  assert.equal(await titleInput.getAttribute("dir"), "auto");
  assert.equal(await titleInput.evaluate((el) => getComputedStyle(el).direction), "rtl");

  async function verifyDocumentBidi(container, modeLabel) {
    const metrics = await container.evaluate(
      (root, { arabicText, englishText, hebrewQuote, englishQuote }) => {
        const paragraphs = [...root.querySelectorAll(":scope > p")];
        const arabicP = paragraphs.find((p) => p.textContent?.includes(arabicText));
        const englishP = paragraphs.find((p) => p.textContent?.includes(englishText));
        const orderedList = root.querySelector(":scope > ol");
        const checklist =
          root.querySelector(':scope > ul[data-type="taskList"]') ??
          [...root.querySelectorAll(":scope > ul")].find((ul) =>
            ul.querySelector('input[type="checkbox"]'),
          );
        const quotes = [...root.querySelectorAll(":scope > blockquote")];
        const rtlQuote = quotes.find((q) => q.textContent?.includes(hebrewQuote));
        const ltrQuote = quotes.find((q) => q.textContent?.includes(englishQuote));
        const tableWrapper = root.querySelector(":scope > .tableWrapper");
        const headers = [...(tableWrapper?.querySelectorAll("th") ?? [])];

        // Find first checklist item's checkbox and visible text bounding rects (skip sr-only <label> text in TipTap)
        const firstCheckItem = checklist?.querySelector("li");
        const checkbox = firstCheckItem?.querySelector('input[type="checkbox"]');
        let checkTextRect = null;
        if (firstCheckItem) {
          const walker = document.createTreeWalker(firstCheckItem, NodeFilter.SHOW_TEXT);
          for (let tn = walker.nextNode(); tn; tn = walker.nextNode()) {
            if (tn.parentElement?.closest("label")) continue;
            if (tn.textContent.trim().length > 0) {
              const r = document.createRange();
              r.selectNodeContents(tn);
              const box = r.getBoundingClientRect();
              checkTextRect = { left: box.left, right: box.right };
              break;
            }
          }
        }
        const checkboxRect = checkbox?.getBoundingClientRect();

        return {
          arabicP: arabicP && {
            dirAttr: arabicP.getAttribute("dir"),
            direction: getComputedStyle(arabicP).direction,
            unicodeBidi: getComputedStyle(arabicP).unicodeBidi,
          },
          englishP: englishP && {
            dirAttr: englishP.getAttribute("dir"),
            direction: getComputedStyle(englishP).direction,
          },
          orderedList: orderedList && {
            dirAttr: orderedList.getAttribute("dir"),
            direction: getComputedStyle(orderedList).direction,
            nestedDirCount: orderedList.querySelectorAll("[dir]").length,
          },
          checklist: checklist && {
            dirAttr: checklist.getAttribute("dir"),
            direction: getComputedStyle(checklist).direction,
            checkboxLeft: checkboxRect?.left ?? null,
            textRight: checkTextRect?.right ?? null,
          },
          rtlQuote: rtlQuote && {
            dirAttr: rtlQuote.getAttribute("dir"),
            direction: getComputedStyle(rtlQuote).direction,
            borderRight: getComputedStyle(rtlQuote).borderRightWidth,
            borderLeft: getComputedStyle(rtlQuote).borderLeftWidth,
          },
          ltrQuote: ltrQuote && {
            dirAttr: ltrQuote.getAttribute("dir"),
            direction: getComputedStyle(ltrQuote).direction,
            borderRight: getComputedStyle(ltrQuote).borderRightWidth,
            borderLeft: getComputedStyle(ltrQuote).borderLeftWidth,
          },
          table: tableWrapper && {
            dirAttr: tableWrapper.getAttribute("dir"),
            direction: getComputedStyle(tableWrapper).direction,
            firstHeaderLeft: headers[0]?.getBoundingClientRect().left ?? null,
            secondHeaderLeft: headers[1]?.getBoundingClientRect().left ?? null,
          },
        };
      },
      {
        arabicText: ARABIC_PARAGRAPH,
        englishText: ENGLISH_PARAGRAPH,
        hebrewQuote: HEBREW_QUOTE,
        englishQuote: ENGLISH_QUOTE,
      },
    );

    assert.equal(metrics.arabicP?.dirAttr, "auto", `${modeLabel}: Arabic <p> dir="auto"`);
    assert.equal(metrics.arabicP?.direction, "rtl", `${modeLabel}: Arabic <p> resolves rtl`);
    assert.equal(
      metrics.arabicP?.unicodeBidi,
      "plaintext",
      `${modeLabel}: Arabic <p> uses unicode-bidi: plaintext`,
    );

    assert.equal(metrics.englishP?.dirAttr, "auto", `${modeLabel}: English <p> dir="auto"`);
    assert.equal(metrics.englishP?.direction, "ltr", `${modeLabel}: English <p> resolves ltr`);

    assert.equal(metrics.orderedList?.dirAttr, "auto", `${modeLabel}: <ol> dir="auto"`);
    assert.equal(metrics.orderedList?.direction, "rtl", `${modeLabel}: Hebrew <ol> resolves rtl`);
    assert.equal(metrics.orderedList?.nestedDirCount, 0, `${modeLabel}: no nested [dir] in <ol>`);

    assert.equal(metrics.checklist?.dirAttr, "auto", `${modeLabel}: checklist dir="auto"`);
    assert.equal(
      metrics.checklist?.direction,
      "rtl",
      `${modeLabel}: Arabic checklist resolves rtl`,
    );
    assert.ok(
      metrics.checklist.checkboxLeft > metrics.checklist.textRight &&
        metrics.checklist.checkboxLeft - metrics.checklist.textRight < 30,
      `${modeLabel}: checkbox (${metrics.checklist.checkboxLeft}) should sit right beside Arabic text (${metrics.checklist.textRight}) without overlap`,
    );

    assert.equal(metrics.rtlQuote?.dirAttr, "auto", `${modeLabel}: Hebrew <blockquote> dir="auto"`);
    assert.equal(
      metrics.rtlQuote?.direction,
      "rtl",
      `${modeLabel}: Hebrew <blockquote> resolves rtl`,
    );
    assert.equal(metrics.rtlQuote?.borderRight, "3px", `${modeLabel}: RTL quote bar on right`);
    assert.equal(metrics.rtlQuote?.borderLeft, "0px", `${modeLabel}: RTL quote has no left bar`);

    assert.equal(
      metrics.ltrQuote?.dirAttr,
      "auto",
      `${modeLabel}: English <blockquote> dir="auto"`,
    );
    assert.equal(
      metrics.ltrQuote?.direction,
      "ltr",
      `${modeLabel}: English <blockquote> resolves ltr`,
    );
    assert.equal(metrics.ltrQuote?.borderLeft, "3px", `${modeLabel}: LTR quote bar on left`);
    assert.equal(metrics.ltrQuote?.borderRight, "0px", `${modeLabel}: LTR quote has no right bar`);

    assert.equal(metrics.table?.dirAttr, "auto", `${modeLabel}: .tableWrapper dir="auto"`);
    assert.equal(metrics.table?.direction, "rtl", `${modeLabel}: Hebrew table resolves rtl`);
    assert.ok(
      metrics.table.firstHeaderLeft > metrics.table.secondHeaderLeft,
      `${modeLabel}: first Hebrew column (${metrics.table.firstHeaderLeft}) should be right of second (${metrics.table.secondHeaderLeft})`,
    );
  }

  // Verify rendered Markdown preview first
  const previewDoc = panel.locator(".b4-document").first();
  await previewDoc.waitFor();
  await verifyDocumentBidi(previewDoc, "MarkdownPreview");

  // 5. Switch notes into live TipTap editor and verify auto-direction on live blocks too
  await panel.getByRole("button", { name: "Edit notes" }).click();
  const proseMirror = panel.locator(".ProseMirror");
  await proseMirror.waitFor();
  await verifyDocumentBidi(proseMirror, "TipTap PageEditor");

  // 6. Move item to the Hebrew Space and verify <bdi> isolates both RTL title and Space name in toast
  await panel.getByLabel("Space").click();
  await page.getByRole("option", { name: HEBREW_SPACE_NAME, exact: true }).click();

  const toast = page.getByRole("status").filter({ hasText: HEBREW_MIXED_TITLE });
  await toast.waitFor();
  const toastBdis = await toast.locator("bdi").allTextContents();
  assert.deepEqual(toastBdis, [HEBREW_MIXED_TITLE, HEBREW_SPACE_NAME]);

  const toastBoxes = await measureTextSubstrings(toast, [
    "Moved",
    HEBREW_START_WORD,
    "Sam",
    HEBREW_MID_WORD,
    HEBREW_LAST_WORD,
    ".",
    "to",
    HEBREW_SPACE_NAME,
  ]);
  const toastStart = toastBoxes[HEBREW_START_WORD];
  const toastMid = toastBoxes[HEBREW_MID_WORD];
  const toastLast = toastBoxes[HEBREW_LAST_WORD];
  const toastDot = toastBoxes["."];
  const toastSpace = toastBoxes[HEBREW_SPACE_NAME];

  const isBeforeInRtlFlow = (a, b) =>
    a.top < b.top - 4 || (Math.abs(a.top - b.top) <= 4 && a.left > b.left);
  const isBeforeInLtrFlow = (a, b) =>
    a.top < b.top - 4 || (Math.abs(a.top - b.top) <= 4 && a.right <= b.left + 2);

  // Inside <bdi>, the Hebrew + English title reads strictly right-to-left (whether 1 line or wrapped)
  assert.ok(
    isBeforeInRtlFlow(toastStart, toastBoxes.Sam) &&
      isBeforeInRtlFlow(toastBoxes.Sam, toastMid) &&
      isBeforeInRtlFlow(toastMid, toastLast) &&
      isBeforeInRtlFlow(toastLast, toastDot),
    `expected isolated RTL title inside toast to read right-to-left: ${JSON.stringify(toastBoxes)}`,
  );
  // Surrounding English sentence stays left-to-right around the isolated <bdi> titles
  const firstLineTitleLeft = Math.min(
    ...[toastStart, toastBoxes.Sam, toastMid, toastLast, toastDot]
      .filter((box) => Math.abs(box.top - toastBoxes.Moved.top) <= 4)
      .map((box) => box.left),
  );
  assert.ok(
    toastBoxes.Moved.right <= firstLineTitleLeft + 2,
    `expected "Moved" (${toastBoxes.Moved.right}) to sit left of the isolated RTL title on line 1 (${firstLineTitleLeft})`,
  );
  const lastLineTitleBoxes = [toastStart, toastBoxes.Sam, toastMid, toastLast, toastDot].filter(
    (box) => Math.abs(box.top - toastDot.top) <= 4,
  );
  const lastLineTitleRight = Math.max(...lastLineTitleBoxes.map((box) => box.right));
  assert.ok(
    isBeforeInLtrFlow({ top: toastDot.top, right: lastLineTitleRight }, toastBoxes.to) &&
      isBeforeInLtrFlow(toastBoxes.to, toastSpace),
    `expected "to" and Space name "${HEBREW_SPACE_NAME}" to follow the isolated title in LTR order: ${JSON.stringify(toastBoxes)}`,
  );
});

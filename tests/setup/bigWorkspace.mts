/**
 * Fills a new database with two years of someone who keeps everything in B4Work: 10,000 items, and
 * the labels, comments, pages, habits and history that come with them. All of it is made up, and
 * the same every time, except for the IDs.
 *
 *   node tests/setup/bigWorkspace.mts <new database file> [number of items]
 */
import { pathToFileURL } from "node:url";
import { shiftDateKey } from "../../packages/contracts/src/date.ts";
import type {
  CreateItemInput,
  Item,
  ItemPriority,
  SpaceWithMeta,
  WaitingOn,
} from "../../packages/contracts/src/index.ts";
import { B4WorkCore } from "../../packages/core/src/index.ts";

const DAYS = 730;
/** What is still open at the end, out of 10,000 items. */
const OPEN_SHARE = 0.18;

/** Out of a hundred items, how many are in which Space. The rest have none. */
const SPACES = [
  { name: "Website", template: "project", share: 34 },
  { name: "Shop", template: "project", share: 20 },
  { name: "Home", template: "life_area", share: 12 },
  { name: "Garden", template: "life_area", share: 6 },
  { name: "Health", template: "life_area", share: 5 },
  { name: "Studies", template: "project", share: 5 },
  { name: "Travel", template: "blank", share: 4 },
  { name: "Music", template: "blank", share: 3 },
  { name: "Club", template: "blank", share: 3 },
  { name: "Car", template: "blank", share: 2 },
  { name: "Reading", template: "blank", share: 2 },
  { name: "Taxes", template: "blank", share: 1 },
] as const;

const VERBS =
  "Call about|Write|Fix|Plan|Order|Check|Clean|Compare|Draft|Review|Renew|Print|Repair|Sort|Update|Test|Measure|Paint|Book|Return|Ask about|Look for|Pay for|Finish|Rethink".split(
    "|",
  );
const THINGS =
  "the homepage|the opening hours|the kitchen tap|the newsletter|the price list|the garden fence|the train tickets|the photo album|the guitar strings|the tax form|the bread oven|the delivery van|the reading list|the winter tires|the insurance|the menu cards|the store window|the contact form|the seed catalog|the dentist visit|the club evening|the exam notes|the bookshelf|the order form|the coffee machine|the invoices|the search page|the bicycle|the raised beds|the travel plan|the choir songs|the water bill|the recipe page|the loyalty cards|the backup drive|the spare keys".split(
    "|",
  );
const DETAILS =
  "for the spring sale|before the holidays|with the new supplier|for the neighbors|on the phone|for next month|with a second opinion|from last year|in the new colors|for the anniversary||||||".split(
    "|",
  );
const SENTENCES = [
  "The last time this took longer than expected, so start early.",
  "Two of the three offers are in, the third one comes next week.",
  "Keep it short enough to read while waiting in line.",
  "The old one still works, but nobody knows for how long.",
  "Ask whether it can be done on a Saturday.",
  "It should look the same on a phone.",
  "There is a photo of how it looked before.",
  "Half of it is paid already, the rest follows when it is done.",
  "Someone has to be there when it arrives.",
  "Write down what it cost, for the next time.",
];
const HABITS = [
  "Plan the day",
  "Go for a walk",
  "Practice the guitar",
  "Read for half an hour",
  "Stretch",
  "Water the plants",
  "Cook something fresh",
  "Lights out by eleven",
];
const CHORES = [
  "Take out the trash",
  "Water the garden",
  "Go through the mail",
  "Clean the coffee machine",
  "Back up the photos",
  "Order bread flour",
  "Check the tires",
  "Pay the bills",
];
const AGENT = { actor: { type: "agent", id: "helper" } } as const;

/** Numbers that look random and are the same every time (Lehmer's generator). */
function makeRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
  return {
    chance: (share: number) => next() < share,
    /** From `min` to `max`, both included. */
    between: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)] as T,
  };
}

function getUtcDateKey(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function fillBigWorkspace(dbPath: string, itemCount = 10_000): Record<string, number> {
  const { chance, between, pick } = makeRandom(20_000);
  const end = new Date();
  let now = end;
  const core = new B4WorkCore(dbPath, { clock: () => now });
  const today = () => getUtcDateKey(now);

  const title = () => [pick(VERBS), pick(THINGS), pick(DETAILS)].filter(Boolean).join(" ");
  const text = (min: number, max: number) =>
    Array.from({ length: between(min, max) }, () => pick(SENTENCES)).join(" ");
  const later = (min: number, max: number) => shiftDateKey(today(), between(min, max));

  // -------------------------------------------------------------------------
  // The first day
  // -------------------------------------------------------------------------

  now = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - DAYS, 8));
  core.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  const globalLabels = ["Phone", "Errand", "Quick win", "Waiting", "Idea", "Money"].map((name) =>
    core.createLabel({ name }),
  );
  const spaces = SPACES.map(({ name, template, share }) => {
    const { space } = core.createSpace({ name, template });
    const isProject = template === "project";
    if (isProject) {
      core.createFieldDefinition({
        spaceId: space.id,
        label: "Size",
        type: "select",
        options: ["Small", "Medium", "Large"],
      });
      core.createFieldDefinition({ spaceId: space.id, label: "Cost", type: "number" });
    }
    const labels = ["First", "Second", "Third"].map((label) =>
      core.createLabel({ spaceId: space.id, name: `${label} ${name.toLowerCase()} label` }),
    );
    const { statuses } = core
      .listSpacesWithMeta()
      .find((entry) => entry.space.id === space.id) as SpaceWithMeta;
    return {
      id: space.id,
      share,
      isProject,
      statuses,
      labels: [...globalLabels, ...labels],
      cycleId: null as string | null,
      open: [] as Item[],
    };
  });
  type BigSpace = (typeof spaces)[number];
  const statusOf = (space: BigSpace, group: string) =>
    space.statuses.find((status) => status.group === group)?.id;
  const nowhere = { open: [] as Item[] };
  const habits = HABITS.map((name) =>
    core.createHabit({ title: name, targetPerWeek: between(3, 7) }),
  );
  const chores = CHORES.map((name) =>
    core.createItem({
      title: name,
      spaceId: spaces[2]?.id,
      scheduledFor: today(),
      repeatRule: { frequency: "weekly", interval: 1, from: "completion" },
    }),
  );

  // -------------------------------------------------------------------------
  // Every day
  // -------------------------------------------------------------------------

  let created = chores.length;
  const pages: Array<{ id: string; title: string }> = [];

  function addItem(): void {
    let roll = between(1, 100);
    const space = spaces.find((candidate) => {
      roll -= candidate.share;
      return roll <= 0;
    });
    const priority: ItemPriority = chance(0.5)
      ? "none"
      : pick(["low", "medium", "medium", "high", "urgent"]);
    const waitingOn: WaitingOn | null = chance(0.1)
      ? pick(["other", "other", "date", "me", "agent"])
      : null;
    const others = space?.open ?? [];
    const input: CreateItemInput = {
      title: title(),
      description: chance(0.4) ? text(1, 8) : "",
      priority,
      waitingOn,
      waitingNote: waitingOn === "other" ? pick(SENTENCES) : null,
      scheduledFor: chance(0.3) ? later(0, 21) : null,
      dueAt: chance(0.2) ? `${later(1, 60)}T23:59:59.000Z` : null,
      estimatedMinutes: chance(0.2) ? between(1, 12) * 10 : null,
    };
    if (space) {
      input.spaceId = space.id;
      if (chance(0.5)) {
        input.labelIds = [...new Set([pick(space.labels).id, pick(space.labels).id])];
      }
      if (chance(0.3)) input.statusId = statusOf(space, pick(["backlog", "in_progress"]));
      if (space.cycleId && chance(0.5)) input.cycleId = space.cycleId;
      if (space.isProject && chance(0.5)) {
        input.fields = { size: pick(["Small", "Medium", "Large"]), cost: between(1, 500) };
      }
      if (chance(0.05) && others.length > 0) input.blockedByIds = [pick(others).id];
      const parent = chance(0.15) && others.length > 0 ? pick(others.slice(-40)) : null;
      if (parent && !parent.parentId) input.parentId = parent.id;
    }
    const isByAgent = space !== undefined && chance(0.05);
    (space ?? nowhere).open.push(core.createItem(input, isByAgent ? AGENT : {}));
    created += 1;
  }

  function closeItem(space: { open: Item[] }, item: Item): void {
    space.open.splice(space.open.indexOf(item), 1);
    const canceled = "statuses" in space && statusOf(space as BigSpace, "canceled");
    core.updateItem(
      item.id,
      canceled && chance(0.06) ? { statusId: canceled } : { completedAt: now.toISOString() },
      chance(0.05) ? AGENT : {},
    );
  }

  function changeItems(ago: number): void {
    const all = [...spaces, nowhere];
    // What was planned for today gets done first, then some of what is lying around
    for (const space of all) {
      for (const item of [...space.open]) {
        if (item.scheduledFor && item.scheduledFor <= today() && chance(0.75)) {
          closeItem(space, item);
        }
      }
    }
    const openTarget = itemCount * OPEN_SHARE * ((DAYS - ago) / DAYS) ** 0.5;
    const countOpen = () => all.reduce((sum, space) => sum + space.open.length, 0);
    while (countOpen() > openTarget) {
      const space = pick(all.filter((candidate) => candidate.open.length > 0));
      closeItem(space, pick(chance(0.8) ? space.open.slice(-60) : space.open));
    }

    for (let i = 0; i < 9; i += 1) {
      const space = pick(chance(0.5) ? spaces.slice(0, 3) : spaces);
      const idx = between(0, space.open.length - 1);
      const item = space.open[idx];
      if (!item) continue;
      if (chance(0.3)) {
        space.open[idx] = core.updateItem(item.id, { scheduledFor: later(0, 10) });
      } else {
        const isByAgent = chance(0.2);
        core.createItemComment(
          { itemId: item.id, body: text(1, 5), kind: "note" },
          isByAgent ? AGENT : {},
        );
      }
    }
    if (chance(0.2)) {
      const space = pick(spaces);
      const item = space.open.pop();
      if (item) core.deleteItem(item.id);
    }
  }

  function doChores(): void {
    for (const [idx, chore] of chores.entries()) {
      if ((chore.scheduledFor ?? "") > today() || chance(0.3)) continue;
      core.updateItem(chore.id, { completedAt: now.toISOString() });
      const next = core
        .listItems({ titleContains: chore.title, includeCompleted: false })
        .find((item) => item.repeatRule);
      if (!next) throw new Error(`"${chore.title}" did not repeat`);
      chores[idx] = next;
      created += 1;
    }
  }

  function writePages(): void {
    const linked = () => (pages.length > 0 ? `See also [[${pick(pages).title}]].` : "");
    if (chance(0.7)) {
      const lines = Array.from({ length: between(3, 10) }, () => `- ${text(1, 2)}`);
      core.upsertDailyLog({ dateKey: today(), contentMd: [...lines, linked()].join("\n") });
    }
    if (chance(0.8)) {
      const sections = Array.from(
        { length: between(1, 6) },
        () => `## ${title()}\n\n${text(3, 12)}\n\n- [ ] ${title()}\n- [x] ${title()}`,
      );
      const name = `${title()} (${pages.length + 1})`;
      const space = chance(0.7) ? pick(spaces) : null;
      const page = core.createPage({
        title: name,
        spaceId: space?.id ?? null,
        contentMd: [...sections, linked(), linked()].join("\n\n"),
      });
      pages.push({ id: page.id, title: name });
    }
    const old = pages.length > 0 && chance(0.6) ? pick(pages) : null;
    if (old) core.updatePage(old.id, { contentMd: `\n\n${text(2, 6)}`, mode: "append" });
  }

  function startCycles(ago: number): void {
    if (ago % 14 !== 0) return;
    for (const space of spaces.filter((candidate) => candidate.isProject)) {
      const next = core.createCycle({
        spaceId: space.id,
        name: `Weeks from ${today()}`,
        startDate: today(),
        endDate: shiftDateKey(today(), 13),
        status: "active",
      });
      if (space.cycleId) {
        const planned = space.open.filter((item) => item.cycleId === space.cycleId);
        for (const item of planned) {
          if (chance(0.8)) closeItem(space, item);
          else item.cycleId = next.id;
        }
        core.finishCycle(space.cycleId, { moveOpenItemsTo: next.id });
      }
      space.cycleId = next.id;
    }
  }

  function spendDay(ago: number): void {
    now = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - ago, 9));
    startCycles(ago);
    const wanted = Math.round((itemCount * (DAYS - ago + 1)) / (DAYS + 1));
    while (created < wanted) addItem();
    now = new Date(now.getTime() + between(1, 9) * 3_600_000);
    changeItems(ago);
    doChores();
    writePages();
    for (const habit of habits) {
      if (chance(0.7)) core.logHabit({ habitId: habit.id, dateKey: today(), completed: true });
    }
    for (let i = between(0, 3); i > 0; i -= 1) {
      const item = pick(pick(spaces).open);
      core.logManualFocusSession({
        itemId: item?.id ?? null,
        label: item?.title ?? "Thinking",
        actualMinutes: between(2, 9) * 10,
        dateKey: today(),
      });
    }
    if (ago % 91 === 0) {
      const old = core
        .listItems({ completedTo: shiftDateKey(today(), -180), limit: 200 })
        .map((item) => item.id);
      if (old.length > 0) {
        core.bulkUpdateItems({ ids: old, patch: { archivedAt: now.toISOString() } });
      }
    }
  }

  // Saving once a month instead of after every day is faster
  for (let ago = DAYS; ago >= 0; ) {
    core.conn.transaction(() => {
      for (let day = 0; day < 30 && ago >= 0; day += 1, ago -= 1) spendDay(ago);
    });
  }

  // -------------------------------------------------------------------------
  // What someone sets up along the way
  // -------------------------------------------------------------------------

  now = end;
  const views = [
    { name: "Overdue", filter: { dueWindow: "overdue" } },
    { name: "Urgent", filter: { priorities: ["urgent"] } },
    { name: "Stuck", filter: { blockedState: "blocked" } },
    { name: "Waiting on others", filter: { waitingOn: "other" } },
    { name: "Not planned", filter: { unscheduled: true } },
    { name: "Everything", filter: { includeCompleted: true } },
  ] as const;
  for (const { name, filter } of views) {
    core.createSmartView({
      name,
      filter: {
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
        ...filter,
      } as never,
    });
  }
  for (const page of pages.slice(0, 3)) core.togglePin({ entityType: "page", id: page.id });
  for (const space of spaces.slice(0, 3)) {
    const item = space.open.at(-1);
    if (!item) continue;
    core.togglePin({ entityType: "item", id: item.id });
    core.createProposal(
      {
        commandId: "items.update",
        kind: "command",
        spaceId: space.id,
        title: `Raise the priority of "${item.title}"`,
        payload: { id: item.id, patch: { priority: "urgent" } },
      },
      AGENT,
    );
  }

  const count = (table: string) =>
    (core.conn.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const counts = {
    ...Object.fromEntries(
      [
        "spaces",
        "items",
        "labels",
        "item_comments",
        "pages",
        "page_revisions",
        "habit_entries",
        "focus_sessions",
        "cycles",
        "event_log",
      ].map((table) => [table, count(table)]),
    ),
    open: core.countItems({ includeCompleted: false }),
  };
  core.close();
  return counts;
}

const [, script, dbPath, itemCount] = process.argv;
if (script && dbPath && import.meta.url === pathToFileURL(script).href) {
  const startedAt = performance.now();
  console.table(fillBigWorkspace(dbPath, itemCount ? Number(itemCount) : undefined));
  console.log(`Filled ${dbPath} in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
}

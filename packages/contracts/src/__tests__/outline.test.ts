import type { Item } from "@b4work/contracts";
import {
  computeIndentMoves,
  computeOutdentMoves,
  computeSiblingReorderMoves,
  flattenOutline,
  projectOutlineDrop,
} from "@b4work/contracts/outline";
import { describe, expect, it } from "vitest";

function item(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    spaceId: "space-1",
    listId: "list-1",
    cycleId: null,
    type: "task",
    title: id,
    description: "",
    statusId: "st-todo",
    priority: "none",
    waitingOn: null,
    waitingNote: null,
    agentRef: null,
    repeatRule: null,
    labelIds: [],
    blockedByIds: [],
    scheduledFor: null,
    dueAt: null,
    estimatedMinutes: null,
    daySlot: null,
    parentId: null,
    parentTitle: null,
    position: "a0",
    siblingPosition: null,
    fields: {},
    meta: {},
    source: "user",
    externalRef: null,
    version: 1,
    completedAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T09:00:00.000Z",
    ...overrides,
  };
}

describe("outline tree helpers", () => {
  it("flattens arbitrarily deep trees (12 levels) and guards against cycles", () => {
    const chain: Item[] = [];
    const byParent = new Map<string, Item[]>();
    const expanded = new Set<string>();

    for (let i = 0; i < 12; i += 1) {
      const parentId = i === 0 ? null : `lvl-${i - 1}`;
      const node = item(`lvl-${i}`, {
        parentId,
        position: "a0",
        siblingPosition: parentId ? "a0" : null,
      });
      chain.push(node);
      if (parentId) byParent.set(parentId, [node]);
      expanded.add(node.id);
    }
    // Introduce a synthetic cycle at the bottom to verify loop safety
    byParent.set("lvl-11", [chain[0] as Item]);

    const flat = flattenOutline([chain[0] as Item], byParent, expanded);
    expect(flat).toHaveLength(12);
    expect(flat.map((n) => [n.item.id, n.depth])).toEqual(
      Array.from({ length: 12 }, (_, i) => [`lvl-${i}`, i]),
    );
    expect(flat[11]?.ancestorIds).toEqual(Array.from({ length: 11 }, (_, i) => `lvl-${i}`));

    // Transient cache overlap (item momentarily present in both root and child caches) emits each ID once
    const a = item("a", { position: "a0" });
    const b = item("b", { parentId: "a", position: "a1", siblingPosition: "a0" });
    const deduped = flattenOutline([a, b], new Map([["a", [b]]]), new Set(["a"]));
    expect(deduped.map((n) => n.item.id)).toEqual(["a", "b"]);
  });

  it("computes indent moves with loaded and unloaded target children", () => {
    const a = item("a", { position: "a0" });
    const b = item("b", { position: "a1" });
    const existingChild = item("a-child", { parentId: "a", siblingPosition: "a0" });

    // First sibling cannot indent
    expect(computeIndentMoves(a, [a, b])).toBeNull();

    // Unloaded target children: omits siblingPosition so core appends cleanly
    const unloaded = computeIndentMoves(b, [a, b]);
    expect(unloaded).toEqual({
      newParent: a,
      moves: [{ id: "b", parentId: "a" }],
    });

    // Loaded target children: assigns a trailing siblingPosition strictly after existingChild
    const loaded = computeIndentMoves(b, [a, b], [existingChild]);
    expect(loaded?.newParent.id).toBe("a");
    expect(loaded?.moves).toHaveLength(1);
    expect(loaded?.moves[0]?.parentId).toBe("a");
    expect(loaded?.moves[0]?.siblingPosition).toBeTruthy();
    expect((loaded?.moves[0]?.siblingPosition ?? "") > "a0").toBe(true);
  });

  it("computes outdent moves into top-level position and nested siblingPosition, healing equal keys", () => {
    const root1 = item("r1", { position: "a0" });
    const root2 = item("r2", { position: "a0" }); // Intentional collision from separate status buckets
    const child = item("c1", { parentId: "r1", siblingPosition: "a0" });
    const grandchild = item("g1", { parentId: "c1", siblingPosition: "a0" });
    const child2 = item("c2", { parentId: "r1", siblingPosition: "a2" });

    // Outdent grandchild from c1 into r1 right between c1 and c2
    const toNested = computeOutdentMoves(grandchild, child, [child, child2]);
    expect(toNested?.targetParentId).toBe("r1");
    expect(toNested?.moves).toHaveLength(1);
    const nestedKey = toNested?.moves[0]?.siblingPosition ?? "";
    expect(nestedKey > "a0" && nestedKey < "a2").toBe(true);
    expect(toNested?.moves[0]?.parentId).toBe("r1");

    // Outdent direct child from r1 into top-level between r1 and r2 despite equal position keys
    const toTop = computeOutdentMoves(child, root1, [root1, root2]);
    expect(toTop?.targetParentId).toBeNull();
    expect(toTop?.moves.length).toBeGreaterThanOrEqual(2);
    const movedEntry = toTop?.moves.find((m) => m.id === "c1");
    expect(movedEntry?.parentId).toBeNull();
    const byId = new Map(toTop?.moves.map((m) => [m.id, m.position ?? ""]));
    expect((byId.get("r1") ?? "") < (byId.get("c1") ?? "")).toBe(true);
    expect((byId.get("c1") ?? "") < (byId.get("r2") ?? "")).toBe(true);
  });

  it("reorders top-level and nested siblings cleanly", () => {
    const a = item("a", { position: "a0" });
    const b = item("b", { position: "a1" });
    const c = item("c", { position: "a2" });

    const topMoves = computeSiblingReorderMoves(c, [a, b, c], 0);
    expect(topMoves).toHaveLength(1);
    expect(topMoves[0]?.id).toBe("c");
    expect((topMoves[0]?.position ?? "") < "a0").toBe(true);

    const s1 = item("s1", { parentId: "a", siblingPosition: "a0" });
    const s2 = item("s2", { parentId: "a", siblingPosition: "a1" });
    const subMoves = computeSiblingReorderMoves(s2, [s1, s2], 0);
    expect(subMoves).toHaveLength(1);
    expect(subMoves[0]?.id).toBe("s2");
    expect((subMoves[0]?.siblingPosition ?? "") < "a0").toBe(true);
  });

  it("projects drag-and-drop indent, outdent, branch focus, and blocks dropping into descendants", () => {
    const r1 = item("r1", { position: "a0" });
    const c1 = item("c1", { parentId: "r1", siblingPosition: "a0" });
    const g1 = item("g1", { parentId: "c1", siblingPosition: "a0" });
    const r2 = item("r2", { position: "a2" });
    const byParent = new Map<string, Item[]>([
      ["r1", [c1]],
      ["c1", [g1]],
    ]);
    const nodes = flattenOutline([r1, r2], byParent, new Set(["r1", "c1"]));

    // Block dropping r1 onto its own grandchild g1
    expect(projectOutlineDrop(nodes, "r1", "g1", 0, 24, byParent)).toBeNull();

    // Drag r2 right (+24px) in place -> indents under c1 (depth 2) or r1 (depth 1)
    const indentR2 = projectOutlineDrop(nodes, "r2", "r2", 24, 24, byParent);
    expect(indentR2?.targetParentId).toBe("r1");
    expect(indentR2?.projectedDepth).toBe(1);
    expect(indentR2?.moves[0]?.parentId).toBe("r1");

    // Drag g1 left (-48px) in place -> outdents to top level right after r1
    const outdentG1 = projectOutlineDrop(nodes, "g1", "g1", -48, 24, byParent);
    expect(outdentG1?.targetParentId).toBeNull();
    expect(outdentG1?.projectedDepth).toBe(0);
    expect(outdentG1?.moves.find((m) => m.id === "g1")?.parentId).toBeNull();

    // Focused branch preserves rootParentId when dragging at depth 0
    const focusedNodes = flattenOutline([c1], byParent, new Set(["c1"]), {}, "r1");
    const focusedOutdent = projectOutlineDrop(focusedNodes, "g1", "g1", -24, 24, byParent, "r1");
    expect(focusedOutdent?.targetParentId).toBe("r1");
    expect(focusedOutdent?.projectedDepth).toBe(0);
    expect(focusedOutdent?.moves[0]?.parentId).toBe("r1");
  });
});

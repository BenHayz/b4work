import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlimEventNotification } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("onEvent across processes", () => {
  let dir: string;
  let daemon: B4WorkCore;
  let other: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-live-events-"));
    daemon = new B4WorkCore(join(dir, "state.sqlite"));
    // Seed Personal + Inbox list once before listening so lazy Space bootstrap events aren't mixed
    // into per-item cross-process notifications
    const seeded = daemon.createItem({ title: "Seed" });
    daemon.deleteItem(seeded.id);
    other = new B4WorkCore(join(dir, "state.sqlite"));
  });

  afterEach(() => {
    daemon.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The quoted title inside a summary such as `Added "Buy milk" to Intake`. */
  function titleOf(ev: SlimEventNotification): string {
    return /"(.*)"/.exec(ev.summary)?.[1] ?? ev.summary;
  }

  function listen(): string[] {
    const seen: string[] = [];
    daemon.onEvent((ev) => seen.push(titleOf(ev)));
    return seen;
  }

  it("picks up another process's commits once, on the next check", () => {
    const seen = listen();
    other.createItem({ title: "From the CLI" });
    expect(seen).toEqual([]);

    daemon.notifyNewEvents();
    expect(seen).toEqual(["From the CLI"]);

    daemon.notifyNewEvents();
    expect(seen).toHaveLength(1);
  });

  it("sends an earlier outside event before the local commit that follows it", () => {
    const seqs: number[] = [];
    daemon.onEvent((ev) => seqs.push(ev.seq));
    other.createItem({ title: "Outside" });
    daemon.createItem({ title: "Local" });
    daemon.notifyNewEvents();

    expect(seqs).toHaveLength(2);
    expect(seqs[0]).toBeLessThan(seqs[1] as number);
  });

  it("never announces a rolled-back outside write", () => {
    const seen = listen();
    expect(() =>
      other.runInTransaction(() => {
        other.createItem({ title: "Never happened" });
        throw new Error("abort");
      }),
    ).toThrow("abort");
    daemon.notifyNewEvents();
    expect(seen).toEqual([]);
  });

  it("delivers a large outside batch completely and in order", () => {
    const seqs: number[] = [];
    daemon.onEvent((ev) => seqs.push(ev.seq));
    other.runInTransaction(() => {
      for (let i = 0; i < 450; i += 1) other.createItem({ title: `Imported ${i}` });
    });
    daemon.notifyNewEvents();

    expect(seqs).toHaveLength(450);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it("starts from now when the first listener subscribes", () => {
    other.createItem({ title: "Before anyone listened" });
    daemon.createItem({ title: "Also before" });
    const seen = listen();
    daemon.notifyNewEvents();
    expect(seen).toEqual([]);

    other.createItem({ title: "After" });
    daemon.notifyNewEvents();
    expect(seen).toEqual(["After"]);
  });

  it("sends each event once when a listener writes while events are going out", () => {
    const seen: string[] = [];
    let wrote = false;
    daemon.onEvent((ev) => {
      seen.push(titleOf(ev));
      if (wrote) return;
      wrote = true;
      daemon.createItem({ title: "Reaction" });
    });
    other.createItem({ title: "First" });
    other.createItem({ title: "Second" });
    daemon.notifyNewEvents();

    expect(seen).toEqual(["First", "Second", "Reaction"]);
  });
});

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompleteButton } from "../ui/CompleteButton.tsx";
import { Pill } from "../ui/Pill.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";

const sourceFiles = import.meta.glob<string>(["../*.{ts,tsx}", "../**/*.{ts,tsx}", "!./**"], {
  query: "?raw",
  import: "default",
  eager: true,
});

afterEach(() => {
  cleanup();
});

describe("forced-colors accessibility invariants", () => {
  it("never uses unconditional outline hidden or focus-visible outline none in web source", () => {
    // Split the class token so Tailwind's content scanner doesn't emit a dead rule from this test.
    const bareOutlineHidden = new RegExp(`(?<![:\\w-])outline-${"hidden"}\\b`);
    const focusVisibleOutlineNone = new RegExp(`\\bfocus-visible:outline-${"none"}\\b`);
    const entries = Object.entries(sourceFiles);
    expect(entries.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const [file, content] of entries) {
      if (bareOutlineHidden.test(content)) {
        offenders.push(`${file}: unconditional outline hidden`);
      }
      if (focusVisibleOutlineNone.test(content)) {
        offenders.push(`${file}: focus-visible outline none`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("CompleteButton hides the checkmark without text-transparent when open and highlights when done", () => {
    const bareOutlineHidden = new RegExp(`(?<![:\\w-])outline-${"hidden"}\\b`);
    const { rerender } = render(
      <CompleteButton title="Write tests" done={false} onToggle={vi.fn()} />,
    );
    const openBtn = screen.getByRole("button", { name: 'Mark "Write tests" as complete' });
    const openCircle = openBtn.querySelector("span");
    const openSvg = openBtn.querySelector("svg");

    expect(openBtn.className).toContain("focus-visible:outline-hidden");
    expect(openBtn.className).not.toMatch(bareOutlineHidden);
    expect(openCircle?.className).not.toContain("text-transparent");
    expect(openSvg?.getAttribute("class")).toContain("hidden");
    expect(openSvg?.getAttribute("class")).toContain(
      "not-forced-colors:group-hover/complete:block",
    );

    rerender(<CompleteButton title="Write tests" done={true} onToggle={vi.fn()} />);
    const doneBtn = screen.getByRole("button", { name: 'Mark "Write tests" as incomplete' });
    const doneCircle = doneBtn.querySelector("span");
    const doneSvg = doneBtn.querySelector("svg");
    expect(doneCircle?.className).toContain("forced-colors:bg-[Highlight]");
    expect(doneCircle?.className).toContain("forced-colors:text-[HighlightText]");
    expect(doneSvg?.getAttribute("class")).not.toContain("hidden");
  });

  it("Switch gives track and knob distinct forced-colors styles for on, off, and disabled states", () => {
    const { rerender } = render(
      <Switch checked={false} onChange={vi.fn()} label="Notifications" />,
    );
    const sw = screen.getByRole("switch", { name: "Notifications" });
    const knob = sw.querySelector("span");

    expect(sw.className).toContain("focus-visible:outline-hidden");
    expect(sw.className).toContain("forced-colors:border-[ButtonText]");
    expect(sw.className).toContain("forced-colors:bg-[ButtonFace]");
    expect(knob?.className).toContain("forced-colors:border-[ButtonText]");
    expect(knob?.className).toContain("forced-colors:bg-[ButtonText]");

    rerender(<Switch checked={true} onChange={vi.fn()} label="Notifications" />);
    expect(sw.className).toContain("forced-colors:border-[Highlight]");
    expect(sw.className).toContain("forced-colors:bg-[Highlight]");
    expect(knob?.className).toContain("forced-colors:border-[HighlightText]");
    expect(knob?.className).toContain("forced-colors:bg-[HighlightText]");

    rerender(<Switch checked={true} disabled onChange={vi.fn()} label="Notifications" />);
    expect(sw.className).toContain("forced-colors:border-[GrayText]");
    expect(knob?.className).toContain("forced-colors:bg-[GrayText]");
  });

  it("SegmentedControl and Pill mark the active option with system Highlight colors", () => {
    render(
      <>
        <SegmentedControl
          label="View"
          value="list"
          onChange={vi.fn()}
          options={[
            { value: "list", label: "List" },
            { value: "time", label: "Time of day" },
          ]}
        />
        <Pill pressed={true} onClick={vi.fn()}>
          Urgent
        </Pill>
        <Pill pressed={false} onClick={vi.fn()}>
          Low
        </Pill>
      </>,
    );

    const listLabel = screen.getByLabelText("List").closest("label");
    expect(listLabel?.className).toContain("forced-colors:has-checked:bg-[Highlight]");
    expect(listLabel?.className).toContain("forced-colors:has-checked:text-[HighlightText]");
    expect(screen.getByLabelText("List").className).toContain("focus-visible:outline-hidden");

    const urgent = screen.getByRole("button", { name: "Urgent" });
    const low = screen.getByRole("button", { name: "Low" });
    expect(urgent.className).toContain("forced-colors:bg-[Highlight]");
    expect(urgent.className).toContain("forced-colors:text-[HighlightText]");
    expect(low.className).not.toContain("forced-colors:bg-[Highlight]");
  });
});

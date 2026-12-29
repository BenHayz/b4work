import type { FieldDefinition } from "@b4work/contracts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatNumberDisplay } from "../lib/numbers.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { FieldValue } from "../modules/custom-fields/FieldValue.tsx";
import { DateField } from "../ui/DateField.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import { useSavedText } from "../ui/useSavedText.ts";

afterEach(cleanup);

const leave = (field: HTMLElement) => act(() => field.blur());

describe("a field for a day", () => {
  const START = "2026-12-21";
  const onCommit = vi.fn();
  const field = () => screen.getByLabelText<HTMLInputElement>("Day");

  /** Types a day without leaving the field yet. */
  function type(dateKey: string) {
    field().focus();
    fireEvent.keyDown(field(), { key: "2" });
    fireEvent.change(field(), { target: { value: dateKey } });
  }

  beforeEach(() => {
    onCommit.mockReset();
    render(<DateField aria-label="Day" value={START} words="Yesterday" onCommit={onCommit} />);
  });

  it("takes a typed day once someone is done with it, and only once", () => {
    type("2026-12-25");
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(document.activeElement).not.toBe(field());
    expect(onCommit.mock.calls).toEqual([["2026-12-25"]]);

    type("");
    leave(field());
    expect(onCommit.mock.calls).toEqual([["2026-12-25"], [null]]);
  });

  it("goes back with Escape, and from what is no real day", () => {
    type("2026-07-04");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe(START);
    type("0002-12-25");
    leave(field());
    expect(field().value).toBe(START);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("takes a day from the calendar right away", () => {
    field().focus();
    fireEvent.pointerDown(field(), { pointerType: "mouse" });
    fireEvent.change(field(), { target: { value: "2026-12-25" } });
    expect(onCommit.mock.calls).toEqual([["2026-12-25"]]);
    expect(document.activeElement).not.toBe(field()); // It says the day in words again

    // A phone keeps its calendar open, where someone may still pick another one
    field().focus();
    fireEvent.pointerDown(field(), { pointerType: "touch" });
    for (const day of ["2026-12-26", "2026-12-27"]) {
      fireEvent.change(field(), { target: { value: day } });
    }
    expect(onCommit).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(field());
    leave(field());
    expect(onCommit).toHaveBeenCalledTimes(3);
  });

  it("focuses on click without opening the calendar so typed digits save on Enter", () => {
    const showPicker = vi.fn();
    field().showPicker = showPicker;

    fireEvent.pointerDown(field(), { pointerType: "mouse" });
    fireEvent.mouseDown(field());
    fireEvent.click(field());
    expect(showPicker).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field());

    // Pressing Enter without typing changes nothing
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();

    // Typing after a click saves the typed day on Enter
    fireEvent.pointerDown(field(), { pointerType: "mouse" });
    fireEvent.mouseDown(field());
    fireEvent.click(field());
    fireEvent.keyDown(field(), { key: "1" });
    fireEvent.change(field(), { target: { value: "2026-12-31" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(showPicker).not.toHaveBeenCalled();
    expect(onCommit.mock.calls).toEqual([["2026-12-31"]]);
  });

  it("opens the browser calendar from its calendar button and commits a picked day at once", () => {
    const showPicker = vi.fn();
    field().showPicker = showPicker;
    const calendarButton = screen.getByRole("button", { name: "Open calendar" });

    fireEvent.pointerDown(calendarButton, { pointerType: "mouse" });
    fireEvent.click(calendarButton);
    expect(showPicker).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field());

    fireEvent.change(field(), { target: { value: "2026-12-31" } });
    expect(onCommit.mock.calls).toEqual([["2026-12-31"]]);
    expect(document.activeElement).not.toBe(field());

    // Clicking the calendar button after starting to type still commits a picked day right away
    field().focus();
    fireEvent.keyDown(field(), { key: "0" });
    fireEvent.pointerDown(calendarButton, { pointerType: "mouse" });
    leave(field());
    fireEvent.click(calendarButton);
    expect(showPicker).toHaveBeenCalledTimes(2);
    fireEvent.change(field(), { target: { value: "2027-01-15" } });
    expect(onCommit.mock.calls).toEqual([["2026-12-31"], ["2027-01-15"]]);
    expect(document.activeElement).not.toBe(field());
  });

  it("also offers a calendar button without words and ignores Enter when empty", () => {
    cleanup();
    onCommit.mockReset();
    render(<DateField aria-label="From" value="" onCommit={onCommit} />);
    const from = screen.getByLabelText<HTMLInputElement>("From");
    const showPicker = vi.fn();
    from.showPicker = showPicker;

    fireEvent.pointerDown(from, { pointerType: "mouse" });
    fireEvent.mouseDown(from);
    fireEvent.click(from);
    from.focus();
    expect(showPicker).not.toHaveBeenCalled();

    fireEvent.keyDown(from, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();

    const calendarButton = screen.getByRole("button", { name: "Open calendar" });
    fireEvent.pointerDown(calendarButton, { pointerType: "mouse" });
    fireEvent.click(calendarButton);
    expect(showPicker).toHaveBeenCalledTimes(1);
    fireEvent.change(from, { target: { value: "2026-12-31" } });
    expect(onCommit.mock.calls).toEqual([["2026-12-31"]]);
  });
});

describe("a quiet field for a text", () => {
  const onSave = vi.fn(async (_text: string) => {});
  let changeElsewhere: (value: string) => void;

  function Field(props: Partial<ComponentProps<typeof SavedInput>>) {
    const [value, setValue] = useState("Alex");
    changeElsewhere = setValue;
    return <SavedInput aria-label="Owner" value={value} onSave={onSave} {...props} />;
  }

  const field = () => screen.getByLabelText<HTMLInputElement>("Owner");
  const type = (value: string) => {
    field().focus();
    fireEvent.change(field(), { target: { value } });
  };

  beforeEach(() => {
    onSave.mockReset();
    onSave.mockImplementation(async () => {});
  });

  it("saves once someone is done, also when that is because they leave the page", async () => {
    const { unmount } = render(<Field />);
    type(" Kim ");
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSave.mock.calls).toEqual([["Kim"]]);
    type("Sam");
    unmount();
    expect(onSave.mock.calls).toEqual([["Kim"], ["Sam"]]);
  });

  it("only saves what someone has typed", async () => {
    render(<Field />);
    field().focus();
    changeElsewhere("Robin");
    await waitFor(() => expect(field().value).toBe("Robin"));
    leave(field());
    type("Kim");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe("Robin");
    type("Robin ");
    leave(field());
    expect(onSave).not.toHaveBeenCalled();
    expect(field().value).toBe("Robin");
  });

  it("shows the old text again when the new one can't be saved", async () => {
    onSave.mockRejectedValue(new Error("The disk is full."));
    render(<Field />);
    type("Kim");
    leave(field());
    expect(field().value).toBe("Kim");
    await waitFor(() => expect(field().value).toBe("Alex"));
  });

  it("saves when the page is closed", () => {
    render(<Field />);
    type("Kim");
    fireEvent(window, new Event("pagehide"));
    expect(onSave.mock.calls).toEqual([["Kim"]]);
    leave(field());
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("keeps a text that can't be saved when there is a place to say why", async () => {
    const onProblem = vi.fn();
    onSave.mockRejectedValue(new Error("The disk is full."));
    const { unmount } = render(<Field multiline onProblem={onProblem} />);
    type("Alex\n\nand Kim");
    fireEvent.keyDown(field(), { key: "Enter" }); // Only a new line
    expect(onSave).not.toHaveBeenCalled();
    leave(field());
    await waitFor(() => expect(onProblem).toHaveBeenLastCalledWith("The disk is full."));
    expect(field().value).toBe("Alex\n\nand Kim");

    // The next time counts, also without another change
    onSave.mockResolvedValue();
    field().focus();
    leave(field());
    expect(onSave).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(onProblem).toHaveBeenLastCalledWith(null));
    unmount();
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("can wrap a longer text, which stays one paragraph", () => {
    render(<Field wraps />);
    type("Alex,\n and Kim");
    expect(field().tagName).toBe("TEXTAREA");
    expect(field().value).toBe("Alex, and Kim");
  });

  it("warns inline and refuses to save while over a soft limit, then saves once trimmed", async () => {
    const { unmount } = render(<Field limit={10} limitLabel="A note" />);
    expect(field().hasAttribute("maxlength")).toBe(false);

    // Near limit shows quiet counter
    type("123456789");
    expect(screen.getByText("9 of 10")).toBeTruthy();

    // Over limit keeps the whole text, alerts inline, and refuses Enter, blur, and pagehide
    type("1234567890END");
    expect(field().value).toBe("1234567890END");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(
      "A note can have up to 10 characters (3 too many).",
    );
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(document.activeElement).toBe(field());
    leave(field());
    fireEvent(window, new Event("pagehide"));
    expect(onSave).not.toHaveBeenCalled();
    expect(field().value).toBe("1234567890END");

    // Escape still cancels back to the saved value
    field().focus();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe("Alex");
    expect(screen.queryByRole("alert")).toBeNull();

    // Over limit again, then trimmed back within limit -> saves automatically on blur
    type("1234567890END");
    leave(field());
    expect(onSave).not.toHaveBeenCalled();
    type("Short note");
    expect(screen.queryByRole("alert")).toBeNull();
    leave(field());
    await waitFor(() => expect(onSave.mock.calls).toEqual([["Short note"]]));

    // Leaving the page while over limit never sends the invalid draft
    type("1234567890OVER");
    unmount();
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("ignores out-of-order failed or resolved saves so stale text never overwrites newer edits", async () => {
    const onProblem = vi.fn();
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    onSave
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const { unmount } = render(<Field multiline onProblem={onProblem} />);

    // First save starts and hangs
    type("First version");
    leave(field());
    expect(onSave).toHaveBeenNthCalledWith(1, "First version");

    // User makes a second edit and saves it while the first save is still in flight
    type("Second version");
    leave(field());
    expect(onSave).toHaveBeenNthCalledWith(2, "Second version");

    // Second save succeeds and parent updates value
    await act(async () => {
      resolveSecond();
      changeElsewhere("Second version");
    });
    expect(field().value).toBe("Second version");

    // First save now fails out of order — must NOT resurrect "First version" or trigger onProblem
    await act(async () => {
      rejectFirst(new Error("Stale failure"));
    });
    expect(field().value).toBe("Second version");
    expect(onProblem).not.toHaveBeenCalledWith("Stale failure");

    // Blurring or unmounting must NOT re-save "First version" over "Second version"
    field().focus();
    leave(field());
    unmount();
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("clears shown text immediately on cancel() and ignores a superseded in-flight failure", async () => {
    const onProblem = vi.fn();
    let rejectFirst!: (err: Error) => void;
    const save = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    const { result } = renderHook(() =>
      useSavedText({ value: "Original", onSave: save, onProblem }),
    );

    act(() => {
      result.current.change("Edited");
      result.current.finish();
    });
    expect(result.current.text).toBe("Edited");

    // cancel() clears shown text right away (even without blur) and bumps save sequence
    act(() => {
      result.current.cancel();
    });
    expect(result.current.text).toBe("Original");

    // Late rejection from the canceled save is ignored
    await act(async () => {
      rejectFirst(new Error("Canceled save failed"));
    });
    expect(result.current.text).toBe("Original");
    expect(onProblem).not.toHaveBeenCalledWith("Canceled save failed");
  });

  it("toasts only if the latest save fails after unmount, and never for a superseded one", async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const save = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const onProblem = vi.fn();

    const { result, unmount } = renderHook(
      () => useSavedText({ value: "Start", onSave: save, onProblem }),
      { wrapper: ({ children }) => <ToastProvider>{children}</ToastProvider> },
    );

    act(() => {
      result.current.change("Stale");
      result.current.finish();
      result.current.change("Final");
    });
    // Unmounting triggers finish() for "Final" (seq 2), superseding "Stale" (seq 1)
    unmount();
    expect(save.mock.calls).toEqual([["Stale"], ["Final"]]);

    await act(async () => {
      resolveSecond();
      rejectFirst(new Error("Stale error"));
    });
    expect(onProblem).not.toHaveBeenCalledWith("Stale error");
    expect(screen.queryByText("Stale error")).toBeNull();
  });
});

describe("a quiet field for a number", () => {
  const PRICE_DEF: FieldDefinition = {
    id: "f-price",
    spaceId: "s-1",
    key: "agreed_price",
    label: "Agreed price",
    type: "number",
    options: [],
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  };
  const onSave = vi.fn(async (_value: unknown) => {});

  function PriceField(props: { initial?: number | null; compact?: boolean }) {
    const [value, setValue] = useState<unknown>(props.initial ?? 300);
    return (
      <FieldValue
        aria-label="Agreed price"
        def={PRICE_DEF}
        value={value}
        todayKey="2026-12-22"
        compact={props.compact}
        onSave={async (next) => {
          await onSave(next);
          setValue(next);
        }}
      />
    );
  }

  const field = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Agreed price" });
  const type = (value: string) => {
    field().focus();
    fireEvent.change(field(), { target: { value } });
  };

  beforeEach(() => {
    onSave.mockReset();
    onSave.mockImplementation(async () => {});
  });

  it("uses a text input with decimal keypad so scrolling never changes the amount", () => {
    render(<PriceField initial={300} />);
    const input = field();
    expect(input.type).toBe("text");
    expect(input.inputMode).toBe("decimal");
    input.focus();
    fireEvent.wheel(input, { deltaY: 120 });
    fireEvent.wheel(input, { deltaY: 120 });
    leave(input);
    expect(input.value).toBe("300");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("parses formatted inputs, saves the number, and formats 5+ digit values on display", async () => {
    render(<PriceField initial={300} />);

    type("1.250,50");
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(1250.5));
    expect(document.activeElement).not.toBe(field());
    expect(field().value).toBe(formatNumberDisplay(1250.5));

    type("12500");
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(12500));
    expect(field().value).toBe(formatNumberDisplay(12500));

    type("€ 2026");
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(2026));
    expect(field().value).toBe("2026");

    // Clearing intentionally saves null
    type("");
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(null));
    expect(field().value).toBe("");
  });

  it("refuses invalid input without changing 300, keeps focus on Enter, and reverts on Escape", () => {
    const { unmount } = render(<PriceField initial={300} />);

    for (const bad of ["ca. 500", "abc", "1/2", "5 hundred", "1,2,3", "42e"]) {
      type(bad);
      fireEvent.keyDown(field(), { key: "Enter" });
      expect(document.activeElement).toBe(field());
      expect(field().value).toBe(bad);
      expect(field().getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByRole("alert").textContent).toBe(
        `“${bad}” isn't a number. It's still 300.`,
      );
      expect(onSave).not.toHaveBeenCalled();
    }

    // Escape reverts back to the saved 300 and clears the error
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe("300");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).not.toBe(field());

    // Over 15 digits is refused with a dedicated message and never saved on blur or unmount
    type("1234567890123456");
    leave(field());
    expect(screen.getByRole("alert").textContent).toBe(
      "“1234567890123456” has too many digits. It's still 300.",
    );
    expect(field().value).toBe("1234567890123456");
    fireEvent(window, new Event("pagehide"));
    unmount();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("uses right-aligned compact styling and short error messages in table cells", () => {
    render(<PriceField initial={300} compact />);
    expect(field().className).toContain("text-right");
    expect(field().className).toContain("tabular-nums");
    type("ca. 500");
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("Not a number (still 300)");
    expect(onSave).not.toHaveBeenCalled();
  });
});

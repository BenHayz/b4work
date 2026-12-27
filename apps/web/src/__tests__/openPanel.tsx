import { useQuery } from "@tanstack/react-query";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { ItemPanel } from "../item/ItemPanel.tsx";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { TODAY } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

/** An empty page beside the panel, with what the server has right now. */
function Page({ start, startFind }: { start: string; startFind?: string }) {
  const [openId, setOpenId] = useState<string | null>(start);
  const [find, setFind] = useState<string | undefined>(startFind);
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  return (
    <>
      <button type="button" onClick={() => setOpenId(start)}>
        Open the first item
      </button>
      {data && openId && (
        <ItemPanel
          itemId={openId}
          find={find}
          onFindConsumed={() => setFind(undefined)}
          bootstrap={data}
          onOpenItem={(id, nextFind) => {
            setOpenId(id);
            setFind(nextFind);
          }}
          onClose={() => setOpenId(null)}
        />
      )}
    </>
  );
}

/** Shows the panel of an item beside an empty page, whether there is such an item or not. */
export function showPanel(itemId: string, options: { find?: string } = {}) {
  const { client, history } = showAt("/", <Page start={itemId} startFind={options.find} />);
  return {
    history,
    /** What the live connection does when someone else changes something. */
    refresh: () =>
      act(async () => {
        await client.invalidateQueries();
        await new Promise((resolve) => setTimeout(resolve)); // The page hears of it a moment later
      }),
  };
}

/** Shows an item, and waits until it is there. */
export async function openPanel(itemId: string, options: { find?: string } = {}) {
  const shown = showPanel(itemId, options);
  await screen.findByRole("textbox", { name: "Item title" });
  return shown;
}

export const button = (name: string | RegExp) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
export const click = (name: string | RegExp) => fireEvent.click(button(name));
export const textbox = (name: string | RegExp) =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name });
export const select = (name: string | RegExp) =>
  screen.getByRole<HTMLSelectElement>("combobox", { name });

/** The chosen entry of a select or ActionPicker without opening its popover (safe inside `waitFor`). */
export const chosen = (name: string | RegExp) => {
  const control = screen.getByLabelText(name);
  if (control instanceof HTMLSelectElement) {
    return control.options[control.selectedIndex]?.text ?? "";
  }
  return control.textContent?.trim() ?? "";
};

/** The names of what someone can choose, with the chosen one first. */
export const choices = (name: string | RegExp) => {
  const control = screen.getByLabelText(name);
  if (control instanceof HTMLSelectElement) {
    const names = Array.from(control.options, ({ text }) => text);
    return [names[control.selectedIndex], names];
  }
  const current = control.textContent?.trim() ?? "";
  fireEvent.click(control);
  const listbox = screen.getByRole("listbox", { name });
  const names = within(listbox)
    .getAllByRole("option")
    .map((option) => option.textContent?.trim() ?? "");
  fireEvent.keyDown(document, { key: "Escape" });
  return [current, names];
};

/** Chooses an entry by its name. */
export function choose(field: string | RegExp, entry: string) {
  const control = screen.getByLabelText(field);
  if (control instanceof HTMLSelectElement) {
    const option = Array.from(control.options).find(({ text }) => text === entry);
    if (!option) throw new Error(`"${entry}" is not in ${choices(field)[1]}`);
    fireEvent.change(control, { target: { value: option.value } });
    return;
  }
  fireEvent.click(control);
  const listbox = screen.getByRole("listbox", { name: field });
  fireEvent.click(within(listbox).getByRole("option", { name: entry }));
}

/** Writes in a field that saves when someone leaves it. */
export function fillIn(name: string | RegExp, value: string) {
  const field = textbox(name);
  field.focus();
  fireEvent.change(field, { target: { value } });
  field.blur();
}

/** Picks something in the menu "More actions". */
export function pickAction(name: string) {
  click("More actions");
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name }));
}

/** Takes back what a message is about. */
export async function undo(message: string | RegExp) {
  const said = await screen.findByText(message);
  const status = said.closest<HTMLElement>("[role='status']");
  if (!status) throw new Error(`"${said.textContent}" is not a message`);
  fireEvent.click(within(status).getByRole("button", { name: "Undo" }));
}

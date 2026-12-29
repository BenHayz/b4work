import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { markdownToSafePreviewHtml } from "../lib/markdown.ts";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { itemPage, makeItem, show } from "./fixtures.tsx";

const FS = "node:fs";
const PATH = "node:path";

/** The formatted text, to look around in. */
function formatted(markdown: string, options?: Parameters<typeof markdownToSafePreviewHtml>[1]) {
  const box = document.createElement("div");
  box.innerHTML = markdownToSafePreviewHtml(markdown, options);
  return box;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("formatted Markdown", () => {
  it("shows tables, checklists and links to pages", () => {
    const text = formatted(
      [
        "| Component | Owner |",
        "| :--- | ---: |",
        "| Core | [[Core Spec\\|Core]] |",
        "",
        "- [x] Shipped",
        "- [ ] Pending",
        "",
        "Code such as `[[IgnoreMe]]` stays code.",
      ].join("\n"),
    );

    expect(text.querySelector(".tableWrapper > table")).toBeTruthy();
    expect(text.querySelector('th[align="right"]')?.textContent).toBe("Owner");
    const pages = [...text.querySelectorAll("button")];
    expect(pages.map((page) => [page.dataset.page, page.textContent])).toEqual([
      ["Core Spec", "Core"],
    ]);
    expect(text.querySelector("code")?.textContent).toBe("[[IgnoreMe]]");
    const boxes = [...text.querySelectorAll("input")];
    expect(boxes.map((box) => [box.type, box.hasAttribute("checked"), box.disabled])).toEqual([
      ["checkbox", true, true],
      ["checkbox", false, true],
    ]);
  });

  it("lets nothing through that runs, or that pretends to be part of the app", () => {
    const markdown = [
      "![ok](data:image/png;base64,iVBORw0KGgo=)",
      "![drawing](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)",
      "[bad](java\tscript:alert(1))",
      '<a href="/\\example.org/x">Another site</a>',
      '<script>alert("hi")</script>',
      "<svg onload=alert(1)></svg>",
      '<math><mtext><img src=x onerror="alert(1)"></mtext></math>',
      '<a href="https://example.com" onclick="alert(1)">Good link</a>',
      '<button data-page="Spoof" data-item="1234abcd" data-check-line="1">Spoof</button>',
      '<div data-callout="caution" class="fixed inset-0">Not a callout</div>',
      '<p><input type="checkbox"> not a checkbox</p>',
    ].join("\n\n");

    for (const interactiveChecklists of [false, true]) {
      const text = formatted(markdown, { interactiveChecklists });
      expect(text.querySelector('img[src^="data:image/png;base64,"]')).toBeTruthy();
      const link = text.querySelector('a[href="https://example.com"]');
      expect(link?.getAttribute("rel")).toContain("noopener");
      expect(link?.hasAttribute("onclick")).toBe(false);
      expect(text.querySelector('a[href*="example.org"], img[src*="svg"]')).toBeNull();
      expect(text.querySelector("script, svg, math, iframe, button, input, div[class]")).toBeNull();
      expect(text.querySelector("[data-callout], [data-page], [data-check-line]")).toBeNull();
      expect(text.innerHTML).not.toMatch(/javascript:|onload|onerror|onclick/i);
    }
  });

  it("blocks internal app picture addresses outside /files/... and renders them like broken pictures", () => {
    const id = "a".repeat(32);
    const sameOrigin = `${window.location.origin}/api/export?format=json`;
    const blockedSources = [
      '<img src="/api/export?format=json">',
      '<img src="/api/export?format=json" alt="Full export">',
      "![Traversal](/files/../api/export?format=json)",
      `![DotDot](/files/${id}/..)`,
      `![Encoded](/files/${id}/..%2f..%2fapi%2fexport)`,
      "![NoFile](/files)",
      "![SlashOnly](/files/)",
      "![BadId](/files/not-a-real-id/plan.png)",
      `![Query](/files/${id}/plan.png?format=json)`,
      `![Hash](/files/${id}/plan.png#part)`,
      "![Relative](api/export?format=json)",
      "![Parent](../api/export?format=json)",
      `![SameOrigin](${sameOrigin})`,
      "![Localhost](http://localhost:4310/api/export?format=json)",
      "![SubLocal](http://app.localhost/api/export)",
      "![OtherPort](http://127.0.0.1:9999/secret.png)",
      "![LoopRange](http://127.1/secret.png)",
      "![Zero](http://0.0.0.0:4310/api/export)",
      "![Ipv6Loop](http://[::1]:4310/api/export)",
      "![Ipv4Mapped](http://[::ffff:127.0.0.1]:4310/api/export)",
      "![Lan10](http://10.0.0.1/img.png)",
      "![Lan172](http://172.16.0.1/img.png)",
      "![Lan192](https://192.168.1.50/img.png)",
      "![LinkLocal](http://169.254.169.254/latest/meta-data/)",
      "![Ula6](https://[fc00::1]/img.png)",
      "![Link6](http://[fe80::1]/img.png)",
      '<img src="http://[::1]:4310/api/export" alt="RawIpv6">',
      "![Mdns](https://nas.local/img.png)",
      '<img src="/api/export?format=json" alt="[[Not a page]]">',
    ];
    const droppedSources = [
      '<img src="//evil.test/track.png">',
      '<img src="/\\evil.test/track.png">',
      '<img src="http://example.com/pixel.gif">',
      '<img src="javascript:alert(1)">',
      '<img src="file:///etc/passwd">',
      '<img src="blob:http://127.0.0.1:4310/abc">',
    ];
    const markdown = [...blockedSources, ...droppedSources, `![Good](/files/${id}/plan.png)`].join(
      "\n\n",
    );

    const text = formatted(markdown, { linkRemoteImages: true });

    // Only the genuine /files/<32hex>/<name> picture stays an <img>, and no blocked host becomes a link
    const imgs = [...text.querySelectorAll("img")];
    expect(imgs.map((img) => img.getAttribute("src"))).toEqual([`/files/${id}/plan.png`]);
    expect(text.querySelectorAll("a")).toHaveLength(0);

    // Every blocked internal/loopback/LAN address renders the same placeholder as a broken picture
    const notices = [...text.querySelectorAll(".picture > span")].map((el) => el.textContent);
    expect(notices).toEqual([
      "Could not load this picture",
      "Could not load this picture: Full export",
      "Could not load this picture: Traversal",
      "Could not load this picture: DotDot",
      "Could not load this picture: Encoded",
      "Could not load this picture: NoFile",
      "Could not load this picture: SlashOnly",
      "Could not load this picture: BadId",
      "Could not load this picture: Query",
      "Could not load this picture: Hash",
      "Could not load this picture: Relative",
      "Could not load this picture: Parent",
      "Could not load this picture: SameOrigin",
      "Could not load this picture: Localhost",
      "Could not load this picture: SubLocal",
      "Could not load this picture: OtherPort",
      "Could not load this picture: LoopRange",
      "Could not load this picture: Zero",
      "Could not load this picture: Ipv6Loop",
      "Could not load this picture: Ipv4Mapped",
      "Could not load this picture: Lan10",
      "Could not load this picture: Lan172",
      "Could not load this picture: Lan192",
      "Could not load this picture: LinkLocal",
      "Could not load this picture: Ula6",
      "Could not load this picture: Link6",
      "Could not load this picture: RawIpv6",
      "Could not load this picture: Mdns",
      "Could not load this picture: [[Not a page]]",
    ]);
    // Wiki-link syntax inside a blocked picture's alt text must stay plain text
    expect(text.querySelector("button[data-page]")).toBeNull();
  });

  it("knows the line of each checkbox, also next to things that only look like one", () => {
    const linesOf = (lines: string[]) =>
      [...formatted(lines.join("\n"), { interactiveChecklists: true }).querySelectorAll("input")]
        .filter((box) => !box.disabled)
        .map((box) => [box.dataset.checkLine, box.getAttribute("aria-label")]);

    expect(
      linesOf([
        "Code:",
        "",
        "    - [ ] indented code",
        "",
        '<p><input type="checkbox"> HTML</p>',
        "",
        "- [ ]",
        "- A line with code in it:",
        "    ```md",
        "    - [ ] code",
        "    ```",
        "- [ ] A real one",
      ]),
    ).toEqual([["12", "A real one"]]);
    expect(
      linesOf(["- [ ] ", "", "Text", "    - [ ] still text", "", "- [x] A real one", ""]),
    ).toEqual([["6", "A real one"]]);
  });

  it("shows callouts with their title and everything in them", () => {
    const text = formatted(
      [
        "> [!NOTE] The **decision**",
        "> Look at [[System Spec]] and finish:",
        "> - [ ] this",
        "",
        '> [!WARNING] <img src=x onerror="alert(1)"><script>alert(2)</script>',
        "> No title is left of that",
        "",
        "> `[!TIP]` is code",
        "",
        "> \\[!TIP\\] is only text",
      ].join("\n"),
      { interactiveChecklists: true },
    );

    const [note, warning, ...others] = text.querySelectorAll<HTMLElement>("[data-callout]");
    expect(others).toEqual([]);
    expect(note?.dataset.callout).toBe("note");
    expect(note?.querySelector("[data-callout-title]")?.innerHTML).toBe(
      "The <strong>decision</strong>",
    );
    expect(note?.querySelector("button")?.dataset.page).toBe("System Spec");
    expect(note?.querySelector("input")?.dataset.checkLine).toBe("3");
    expect(warning?.dataset.callout).toBe("warning");
    // The styles show the name of the kind there
    expect(warning?.querySelector("[data-callout-title]")?.innerHTML).toBe("");
    expect(text.querySelectorAll("blockquote")).toHaveLength(2);
  });

  it("falls back safely to escaped plain text with a quiet notice on 9,000 nested blockquotes", () => {
    const deep = `${"> ".repeat(9000)}<script>alert(1)</script>Tail`;
    const box = formatted(deep);

    expect(box.textContent).toContain("This text can't be shown with its formatting.");
    expect(box.querySelector("pre")?.textContent).toBe(deep);
    expect(box.querySelector("script")).toBeNull();
  });

  it("renders pathological repeated emphasis quickly without hanging", () => {
    const adversarial = "_a*".repeat(40_000);
    const started = performance.now();
    const html = markdownToSafePreviewHtml(adversarial);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(html).toContain("_a*");
  });
});

describe("text that people read", () => {
  it("ticks its checkboxes, and changes nothing else", () => {
    const onChange = vi.fn();
    const markdown = "| A | B |\n| - | - |\n\n* [ ] Write docs\n* [x] Done step";
    show(<MarkdownPreview markdown={markdown} onChange={onChange} />);

    fireEvent.click(screen.getByRole("checkbox", { name: "Write docs" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      "| A | B |\n| - | - |\n\n* [x] Write docs\n* [x] Done step",
    );
  });

  it("shows pictures of this app in a larger view, and says which ones are missing", () => {
    const id = "0".repeat(32);
    const onClickText = vi.fn();
    show(
      <MarkdownPreview
        markdown={`![Floor plan](/files/${id}/plan.png) ![Gone](/files/${id}/gone.png)`}
        onClickText={onClickText}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Floor plan" }));
    const viewer = screen.getByRole("dialog", { name: "Floor plan" });
    expect(viewer.querySelector("img")?.getAttribute("src")).toBe(`/files/${id}/plan.png`);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClickText).not.toHaveBeenCalled();

    fireEvent.error(screen.getByAltText("Gone"));
    screen.getByText("This picture isn't on this computer: Gone");
    expect(screen.queryByRole("button", { name: "Gone" })).toBeNull();
    screen.getByAltText("Floor plan");
  });

  it("gives embedded pictures and the full-size picture viewer a neutral light gray backdrop only in dark mode", async () => {
    const { existsSync, readFileSync } = (await import(/* @vite-ignore */ FS)) as {
      existsSync: (path: string) => boolean;
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { join, resolve } = (await import(/* @vite-ignore */ PATH)) as {
      join: (...parts: string[]) => string;
      resolve: (...parts: string[]) => string;
    };
    const webSrc = existsSync(resolve("apps/web/src/index.css"))
      ? resolve("apps/web/src")
      : resolve("src");
    const indexCss = readFileSync(join(webSrc, "index.css"), "utf8");
    const documentCss = readFileSync(join(webSrc, "ui/document.css"), "utf8");

    expect(indexCss).toMatch(/--color-picture-backdrop:\s*#d4d4d8;/);
    expect(indexCss).toMatch(
      /:root\[data-theme="light"\][\s\S]*?--color-picture-backdrop:\s*transparent;/,
    );
    expect(indexCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)[\s\S]*?--color-picture-backdrop:\s*transparent;/,
    );
    expect(documentCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.b4-document\s+img:not\(\.ProseMirror-separator\)\s*\{\s*background-color:\s*transparent;/,
    );

    const id = "0".repeat(32);
    const style = document.createElement("style");
    style.textContent = documentCss;
    document.head.append(style);
    const prevTheme = document.documentElement.dataset.theme;
    const prevClass = document.documentElement.className;

    try {
      // Dark mode: embedded pictures get the neutral #d4d4d8 backdrop; ProseMirror separators do not
      document.documentElement.dataset.theme = "dark";
      document.documentElement.className = "dark";
      show(<MarkdownPreview markdown={`![Floor plan](/files/${id}/plan.svg)`} />);
      const darkImg = screen.getByAltText("Floor plan");
      const separator = document.createElement("img");
      separator.className = "ProseMirror-separator";
      darkImg.closest(".b4-document")?.append(separator);
      expect(getComputedStyle(darkImg).backgroundColor).toMatch(
        /^(#d4d4d8|rgb\(212,\s*212,\s*216\))$/i,
      );
      expect(getComputedStyle(separator).backgroundColor).not.toMatch(
        /^(#d4d4d8|rgb\(212,\s*212,\s*216\))$/i,
      );

      // Full-size picture viewer shares the theme-scoped backdrop and clears it in forced-colors mode
      fireEvent.click(screen.getByRole("button", { name: "Floor plan" }));
      const viewerImg = screen.getByRole("dialog", { name: "Floor plan" }).querySelector("img");
      expect(viewerImg?.className).toContain("not-forced-colors:bg-picture-backdrop");
      expect(viewerImg?.className).toContain("forced-colors:bg-transparent");
      cleanup();

      // Light mode: no dark-mode backdrop is applied
      document.documentElement.dataset.theme = "light";
      document.documentElement.className = "light";
      show(<MarkdownPreview markdown={`![Floor plan](/files/${id}/plan.svg)`} />);
      const lightImg = screen.getByAltText("Floor plan");
      expect(getComputedStyle(lightImg).backgroundColor).not.toMatch(
        /^(#d4d4d8|rgb\(212,\s*212,\s*216\))$/i,
      );
    } finally {
      style.remove();
      if (prevTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prevTheme;
      document.documentElement.className = prevClass;
    }
  });

  it("opens files beside the app, keeps safe links, and strips relative /api/* and unsafe hrefs", () => {
    const id = "0".repeat(32);
    const text = formatted(
      [
        `[Offer](/files/${id}/offer.pdf), [plan](/files/${id}/plan.dwg),`,
        "[section](#notes), [mail](mailto:alex@example.com), [call](tel:+1-555-0100),",
        "[export](/api/export?format=json), [cal](/api/calendar.ics), [cap](/?capture=evil),",
        "[today](/today), [proto](//attacker.example), [ftp](ftp://attacker.example/a),",
        "[scheme](http:/api/export?format=json)",
      ].join(" "),
    );
    const clickableLinks = [...text.querySelectorAll<HTMLAnchorElement>("a[href]")];
    expect(clickableLinks.map(({ textContent, target }) => [textContent, target])).toEqual([
      ["Offer", "_blank"],
      ["plan", ""],
      ["section", ""],
      ["mail", "_blank"],
      ["call", "_blank"],
    ]);
    expect(clickableLinks.map((link) => link.getAttribute("href"))).toEqual([
      `/files/${id}/offer.pdf`,
      `/files/${id}/plan.dwg`,
      "#notes",
      "mailto:alex@example.com",
      "tel:+1-555-0100",
    ]);
    expect(clickableLinks.map((link) => link.hasAttribute("download"))).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    // Disallowed relative/unsafe links are unwrapped to plain text (no <a> element at all)
    expect(text.querySelectorAll("a")).toHaveLength(5);
    for (const label of ["export", "cal", "cap", "today", "proto", "ftp", "scheme"]) {
      expect(text.textContent, label).toContain(label);
    }
  });

  it("opens pages and links without taking that for a click on the text", () => {
    const onOpenPage = vi.fn();
    const onClickText = vi.fn();
    show(
      <MarkdownPreview
        markdown="See [[Recipes#Bread]] or [this](https://example.com)."
        onOpenPage={onOpenPage}
        onClickText={onClickText}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Recipes#Bread" }));
    expect(onOpenPage).toHaveBeenCalledExactlyOnceWith("Recipes#Bread");
    fireEvent.click(screen.getByRole("link", { name: "this" }));
    expect(onClickText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(/See/));
    expect(onClickText).toHaveBeenCalledOnce();
  });

  it("shows the items it mentions, with their title where the text does not say it", async () => {
    const id = (start: string) => `${start}-0000-4000-8000-000000000000`;
    const oven = makeItem("Choose the ovens", { id: id("aaaaaaaa") });
    const baker = makeItem("Call the baker", {
      id: id("bbbbbbbb"),
      completedAt: "2026-12-21T10:00:00.000Z",
    });
    const listItems = vi
      .spyOn(api, "listItems")
      .mockImplementation(async (filter) =>
        itemPage([oven, baker].filter((item) => item.id.startsWith(filter?.idPrefix ?? "none"))),
      );
    const onOpenItem = vi.fn();
    show(
      <MarkdownPreview
        markdown={[
          "- [ ] Choose the ovens `task:aaaaaaaa`",
          "- [ ] After `task:BBBBBBBB`",
          "- [ ] And `task:cccccccc`, not `tasks:aaaaaaaa`",
        ].join("\n")}
        onOpenItem={onOpenItem}
      />,
    );

    const done = await screen.findByRole("button", { name: "Call the baker" });
    expect(done.dataset.done).toBe("");
    const short = screen.getByRole("button", { name: "Item" });
    expect(short.title).toBe("Open “Choose the ovens”");
    expect(short.dataset.done).toBeUndefined();
    fireEvent.click(short);
    expect(onOpenItem).toHaveBeenCalledExactlyOnceWith(oven.id);
    await waitFor(() => {
      const deleted = screen.getByRole<HTMLButtonElement>("button", { name: "Deleted item" });
      expect(deleted.disabled).toBe(true);
    });
    expect(screen.getByText("tasks:aaaaaaaa").tagName).toBe("CODE");
    expect(listItems).toHaveBeenCalledTimes(3);
  });

  it("renders readable b4work://item/<id> mentions with live titles, deleted embedded titles, and synced checkboxes", async () => {
    const id = (start: string) => `${start}-0000-4000-8000-000000000000`;
    const quote = makeItem("Ask for a second quote", {
      id: id("aaaaaaaa"),
      completedAt: "2026-12-21T10:00:00.000Z",
    });
    const renamed = makeItem("Order red tiles", { id: id("bbbbbbbb") });
    vi.spyOn(api, "listItems").mockImplementation(async (filter) =>
      itemPage([quote, renamed].filter((item) => item.id.startsWith(filter?.idPrefix ?? "none"))),
    );
    const onOpenItem = vi.fn();
    const onToggleItem = vi.fn();
    const onChange = vi.fn();
    show(
      <MarkdownPreview
        markdown={[
          `- [ ] Ask for a second quote [Ask for a second quote](b4work://item/${quote.id})`,
          "",
          `First [Order the tiles](b4work://item/${renamed.id}), then [Old task](b4work://item/cccccccc).`,
        ].join("\n")}
        onChange={onChange}
        onOpenItem={onOpenItem}
        onToggleItem={onToggleItem}
      />,
    );

    // Live renamed title is shown in prose (NOT collapsed to "Item"!)
    const liveRenamed = await screen.findByRole("button", { name: "Order red tiles" });
    fireEvent.click(liveRenamed);
    expect(onOpenItem).toHaveBeenCalledWith(renamed.id);

    // Deleted readable mention shows embedded title + (deleted)
    const deleted = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Old task (deleted)",
    });
    expect(deleted.disabled).toBe(true);

    // Checklist box synced to completed item even though Markdown said `- [ ]`
    const box = screen.getByRole<HTMLInputElement>("checkbox");
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    expect(onToggleItem).toHaveBeenCalledExactlyOnceWith(quote);
  });

  it("shows the beginning first with a Show all button for texts over 50,000 characters", () => {
    const onClickText = vi.fn();
    const onChange = vi.fn();
    const longMarkdown = [
      "- [ ] First task at top",
      "",
      `${"Long paragraph line with normal words. ".repeat(1_500)}`,
      "",
      "FINAL_TAIL_MARKER",
    ].join("\n");
    expect(longMarkdown.length).toBeGreaterThan(50_000);

    show(<MarkdownPreview markdown={longMarkdown} onClickText={onClickText} onChange={onChange} />);

    expect(screen.getByText("First task at top")).toBeTruthy();
    expect(screen.queryByText("FINAL_TAIL_MARKER")).toBeNull();

    // Ticking a checkbox in the truncated beginning updates the exact line in the full Markdown
    fireEvent.click(screen.getByRole("checkbox", { name: "First task at top" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      longMarkdown.replace("- [ ] First task at top", "- [x] First task at top"),
    );

    const showAllButton = screen.getByRole("button", {
      name: `Show all (${longMarkdown.length.toLocaleString("en-US")} characters)`,
    });
    fireEvent.click(showAllButton);
    expect(onClickText).not.toHaveBeenCalled();
    expect(screen.getByText("FINAL_TAIL_MARKER")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
  });

  it("opens 40,000 repetitions of _a* quickly with Show all and expands without hanging", () => {
    const adversarial = `${"_a*".repeat(40_000)}\n\nTAIL_OK`;
    const started = performance.now();
    show(<MarkdownPreview markdown={adversarial} />);
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(screen.queryByText("TAIL_OK")).toBeNull();
    const showAll = screen.getByRole("button", {
      name: `Show all (${adversarial.length.toLocaleString("en-US")} characters)`,
    });
    const expandStart = performance.now();
    fireEvent.click(showAll);
    expect(performance.now() - expandStart).toBeLessThan(1_000);
    expect(screen.getByText(/TAIL_OK/)).toBeTruthy();
  });
});

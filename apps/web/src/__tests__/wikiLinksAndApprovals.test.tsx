import type { Page, Proposal, ProposalDiffSummary } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { useOpenPage } from "../lib/useOpenPage.ts";
import { ApprovalCard } from "../modules/agents/ApprovalCard.tsx";
import { PagesScreen } from "../modules/pages/PagesView.tsx";
import { ChoosePageDialog } from "../ui/ChoosePageDialog.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { PageOrItemDialog } from "../ui/PageOrItemDialog.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let shown: ReturnType<typeof showAt>;
const openItem = vi.fn();

beforeEach(async () => {
  server = await startServer();
  window.localStorage.setItem("b4-edit-markdown", "true");
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  openItem.mockReset();
});

async function openPages(page?: Page, options?: { spaceId?: string; heading?: string }) {
  const { modules, spaces, pins } = await api.getBootstrap(TODAY);
  const space = spaces.find((entry) => entry.space.id === options?.spaceId);
  const path = space ? `/s/${space.space.slug}` : "/pages";
  const qs = new URLSearchParams();
  if (page) qs.set("page", page.id);
  if (options?.heading) qs.set("heading", options.heading);
  const url = qs.size > 0 ? `${path}?${qs.toString()}` : path;
  shown = showAt(
    url,
    <PagesScreen
      modules={space?.modules ?? modules}
      spaces={spaces}
      pins={pins ?? []}
      spaceId={options?.spaceId}
      onOpenItem={openItem}
    />,
  );
  await screen.findByRole("button", { name: "New page" });
}

/** Renders MarkdownPreview wired to the real useOpenPage + dialogs (matching item notes & daily logs). */
function WikiLinkHost(props: {
  markdown: string;
  spaceId: string | null;
  bootstrap: Awaited<ReturnType<typeof api.getBootstrap>>;
}) {
  const {
    openPageByTitle,
    pageOrItem,
    isMakingPage,
    confirmMakePage,
    confirmLinkItem,
    closePageOrItem,
    ambiguousPages,
    chooseAmbiguousPage,
    closeAmbiguousPages,
  } = useOpenPage({
    bootstrap: props.bootstrap,
    spaceId: props.spaceId,
    onOpenItem: openItem,
  });
  return (
    <>
      <MarkdownPreview markdown={props.markdown} onOpenPage={openPageByTitle.mutate} />
      <PageOrItemDialog
        choice={pageOrItem}
        spaces={props.bootstrap.spaces}
        isCreatingPage={isMakingPage}
        onMakePage={confirmMakePage}
        onLinkItem={confirmLinkItem}
        onClose={closePageOrItem}
      />
      <ChoosePageDialog
        choice={ambiguousPages}
        spaces={props.bootstrap.spaces}
        onPick={chooseAmbiguousPage}
        onClose={closeAmbiguousPages}
      />
    </>
  );
}

describe("Reliable wiki-links, duplicate disambiguation, headings (#35), and compact targeted approval cards (#140)", () => {
  it("opens an existing page from [[Title]] even when 65 newer pages mention it, without creating a duplicate", async () => {
    const house = await api.createSpace({ name: "House", template: "project" });
    const target = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Harvest plan",
        contentMd: "Keep all the long details here.",
      })
    ).page;

    for (let i = 1; i <= 65; i += 1) {
      await api.createPage({
        spaceId: house.space.id,
        title: `Log ${i}`,
        contentMd: `Referenced [[Harvest plan]] in log ${i}.`,
      });
    }

    const bootstrap = await api.getBootstrap(TODAY);
    shown = showAt(
      "/pages",
      <WikiLinkHost
        markdown="Open [[Harvest plan]] now."
        spaceId={house.space.id}
        bootstrap={bootstrap}
      />,
    );

    const link = await screen.findByRole("button", { name: "Harvest plan" });
    fireEvent.click(link);

    await waitFor(() => {
      expect(shown.history.location.href).toBe(`/pages?page=${target.id}`);
    });
    // Verify NO duplicate "Harvest plan" page was created!
    const exact = await api.listPages({ titleExact: "Harvest plan" });
    expect(exact.pages).toHaveLength(1);
    expect(exact.pages[0]?.id).toBe(target.id);
  });

  it("shows a toast with Undo when clicking a link to a genuinely missing page", async () => {
    const house = await api.createSpace({ name: "House", template: "project" });
    const bootstrap = await api.getBootstrap(TODAY);
    shown = showAt(
      "/pages",
      <WikiLinkHost
        markdown="Start [[New Orchard Note]]."
        spaceId={house.space.id}
        bootstrap={bootstrap}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "New Orchard Note" }));

    await screen.findByText(/Made the page “New Orchard Note”/);
    const created = await api.listPages({ titleExact: "New Orchard Note" });
    expect(created.pages).toHaveLength(1);

    // Click Undo in the toast to revert page creation
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(async () => {
      const afterUndo = await api.listPages({ titleExact: "New Orchard Note" });
      expect(afterUndo.pages).toHaveLength(0);
    });
  });

  it("disambiguates duplicate page titles across Spaces and resolves same-Space links directly", async () => {
    const house = await api.createSpace({ name: "House", template: "project" });
    const boat = await api.createSpace({ name: "Boat", template: "project" });
    const houseNotes = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Notes",
        contentMd: "House notes body",
      })
    ).page;
    const boatNotes = (
      await api.createPage({
        spaceId: boat.space.id,
        title: "Notes",
        contentMd: "Boat notes body",
      })
    ).page;
    const bootstrap = await api.getBootstrap(TODAY);

    // 1. Clicking [[Notes]] from outside both Spaces opens the ChoosePageDialog
    shown = showAt(
      "/pages",
      <WikiLinkHost markdown="Compare [[Notes]]." spaceId={null} bootstrap={bootstrap} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Notes" }));

    const dialog = await screen.findByRole("dialog", { name: "Which “Notes” page?" });
    expect(within(dialog).getByText("House")).toBeTruthy();
    expect(within(dialog).getByText("Boat")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /Boat/ }));
    await waitFor(() => {
      expect(shown.history.location.href).toBe(`/pages?page=${boatNotes.id}`);
    });
    cleanup();

    // 2. Clicking [[Notes#Offers]] from inside House opens House's Notes directly with heading param
    shown = showAt(
      "/pages",
      <WikiLinkHost
        markdown="Read [[Notes#Offers]]."
        spaceId={house.space.id}
        bootstrap={bootstrap}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Notes#Offers" }));

    await waitFor(() => {
      expect(shown.history.location.href).toBe(`/pages?page=${houseNotes.id}&heading=Offers`);
    });
    expect(screen.queryByRole("dialog", { name: "Which “Notes” page?" })).toBeNull();
  });

  it("suggests Space names for duplicate titles, suggests headings for [[Page#, and jumps to ?heading=", async () => {
    const house = await api.createSpace({ name: "House", template: "project" });
    const boat = await api.createSpace({ name: "Boat", template: "project" });
    const houseNotes = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Notes",
        contentMd: "# Overview\n\n## Offers\nCountered\n\n## Inspection\nPending",
      })
    ).page;
    await api.createPage({
      spaceId: boat.space.id,
      title: "Notes",
      contentMd: "# Boat Notes",
    });
    const editorPage = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Scratch",
        contentMd: "",
      })
    ).page;

    await openPages(editorPage);
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: /, as Markdown$/,
    });

    // Type [[Notes -> shows Space names next to duplicate titles
    fireEvent.change(textarea, { target: { value: "See [[Notes" } });
    textarea.setSelectionRange(11, 11);
    fireEvent.select(textarea);

    const listbox = await screen.findByRole("listbox", { name: "Pages and items" });
    await waitFor(() => {
      expect(within(listbox).getByText("House · Page")).toBeTruthy();
      expect(within(listbox).getByText("Boat · Page")).toBeTruthy();
    });

    // Type [[Notes# -> suggests headings of House's Notes and inserts [[Notes#Offers]]
    fireEvent.change(textarea, { target: { value: "See [[Notes#Off" } });
    textarea.setSelectionRange(15, 15);
    fireEvent.select(textarea);

    const offerOption = await screen.findByRole("option", { name: /Offers/ });
    fireEvent.click(offerOption);
    expect(textarea.value).toBe("See [[Notes#Offers]] ");
    cleanup();

    // Opening a page with ?heading=Offers jumps the cursor to ## Offers and clears ?heading=
    await openPages(houseNotes, { heading: "Offers" });
    const notesBox = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: /, as Markdown$/,
    });
    await waitFor(() => {
      expect(notesBox.selectionStart).toBe(houseNotes.contentMd.indexOf("## Offers"));
      expect(shown.history.location.href).toBe(`/pages?page=${houseNotes.id}`);
    });
  });

  it("opens an existing page in an archived Space from [[Title]] without duplicating it, prefers active Spaces on ties, and resolves [[Archived Page# headings", async () => {
    const house = await api.createSpace({ name: "House", template: "project" });
    const boat = await api.createSpace({ name: "Boat", template: "project" });
    const oldBarn = await api.createSpace({ name: "Old Barn", template: "project" });

    const barnSpec = (
      await api.createPage({
        spaceId: oldBarn.space.id,
        title: "Barn Spec",
        contentMd: "# Barn Spec\n\n## Timber\nOak beams\n\n## Roof\nCedar shakes",
      })
    ).page;
    const activeNotes = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Shared Notes",
        contentMd: "Active house notes",
      })
    ).page;
    await api.createPage({
      spaceId: oldBarn.space.id,
      title: "Shared Notes",
      contentMd: "Archived barn notes",
    });
    const editorPage = (
      await api.createPage({
        spaceId: house.space.id,
        title: "Scratch",
        contentMd: "",
      })
    ).page;

    await api.updateSpace(oldBarn.space.id, { archivedAt: "2026-12-22T12:00:00.000Z" });
    const bootstrap = await api.getBootstrap(TODAY);

    // 1. Clicking [[Barn Spec]] opens the archived Space's existing page and creates NO duplicate
    shown = showAt(
      "/pages",
      <WikiLinkHost
        markdown="Reference [[Barn Spec]] for beam dimensions."
        spaceId={house.space.id}
        bootstrap={bootstrap}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Barn Spec" }));
    await waitFor(() => {
      expect(shown.history.location.href).toBe(`/pages?page=${barnSpec.id}`);
    });
    expect((await api.listPages({ titleExact: "Barn Spec" })).pages.map((p) => p.id)).toEqual([
      barnSpec.id,
    ]);
    cleanup();

    // 2. Clicking [[Shared Notes]] from Boat prefers the active Space (House) over archived Old Barn
    shown = showAt(
      "/pages",
      <WikiLinkHost
        markdown="See [[Shared Notes]]."
        spaceId={boat.space.id}
        bootstrap={bootstrap}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Shared Notes" }));
    await waitFor(() => {
      expect(shown.history.location.href).toBe(`/pages?page=${activeNotes.id}`);
    });
    expect(screen.queryByRole("dialog", { name: "Which “Shared Notes” page?" })).toBeNull();
    cleanup();

    // 3. Typing [[Barn Spec# in the editor resolves headings from the archived Space page
    await openPages(editorPage);
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: /, as Markdown$/,
    });
    fireEvent.change(textarea, { target: { value: "See [[Barn Spec#Tim" } });
    textarea.setSelectionRange(19, 19);
    fireEvent.select(textarea);

    const timberOption = await screen.findByRole("option", { name: /Timber/ });
    fireEvent.click(timberOption);
    expect(textarea.value).toBe("See [[Barn Spec#Timber]] ");
  });

  it("scrolls to matching headings when clicking in-page #anchor links in MarkdownPreview", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    shown = showAt(
      "/pages",
      <MarkdownPreview
        markdown={"Jump to [Costs](#costs) or [Missing](#missing).\n\n## Costs\nDetails here."}
      />,
    );

    fireEvent.click(await screen.findByRole("link", { name: "Costs" }));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("link", { name: "Missing" }));
    await screen.findByText(/No heading “missing” here/);
  });

  it("keeps targeted find/replaceWith ApprovalCard compact without auto-expanding raw payload", async () => {
    const request: Proposal = {
      id: "prop-1",
      spaceId: null,
      threadId: null,
      kind: "command",
      commandId: "pages.update",
      title: "Update offer line",
      payload: {
        id: "page-1",
        find: "- 2201 Pine Ave — waiting for a very long response from the seller",
        replaceWith: "- 2201 Pine Ave — countered at $305k with inspection contingency",
      },
      status: "pending",
      requestedBy: "claude-code",
      resolvedBy: null,
      idempotencyKey: null,
      tainted: false,
      result: null,
      error: null,
      createdAt: "2026-12-22T12:00:00.000Z",
      resolvedAt: null,
    };
    const diff: ProposalDiffSummary = {
      entityType: "page",
      entityId: "page-1",
      entityTitle: "Offers",
      action: "update",
      fields: [],
      textDiffs: [
        {
          field: "contentMd",
          label: "Content",
          summary: "1 line changed",
          before: "- 2201 Pine Ave — waiting for a very long response from the seller",
          after: "- 2201 Pine Ave — countered at $305k with inspection contingency",
        },
      ],
    };

    shown = showAt(
      "/agents",
      <ApprovalCard
        request={request}
        diff={diff}
        disabled={false}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onAskAgain={vi.fn()}
        onOpenItem={vi.fn()}
        onOpenPage={vi.fn()}
      />,
    );

    // Compact card shows the line diff and keeps "Show everything" collapsed
    await screen.findByText(/1 line changed/);
    const toggle = screen.getByRole("button", { name: /Show everything/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

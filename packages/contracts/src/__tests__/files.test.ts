import { describe, expect, it } from "vitest";
import { fileMarkdown, isPicture, readFileAddress, shownType } from "../files.ts";

const ID = "3fa9c2e17b04d8153fa9c2e17b04d815";

describe("Addresses of files", () => {
  it("tells which file is meant, whoever wrote the address", () => {
    expect(readFileAddress(`/files/${ID}/offer.pdf`)).toEqual({ id: ID, name: "offer.pdf" });
    expect(readFileAddress(`/files/${ID}/übersicht.pdf`)?.name).toBe("übersicht.pdf");
    expect(readFileAddress(`/files/${ID}/%C3%BCbersicht.pdf`)?.name).toBe("übersicht.pdf");
    expect(readFileAddress(`/files/${ID}/100%.pdf`)?.name).toBe("100%.pdf");
  });

  it("takes nothing else for one", () => {
    for (const address of [
      `https://example.com/files/${ID}/offer.pdf`,
      `//files/${ID}/offer.pdf`,
      `/files/${ID}`,
      `/files/${ID}/`,
      `/files/${ID}/../state.sqlite`,
      `/files/${ID}/..`,
      `/files/${ID}/.`,
      `/files/${ID}/%2e%2e`,
      `/files/${ID}/..%2f..%2fapi%2fexport`,
      `/files/${ID}/a%5cb.png`,
      `/files/${ID}/a/b.pdf`,
      `/files/${ID}/plan.png?format=json`,
      `/files/${ID}/plan.png#part`,
      `/files/${ID.toUpperCase()}/offer.pdf`,
      `/files/${ID.slice(1)}/offer.pdf`,
      "/files/../../../../etc/passwd",
      "/files/../api/export?format=json",
      "/api/export?format=json",
      "",
    ]) {
      expect(readFileAddress(address), address).toBeNull();
    }
  });

  it("knows what a browser can show", () => {
    expect(shownType("Photo.JPG")).toBe("image/jpeg");
    expect(shownType(`/files/${ID}/offer.pdf`)).toBe("application/pdf");
    expect(shownType("page.html")).toBeNull();
    expect(shownType("archive.tar.gz")).toBeNull();
    expect(shownType("README")).toBeNull();
    expect(isPicture("logo.svg")).toBe(true);
    expect(isPicture("offer.pdf")).toBe(false);
  });
});

describe("Files in Markdown", () => {
  const markdownFor = (name: string, ending: string) =>
    fileMarkdown({ name, address: `/files/${ID}/x${ending}` });

  it("shows pictures and links to everything else", () => {
    expect(markdownFor("Login page.png", ".png")).toBe(`![Login page](/files/${ID}/x.png)`);
    expect(markdownFor("Offer.pdf", ".pdf")).toBe(`[Offer.pdf](/files/${ID}/x.pdf)`);
    expect(markdownFor("", ".png")).toBe(`![](/files/${ID}/x.png)`);
  });

  it("keeps the signs in a name from meaning something", () => {
    expect(markdownFor("Offer [final] *v2*.pdf", ".pdf")).toBe(
      `[Offer \\[final\\] \\*v2\\*.pdf](/files/${ID}/x.pdf)`,
    );
    // Within a word, this sign means nothing, and it is common
    expect(markdownFor("offer_final_v2.pdf", ".pdf")).toBe(
      `[offer_final_v2.pdf](/files/${ID}/x.pdf)`,
    );
    expect(markdownFor("_draft_.pdf", ".pdf")).toBe(`[\\_draft\\_.pdf](/files/${ID}/x.pdf)`);
  });
});

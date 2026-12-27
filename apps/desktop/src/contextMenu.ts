import { type BrowserWindow, Menu, type MenuItemConstructorOptions, clipboard } from "electron";

/** What a right-click offers in a browser, as far as it makes sense here. */
export function addContextMenu(win: BrowserWindow): void {
  const { webContents: contents } = win;
  contents.on("context-menu", (_event, params) => {
    const { dictionarySuggestions, frame, isEditable, linkURL, misspelledWord, selectionText } =
      params;
    const groups: MenuItemConstructorOptions[][] = [
      misspelledWord
        ? [
            ...dictionarySuggestions.map((word) => ({
              label: word,
              click: () => contents.replaceMisspelling(word),
            })),
            {
              label: "Learn Spelling",
              click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord),
            },
          ]
        : [],
      linkURL ? [{ label: "Copy Link", click: () => clipboard.writeText(linkURL) }] : [],
      params.mediaType === "image"
        ? [
            { label: "Copy Picture", click: () => contents.copyImageAt(params.x, params.y) },
            { label: "Save Picture…", click: () => contents.downloadURL(params.srcURL) },
          ]
        : [],
      isEditable
        ? [{ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }]
        : selectionText.trim()
          ? [{ role: "copy" }]
          : [],
    ];
    const items = groups
      .filter((group) => group.length > 0)
      .flatMap((group, index): MenuItemConstructorOptions[] =>
        index === 0 ? group : [{ type: "separator" }, ...group],
      );
    if (items.length === 0) return;
    Menu.buildFromTemplate(items).popup({ window: win, frame: frame ?? undefined });
  });
}

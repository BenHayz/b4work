import type { Space, SpaceItemTemplate } from "@b4work/contracts";

/** The templates of a Space for new items. They are part of its settings, which can hold anything. */
export function readItemTemplates(space: Pick<Space, "settings">): SpaceItemTemplate[] {
  const templates = space.settings.itemTemplates;
  if (!Array.isArray(templates)) return [];
  return templates.filter(
    (template): template is SpaceItemTemplate =>
      typeof template?.id === "string" &&
      typeof template.name === "string" &&
      typeof template.title === "string",
  );
}

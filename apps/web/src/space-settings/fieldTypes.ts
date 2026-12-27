import type { FieldType } from "@b4work/contracts";

/** What a custom field can hold, in the words that people read. */
export const FIELD_TYPES: ReadonlyArray<{ type: FieldType; name: string }> = [
  { type: "text", name: "Text" },
  { type: "number", name: "Number" },
  { type: "select", name: "Choice" },
  { type: "date", name: "Day" },
  { type: "checkbox", name: "Checkbox" },
  { type: "url", name: "Link" },
  { type: "rating", name: "Stars" },
];

/** The colors that people can pick, by name. */
export const COLORS: ReadonlyArray<{ value: string; name: string }> = [
  { value: "#ef4444", name: "Red" },
  { value: "#f59e0b", name: "Orange" },
  { value: "#10b981", name: "Green" },
  { value: "#06b6d4", name: "Turquoise" },
  { value: "#3b82f6", name: "Blue" },
  { value: "#6366f1", name: "Indigo" },
  { value: "#8b5cf6", name: "Purple" },
  { value: "#ec4899", name: "Pink" },
  { value: "#64748b", name: "Gray" },
];

/** What B4Work picks from when nobody chose a color. */
export const LABEL_COLOR_PALETTE = [
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
  "#06b6d4",
  "#8b5cf6",
  "#64748b",
] as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function normalizeLabelName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").normalize("NFC").toLowerCase();
}

export function isValidHexColor(color: string): boolean {
  return HEX_COLOR_RE.test(color.trim());
}

export function sanitizeLabelColor(color: string | undefined | null): string {
  if (color && HEX_COLOR_RE.test(color.trim())) {
    return color.trim().toLowerCase();
  }
  return LABEL_COLOR_PALETTE[0];
}

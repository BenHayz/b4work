import { cleanLine, cleanText, type FieldDefinition, isDateKey } from "@b4work/contracts";
import type { CoreContext } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { isStashedFieldKey } from "./mappers.ts";
import { listFieldDefinitions } from "./spaces.ts";

const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OR = new Intl.ListFormat("en", { type: "disjunction" });
const MAX_OPTION_CHOICES = 60;

/** Matches option names the same way MCP does ("In Progress" and "in_progress" are equal). */
function normalizeOptionKey(value: string): string {
  return cleanLine(value)
    .toLowerCase()
    .replace(/[\s_-]+/g, " ");
}

function formatInvalidSelectOption(
  label: string,
  given: string,
  options: readonly string[],
): string {
  const all = [...new Set(options)];
  const choices =
    all.length > MAX_OPTION_CHOICES
      ? [...all.slice(0, MAX_OPTION_CHOICES), `one of ${all.length - MAX_OPTION_CHOICES} more`]
      : all;
  const advice = choices.length > 0 ? `Use ${OR.format(choices)}.` : "There are none yet.";
  return `There is no option called "${given}" for "${label}". ${advice}`;
}

/**
 * Validates and normalizes a single custom field value against its Space field definition.
 * `null` is always allowed (clears the field). Throws `B4WorkError("VALIDATION", ...)` on mismatch.
 */
export function validateCustomFieldValue(
  def: Pick<FieldDefinition, "label" | "type" | "options">,
  value: unknown,
): unknown {
  if (value === null) return null;
  switch (def.type) {
    case "checkbox":
      if (typeof value === "boolean") return value;
      throw new B4WorkError("VALIDATION", `"${def.label}" is true or false.`);
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) return value;
      throw new B4WorkError("VALIDATION", `"${def.label}" is a number.`);
    case "rating":
      if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5) {
        return value;
      }
      throw new B4WorkError("VALIDATION", `"${def.label}" is a number from 1 to 5.`);
    case "date":
      if (isDateKey(value)) return value;
      throw new B4WorkError("VALIDATION", `"${def.label}" is a date, such as 2026-12-24.`);
    case "select": {
      if (typeof value !== "string") {
        throw new B4WorkError(
          "VALIDATION",
          formatInvalidSelectOption(def.label, String(value), def.options),
        );
      }
      if (def.options.includes(value)) return value;
      const wantedKey = normalizeOptionKey(value);
      const matched = def.options.find((entry) => normalizeOptionKey(entry) === wantedKey);
      if (matched !== undefined) return matched;
      throw new B4WorkError("VALIDATION", formatInvalidSelectOption(def.label, value, def.options));
    }
    case "url":
      if (typeof value === "string") return cleanLine(value);
      throw new B4WorkError("VALIDATION", `"${def.label}" is a text.`);
    default:
      if (typeof value === "string") return cleanText(value);
      throw new B4WorkError("VALIDATION", `"${def.label}" is a text.`);
  }
}

/**
 * Validates incoming custom field key/value pairs against a Space's active field definitions.
 * - `null` values pass through (or are omitted when `omitNulls: true`).
 * - Stashed cross-Space keys (`~<spaceId>:<key>`) and keys without an active definition are kept untouched.
 * - Keys matching an active definition are strictly type-checked and canonicalized via `validateCustomFieldValue`.
 */
export function validateCustomFieldValuesForDefinitions(
  defs: readonly FieldDefinition[],
  rawFields: Record<string, unknown>,
  options: { omitNulls?: boolean } = {},
): Record<string, unknown> {
  const defsByKey = new Map(defs.map((def) => [def.key, def]));
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (FORBIDDEN_FIELD_KEYS.has(key)) {
      throw new B4WorkError("VALIDATION", "That custom field key isn't allowed.");
    }
    if (value === undefined) continue;
    if (value === null) {
      if (!options.omitNulls) normalized[key] = null;
      continue;
    }
    if (isStashedFieldKey(key)) {
      normalized[key] = value;
      continue;
    }
    const def = defsByKey.get(key);
    normalized[key] = def ? validateCustomFieldValue(def, value) : value;
  }
  return normalized;
}

export function validateCustomFieldValues(
  ctx: CoreContext,
  spaceId: string | null,
  rawFields: Record<string, unknown>,
  options: { omitNulls?: boolean } = {},
): Record<string, unknown> {
  const defs = spaceId !== null ? listFieldDefinitions(ctx, spaceId) : [];
  return validateCustomFieldValuesForDefinitions(defs, rawFields, options);
}

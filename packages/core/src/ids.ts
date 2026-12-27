import { randomUUID } from "node:crypto";
import { B4WorkError } from "./errors.ts";

export const EXPLICIT_ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidExplicitEntityId(id: unknown): id is string {
  return typeof id === "string" && EXPLICIT_ENTITY_ID_RE.test(id.trim());
}

/**
 * Uses a caller-supplied ID when valid and free in the target table (preserving original IDs on
 * import), or falls back to a fresh UUID when omitted.
 */
export function resolveEntityId(
  explicitId: string | undefined,
  exists: (id: string) => boolean,
  entityLabel: string,
): string {
  if (explicitId === undefined) return randomUUID();
  const trimmed = explicitId.trim();
  if (!EXPLICIT_ENTITY_ID_RE.test(trimmed)) {
    throw new B4WorkError("VALIDATION", `Invalid ${entityLabel} id: ${explicitId}`);
  }
  if (exists(trimmed)) {
    const article = /^[aeiou]/i.test(entityLabel) ? "An" : "A";
    throw new B4WorkError(
      "CONFLICT",
      `${article} ${entityLabel} already exists with id: ${trimmed}`,
    );
  }
  return trimmed;
}

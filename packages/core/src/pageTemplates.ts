import { randomUUID } from "node:crypto";
import {
  type CreateUserPageTemplateInput,
  MAX_USER_PAGE_TEMPLATES,
  MAX_USER_PAGE_TEMPLATES_TOTAL_BYTES,
  type UpdateUserPageTemplateInput,
  type UserPageTemplate,
  UserPageTemplateSchema,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { FIELD_LABELS } from "./fieldChanges.ts";
import { deepEqual, safeJsonParse } from "./mappers.ts";

const PAGE_TEMPLATES_STATE_KEY = "page_templates";

function assertHumanActor(options: MutationOptions): void {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can manage page templates");
  }
}

function loadRawUserPageTemplates(ctx: CoreContext): UserPageTemplate[] {
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = ?")
    .get(PAGE_TEMPLATES_STATE_KEY) as { value_json: string } | undefined;
  if (!row) return [];

  const parsed = safeJsonParse<unknown>(row.value_json, []);
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const out: UserPageTemplate[] = [];
  for (const item of parsed) {
    const res = UserPageTemplateSchema.safeParse(item);
    if (!res.success || seen.has(res.data.id)) continue;
    seen.add(res.data.id);
    out.push(res.data);
  }
  return out;
}

function saveRawUserPageTemplates(ctx: CoreContext, templates: readonly UserPageTemplate[]): void {
  const serialized = JSON.stringify(templates);
  if (Buffer.byteLength(serialized, "utf8") > MAX_USER_PAGE_TEMPLATES_TOTAL_BYTES) {
    throw new B4WorkError(
      "VALIDATION",
      `Total saved page templates size exceeds the ${Math.round(MAX_USER_PAGE_TEMPLATES_TOTAL_BYTES / 1024)} KiB limit`,
    );
  }
  const now = ctx.nowIso();
  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(PAGE_TEMPLATES_STATE_KEY, serialized, now);
}

export function listUserPageTemplates(ctx: CoreContext): UserPageTemplate[] {
  ctx.assertModuleEnabled("pages");
  return loadRawUserPageTemplates(ctx);
}

export function listAllUserPageTemplatesForExport(ctx: CoreContext): UserPageTemplate[] {
  return loadRawUserPageTemplates(ctx);
}

export const PAGE_TEMPLATE_PATCH_KEYS = ["name", "description", "icon", "contentMd"] as const;

export function getUserPageTemplateRaw(ctx: CoreContext, id: string): UserPageTemplate | null {
  return loadRawUserPageTemplates(ctx).find((t) => t.id === id) ?? null;
}

export function getUserPageTemplate(ctx: CoreContext, id: string): UserPageTemplate | null {
  ctx.assertModuleEnabled("pages");
  return loadRawUserPageTemplates(ctx).find((t) => t.id === id) ?? null;
}

export function createUserPageTemplate(
  ctx: CoreContext,
  input: CreateUserPageTemplateInput,
  options: MutationOptions = {},
): UserPageTemplate {
  assertHumanActor(options);
  ctx.assertModuleEnabled("pages");

  return ctx.conn.transaction(() => {
    const existing = loadRawUserPageTemplates(ctx);
    if (existing.length >= MAX_USER_PAGE_TEMPLATES) {
      throw new B4WorkError(
        "VALIDATION",
        `Maximum of ${MAX_USER_PAGE_TEMPLATES} custom page templates reached. Delete one first.`,
      );
    }
    const trimmedName = input.name.trim();
    const normName = trimmedName.toLowerCase();
    if (existing.some((t) => t.name.trim().toLowerCase() === normName)) {
      throw new B4WorkError("CONFLICT", `A page template named "${trimmedName}" already exists`);
    }

    const now = ctx.nowIso();
    const parsed = UserPageTemplateSchema.safeParse({
      id: randomUUID(),
      name: trimmedName,
      description: input.description?.trim() ?? "",
      icon: input.icon ?? "file-text",
      contentMd: input.contentMd,
      createdAt: now,
      updatedAt: now,
    });
    if (!parsed.success) {
      throw new B4WorkError(
        "VALIDATION",
        parsed.error.issues[0]?.message ?? "Invalid page template",
      );
    }
    const template = parsed.data;
    saveRawUserPageTemplates(ctx, [...existing, template]);

    ctx.recordEvent({
      options,
      action: "page_template.created",
      entityType: "page_template",
      entityId: template.id,
      summary: `Saved page template "${template.name}"`,
      patchBefore: null,
      patchAfter: template as unknown as Record<string, unknown>,
    });

    return template;
  });
}

export function updateUserPageTemplate(
  ctx: CoreContext,
  id: string,
  patch: UpdateUserPageTemplateInput,
  options: MutationOptions = {},
): UserPageTemplate {
  assertHumanActor(options);
  ctx.assertModuleEnabled("pages");

  return ctx.conn.transaction(() => {
    const existing = loadRawUserPageTemplates(ctx);
    const current = existing.find((t) => t.id === id);
    if (!current) {
      throw new B4WorkError("NOT_FOUND", `Page template not found: ${id}`);
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    const nextDescription =
      patch.description !== undefined ? patch.description.trim() : current.description;
    const nextIcon = patch.icon !== undefined ? patch.icon : current.icon;
    const nextContentMd = patch.contentMd !== undefined ? patch.contentMd : current.contentMd;

    const normNext = nextName.toLowerCase();
    if (existing.some((t) => t.id !== id && t.name.trim().toLowerCase() === normNext)) {
      throw new B4WorkError("CONFLICT", `A page template named "${nextName}" already exists`);
    }

    if (
      nextName === current.name &&
      nextDescription === current.description &&
      nextIcon === current.icon &&
      nextContentMd === current.contentMd
    ) {
      return current;
    }

    const parsed = UserPageTemplateSchema.safeParse({
      ...current,
      name: nextName,
      description: nextDescription,
      icon: nextIcon,
      contentMd: nextContentMd,
      updatedAt: ctx.nowIso(),
    });
    if (!parsed.success) {
      throw new B4WorkError(
        "VALIDATION",
        parsed.error.issues[0]?.message ?? "Invalid page template update",
      );
    }
    const updated = parsed.data;
    saveRawUserPageTemplates(
      ctx,
      existing.map((t) => (t.id === id ? updated : t)),
    );

    ctx.recordEvent({
      options,
      action: "page_template.updated",
      entityType: "page_template",
      entityId: updated.id,
      summary: options.eventSummary ?? `Updated page template "${updated.name}"`,
      patchBefore: current as unknown as Record<string, unknown>,
      patchAfter: updated as unknown as Record<string, unknown>,
    });

    return updated;
  });
}

export function deleteUserPageTemplate(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): boolean {
  assertHumanActor(options);
  ctx.assertModuleEnabled("pages");

  return ctx.conn.transaction(() => {
    const existing = loadRawUserPageTemplates(ctx);
    const target = existing.find((t) => t.id === id);
    if (!target) {
      throw new B4WorkError("NOT_FOUND", `Page template not found: ${id}`);
    }

    saveRawUserPageTemplates(
      ctx,
      existing.filter((t) => t.id !== id),
    );

    ctx.recordEvent({
      options,
      action: "page_template.deleted",
      entityType: "page_template",
      entityId: target.id,
      summary: `Deleted page template "${target.name}"`,
      patchBefore: target as unknown as Record<string, unknown>,
      patchAfter: null,
    });

    return true;
  });
}

function assertPageTemplateMatchesExpected(
  current: UserPageTemplate,
  expected: Record<string, unknown>,
): void {
  for (const key of PAGE_TEMPLATE_PATCH_KEYS) {
    if (key in expected && !deepEqual(current[key], expected[key])) {
      const fieldName = FIELD_LABELS[key] ?? key;
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: "${fieldName}" on page template "${current.name}" was changed again later. Undo that first.`,
        { field: key, entityTitle: current.name },
      );
    }
  }
}

export function applyPageTemplatePatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  const existing = loadRawUserPageTemplates(ctx);
  const current = existing.find((t) => t.id === id) ?? null;

  if (action === "page_template.created" || (action === "event.undone" && patchBefore === null)) {
    if (!current) {
      throw new B4WorkError(
        "CONFLICT",
        "That page template was already deleted, so there is nothing to undo.",
      );
    }
    if (patchAfter) {
      assertPageTemplateMatchesExpected(current, patchAfter);
    }
    saveRawUserPageTemplates(
      ctx,
      existing.filter((t) => t.id !== id),
    );
    return;
  }

  if (patchBefore) {
    if (patchAfter !== null) {
      if (!current) {
        throw new B4WorkError(
          "CONFLICT",
          "Can't undo this change because the page template was deleted later. Undo its deletion first.",
        );
      }
      assertPageTemplateMatchesExpected(current, patchAfter);
      const fullParsed = UserPageTemplateSchema.safeParse(patchBefore);
      const parsed = fullParsed.success
        ? fullParsed
        : (() => {
            const candidate: Record<string, unknown> = { ...current, updatedAt: ctx.nowIso() };
            for (const key of PAGE_TEMPLATE_PATCH_KEYS) {
              if (key in patchBefore) {
                candidate[key] = patchBefore[key];
              }
            }
            return UserPageTemplateSchema.safeParse(candidate);
          })();
      if (!parsed.success) {
        throw new B4WorkError(
          "VALIDATION",
          "Can't undo this because the previous page template couldn't be read.",
        );
      }
      const restored = parsed.data;
      const normRestoredName = restored.name.trim().toLowerCase();
      if (existing.some((t) => t.id !== id && t.name.trim().toLowerCase() === normRestoredName)) {
        throw new B4WorkError(
          "CONFLICT",
          `Can't undo this: there is already a page template named "${restored.name}". Rename or delete it first.`,
        );
      }
      saveRawUserPageTemplates(
        ctx,
        existing.map((t) => (t.id === id ? restored : t)),
      );
      return;
    }

    const parsed = UserPageTemplateSchema.safeParse(patchBefore);
    if (!parsed.success) {
      throw new B4WorkError(
        "VALIDATION",
        "Can't undo this because the previous page template couldn't be read.",
      );
    }
    const restored = parsed.data;
    const normRestoredName = restored.name.trim().toLowerCase();

    if (current) {
      throw new B4WorkError(
        "CONFLICT",
        "That page template is already there, so there is nothing to undo.",
      );
    }
    if (existing.length >= MAX_USER_PAGE_TEMPLATES) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put this page template back: you already have ${MAX_USER_PAGE_TEMPLATES} templates. Delete one first.`,
      );
    }
    if (existing.some((t) => t.name.trim().toLowerCase() === normRestoredName)) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put this page template back: there is already a template named "${restored.name}". Rename or delete it first.`,
      );
    }
    saveRawUserPageTemplates(ctx, [...existing, restored]);
    return;
  }

  if (patchAfter === null) {
    if (!current) {
      throw new B4WorkError(
        "CONFLICT",
        "That page template was already deleted, so there is nothing to undo.",
      );
    }
    saveRawUserPageTemplates(
      ctx,
      existing.filter((t) => t.id !== id),
    );
  }
}

import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  DateKeySchema,
  type DaySlot,
  DaySlotSchema,
  ITEM_LINK_KINDS,
  type Item,
  type ItemLink,
  type ItemLinkKind,
  type ItemPriority,
  ItemPrioritySchema,
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINKS,
  normalizeDueAtToDayIso,
  normalizeStartTime,
  type Page,
  readItemLinks,
  readItemStartTime,
  type UpdateItemInput,
  type VaultMirrorConflict,
  type VaultMirrorExportResult,
  type VaultMirrorImportResult,
  validateItemLinkUrl,
  type WaitingOn,
  WaitingOnSchema,
} from "@b4work/contracts";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import { B4WorkError, isB4WorkError } from "./errors.ts";
import { COPIES, FolderFiles, FolderFilesSchema, type KnownFolderFiles } from "./mirrorFiles.ts";
import {
  assertInsideRoot,
  assertNoSymlinkSegments,
  MAX_MIRROR_FILE_BYTES,
  readMirrorFileSafe,
  translateFolderFsError,
  validateMirrorExportDir,
  validateMirrorImportDir,
  wrapFolderFsError,
  writeMirrorFileAtomic,
} from "./mirrorPaths.ts";

const MANIFEST_FILENAME = ".b4work-mirror.json";
const INDEX_FILENAME = "B4WORK_INDEX.md";
const MAX_NEW_PAGE_BYTES = 200 * 1024;
const MAX_NEW_MIRROR_PAGES = 500;
const MAX_MIRROR_DEPTH = 8;
const MAX_MIRROR_FILES = 5000;
const EXPLICIT_ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CURRENT_FM_VERSION = 6 as const;

interface MirrorManifestEntry {
  id: string;
  entityType: "page" | "item";
  dbVersion: number;
  sha256: string;
  /** v2 adds due_at & waiting_note; v3 adds estimate_min & day_slot; v4 adds b4work_links; v5 adds b4work_project; v6 adds start_time; omitted on older manifests so upgrades never wipe newer fields! */
  fmVersion?: 2 | 3 | 4 | 5 | 6;
}

interface MirrorManifest {
  version: 1;
  files: Record<string, MirrorManifestEntry>;
  /** Pictures and other files that the texts point to */
  attachments: KnownFolderFiles;
}

function emptyManifest(): MirrorManifest {
  return { version: 1, files: {}, attachments: {} };
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function toPosixPath(path: string): string {
  return path.split(sep).join("/");
}

function fromPosixPath(path: string): string {
  return sep === "/" ? path : path.split("/").join(sep);
}

function buildOnlySet(onlyFiles?: readonly string[]): Set<string> | null {
  if (!onlyFiles) return null;
  const set = new Set<string>();
  for (const rel of onlyFiles) {
    set.add(rel);
    set.add(toPosixPath(rel));
  }
  return set;
}

function matchesOnlySet(onlySet: Set<string>, rel: string): boolean {
  return onlySet.has(rel) || onlySet.has(toPosixPath(rel));
}

function deleteManifestKey(filesMap: Record<string, MirrorManifestEntry>, relPath: string): void {
  const targetPosix = toPosixPath(relPath);
  for (const key of Object.keys(filesMap)) {
    if (key === relPath || toPosixPath(key) === targetPosix) {
      delete filesMap[key];
    }
  }
}

interface KnownMirrorEntry {
  entityType: "page" | "item";
  entityId: string;
  relPathPosix: string;
  contentHash: string;
  entityVersion: number;
  ownedByExport: boolean;
  source: "local_db" | "manifest_bridge";
}

interface MirrorStateUpsert {
  entityType: "page" | "item";
  entityId: string;
  relPathPosix: string;
  contentHash: string;
  entityVersion: number;
  ownedByExport: boolean;
}

type EntityDbStatus =
  | { kind: "missing" }
  | { kind: "active"; version: number; title: string; body: string }
  | { kind: "deleted_or_archived"; version: number };

interface MirrorBaseline {
  folderKey: string;
  hasLocalState: boolean;
  knownByEntityKey: Map<string, KnownMirrorEntry>;
  knownByRelPosix: Map<string, KnownMirrorEntry>;
  bridgeEntries: MirrorStateUpsert[];
}

function createEntityStatusLookup(
  core: B4WorkCore,
): (entityType: "page" | "item", entityId: string) => EntityDbStatus {
  const cache = new Map<string, EntityDbStatus>();
  const pageStmt = core.conn.db.prepare(
    `SELECT p.version, p.title, p.content_md, p.deleted_at, p.space_id,
            s.id AS existing_space_id, s.deleted_at AS space_deleted_at
     FROM pages p
     LEFT JOIN spaces s ON s.id = p.space_id
     WHERE p.id = ?`,
  );
  const itemStmt = core.conn.db.prepare(
    `SELECT i.version, i.title, i.description, i.deleted_at, i.archived_at, i.space_id,
            s.id AS existing_space_id, s.deleted_at AS space_deleted_at
     FROM items i
     LEFT JOIN spaces s ON s.id = i.space_id
     WHERE i.id = ?`,
  );
  return (entityType, entityId) => {
    const key = `${entityType}:${entityId}`;
    const cached = cache.get(key);
    if (cached) return cached;
    let result: EntityDbStatus;
    if (entityType === "page") {
      const row = pageStmt.get(entityId) as
        | {
            version: number;
            title: string;
            content_md: string;
            deleted_at: string | null;
            space_id: string | null;
            existing_space_id: string | null;
            space_deleted_at: string | null;
          }
        | undefined;
      if (!row) {
        result = { kind: "missing" };
      } else if (
        row.deleted_at !== null ||
        (row.space_id !== null && (row.existing_space_id === null || row.space_deleted_at !== null))
      ) {
        result = { kind: "deleted_or_archived", version: row.version };
      } else {
        result = {
          kind: "active",
          version: row.version,
          title: row.title,
          body: row.content_md,
        };
      }
    } else {
      const row = itemStmt.get(entityId) as
        | {
            version: number;
            title: string;
            description: string;
            deleted_at: string | null;
            archived_at: string | null;
            space_id: string | null;
            existing_space_id: string | null;
            space_deleted_at: string | null;
          }
        | undefined;
      if (!row) {
        result = { kind: "missing" };
      } else if (
        row.deleted_at !== null ||
        row.archived_at !== null ||
        (row.space_id !== null && (row.existing_space_id === null || row.space_deleted_at !== null))
      ) {
        result = { kind: "deleted_or_archived", version: row.version };
      } else {
        result = {
          kind: "active",
          version: row.version,
          title: row.title,
          body: row.description,
        };
      }
    }
    cache.set(key, result);
    return result;
  };
}

function loadKnownMirrorBaseline(
  core: B4WorkCore,
  root: string,
  manifest: MirrorManifest,
  files: FolderFiles,
  getEntityStatus: (entityType: "page" | "item", entityId: string) => EntityDbStatus,
): MirrorBaseline {
  const folderKey = resolve(root);
  const rows = core.conn.db
    .prepare(
      `SELECT entity_type, entity_id, rel_path, content_hash, entity_version, owned_by_export
       FROM mirror_state
       WHERE folder_path = ?`,
    )
    .all(folderKey) as Array<{
    entity_type: "page" | "item";
    entity_id: string;
    rel_path: string;
    content_hash: string;
    entity_version: number;
    owned_by_export: number;
  }>;

  const knownByEntityKey = new Map<string, KnownMirrorEntry>();
  const knownByRelPosix = new Map<string, KnownMirrorEntry>();

  if (rows.length > 0) {
    for (const row of rows) {
      const entry: KnownMirrorEntry = {
        entityType: row.entity_type,
        entityId: row.entity_id,
        relPathPosix: toPosixPath(row.rel_path),
        contentHash: row.content_hash,
        entityVersion: row.entity_version,
        ownedByExport: row.owned_by_export !== 0,
        source: "local_db",
      };
      knownByEntityKey.set(`${entry.entityType}:${entry.entityId}`, entry);
      knownByRelPosix.set(entry.relPathPosix, entry);
    }
    return {
      folderKey,
      hasLocalState: true,
      knownByEntityKey,
      knownByRelPosix,
      bridgeEntries: [],
    };
  }

  // First run after upgrading from <=1.7.0 (no local mirror_state for this folder yet):
  // fall back to `.b4work-mirror.json` ONLY for files whose page or item exists in THIS B4Work
  // with `dbVersion >= manifestEntry.dbVersion` (and never for another B4Work's divergent same-version file).
  const bridgeByEntityKey = new Map<string, KnownMirrorEntry>();
  for (const [rel, entry] of Object.entries(manifest.files)) {
    if (
      !entry ||
      (entry.entityType !== "page" && entry.entityType !== "item") ||
      typeof entry.id !== "string" ||
      !entry.id ||
      typeof entry.sha256 !== "string" ||
      !entry.sha256 ||
      typeof entry.dbVersion !== "number"
    ) {
      continue;
    }
    const status = getEntityStatus(entry.entityType, entry.id);
    if (status.kind === "missing" || status.version < entry.dbVersion) {
      continue;
    }

    const relPosix = toPosixPath(rel);
    let diskExists = false;
    if (existsSync(root)) {
      try {
        const full = assertInsideRoot(root, join(root, fromPosixPath(relPosix)));
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile()) {
          diskExists = true;
          if (status.kind === "active" && status.version === entry.dbVersion) {
            const diskRaw = readMirrorFileSafe(root, full);
            if (sha256Hex(diskRaw) === entry.sha256) {
              const parsed = parseMirrorMarkdown(diskRaw);
              if (parsed) {
                const fmTitle = readTitleFromFm(parsed.meta.title) ?? status.title;
                const bodyNorm = files.fromFolder(
                  normalizeLf(parsed.body),
                  relPosix,
                  normalizeLf(status.body),
                );
                if (fmTitle !== status.title || bodyNorm !== normalizeLf(status.body)) {
                  // File & manifest share this version number, yet text differs from our DB -> written by another B4Work!
                  continue;
                }
              }
            }
          }
        }
      } catch {
        continue;
      }
    }

    const entityKey = `${entry.entityType}:${entry.id}`;
    const candidate: KnownMirrorEntry = {
      entityType: entry.entityType,
      entityId: entry.id,
      relPathPosix: relPosix,
      contentHash: entry.sha256,
      entityVersion: entry.dbVersion,
      ownedByExport: true,
      source: "manifest_bridge",
    };
    const prev = bridgeByEntityKey.get(entityKey);
    if (!prev || diskExists) {
      bridgeByEntityKey.set(entityKey, candidate);
    }
  }

  const bridgeEntries: MirrorStateUpsert[] = [];
  for (const [entityKey, entry] of bridgeByEntityKey) {
    knownByEntityKey.set(entityKey, entry);
    knownByRelPosix.set(entry.relPathPosix, entry);
    bridgeEntries.push({
      entityType: entry.entityType,
      entityId: entry.entityId,
      relPathPosix: entry.relPathPosix,
      contentHash: entry.contentHash,
      entityVersion: entry.entityVersion,
      ownedByExport: entry.ownedByExport,
    });
  }

  return {
    folderKey,
    hasLocalState: false,
    knownByEntityKey,
    knownByRelPosix,
    bridgeEntries,
  };
}

function persistMirrorState(
  core: B4WorkCore,
  folderKey: string,
  bridgeSeed: readonly MirrorStateUpsert[],
  upserts: readonly MirrorStateUpsert[],
  deletes: ReadonlyArray<{ entityType: "page" | "item"; entityId: string }>,
): void {
  if (bridgeSeed.length === 0 && upserts.length === 0 && deletes.length === 0) return;
  const now = core.nowIso();
  core.runInTransaction(() => {
    const upsertStmt = core.conn.db.prepare(
      `INSERT INTO mirror_state
         (folder_path, entity_type, entity_id, rel_path, content_hash, entity_version, owned_by_export, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(folder_path, entity_type, entity_id) DO UPDATE SET
         rel_path = excluded.rel_path,
         content_hash = excluded.content_hash,
         entity_version = excluded.entity_version,
         owned_by_export = excluded.owned_by_export,
         updated_at = excluded.updated_at`,
    );
    const deleteStmt = core.conn.db.prepare(
      "DELETE FROM mirror_state WHERE folder_path = ? AND entity_type = ? AND entity_id = ?",
    );
    for (const row of bridgeSeed) {
      upsertStmt.run(
        folderKey,
        row.entityType,
        row.entityId,
        row.relPathPosix,
        row.contentHash,
        row.entityVersion,
        row.ownedByExport ? 1 : 0,
        now,
      );
    }
    for (const row of upserts) {
      upsertStmt.run(
        folderKey,
        row.entityType,
        row.entityId,
        row.relPathPosix,
        row.contentHash,
        row.entityVersion,
        row.ownedByExport ? 1 : 0,
        now,
      );
    }
    for (const key of deletes) {
      deleteStmt.run(folderKey, key.entityType, key.entityId);
    }
  });
}

function detectImportVersionConflict(
  label: "Page" | "Item",
  hasValidVersion: boolean,
  rawVer: unknown,
  dbVersion: number,
  knownEntity: KnownMirrorEntry | undefined,
  hasLocalState: boolean,
  prevManifestEntry: MirrorManifestEntry | undefined,
  rawHash: string,
): string | null {
  if (!hasValidVersion || typeof rawVer !== "number") {
    return "Missing or invalid b4work_version in frontmatter";
  }
  if (rawVer > dbVersion) {
    return `${label} changed in folder (file v${rawVer} vs B4Work v${dbVersion})`;
  }
  if (rawVer < dbVersion) {
    return `${label} changed in B4Work (file v${rawVer} vs B4Work v${dbVersion})`;
  }
  if (knownEntity && knownEntity.entityVersion !== dbVersion) {
    return `${label} changed both in B4Work and in folder (both v${dbVersion})`;
  }
  if (
    !knownEntity &&
    (hasLocalState || (prevManifestEntry !== undefined && prevManifestEntry.sha256 === rawHash))
  ) {
    return `${label} changed both in B4Work and in folder (both v${dbVersion})`;
  }
  return null;
}

function slugifyFileSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function readManifest(root: string): MirrorManifest {
  const full = assertInsideRoot(root, join(root, MANIFEST_FILENAME));
  const st = wrapFolderFsError(root, "read", () => lstatSync(full, { throwIfNoEntry: false }));
  if (!st) return emptyManifest();
  if (st.isSymbolicLink()) {
    throw new B4WorkError("VALIDATION", "Mirror manifest cannot be a symbolic link");
  }
  if (!st.isFile()) {
    throw new B4WorkError("VALIDATION", "Mirror manifest is not a regular file");
  }
  const raw = readMirrorFileSafe(root, full);
  try {
    const parsed = JSON.parse(raw) as Partial<MirrorManifest>;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object") {
      const attachments = FolderFilesSchema.safeParse(parsed.attachments).data ?? {};
      return { version: 1, files: { ...parsed.files }, attachments };
    }
  } catch {
    // Fall back to empty manifest if JSON is corrupted
  }
  return emptyManifest();
}

const MANAGED_FM_KEYS = new Set([
  "b4work_id",
  "b4work_type",
  "b4work_version",
  "kind",
  "date_key",
  "space",
  "title",
  "updated_at",
  "type",
  "status",
  "priority",
  "scheduled_for",
  "start_time",
  "due_at",
  "estimate_min",
  "day_slot",
  "waiting_on",
  "waiting_note",
  "completed",
  "b4work_project",
  "b4work_labels",
  "b4work_links",
]);

const NULLABLE_SCALAR_FM_KEYS = new Set([
  "scheduled_for",
  "start_time",
  "due_at",
  "estimate_min",
  "day_slot",
  "waiting_on",
  "waiting_note",
  "b4work_project",
]);

function formatFrontmatter(
  fields: Record<string, string | number | boolean | readonly string[] | null>,
  extraLines: readonly string[] = [],
): string {
  const lines = ["---"];
  for (const [key, val] of Object.entries(fields)) {
    if (val === null) continue;
    if (Array.isArray(val)) {
      if (val.length === 0) continue;
      lines.push(`${key}: [${val.map((s) => JSON.stringify(s)).join(", ")}]`);
    } else {
      lines.push(`${key}: ${JSON.stringify(val)}`);
    }
  }
  for (const extra of extraLines) {
    lines.push(extra);
  }
  lines.push("---", "");
  return lines.join("\n");
}

const NO_SPACE_LABEL = "No Space";
const LEGACY_INBOX_DIR = "Inbox";

function renderPageMarkdown(
  page: Page,
  spaceSlug: string | null,
  extraFmLines: readonly string[] = [],
): string {
  const fm = formatFrontmatter(
    {
      b4work_id: page.id,
      b4work_type: "page",
      b4work_version: page.version,
      kind: page.kind,
      date_key: page.dateKey,
      space: spaceSlug ?? NO_SPACE_LABEL,
      title: page.title,
      updated_at: page.updatedAt,
    },
    extraFmLines,
  );
  const body = normalizeLf(page.contentMd);
  return `${fm}\n${body}`;
}

function isValidCalendarDateKey(raw: string): boolean {
  if (!DateKeySchema.safeParse(raw).success) return false;
  const parts = raw.split("-").map(Number);
  const y = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const d = parts[2] ?? 0;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatMirrorDueAt(dueAt: string | null): string | null {
  if (!dueAt) return null;
  if (dueAt.endsWith("T23:59:59.000Z")) return dueAt.slice(0, 10);
  return dueAt;
}

function parseMirrorDueAt(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === "" || raw === "null" || raw === "~" || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: `Invalid due_at "${String(raw)}" (expected YYYY-MM-DD, such as 2026-12-30, or ISO timestamp)`,
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null" || trimmed === "~") {
    return { ok: true, value: null };
  }
  const normalized = normalizeDueAtToDayIso(trimmed);
  if (normalized) {
    return { ok: true, value: normalized.dueAt };
  }
  return {
    ok: false,
    error: `Invalid due_at "${trimmed}" (expected YYYY-MM-DD, such as 2026-12-30, or ISO timestamp)`,
  };
}

function formatMirrorItemLinks(item: Item): string[] {
  return readItemLinks(item.meta, { allowAppSchemes: false }).map((lk) =>
    lk.title ? `[${lk.kind}] ${lk.title} | ${lk.url}` : `[${lk.kind}] ${lk.url}`,
  );
}

const MIRROR_LINK_KIND_SET = new Set<string>(ITEM_LINK_KINDS);

function parseMirrorItemLinks(
  rawEntries: readonly string[],
  existingLinks: readonly ItemLink[],
): { ok: true; links: ItemLink[] } | { ok: false; error: string } {
  if (rawEntries.length > MAX_ITEM_LINKS) {
    return {
      ok: false,
      error: `b4work_links exceeds maximum of ${MAX_ITEM_LINKS} links`,
    };
  }
  const existingByUrl = new Map<string, ItemLink[]>();
  for (const lk of existingLinks) {
    const arr = existingByUrl.get(lk.url) ?? [];
    arr.push(lk);
    existingByUrl.set(lk.url, arr);
  }
  const usedIds = new Set<string>();
  const out: ItemLink[] = [];

  for (const raw of rawEntries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let explicitKind: ItemLinkKind | null = null;
    let rest = trimmed;
    const kindMatch = /^\[([a-zA-Z]+)\]\s+(.+)$/.exec(trimmed);
    if (kindMatch?.[1] && kindMatch[2]) {
      const candidateKind = kindMatch[1].toLowerCase();
      if (!MIRROR_LINK_KIND_SET.has(candidateKind)) {
        return { ok: false, error: `Invalid link kind "[${kindMatch[1]}]" in b4work_links` };
      }
      explicitKind = candidateKind as ItemLinkKind;
      rest = kindMatch[2].trim();
    }

    let title: string | undefined;
    let rawUrl = rest;
    // Split on the LAST ` | ` preceding an http(s) URL so titles containing `|` round-trip cleanly!
    const sepIdx = rest.lastIndexOf(" | ");
    if (sepIdx !== -1) {
      const afterSep = rest.slice(sepIdx + 3).trim();
      if (/^https?:\/\//i.test(afterSep) || /^[a-z][a-z0-9+.-]*:/i.test(afterSep)) {
        const beforeSep = rest.slice(0, sepIdx).trim();
        if (beforeSep.length > MAX_ITEM_LINK_TITLE_LEN) {
          return { ok: false, error: "Reference link title exceeds 120-character limit" };
        }
        for (let i = 0; i < beforeSep.length; i += 1) {
          const code = beforeSep.charCodeAt(i);
          if (code < 32 || code === 127) {
            return { ok: false, error: "Reference link title cannot contain control characters" };
          }
        }
        title = beforeSep || undefined;
        rawUrl = afterSep;
      }
    }

    const urlCheck = validateItemLinkUrl(rawUrl);
    if (!urlCheck.ok) {
      return { ok: false, error: `Invalid URL in b4work_links: ${urlCheck.error}` };
    }
    const kind = explicitKind ?? inferItemLinkKind(urlCheck.url);
    const prevMatches = existingByUrl.get(urlCheck.url) ?? [];
    const reusable = prevMatches.find((p) => !usedIds.has(p.id));
    const id = reusable ? reusable.id : randomUUID();
    usedIds.add(id);
    out.push({
      id,
      url: urlCheck.url,
      ...(title ? { title } : {}),
      kind,
    });
  }
  return { ok: true, links: out };
}

function renderItemMarkdown(
  item: Item,
  spaceSlug: string | null,
  statusName: string | null,
  labelNames: readonly string[] = [],
  extraFmLines: readonly string[] = [],
  projectName: string | null = null,
): string {
  const linkLines = formatMirrorItemLinks(item);
  const fm = formatFrontmatter(
    {
      b4work_id: item.id,
      b4work_type: "item",
      b4work_version: item.version,
      type: item.type,
      space: spaceSlug ?? NO_SPACE_LABEL,
      b4work_project: projectName,
      status: statusName,
      priority: item.priority,
      scheduled_for: item.scheduledFor,
      start_time: readItemStartTime(item.meta),
      due_at: formatMirrorDueAt(item.dueAt),
      estimate_min: item.estimatedMinutes,
      day_slot: item.daySlot,
      waiting_on: item.waitingOn,
      waiting_note: item.waitingNote,
      completed: Boolean(item.completedAt),
      b4work_labels: labelNames.length > 0 ? labelNames : null,
      b4work_links: linkLines.length > 0 ? linkLines : null,
      title: item.title,
      updated_at: item.updatedAt,
    },
    extraFmLines,
  );
  const body = normalizeLf(item.description);
  return `${fm}\n${body}`;
}

interface ParsedMirrorDoc {
  meta: Record<string, string | number | boolean | string[]>;
  extraFmLines: string[];
  body: string;
  quotedKeys?: Set<string>;
}

function unquoteYamlScalar(raw: string, options?: { preserveHash?: boolean }): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'").trim();
  }
  if (options?.preserveHash) return trimmed;
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function parseYamlFlowStringList(raw: string, options?: { preserveHash?: boolean }): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v).trim()).filter(Boolean);
    }
  } catch {
    // Fallback to quote-aware comma splitter for hand-edited YAML flow lists: [Bug, "API: v2", 'P0']
  }
  const inner = raw.slice(1, -1);
  const items: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += inner[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          cur += "'";
          i += 1;
        } else {
          quote = null;
        }
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const cleaned = unquoteYamlScalar(cur, options);
      if (cleaned) items.push(cleaned);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = unquoteYamlScalar(cur, options);
  if (tail) items.push(tail);
  return items;
}

const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:\s+#.*)?$/;

function readTitleFromFm(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return null;
}

function parseBlockScalarHeader(
  rawVal: string,
): { style: "|" | ">"; chomp: "" | "-" | "+"; explicitIndent: number | null } | null {
  const m = BLOCK_SCALAR_HEADER_RE.exec(rawVal);
  if (!m?.[1]) return null;
  const style = m[1] as "|" | ">";
  const chomp = (m[2] || m[5] || "") as "" | "-" | "+";
  const indentStr = m[3] || m[4] || "";
  const explicitIndent = indentStr ? Number.parseInt(indentStr, 10) : null;
  return { style, chomp, explicitIndent };
}

function decodeYamlBlockScalar(
  style: "|" | ">",
  chomp: "" | "-" | "+",
  explicitIndent: number | null,
  rawLines: readonly string[],
): string {
  let contentIndent = explicitIndent;
  if (contentIndent === null) {
    const firstNonEmpty = rawLines.find((l) => l.trim().length > 0);
    if (!firstNonEmpty) {
      return chomp === "+" ? "\n".repeat(rawLines.length) : "";
    }
    let count = 0;
    while (
      count < firstNonEmpty.length &&
      (firstNonEmpty[count] === " " || firstNonEmpty[count] === "\t")
    ) {
      count += 1;
    }
    contentIndent = count;
  }

  const stripped = rawLines.map((l) => {
    let i = 0;
    while (i < contentIndent && i < l.length && (l[i] === " " || l[i] === "\t")) {
      i += 1;
    }
    return l.slice(i);
  });

  let lastNonEmpty = stripped.length - 1;
  while (lastNonEmpty >= 0 && stripped[lastNonEmpty] === "") {
    lastNonEmpty -= 1;
  }
  if (lastNonEmpty < 0) {
    return chomp === "+" ? "\n".repeat(stripped.length) : "";
  }

  const contentLines = stripped.slice(0, lastNonEmpty + 1);
  const trailingEmptyCount = stripped.length - 1 - lastNonEmpty;

  let bodyStr: string;
  if (style === "|") {
    bodyStr = contentLines.join("\n");
  } else {
    let out = "";
    let idx = 0;
    while (idx < contentLines.length && contentLines[idx] === "") {
      out += "\n";
      idx += 1;
    }
    let prevWasMoreIndented = false;
    let havePrev = false;
    while (idx < contentLines.length) {
      let emptyCount = 0;
      while (idx < contentLines.length && contentLines[idx] === "") {
        emptyCount += 1;
        idx += 1;
      }
      if (idx >= contentLines.length) break;
      const cur = contentLines[idx] ?? "";
      const curIsMoreIndented = cur.startsWith(" ") || cur.startsWith("\t");
      if (havePrev) {
        if (prevWasMoreIndented || curIsMoreIndented) {
          out += "\n".repeat(emptyCount + 1);
        } else if (emptyCount === 0) {
          out += " ";
        } else {
          out += "\n".repeat(emptyCount);
        }
      }
      out += cur;
      prevWasMoreIndented = curIsMoreIndented;
      havePrev = true;
      idx += 1;
    }
    bodyStr = out;
  }

  if (chomp === "-") return bodyStr;
  if (chomp === "+") return `${bodyStr}\n${"\n".repeat(trailingEmptyCount)}`;
  return `${bodyStr}\n`;
}

function findClosingQuote(
  line: string,
  quote: '"' | "'",
  startIdx: number,
): { closed: true; closeIdx: number; trailing: string } | { closed: false } {
  for (let i = startIdx; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        return { closed: true, closeIdx: i, trailing: line.slice(i + 1) };
      }
    } else if (ch === "'") {
      if (line[i + 1] === "'") {
        i += 1;
        continue;
      }
      return { closed: true, closeIdx: i, trailing: line.slice(i + 1) };
    }
  }
  return { closed: false };
}

function countTrailingBackslashes(str: string): number {
  let count = 0;
  for (let i = str.length - 1; i >= 0 && str[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count;
}

function trimTrailingUnescapedSpaces(str: string): string {
  let end = str.length;
  while (end > 0 && (str[end - 1] === " " || str[end - 1] === "\t")) {
    end -= 1;
  }
  if (end < str.length && countTrailingBackslashes(str.slice(0, end)) % 2 === 1) {
    return str.slice(0, end + 1);
  }
  return str.slice(0, end);
}

function unescapeYamlDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[i + 1] ?? "";
    i += 1;
    switch (next) {
      case "0":
        out += "\0";
        break;
      case "a":
        out += "\x07";
        break;
      case "b":
        out += "\b";
        break;
      case "t":
      case "\t":
        out += "\t";
        break;
      case "n":
        out += "\n";
        break;
      case "v":
        out += "\v";
        break;
      case "f":
        out += "\f";
        break;
      case "r":
        out += "\r";
        break;
      case "e":
        out += "\x1b";
        break;
      case " ":
        out += " ";
        break;
      case '"':
        out += '"';
        break;
      case "/":
        out += "/";
        break;
      case "\\":
        out += "\\";
        break;
      case "N":
        out += "\u0085";
        break;
      case "_":
        out += "\u00a0";
        break;
      case "L":
        out += "\u2028";
        break;
      case "P":
        out += "\u2029";
        break;
      case "x": {
        const hex = inner.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
        } else {
          out += "\\x";
        }
        break;
      }
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          out += "\\u";
        }
        break;
      }
      case "U": {
        const hex = inner.slice(i + 1, i + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
            i += 8;
            break;
          }
        }
        out += "\\U";
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function decodeYamlQuotedScalar(quote: '"' | "'", lines: readonly string[]): string {
  if (lines.length === 0) return "";
  if (lines.length === 1) {
    const inner = lines[0] ?? "";
    if (quote === "'") return inner.replaceAll("''", "'");
    try {
      const parsed = JSON.parse(`"${inner}"`) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall back to YAML double-quoted unescaping
    }
    return unescapeYamlDoubleQuoted(inner);
  }

  let folded = "";
  let i = 0;
  while (i < lines.length) {
    let seg = lines[i] ?? "";
    if (i > 0) {
      seg = seg.replace(/^[ \t]+/, "");
    }
    const isLast = i === lines.length - 1;
    if (isLast) {
      folded += seg;
      break;
    }
    if (quote === '"' && countTrailingBackslashes(seg) % 2 === 1) {
      folded += seg.slice(0, -1);
      i += 1;
      continue;
    }
    folded += quote === '"' ? trimTrailingUnescapedSpaces(seg) : seg.replace(/[ \t]+$/, "");
    let emptyCount = 0;
    let j = i + 1;
    while (j < lines.length - 1 && (lines[j] ?? "").trim() === "") {
      emptyCount += 1;
      j += 1;
    }
    folded += emptyCount === 0 ? " " : "\n".repeat(emptyCount);
    i = j;
  }

  return quote === "'" ? folded.replaceAll("''", "'") : unescapeYamlDoubleQuoted(folded);
}

function foldPlainScalarLines(lines: readonly string[]): string {
  let out = "";
  let i = 0;
  while (i < lines.length) {
    let emptyCount = 0;
    while (i < lines.length && (lines[i] ?? "").trim() === "") {
      emptyCount += 1;
      i += 1;
    }
    if (i >= lines.length) break;
    const cur = (lines[i] ?? "").trim();
    if (out.length > 0) {
      out += emptyCount === 0 ? " " : "\n".repeat(emptyCount);
    }
    out += cur;
    i += 1;
  }
  return out;
}

function leadingIndentWidth(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  return i;
}

type ActiveScalarState =
  | {
      kind: "block";
      style: "|" | ">";
      chomp: "" | "-" | "+";
      explicitIndent: number | null;
      lines: string[];
    }
  | {
      kind: "quoted";
      quote: '"' | "'";
      lines: string[];
    }
  | {
      kind: "plain";
      lines: string[];
    }
  | {
      kind: "empty";
    };

function applySingleLinePlainScalar(
  meta: Record<string, string | number | boolean | string[]>,
  key: string,
  rawVal: string,
): void {
  if (NULLABLE_SCALAR_FM_KEYS.has(key) && (rawVal === "" || rawVal === "null" || rawVal === "~")) {
    meta[key] = "";
    return;
  }
  try {
    const parsed = JSON.parse(rawVal) as unknown;
    if (parsed === null && NULLABLE_SCALAR_FM_KEYS.has(key)) {
      meta[key] = "";
    } else if (
      typeof parsed === "string" ||
      typeof parsed === "number" ||
      typeof parsed === "boolean"
    ) {
      meta[key] = parsed;
    }
  } catch {
    // Preserve literal '#' inside unquoted titles and waiting_note (e.g. "Review PR #42")!
    meta[key] = rawVal;
  }
}

export function parseMirrorMarkdown(raw: string): ParsedMirrorDoc | null {
  const normalized = normalizeLf(raw);
  if (!normalized.startsWith("---\n")) return null;
  let endIdx = normalized.indexOf("\n---\n", 4);
  let closeLen = 5;
  if (endIdx === -1) {
    if (normalized.endsWith("\n---")) {
      endIdx = normalized.length - 4;
      closeLen = 4;
    } else {
      return null;
    }
  }

  const fmBlock = normalized.slice(4, endIdx);
  // Strip ONLY the single formatting newline between `---\n` and body (preserving leading newlines in content!)
  const afterClose = normalized.slice(endIdx + closeLen);
  const body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
  const meta: Record<string, string | number | boolean | string[]> = {};
  const extraFmLines: string[] = [];
  const quotedKeys = new Set<string>();

  let keepingExtraBlock = false;
  let inBlockScalar = false;
  let currentManagedListKey: string | null = null;
  let activeScalar: (ActiveScalarState & { key: string }) | null = null;
  let activeListItem: (ActiveScalarState & { key: string; dashIndent: number }) | null = null;

  const finalizeManagedScalar = (state: ActiveScalarState & { key: string }) => {
    const { key } = state;
    if (state.kind === "block") {
      const value = decodeYamlBlockScalar(
        state.style,
        state.chomp,
        state.explicitIndent,
        state.lines,
      );
      meta[key] = value;
      if (value !== "") quotedKeys.add(key);
      return;
    }
    if (state.kind === "quoted") {
      meta[key] = decodeYamlQuotedScalar(state.quote, state.lines);
      quotedKeys.add(key);
      return;
    }
    if (state.kind === "empty") {
      meta[key] = "";
      return;
    }
    // Plain scalar: strip trailing blank lines first so single-line numbers/booleans stay typed
    let end = state.lines.length;
    while (end > 0 && (state.lines[end - 1] ?? "").trim() === "") end -= 1;
    const trimmedLines = state.lines.slice(0, end);
    if (trimmedLines.length === 0) {
      meta[key] = "";
    } else if (trimmedLines.length === 1) {
      applySingleLinePlainScalar(meta, key, (trimmedLines[0] ?? "").trim());
    } else {
      meta[key] = foldPlainScalarLines(trimmedLines);
    }
  };

  const finalizeListItem = (state: ActiveScalarState & { key: string; dashIndent: number }) => {
    const preserveHash = state.key === "b4work_links";
    let scalar = "";
    if (state.kind === "block") {
      scalar = decodeYamlBlockScalar(
        state.style,
        state.chomp,
        state.explicitIndent,
        state.lines,
      ).trim();
    } else if (state.kind === "quoted") {
      scalar = decodeYamlQuotedScalar(state.quote, state.lines).trim();
    } else if (state.kind === "plain") {
      let end = state.lines.length;
      while (end > 0 && (state.lines[end - 1] ?? "").trim() === "") end -= 1;
      const trimmedLines = state.lines.slice(0, end);
      if (trimmedLines.length === 1) {
        scalar = unquoteYamlScalar(trimmedLines[0] ?? "", { preserveHash });
      } else if (trimmedLines.length > 1) {
        scalar = foldPlainScalarLines(trimmedLines).trim();
      }
    }
    if (scalar) {
      const list = (meta[state.key] as string[] | undefined) ?? [];
      list.push(scalar);
      meta[state.key] = list;
    }
  };

  const startScalarFromValue = (
    valTrimStart: string,
  ): { done: true; value: string; quoted: boolean } | { done: false; state: ActiveScalarState } => {
    const rawVal = valTrimStart.trim();
    if (rawVal === "") {
      return { done: false, state: { kind: "empty" } };
    }
    const blockHeader = parseBlockScalarHeader(rawVal);
    if (blockHeader) {
      return { done: false, state: { kind: "block", ...blockHeader, lines: [] } };
    }
    if (valTrimStart.startsWith('"') || valTrimStart.startsWith("'")) {
      const quote = valTrimStart[0] as '"' | "'";
      const scan = findClosingQuote(valTrimStart, quote, 1);
      if (scan.closed) {
        if (scan.trailing.trim() === "" || /^\s+#/.test(scan.trailing)) {
          return {
            done: true,
            value: decodeYamlQuotedScalar(quote, [valTrimStart.slice(1, scan.closeIdx)]),
            quoted: true,
          };
        }
      } else {
        return {
          done: false,
          state: { kind: "quoted", quote, lines: [valTrimStart.slice(1)] },
        };
      }
    }
    return { done: false, state: { kind: "plain", lines: [rawVal] } };
  };

  for (const line of fmBlock.split("\n")) {
    // 1. Continue an active managed multi-line scalar
    if (activeScalar !== null) {
      if (activeScalar.kind === "block") {
        if (line.trim() === "" || /^[ \t]/.test(line)) {
          activeScalar.lines.push(line);
          continue;
        }
        finalizeManagedScalar(activeScalar);
        activeScalar = null;
      } else if (activeScalar.kind === "quoted") {
        if (line.trim() === "") {
          activeScalar.lines.push("");
          continue;
        }
        if (/^[ \t]/.test(line) || !/^[A-Za-z0-9_-]+\s*:/.test(line)) {
          const scan = findClosingQuote(line, activeScalar.quote, 0);
          if (scan.closed && (scan.trailing.trim() === "" || /^\s+#/.test(scan.trailing))) {
            activeScalar.lines.push(line.slice(0, scan.closeIdx));
            finalizeManagedScalar(activeScalar);
            activeScalar = null;
            continue;
          }
          activeScalar.lines.push(line);
          continue;
        }
        finalizeManagedScalar(activeScalar);
        activeScalar = null;
      } else if (activeScalar.kind === "empty") {
        if (line.trim() === "") {
          continue;
        }
        if (/^[ \t]*#/.test(line)) {
          extraFmLines.push(line);
          continue;
        }
        if (/^[ \t]/.test(line)) {
          const trimmed = line.trimStart();
          const started = startScalarFromValue(trimmed);
          if (started.done) {
            meta[activeScalar.key] = started.value;
            if (started.quoted) quotedKeys.add(activeScalar.key);
            activeScalar = null;
          } else {
            activeScalar = { key: activeScalar.key, ...started.state };
          }
          continue;
        }
        finalizeManagedScalar(activeScalar);
        activeScalar = null;
      } else if (activeScalar.kind === "plain") {
        if (line.trim() === "") {
          activeScalar.lines.push("");
          continue;
        }
        if (/^[ \t]*#/.test(line)) {
          finalizeManagedScalar(activeScalar);
          activeScalar = null;
          extraFmLines.push(line);
          continue;
        }
        if (/^[ \t]/.test(line)) {
          activeScalar.lines.push(line);
          continue;
        }
        finalizeManagedScalar(activeScalar);
        activeScalar = null;
      }
    }

    // 2. Continue an active managed list item (e.g. wrapped `b4work_links` / `b4work_labels` entries)
    if (activeListItem !== null) {
      const indent = leadingIndentWidth(line);
      const isSiblingDash = indent <= activeListItem.dashIndent && /^[ \t]*-(?:\s|$)/.test(line);
      if (activeListItem.kind === "block") {
        if (line.trim() === "" || (indent > activeListItem.dashIndent && !isSiblingDash)) {
          activeListItem.lines.push(line);
          continue;
        }
        finalizeListItem(activeListItem);
        activeListItem = null;
      } else if (activeListItem.kind === "quoted") {
        if (line.trim() === "") {
          activeListItem.lines.push("");
          continue;
        }
        if (
          indent > activeListItem.dashIndent ||
          (!isSiblingDash && !/^[A-Za-z0-9_-]+\s*:/.test(line))
        ) {
          const scan = findClosingQuote(line, activeListItem.quote, 0);
          if (scan.closed && (scan.trailing.trim() === "" || /^\s+#/.test(scan.trailing))) {
            activeListItem.lines.push(line.slice(0, scan.closeIdx));
            finalizeListItem(activeListItem);
            activeListItem = null;
            continue;
          }
          activeListItem.lines.push(line);
          continue;
        }
        finalizeListItem(activeListItem);
        activeListItem = null;
      } else if (activeListItem.kind === "plain") {
        if (line.trim() === "") {
          activeListItem.lines.push("");
          continue;
        }
        if (/^[ \t]*#/.test(line)) {
          finalizeListItem(activeListItem);
          activeListItem = null;
          extraFmLines.push(line);
          continue;
        }
        if (indent > activeListItem.dashIndent && !isSiblingDash) {
          activeListItem.lines.push(line);
          continue;
        }
        finalizeListItem(activeListItem);
        activeListItem = null;
      } else if (activeListItem.kind === "empty") {
        if (line.trim() === "") continue;
        if (/^[ \t]*#/.test(line)) {
          extraFmLines.push(line);
          continue;
        }
        if (indent > activeListItem.dashIndent && !isSiblingDash) {
          const started = startScalarFromValue(line.trimStart());
          if (started.done) {
            const val = started.value.trim();
            if (val) {
              const list = (meta[activeListItem.key] as string[] | undefined) ?? [];
              list.push(val);
              meta[activeListItem.key] = list;
            }
            activeListItem = null;
          } else {
            activeListItem = {
              key: activeListItem.key,
              dashIndent: activeListItem.dashIndent,
              ...started.state,
            };
          }
          continue;
        }
        finalizeListItem(activeListItem);
        activeListItem = null;
      }
    }

    // 3. Preserve blank lines & indented lines inside extra block-scalar sections
    if (keepingExtraBlock && inBlockScalar) {
      if (line.trim() === "" || /^[ \t]/.test(line)) {
        extraFmLines.push(line);
        continue;
      }
      inBlockScalar = false;
    }

    // Preserve standalone YAML comments (`# ...`) and skip blank lines outside scalars
    if (line.trim() === "") {
      continue;
    }
    if (/^[ \t]*#/.test(line)) {
      extraFmLines.push(line);
      continue;
    }
    // YAML block list item belonging to a managed list key (e.g. Obsidian rewriting `b4work_labels:` or `b4work_links:`)
    if (currentManagedListKey !== null && /^[ \t]*-(?:\s+(.*))?$/.test(line)) {
      const m = /^([ \t]*)-(?:\s+(.*))?$/.exec(line);
      const dashIndent = (m?.[1] ?? "").length;
      const itemRest = (m?.[2] ?? "").trimStart();
      const started = startScalarFromValue(itemRest);
      if (started.done) {
        const val = started.value.trim();
        if (val) {
          const list = (meta[currentManagedListKey] as string[] | undefined) ?? [];
          list.push(val);
          meta[currentManagedListKey] = list;
        }
      } else {
        activeListItem = { key: currentManagedListKey, dashIndent, ...started.state };
      }
      continue;
    }
    // Indented continuation line or unindented YAML list item (`- tag`) belonging to an extra block
    if (/^[ \t]/.test(line) || (keepingExtraBlock && /^-(?:\s|$)/.test(line))) {
      if (keepingExtraBlock) extraFmLines.push(line);
      continue;
    }
    inBlockScalar = false;
    currentManagedListKey = null;
    const colon = line.indexOf(":");
    if (colon === -1) {
      keepingExtraBlock = false;
      continue;
    }
    const key = line.slice(0, colon).trim();
    const valTrimStart = line.slice(colon + 1).trimStart();
    const rawVal = valTrimStart.trim();
    if (!key) {
      keepingExtraBlock = false;
      continue;
    }
    if (!MANAGED_FM_KEYS.has(key)) {
      keepingExtraBlock = true;
      inBlockScalar = BLOCK_SCALAR_HEADER_RE.test(rawVal);
      extraFmLines.push(line);
    } else {
      keepingExtraBlock = false;
    }
    if (key === "b4work_labels" || key === "b4work_links") {
      const preserveHash = key === "b4work_links";
      if (rawVal === "") {
        meta[key] = [];
        currentManagedListKey = key;
      } else if (rawVal === "null" || rawVal === "~") {
        meta[key] = [];
      } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
        meta[key] = parseYamlFlowStringList(rawVal, { preserveHash });
      } else {
        const single = unquoteYamlScalar(rawVal, { preserveHash });
        meta[key] = single ? [single] : [];
      }
      continue;
    }
    if (MANAGED_FM_KEYS.has(key)) {
      if (NULLABLE_SCALAR_FM_KEYS.has(key) && (rawVal === "null" || rawVal === "~")) {
        meta[key] = "";
        continue;
      }
      const started = startScalarFromValue(valTrimStart);
      if (started.done) {
        meta[key] = started.value;
        if (started.quoted) quotedKeys.add(key);
      } else {
        activeScalar = { key, ...started.state };
      }
      continue;
    }
    if (
      NULLABLE_SCALAR_FM_KEYS.has(key) &&
      (rawVal === "" || rawVal === "null" || rawVal === "~")
    ) {
      meta[key] = "";
      continue;
    }
    const isExplicitlyQuoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
    if (isExplicitlyQuoted) quotedKeys.add(key);
    try {
      const parsed = JSON.parse(rawVal) as unknown;
      if (parsed === null && NULLABLE_SCALAR_FM_KEYS.has(key)) {
        meta[key] = "";
      } else if (
        typeof parsed === "string" ||
        typeof parsed === "number" ||
        typeof parsed === "boolean"
      ) {
        meta[key] = parsed;
      }
    } catch {
      if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
        meta[key] = rawVal.slice(1, -1).replaceAll("''", "'");
      } else if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
        meta[key] = rawVal.slice(1, -1);
      } else {
        // Preserve literal '#' inside unquoted titles and waiting_note (e.g. "Review PR #42")!
        meta[key] = rawVal;
      }
    }
  }

  if (activeScalar !== null) {
    finalizeManagedScalar(activeScalar);
  }
  if (activeListItem !== null) {
    finalizeListItem(activeListItem);
  }

  return { meta, extraFmLines, body, quotedKeys };
}

export function exportVaultMirror(
  core: B4WorkCore,
  rawTargetDir: string,
  options: {
    overwriteDirty?: boolean;
    onlyFiles?: readonly string[];
    dryRun?: boolean;
    allowRelative?: boolean;
    homeDir?: string;
    dbPath?: string;
  } = {},
): VaultMirrorExportResult {
  const dryRun = Boolean(options.dryRun);
  const { dir: root, exists: rootExists } = validateMirrorExportDir(rawTargetDir, {
    dbPath: options.dbPath ?? core.dbPath,
    allowRelative: options.allowRelative,
    homeDir: options.homeDir,
  });
  if (!dryRun && !rootExists) {
    try {
      mkdirSync(root);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        const st = wrapFolderFsError(root, "write", () => lstatSync(root));
        if (st.isSymbolicLink()) {
          throw new B4WorkError(
            "VALIDATION",
            "That folder is a link to another folder. Choose the real folder instead.",
          );
        }
        if (!st.isDirectory()) {
          throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
        }
      } else if (code === "EACCES" || code === "EPERM") {
        throw new B4WorkError(
          "VALIDATION",
          "B4Work can't create a folder there. Check its permissions, or choose another folder.",
        );
      } else {
        throw translateFolderFsError(err, root, "create");
      }
    }
  }

  const manifest = existsSync(root) ? readManifest(root) : emptyManifest();
  const nextFiles: Record<string, MirrorManifestEntry> = { ...manifest.files };
  const files = new FolderFiles(core, root, { known: manifest.attachments, dryRun });
  const onlySet = buildOnlySet(options.onlyFiles);
  const getEntityStatus = createEntityStatusLookup(core);
  const baseline = loadKnownMirrorBaseline(core, root, manifest, files, getEntityStatus);

  const spaces = core.listSpacesWithMeta();
  const slugBySpaceId = new Map(spaces.map((s) => [s.space.id, s.space.slug]));
  const statusById = new Map<string, string>();
  for (const s of spaces) {
    for (const st of s.statuses) {
      statusById.set(st.id, st.name);
    }
  }

  // Scan existing markdown files on disk so we detect both:
  // 1) entities renamed/moved on disk by another B4Work (avoiding stale duplicate writes), and
  // 2) files belonging to pages/items that THIS B4Work doesn't have (never pruned or overwritten).
  const diskFilesByEntityKey = new Map<
    string,
    Array<{ rel: string; relPosix: string; rawHash: string }>
  >();
  const unknownPageFiles: string[] = [];
  const unknownItemFiles: string[] = [];
  if (existsSync(root)) {
    const existingDiskPaths: string[] = [];
    collectMarkdownFiles(root, root, existingDiskPaths);
    for (const full of existingDiskPaths) {
      const rel = relative(root, full);
      const relPosix = toPosixPath(rel);
      if (relPosix === INDEX_FILENAME || files.isCopy(relPosix)) continue;
      let raw: string;
      try {
        raw = readMirrorFileSafe(root, full);
      } catch (err) {
        if (isB4WorkError(err) && err.code === "STORAGE_ERROR") throw err;
        continue;
      }
      const parsed = parseMirrorMarkdown(raw);
      const id =
        parsed && typeof parsed.meta.b4work_id === "string" && parsed.meta.b4work_id.trim()
          ? parsed.meta.b4work_id.trim()
          : null;
      const entityType =
        parsed?.meta.b4work_type === "page" || parsed?.meta.b4work_type === "item"
          ? parsed.meta.b4work_type
          : null;
      if (!id || !entityType) continue;

      const entityKey = `${entityType}:${id}`;
      const bucket = diskFilesByEntityKey.get(entityKey) ?? [];
      bucket.push({ rel, relPosix, rawHash: sha256Hex(raw) });
      diskFilesByEntityKey.set(entityKey, bucket);

      if (!onlySet) {
        const status = getEntityStatus(entityType, id);
        if (status.kind === "missing") {
          if (entityType === "page") unknownPageFiles.push(rel);
          else unknownItemFiles.push(rel);
        }
      }
    }
  }

  let pagesWritten = 0;
  let itemsWritten = 0;
  const preservedDirtyFiles: string[] = [];
  const preservedDirtySet = new Set<string>();
  const recordPreservedDirty = (rel: string) => {
    const posix = toPosixPath(rel);
    if (preservedDirtySet.has(posix)) return;
    preservedDirtySet.add(posix);
    preservedDirtyFiles.push(rel);
  };
  const skippedForeignFiles: string[] = [];
  const removedStaleFiles: string[] = [];
  const removedStaleSet = new Set<string>();
  const renamedFiles: string[] = [];
  const renamedSet = new Set<string>();
  const recordRenamed = (rel: string) => {
    const posix = toPosixPath(rel);
    if (renamedSet.has(posix)) return;
    renamedSet.add(posix);
    renamedFiles.push(rel);
  };
  const activeRelPaths = new Set<string>();
  const activeEntityKeys = new Set<string>();
  const stateUpserts: MirrorStateUpsert[] = [];
  const stateDeletes: Array<{ entityType: "page" | "item"; entityId: string }> = [];

  function writeEntityFile(
    relPath: string,
    entityType: "page" | "item",
    id: string,
    dbVersion: number,
    text: string,
    render: (folderText: string, extraFmLines: readonly string[]) => string,
    legacyFallbackRel?: string,
  ): boolean {
    const relPosix = toPosixPath(relPath);
    const entityKey = `${entityType}:${id}`;
    activeRelPaths.add(relPosix);
    activeEntityKeys.add(entityKey);

    // Resolve any prior path THIS B4Work wrote (including legacy `Inbox/` -> `No Space/`)
    // before checking `onlySet`, so targeted overwrites migrate cleanly.
    const knownEntity = baseline.knownByEntityKey.get(entityKey);
    let prevRel = knownEntity ? fromPosixPath(knownEntity.relPathPosix) : undefined;
    if (!prevRel && legacyFallbackRel && legacyFallbackRel !== relPath) {
      const fallbackFull = assertInsideRoot(root, join(root, legacyFallbackRel));
      if (existsSync(fallbackFull)) {
        const fallbackStat = lstatSync(fallbackFull);
        if (!fallbackStat.isSymbolicLink() && fallbackStat.isFile()) {
          const fallbackParsed = parseMirrorMarkdown(readMirrorFileSafe(root, fallbackFull));
          if (fallbackParsed?.meta.b4work_id === id) {
            prevRel = legacyFallbackRel;
          }
        }
      }
    }

    const otherDiskFiles = (diskFilesByEntityKey.get(entityKey) ?? []).filter(
      (d) => d.relPosix !== relPosix,
    );

    if (
      onlySet &&
      !matchesOnlySet(onlySet, relPath) &&
      !(prevRel !== undefined && matchesOnlySet(onlySet, prevRel)) &&
      !otherDiskFiles.some((d) => matchesOnlySet(onlySet, d.rel))
    ) {
      return false;
    }

    const fullPath = assertInsideRoot(root, join(root, relPath));
    assertNoSymlinkSegments(root, fullPath);

    // If we imported this exact file from the folder (e.g. another B4Work's page or a new
    // Obsidian note) and haven't edited it here yet, leave it untouched in place on disk so we
    // never downgrade its version or move another computer's Space page unexpectedly.
    if (
      !options.overwriteDirty &&
      knownEntity &&
      !knownEntity.ownedByExport &&
      knownEntity.entityVersion === dbVersion
    ) {
      const importedFull = assertInsideRoot(
        root,
        join(root, fromPosixPath(knownEntity.relPathPosix)),
      );
      if (existsSync(importedFull)) {
        const importedStat = lstatSync(importedFull);
        if (
          !importedStat.isSymbolicLink() &&
          importedStat.isFile() &&
          sha256Hex(readMirrorFileSafe(root, importedFull)) === knownEntity.contentHash
        ) {
          return false;
        }
      }
    }

    const folderText = files.toFolder(text, relPosix);
    let content = render(folderText, []);

    const targetExists = existsSync(fullPath);
    if (targetExists) {
      const existingRaw = readMirrorFileSafe(root, fullPath);
      const parsed = parseMirrorMarkdown(existingRaw);
      const existingId =
        parsed && typeof parsed.meta.b4work_id === "string" ? parsed.meta.b4work_id : null;
      if (existingId !== id) {
        skippedForeignFiles.push(relPath);
        return false;
      }

      content = render(folderText, parsed?.extraFmLines ?? []);

      // Treat ANY file whose disk bytes differ from both what B4Work would write AND what THIS
      // B4Work last wrote (from local DB mirror_state or safe upgrade bridge) as changed by
      // someone else (by hand or by another B4Work).
      const diskHash = sha256Hex(existingRaw);
      const newContentHash = sha256Hex(content);
      const matchesOurLastWrite = Boolean(
        knownEntity &&
          knownEntity.relPathPosix === relPosix &&
          diskHash === knownEntity.contentHash,
      );

      if (!options.overwriteDirty && diskHash !== newContentHash && !matchesOurLastWrite) {
        recordPreservedDirty(relPath);
        return false;
      }
    }

    // Handle existing disk files for this entity at a different path (either our own rename /
    // legacy `Inbox/` -> `No Space/` migration, or a rename performed by another B4Work).
    const candidateOtherRels: Array<{ rel: string; relPosix: string }> = [];
    const seenOtherPosix = new Set<string>();
    if (prevRel && toPosixPath(prevRel) !== relPosix) {
      const p = toPosixPath(prevRel);
      seenOtherPosix.add(p);
      candidateOtherRels.push({ rel: prevRel, relPosix: p });
    }
    for (const d of otherDiskFiles) {
      if (!seenOtherPosix.has(d.relPosix)) {
        seenOtherPosix.add(d.relPosix);
        candidateOtherRels.push({ rel: d.rel, relPosix: d.relPosix });
      }
    }

    const pathsToReplace: Array<{ rel: string; fullPath: string; raw: string }> = [];
    for (const cand of candidateOtherRels) {
      const candFull = assertInsideRoot(root, join(root, cand.rel));
      if (!existsSync(candFull)) continue;
      const candStat = lstatSync(candFull);
      if (candStat.isSymbolicLink() || !candStat.isFile()) continue;
      const candRaw = readMirrorFileSafe(root, candFull);
      const candHash = sha256Hex(candRaw);
      const isCleanOurMove = Boolean(
        knownEntity &&
          knownEntity.relPathPosix === cand.relPosix &&
          candHash === knownEntity.contentHash,
      );

      if (!isCleanOurMove && !targetExists && !options.overwriteDirty) {
        // Keep unimported edits or another B4Work's renamed file without creating a duplicate.
        recordPreservedDirty(cand.rel);
        return false;
      }

      if (
        isCleanOurMove ||
        (!targetExists && options.overwriteDirty) ||
        (onlySet !== null && matchesOnlySet(onlySet, cand.rel) && options.overwriteDirty)
      ) {
        pathsToReplace.push({ rel: cand.rel, fullPath: candFull, raw: candRaw });
      }
    }

    for (const oldFile of pathsToReplace) {
      if (!targetExists) {
        const oldParsed = parseMirrorMarkdown(oldFile.raw);
        if (oldParsed?.extraFmLines.length) {
          content = render(folderText, oldParsed.extraFmLines);
        }
      }
      if (!dryRun) {
        wrapFolderFsError(root, "write", () => unlinkSync(oldFile.fullPath));
        deleteManifestKey(nextFiles, oldFile.rel);
      }
      recordRenamed(oldFile.rel);
    }

    files.copyFilesOf(text, { overwrite: options.overwriteDirty });
    const finalHash = sha256Hex(content);
    if (!dryRun) {
      writeMirrorFileAtomic(root, relPath, content);
      nextFiles[relPath] = {
        id,
        entityType,
        dbVersion,
        sha256: finalHash,
        fmVersion: CURRENT_FM_VERSION,
      };
      stateUpserts.push({
        entityType,
        entityId: id,
        relPathPosix: relPosix,
        contentHash: finalHash,
        entityVersion: dbVersion,
        ownedByExport: true,
      });
    }
    return true;
  }

  // Export ALL Pages & Daily Logs (uncapped!)
  const pages = core.listAllPagesForExport();
  for (const page of pages) {
    const spaceSlug = page.spaceId ? (slugBySpaceId.get(page.spaceId) ?? "space") : null;
    const shortId = page.id.slice(0, 8);
    let relPath: string;
    if (page.kind === "daily_log" && page.dateKey) {
      const suffix = spaceSlug ? `-${slugifyFileSegment(spaceSlug, "space")}` : "";
      relPath = join("Daily", `${page.dateKey}${suffix}.md`);
    } else if (spaceSlug) {
      relPath = join(
        "Spaces",
        slugifyFileSegment(spaceSlug, "space"),
        "Pages",
        `${slugifyFileSegment(page.title, "page")}-${shortId}.md`,
      );
    } else {
      relPath = join("Pages", `${slugifyFileSegment(page.title, "page")}-${shortId}.md`);
    }

    if (
      writeEntityFile(relPath, "page", page.id, page.version, page.contentMd, (text, extra) =>
        renderPageMarkdown({ ...page, contentMd: text }, spaceSlug, extra),
      )
    ) {
      pagesWritten += 1;
    }
  }

  // Export ALL non-archived Items (uncapped!)
  const allLabels = core.listLabels();
  const labelNameById = new Map(allLabels.map((l) => [l.id, l.name]));
  const projectNameById = new Map(core.listAllProjectsForExport().map((p) => [p.id, p.name]));
  const items = core.listAllItemsForExport({ includeArchived: false });
  for (const item of items) {
    const spaceSlug = item.spaceId ? (slugBySpaceId.get(item.spaceId) ?? "space") : null;
    const shortId = item.id.slice(0, 8);
    const filename = `${slugifyFileSegment(item.title, "item")}-${shortId}.md`;
    const relPath = spaceSlug
      ? join("Spaces", slugifyFileSegment(spaceSlug, "space"), "Items", filename)
      : join(NO_SPACE_LABEL, filename);
    const legacyInboxRel = spaceSlug ? undefined : join(LEGACY_INBOX_DIR, filename);

    const statusName = item.statusId ? (statusById.get(item.statusId) ?? null) : null;
    const projectName = item.projectId ? (projectNameById.get(item.projectId) ?? null) : null;
    const labelNames = item.labelIds
      .map((lid) => labelNameById.get(lid))
      .filter((n): n is string => Boolean(n))
      .sort((a, b) => a.localeCompare(b));
    if (
      writeEntityFile(
        relPath,
        "item",
        item.id,
        item.version,
        item.description,
        (text, extra) =>
          renderItemMarkdown(
            { ...item, description: text },
            spaceSlug,
            statusName,
            labelNames,
            extra,
            projectName,
          ),
        legacyInboxRel,
      )
    ) {
      itemsWritten += 1;
    }
  }

  // Prune stale clean files ONLY when THIS B4Work wrote them last AND their page or item was
  // genuinely deleted or archived here (or its Space was deleted here). Never prune files belonging
  // to another B4Work!
  if (!onlySet) {
    for (const [entityKey, known] of baseline.knownByEntityKey) {
      if (activeEntityKeys.has(entityKey)) continue;
      if (activeRelPaths.has(known.relPathPosix) || renamedSet.has(known.relPathPosix)) continue;
      if (removedStaleSet.has(known.relPathPosix)) continue;
      if (!known.ownedByExport) continue;

      const status = getEntityStatus(known.entityType, known.entityId);
      if (status.kind !== "deleted_or_archived") continue;

      const relPath = fromPosixPath(known.relPathPosix);
      const fullPath = assertInsideRoot(root, join(root, relPath));
      const fullStat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (!fullStat) {
        if (!dryRun) {
          deleteManifestKey(nextFiles, relPath);
          stateDeletes.push({ entityType: known.entityType, entityId: known.entityId });
        }
        continue;
      }
      if (fullStat.isSymbolicLink()) continue;
      const diskHash = sha256Hex(readMirrorFileSafe(root, fullPath));
      if (diskHash === known.contentHash) {
        if (!dryRun) {
          wrapFolderFsError(root, "write", () => unlinkSync(fullPath));
          deleteManifestKey(nextFiles, relPath);
          stateDeletes.push({ entityType: known.entityType, entityId: known.entityId });
        }
        removedStaleSet.add(known.relPathPosix);
        removedStaleFiles.push(relPath);
      } else {
        recordPreservedDirty(relPath);
      }
    }
  }

  // Remove the legacy `Inbox/` folder once all migrated files in it have been cleaned up and it is empty
  if (
    !dryRun &&
    [...removedStaleFiles, ...renamedFiles].some((rel) =>
      toPosixPath(rel).startsWith(`${LEGACY_INBOX_DIR}/`),
    )
  ) {
    const legacyInboxDir = assertInsideRoot(root, join(root, LEGACY_INBOX_DIR));
    if (existsSync(legacyInboxDir)) {
      wrapFolderFsError(root, "write", () => {
        const st = lstatSync(legacyInboxDir);
        if (!st.isSymbolicLink() && st.isDirectory() && readdirSync(legacyInboxDir).length === 0) {
          rmdirSync(legacyInboxDir);
        }
      });
    }
  }

  // Write B4Work-owned index file (NEVER overwrites a project's README.md!)
  if (!dryRun && !onlySet) {
    const projectTargets = spaces
      .filter((entry) => entry.space.archivedAt === null)
      .flatMap((entry) => {
        const spaceDir = `Spaces/${slugifyFileSegment(entry.space.slug, "space")}/`;
        return (entry.projects ?? [])
          .filter(
            (proj) =>
              proj.archivedAt === null &&
              proj.kind === "project" &&
              proj.targetDate !== null &&
              proj.status !== "done" &&
              proj.status !== "canceled",
          )
          .map(
            (proj) =>
              `- **${proj.name}** (${entry.space.name}, \`${spaceDir}\`) — Target date: ${proj.targetDate}`,
          );
      });
    const indexLines = [
      "# B4Work",
      "",
      `These Markdown files are your pages and items from B4Work, as of ${core.todayDateKey()}.`,
      "",
      "You can change them with any editor: their text, and at the top of each file its `title`, `priority`, `status`, `scheduled_for`, `start_time`, `due_at`, `estimate_min`, `day_slot`, `waiting_on`, `waiting_note` and `completed`. To bring your changes into B4Work, open Settings > Import & export > Markdown folder there, or run `b4work mirror import <this folder>`. Until then, B4Work leaves the files alone that you changed.",
      "",
      `Pictures and other files that are part of a text are in the folder \`${COPIES}\`.`,
      ...(projectTargets.length > 0 ? ["", "## Projects", "", ...projectTargets] : []),
      "",
    ];
    writeMirrorFileAtomic(root, INDEX_FILENAME, indexLines.join("\n"));
  }

  if (!dryRun) {
    writeMirrorFileAtomic(
      root,
      MANIFEST_FILENAME,
      `${JSON.stringify({ version: 1, files: nextFiles, attachments: files.toManifest() }, null, 2)}\n`,
    );
    persistMirrorState(
      core,
      baseline.folderKey,
      !baseline.hasLocalState ? baseline.bridgeEntries : [],
      stateUpserts,
      stateDeletes,
    );
  }

  return {
    targetDir: root,
    pagesWritten,
    itemsWritten,
    filesCopied: files.copied.size,
    totalFiles: pagesWritten + itemsWritten + (onlySet ? 0 : 1),
    preservedDirtyFiles,
    skippedForeignFiles,
    removedStaleFiles,
    renamedFiles,
    unknownPageFiles,
    unknownItemFiles,
    ...(dryRun ? { dryRun: true } : {}),
  };
}

function collectMarkdownFiles(root: string, dir: string, out: string[], depth = 0): void {
  if (depth > MAX_MIRROR_DEPTH || out.length >= MAX_MIRROR_FILES) return;
  const entries = wrapFolderFsError(root, "read", () => readdirSync(dir));
  for (const name of entries) {
    if (out.length >= MAX_MIRROR_FILES) break;
    if (name.startsWith(".")) continue;
    const full = assertInsideRoot(root, join(dir, name));
    const stat = wrapFolderFsError(root, "read", () => lstatSync(full));
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectMarkdownFiles(root, full, out, depth + 1);
    } else if (
      stat.isFile() &&
      extname(name).toLowerCase() === ".md" &&
      stat.size <= MAX_MIRROR_FILE_BYTES
    ) {
      out.push(full);
    }
  }
}

interface PendingImportOp {
  file: string;
  rel: string;
  entityType: "page" | "item";
  id: string;
  title: string;
  body: string;
  itemPatch?: UpdateItemInput;
  extraFmLines: string[];
  expectedVersion: number;
  initialDiskHash: string;
}

interface PendingNewPageOp {
  file: string;
  rel: string;
  explicitId?: string;
  fromOtherB4Work?: boolean;
  spaceId: string | null;
  kind: "doc" | "daily_log";
  dateKey: string | null;
  title: string;
  body: string;
  extraFmLines: string[];
  initialDiskHash: string;
}

function humanizeFilenameStem(relPath: string): string {
  const stem = basename(relPath, extname(relPath))
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (stem || "Untitled Page").slice(0, 200);
}

function extractFirstHeadingTitle(body: string): string | null {
  for (const line of normalizeLf(body).split("\n")) {
    const m = /^#\s+(.+?)\s*$/.exec(line.trim());
    if (m?.[1]) return m[1].trim().slice(0, 200);
  }
  return null;
}

function classifyUntrackedMirrorPagePath(
  relPath: string,
  spaceIdBySlugLower: Map<string, string>,
): { spaceId: string | null; kind: "doc" | "daily_log"; dateKey: string | null } | null {
  const norm = toPosixPath(relPath);
  if (norm === INDEX_FILENAME || norm.startsWith(".")) return null;
  const parts = norm.split("/");
  // 1. Global docs inside Pages/<file>.md (or nested under Pages/)
  if (parts.length >= 2 && parts[0] === "Pages") {
    return { spaceId: null, kind: "doc", dateKey: null };
  }
  // 2. Space docs inside Spaces/<slug>/Pages/<file>.md
  if (parts.length >= 4 && parts[0] === "Spaces" && parts[2] === "Pages") {
    const slug = (parts[1] ?? "").toLowerCase();
    const spaceId = spaceIdBySlugLower.get(slug);
    if (!spaceId) return null;
    return { spaceId, kind: "doc", dateKey: null };
  }
  // 3. Daily logs inside Daily/YYYY-MM-DD.md or Daily/YYYY-MM-DD-<space-slug>.md
  if (parts.length === 2 && parts[0] === "Daily") {
    const stem = basename(parts[1] ?? "", extname(parts[1] ?? ""));
    const exactDate = /^(\d{4}-\d{2}-\d{2})$/.exec(stem);
    if (exactDate?.[1] && isValidCalendarDateKey(exactDate[1])) {
      return { spaceId: null, kind: "daily_log", dateKey: exactDate[1] };
    }
    const spacedDate = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(stem);
    if (spacedDate?.[1] && spacedDate[2] && isValidCalendarDateKey(spacedDate[1])) {
      const spaceId = spaceIdBySlugLower.get(spacedDate[2].toLowerCase());
      if (!spaceId) return null;
      return { spaceId, kind: "daily_log", dateKey: spacedDate[1] };
    }
  }
  return null;
}

export function importVaultMirror(
  core: B4WorkCore,
  rawSourceDir: string,
  options: MutationOptions & {
    force?: boolean;
    onlyFiles?: readonly string[];
    dryRun?: boolean;
    importNewPages?: boolean;
    allowRelative?: boolean;
    homeDir?: string;
    dbPath?: string;
  } = {},
): VaultMirrorImportResult {
  const dryRun = Boolean(options.dryRun);
  const importNewPages = Boolean(options.importNewPages);
  const root = validateMirrorImportDir(rawSourceDir, {
    dbPath: options.dbPath ?? core.dbPath,
    allowRelative: options.allowRelative,
    homeDir: options.homeDir,
  });

  const allFiles: string[] = [];
  collectMarkdownFiles(root, root, allFiles);
  const onlySet = buildOnlySet(options.onlyFiles);
  const notes = onlySet
    ? allFiles.filter((f) => matchesOnlySet(onlySet, relative(root, f)))
    : allFiles;
  const manifest = readManifest(root);
  const files = new FolderFiles(core, root, { known: manifest.attachments, dryRun });
  const getEntityStatus = createEntityStatusLookup(core);
  const baseline = loadKnownMirrorBaseline(core, root, manifest, files, getEntityStatus);

  let unchanged = 0;
  let skipped = 0;
  const conflicts: VaultMirrorConflict[] = [];
  const warnings: string[] = [];
  const unknownPageFiles: string[] = [];
  const unknownItemFiles: string[] = [];
  const pendingOps: PendingImportOp[] = [];
  const pendingNewPages: PendingNewPageOp[] = [];
  const spacesForImport = core.listSpacesWithMeta();
  const statusesBySpaceId = new Map(spacesForImport.map((s) => [s.space.id, s.statuses]));
  const spaceIdBySlugLower = new Map<string, string>();
  for (const s of spacesForImport) {
    spaceIdBySlugLower.set(s.space.slug.toLowerCase(), s.space.id);
    spaceIdBySlugLower.set(slugifyFileSegment(s.space.slug, "space").toLowerCase(), s.space.id);
  }
  const existingDailyLogKeys = new Set<string>();
  if (importNewPages) {
    for (const p of core.listAllPagesForExport()) {
      if (p.kind === "daily_log" && p.dateKey) {
        existingDailyLogKeys.add(`${p.spaceId ?? "__global__"}::${p.dateKey}`);
      }
    }
  }
  const activeLabelsForImport = core.listLabels();
  const globalLabelByNorm = new Map<string, string>();
  const spaceLabelByNorm = new Map<string, Map<string, string>>();
  for (const lbl of activeLabelsForImport) {
    const norm = lbl.name.trim().toLowerCase();
    if (lbl.spaceId === null) {
      globalLabelByNorm.set(norm, lbl.id);
    } else {
      const m = spaceLabelByNorm.get(lbl.spaceId) ?? new Map<string, string>();
      m.set(norm, lbl.id);
      spaceLabelByNorm.set(lbl.spaceId, m);
    }
  }

  // Phase 1: Parse, validate, check conflicts & module gates BEFORE writing anything!
  for (const file of notes) {
    const rel = relative(root, file);
    const note = toPosixPath(rel);
    if (files.isCopy(note)) continue;
    let raw: string;
    try {
      raw = readMirrorFileSafe(root, file);
    } catch (err) {
      if (isB4WorkError(err) && err.code === "STORAGE_ERROR") {
        if (!existsSync(file) && existsSync(root)) {
          warnings.push(`${rel}: ${err.message}`);
          skipped += 1;
          continue;
        }
        throw err;
      }
      warnings.push(`${rel}: ${err instanceof Error ? err.message : "could not read file"}`);
      skipped += 1;
      continue;
    }
    const rawHash = sha256Hex(raw);

    // Compare against THIS B4Work's local mirror state (or safe upgrade bridge), NEVER trusting
    // `.b4work-mirror.json` written by another B4Work!
    const prevManifestEntry = manifest.files[rel];
    const knownAtRel = baseline.knownByRelPosix.get(note);
    const hasChangedFile = files.hasChangedFile(raw, note);
    if (knownAtRel && rawHash === knownAtRel.contentHash && !hasChangedFile) {
      unchanged += 1;
      continue;
    }

    const parsed = parseMirrorMarkdown(raw);
    const id =
      parsed && typeof parsed.meta.b4work_id === "string" && parsed.meta.b4work_id.trim()
        ? parsed.meta.b4work_id.trim()
        : null;
    const entityType = parsed?.meta.b4work_type;
    const rawVer = parsed?.meta.b4work_version;
    const hasValidVersion = typeof rawVer === "number" && Number.isInteger(rawVer) && rawVer >= 1;
    const pagesGlobalMode =
      core.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";

    if (!parsed || !id || (entityType !== "page" && entityType !== "item")) {
      // Opt-in Wave 19C: import brand-new untracked Markdown pages from Pages/, Spaces/<slug>/Pages/, and Daily/!
      if (importNewPages && !id) {
        const target = classifyUntrackedMirrorPagePath(rel, spaceIdBySlugLower);
        if (target) {
          if (Buffer.byteLength(raw, "utf8") > MAX_NEW_PAGE_BYTES) {
            warnings.push(
              `${rel}: skipped new page (exceeds ${Math.round(MAX_NEW_PAGE_BYTES / 1024)} KiB limit)`,
            );
            skipped += 1;
            continue;
          }
          if (pendingNewPages.length >= MAX_NEW_MIRROR_PAGES) {
            warnings.push(
              `Reached max ${MAX_NEW_MIRROR_PAGES} new vault pages per import; skipped "${rel}".`,
            );
            skipped += 1;
            continue;
          }
          const pagesAllowedForTarget =
            target.spaceId !== null
              ? core.isModuleEnabled("pages", target.spaceId)
              : pagesGlobalMode === "enabled";
          if (!pagesAllowedForTarget) {
            warnings.push(`${rel}: skipped new page (Pages module is disabled for target scope)`);
            skipped += 1;
            continue;
          }
          if (target.kind === "daily_log" && target.dateKey) {
            const dk = `${target.spaceId ?? "__global__"}::${target.dateKey}`;
            if (existingDailyLogKeys.has(dk)) {
              warnings.push(
                `${rel}: skipped new daily log (a daily log for ${target.dateKey} already exists)`,
              );
              skipped += 1;
              continue;
            }
            existingDailyLogKeys.add(dk);
          }
          const bodyNorm = files.fromFolder(normalizeLf(parsed ? parsed.body : raw), note, "");
          const fmTitle = parsed
            ? (readTitleFromFm(parsed.meta.title)?.slice(0, 200) ?? null)
            : null;
          const derivedTitle =
            fmTitle ?? extractFirstHeadingTitle(bodyNorm) ?? humanizeFilenameStem(rel);
          pendingNewPages.push({
            file,
            rel,
            spaceId: target.spaceId,
            kind: target.kind,
            dateKey: target.dateKey,
            title: derivedTitle,
            body: bodyNorm,
            extraFmLines: parsed?.extraFmLines ?? [],
            initialDiskHash: rawHash,
          });
          continue;
        }
      }
      skipped += 1;
      continue;
    }

    // Also detect untouched files that were simply renamed in the vault (lookup by THIS B4Work's state)!
    const knownEntity = baseline.knownByEntityKey.get(`${entityType}:${id}`);
    if (!knownAtRel && knownEntity && rawHash === knownEntity.contentHash && !hasChangedFile) {
      unchanged += 1;
      continue;
    }

    const titleFromFm = readTitleFromFm(parsed.meta.title);

    if (entityType === "page") {
      const existing = core.getPage(id);
      if (!existing) {
        const status = getEntityStatus("page", id);
        if (status.kind === "missing") {
          if (!importNewPages) {
            unknownPageFiles.push(rel);
            skipped += 1;
            continue;
          }
          if (!EXPLICIT_ENTITY_ID_RE.test(id)) {
            conflicts.push({
              file: rel,
              id,
              entityType: "page",
              reason: "Invalid b4work_id in frontmatter",
            });
            continue;
          }
          if (pendingNewPages.length >= MAX_NEW_MIRROR_PAGES) {
            warnings.push(
              `Reached max ${MAX_NEW_MIRROR_PAGES} new vault pages per import; skipped "${rel}".`,
            );
            skipped += 1;
            continue;
          }
          const pathTarget = classifyUntrackedMirrorPagePath(rel, spaceIdBySlugLower);
          const fmSpaceSlug =
            typeof parsed.meta.space === "string" ? parsed.meta.space.trim().toLowerCase() : "";
          const spaceFromFm =
            fmSpaceSlug &&
            fmSpaceSlug !== NO_SPACE_LABEL.toLowerCase() &&
            fmSpaceSlug !== "global" &&
            fmSpaceSlug !== "inbox"
              ? (spaceIdBySlugLower.get(fmSpaceSlug) ?? null)
              : null;
          const targetSpaceId = pathTarget?.spaceId ?? spaceFromFm ?? null;

          let targetKind: "doc" | "daily_log" =
            parsed.meta.kind === "daily_log" || pathTarget?.kind === "daily_log"
              ? "daily_log"
              : "doc";
          const fmDateKey =
            typeof parsed.meta.date_key === "string" && isValidCalendarDateKey(parsed.meta.date_key)
              ? parsed.meta.date_key
              : null;
          let targetDateKey: string | null =
            targetKind === "daily_log" ? (fmDateKey ?? pathTarget?.dateKey ?? null) : null;
          if (targetKind === "daily_log" && !targetDateKey) {
            targetKind = "doc";
            targetDateKey = null;
          }

          const pagesAllowedForTarget =
            targetSpaceId !== null
              ? core.isModuleEnabled("pages", targetSpaceId)
              : pagesGlobalMode === "enabled";
          if (!pagesAllowedForTarget) {
            warnings.push(`${rel}: skipped new page (Pages module is disabled for target scope)`);
            skipped += 1;
            continue;
          }
          if (targetKind === "daily_log" && targetDateKey) {
            const dk = `${targetSpaceId ?? "__global__"}::${targetDateKey}`;
            if (existingDailyLogKeys.has(dk)) {
              warnings.push(
                `${rel}: skipped new daily log (a daily log for ${targetDateKey} already exists)`,
              );
              skipped += 1;
              continue;
            }
            existingDailyLogKeys.add(dk);
          }

          const bodyNorm = files.fromFolder(normalizeLf(parsed.body), note, "");
          const derivedTitle = (
            titleFromFm ??
            extractFirstHeadingTitle(bodyNorm) ??
            humanizeFilenameStem(rel)
          ).slice(0, 200);
          pendingNewPages.push({
            file,
            rel,
            explicitId: id,
            fromOtherB4Work: true,
            spaceId: targetSpaceId,
            kind: targetKind,
            dateKey: targetDateKey,
            title: derivedTitle,
            body: bodyNorm,
            extraFmLines: parsed.extraFmLines,
            initialDiskHash: rawHash,
          });
          continue;
        }
        skipped += 1;
        continue;
      }
      const nextTitle = titleFromFm ?? existing.title;
      const existingNorm = normalizeLf(existing.contentMd);
      const bodyNormalized = files.fromFolder(normalizeLf(parsed.body), note, existingNorm);
      if (nextTitle === existing.title && bodyNormalized === existingNorm) {
        unchanged += 1;
        continue;
      }
      if (nextTitle.length > 200) {
        conflicts.push({
          file: rel,
          id,
          entityType: "page",
          reason: "Title exceeds 200-character limit",
        });
        continue;
      }
      const pagesAllowedForPage =
        existing.spaceId !== null
          ? core.isModuleEnabled("pages", existing.spaceId)
          : pagesGlobalMode === "enabled";
      if (!pagesAllowedForPage) {
        conflicts.push({
          file: rel,
          id,
          entityType: "page",
          reason: "Pages module is disabled for this page",
        });
        continue;
      }
      if (!options.force) {
        const conflictReason = detectImportVersionConflict(
          "Page",
          hasValidVersion,
          rawVer,
          existing.version,
          knownEntity,
          baseline.hasLocalState,
          prevManifestEntry,
          rawHash,
        );
        if (conflictReason) {
          conflicts.push({
            file: rel,
            id,
            entityType: "page",
            reason: conflictReason,
          });
          continue;
        }
      }
      pendingOps.push({
        file,
        rel,
        entityType: "page",
        id,
        title: nextTitle,
        body: bodyNormalized,
        extraFmLines: parsed.extraFmLines,
        expectedVersion: existing.version,
        initialDiskHash: rawHash,
      });
    } else {
      const existing = core.getItem(id);
      if (!existing) {
        const status = getEntityStatus("item", id);
        if (status.kind === "missing") {
          unknownItemFiles.push(rel);
        }
        skipped += 1;
        continue;
      }
      const nextTitle = titleFromFm ?? existing.title;
      const existingNorm = normalizeLf(existing.description);
      const bodyNormalized = files.fromFolder(normalizeLf(parsed.body), note, existingNorm);

      // Parse optional frontmatter metadata edits (`priority`, `scheduled_for`, `waiting_on`, `completed`, `status`)
      const itemPatch: UpdateItemInput = {};
      let metaChanged = false;
      let metaError: string | null = null;

      if (parsed.meta.priority !== undefined) {
        const pr = ItemPrioritySchema.safeParse(parsed.meta.priority);
        if (!pr.success) {
          metaError = `Invalid priority "${String(parsed.meta.priority)}"`;
        } else if (pr.data !== existing.priority) {
          itemPatch.priority = pr.data as ItemPriority;
          metaChanged = true;
        }
      }

      if (!metaError && "scheduled_for" in parsed.meta) {
        const rawSched = parsed.meta.scheduled_for;
        const schedVal = rawSched === "" || rawSched === "null" ? null : rawSched;
        if (schedVal === null) {
          if (existing.scheduledFor !== null) {
            itemPatch.scheduledFor = null;
            metaChanged = true;
          }
        } else {
          if (typeof schedVal !== "string" || !isValidCalendarDateKey(schedVal)) {
            metaError = `Invalid scheduled_for "${String(rawSched)}" (expected valid YYYY-MM-DD)`;
          } else if (schedVal !== existing.scheduledFor) {
            itemPatch.scheduledFor = schedVal;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("scheduled_for" in parsed.meta) &&
        existing.scheduledFor !== null &&
        prevManifestEntry !== undefined
      ) {
        // User deleted the `scheduled_for` line in Obsidian on an edited file -> clear schedule!
        itemPatch.scheduledFor = null;
        metaChanged = true;
      }

      if (!metaError && "waiting_on" in parsed.meta) {
        const rawWait = parsed.meta.waiting_on;
        const waitVal = rawWait === "" || rawWait === "null" ? null : rawWait;
        if (waitVal === null) {
          if (existing.waitingOn !== null) {
            itemPatch.waitingOn = null;
            metaChanged = true;
          }
        } else {
          const wt = WaitingOnSchema.safeParse(waitVal);
          if (!wt.success) {
            metaError = `Invalid waiting_on "${String(rawWait)}"`;
          } else if (wt.data !== existing.waitingOn) {
            itemPatch.waitingOn = wt.data as WaitingOn;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("waiting_on" in parsed.meta) &&
        existing.waitingOn !== null &&
        prevManifestEntry !== undefined
      ) {
        itemPatch.waitingOn = null;
        metaChanged = true;
      }

      if (!metaError && "due_at" in parsed.meta) {
        const parsedDue = parseMirrorDueAt(parsed.meta.due_at);
        if (!parsedDue.ok) {
          metaError = parsedDue.error;
        } else if (parsedDue.value !== existing.dueAt) {
          itemPatch.dueAt = parsedDue.value;
          metaChanged = true;
        }
      } else if (
        !metaError &&
        !("due_at" in parsed.meta) &&
        existing.dueAt !== null &&
        (prevManifestEntry?.fmVersion ?? 0) >= 2
      ) {
        // Only clear dueAt on omission when file was exported by Mirror v2+ (preserves v1.1 vault upgrade safety!)
        itemPatch.dueAt = null;
        metaChanged = true;
      }

      if (!metaError && "estimate_min" in parsed.meta) {
        const rawEst = parsed.meta.estimate_min;
        if (rawEst === "" || rawEst === "null" || rawEst === "~" || rawEst === null) {
          if (existing.estimatedMinutes !== null) {
            itemPatch.estimatedMinutes = null;
            metaChanged = true;
          }
        } else {
          const parsedEst =
            typeof rawEst === "number"
              ? rawEst
              : typeof rawEst === "string" && /^\d+$/.test(rawEst.trim())
                ? Number(rawEst.trim())
                : Number.NaN;
          if (!Number.isInteger(parsedEst) || parsedEst < 1 || parsedEst > 480) {
            metaError = `Invalid estimate_min "${String(rawEst)}" (expected integer 1-480)`;
          } else if (parsedEst !== existing.estimatedMinutes) {
            itemPatch.estimatedMinutes = parsedEst;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("estimate_min" in parsed.meta) &&
        existing.estimatedMinutes !== null &&
        (prevManifestEntry?.fmVersion ?? 0) >= 3
      ) {
        itemPatch.estimatedMinutes = null;
        metaChanged = true;
      }

      if (!metaError && "start_time" in parsed.meta) {
        const rawTime = parsed.meta.start_time;
        const timeVal =
          rawTime === "" || rawTime === "null" || rawTime === "~" || rawTime === null
            ? null
            : rawTime;
        const existingTime = readItemStartTime(existing.meta);
        if (timeVal === null) {
          if (existingTime !== null) {
            itemPatch.startTime = null;
            metaChanged = true;
          }
        } else {
          const normalized = normalizeStartTime(
            typeof timeVal === "string" ? timeVal.trim() : String(timeVal),
          );
          if (!normalized) {
            metaError = `Invalid start_time "${String(rawTime)}" (expected 24-hour HH:MM such as 14:30)`;
          } else if (normalized !== existingTime) {
            itemPatch.startTime = normalized;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("start_time" in parsed.meta) &&
        readItemStartTime(existing.meta) !== null &&
        (prevManifestEntry?.fmVersion ?? 0) >= CURRENT_FM_VERSION
      ) {
        itemPatch.startTime = null;
        metaChanged = true;
      }

      if (!metaError && "day_slot" in parsed.meta) {
        const rawSlot = parsed.meta.day_slot;
        const slotVal =
          rawSlot === "" || rawSlot === "null" || rawSlot === "~" || rawSlot === null
            ? null
            : rawSlot;
        if (slotVal === null) {
          if (existing.daySlot !== null) {
            itemPatch.daySlot = null;
            metaChanged = true;
          }
        } else {
          const parsedSlot = DaySlotSchema.safeParse(
            typeof slotVal === "string" ? slotVal.trim().toLowerCase() : slotVal,
          );
          if (!parsedSlot.success) {
            metaError = `Invalid day_slot "${String(rawSlot)}" (expected morning, afternoon, or evening)`;
          } else if (parsedSlot.data !== existing.daySlot) {
            itemPatch.daySlot = parsedSlot.data as DaySlot;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("day_slot" in parsed.meta) &&
        existing.daySlot !== null &&
        (prevManifestEntry?.fmVersion ?? 0) >= 3
      ) {
        itemPatch.daySlot = null;
        metaChanged = true;
      }

      if (!metaError && "waiting_note" in parsed.meta) {
        const rawNote = parsed.meta.waiting_note;
        const isQuotedNote = parsed.quotedKeys?.has("waiting_note") ?? false;
        const noteVal =
          rawNote === "" || (!isQuotedNote && (rawNote === "null" || rawNote === "~"))
            ? null
            : typeof rawNote === "string"
              ? rawNote.trim() || null
              : String(rawNote).trim() || null;
        if (noteVal && noteVal.length > 500) {
          metaError = "waiting_note exceeds 500-character limit";
        } else if (noteVal !== existing.waitingNote) {
          itemPatch.waitingNote = noteVal;
          metaChanged = true;
        }
      } else if (
        !metaError &&
        !("waiting_note" in parsed.meta) &&
        existing.waitingNote !== null &&
        (prevManifestEntry?.fmVersion ?? 0) >= 2
      ) {
        itemPatch.waitingNote = null;
        metaChanged = true;
      }

      if (!metaError && typeof parsed.meta.completed === "boolean") {
        const wasDone = Boolean(existing.completedAt);
        if (parsed.meta.completed !== wasDone) {
          itemPatch.completedAt = parsed.meta.completed ? core.nowIso() : null;
          metaChanged = true;
        }
      }

      if (!metaError && typeof parsed.meta.status === "string" && existing.spaceId) {
        const spaceStatuses = statusesBySpaceId.get(existing.spaceId) ?? [];
        const wanted = parsed.meta.status.trim().toLowerCase();
        if (wanted) {
          const matchedStatus = spaceStatuses.find((st) => st.name.toLowerCase() === wanted);
          if (!matchedStatus) {
            metaError = `Unknown status "${parsed.meta.status}" for this Space`;
          } else if (matchedStatus.id !== existing.statusId) {
            itemPatch.statusId = matchedStatus.id;
            metaChanged = true;
          }
        }
      }

      if (!metaError && "b4work_project" in parsed.meta && existing.spaceId) {
        const rawProj = parsed.meta.b4work_project;
        const projVal = typeof rawProj === "string" ? rawProj.trim() : "";
        const spaceProjects = core.listProjects(existing.spaceId, { includeArchived: true });
        if (!projVal) {
          const defaultList = spaceProjects.find((p) => p.archivedAt === null) ?? spaceProjects[0];
          if (defaultList && defaultList.id !== (existing.projectId ?? null)) {
            itemPatch.projectId = defaultList.id;
            metaChanged = true;
          }
        } else {
          const lowerProj = projVal.toLowerCase();
          const matchedProject = spaceProjects.find(
            (p) =>
              p.name.trim().toLowerCase() === lowerProj ||
              p.slug.toLowerCase() === lowerProj ||
              p.id === projVal,
          );
          if (!matchedProject) {
            metaError = `Unknown list or project "${projVal}" for this Space`;
          } else if (matchedProject.id !== (existing.projectId ?? null)) {
            itemPatch.projectId = matchedProject.id;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("b4work_project" in parsed.meta) &&
        existing.spaceId &&
        (prevManifestEntry?.fmVersion ?? 0) >= 5
      ) {
        const spaceProjects = core.listProjects(existing.spaceId, { includeArchived: true });
        const defaultList = spaceProjects.find((p) => p.archivedAt === null) ?? spaceProjects[0];
        if (defaultList && defaultList.id !== (existing.projectId ?? null)) {
          itemPatch.projectId = defaultList.id;
          metaChanged = true;
        }
      }

      if (!metaError && "b4work_labels" in parsed.meta) {
        const rawLabels = Array.isArray(parsed.meta.b4work_labels) ? parsed.meta.b4work_labels : [];
        const resolvedIds: string[] = [];
        const unknownNames: string[] = [];
        const seenResolved = new Set<string>();
        const existingLabelSet = new Set(existing.labelIds);
        for (const rawName of rawLabels) {
          const norm = rawName.trim().toLowerCase();
          if (!norm) continue;
          const spaceMatch = existing.spaceId
            ? spaceLabelByNorm.get(existing.spaceId)?.get(norm)
            : undefined;
          const globalMatch = globalLabelByNorm.get(norm);
          const candidates = [spaceMatch, globalMatch].filter((v): v is string => Boolean(v));
          if (candidates.length === 0) {
            unknownNames.push(rawName);
            continue;
          }
          // When Global and Space labels share the same name, prefer an unassigned candidate
          // already attached to the item so editing the note body never silently swaps/drops it!
          const preferred =
            candidates.find((cid) => existingLabelSet.has(cid) && !seenResolved.has(cid)) ??
            candidates.find((cid) => !seenResolved.has(cid)) ??
            candidates[0];
          if (preferred && !seenResolved.has(preferred)) {
            seenResolved.add(preferred);
            resolvedIds.push(preferred);
          }
        }
        for (const unk of unknownNames) {
          warnings.push(`${rel}: ignored unknown label "${unk}"`);
        }
        // Only apply if either resolved list has matches or user explicitly cleared to [] (never wipe valid labels on a typo!)
        const typoOnly =
          rawLabels.length > 0 && resolvedIds.length === 0 && unknownNames.length > 0;
        if (!typoOnly) {
          const prevSorted = [...existing.labelIds].sort();
          const nextSorted = [...resolvedIds].sort();
          if (
            prevSorted.length !== nextSorted.length ||
            prevSorted.some((v, idx) => v !== nextSorted[idx])
          ) {
            itemPatch.labelIds = resolvedIds;
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("b4work_labels" in parsed.meta) &&
        existing.labelIds.length > 0 &&
        prevManifestEntry !== undefined
      ) {
        itemPatch.labelIds = [];
        metaChanged = true;
      }

      const existingAllLinks = readItemLinks(existing.meta);
      const existingLinks = readItemLinks(existing.meta, { allowAppSchemes: false });
      const existingAppLinks = existingAllLinks.filter((lk) => !validateItemLinkUrl(lk.url).ok);
      if (!metaError && "b4work_links" in parsed.meta) {
        const rawLinkEntries = Array.isArray(parsed.meta.b4work_links)
          ? parsed.meta.b4work_links
          : [];
        const parsedLinks = parseMirrorItemLinks(rawLinkEntries, existingLinks);
        if (!parsedLinks.ok) {
          metaError = parsedLinks.error;
        } else {
          const sameLinks =
            parsedLinks.links.length === existingLinks.length &&
            parsedLinks.links.every((lk, idx) => {
              const prev = existingLinks[idx];
              return (
                prev !== undefined &&
                prev.url === lk.url &&
                prev.kind === lk.kind &&
                (prev.title ?? undefined) === (lk.title ?? undefined)
              );
            });
          if (!sameLinks) {
            const combinedLinks = [...parsedLinks.links, ...existingAppLinks].slice(
              0,
              MAX_ITEM_LINKS,
            );
            const { links: _omitLinks, ...restMeta } = existing.meta;
            itemPatch.meta =
              combinedLinks.length === 0 ? restMeta : { ...restMeta, links: combinedLinks };
            metaChanged = true;
          }
        }
      } else if (
        !metaError &&
        !("b4work_links" in parsed.meta) &&
        existingLinks.length > 0 &&
        (prevManifestEntry?.fmVersion ?? 0) >= 4
      ) {
        const { links: _omitLinks, ...restMeta } = existing.meta;
        itemPatch.meta =
          existingAppLinks.length === 0 ? restMeta : { ...restMeta, links: existingAppLinks };
        metaChanged = true;
      }

      if (metaError) {
        conflicts.push({
          file: rel,
          id,
          entityType: "item",
          reason: metaError,
        });
        continue;
      }

      if (nextTitle === existing.title && bodyNormalized === existingNorm && !metaChanged) {
        unchanged += 1;
        continue;
      }
      if (nextTitle.length > 240) {
        conflicts.push({
          file: rel,
          id,
          entityType: "item",
          reason: "Title exceeds 240-character limit",
        });
        continue;
      }
      if (!options.force) {
        const conflictReason = detectImportVersionConflict(
          "Item",
          hasValidVersion,
          rawVer,
          existing.version,
          knownEntity,
          baseline.hasLocalState,
          prevManifestEntry,
          rawHash,
        );
        if (conflictReason) {
          conflicts.push({
            file: rel,
            id,
            entityType: "item",
            reason: conflictReason,
          });
          continue;
        }
      }
      pendingOps.push({
        file,
        rel,
        entityType: "item",
        id,
        title: nextTitle,
        body: bodyNormalized,
        itemPatch,
        extraFmLines: parsed.extraFmLines,
        expectedVersion: existing.version,
        initialDiskHash: rawHash,
      });
    }
  }

  // Deduplicate edited files sharing the same b4work_id (e.g. Obsidian duplicate note copy)
  // Report all duplicates as per-file conflicts so unrelated files still import cleanly!
  const opsByEntityKey = new Map<string, PendingImportOp[]>();
  for (const op of pendingOps) {
    const key = `${op.entityType}:${op.id}`;
    const bucket = opsByEntityKey.get(key) ?? [];
    bucket.push(op);
    opsByEntityKey.set(key, bucket);
  }
  const uniqueOps: PendingImportOp[] = [];
  for (const bucket of opsByEntityKey.values()) {
    if (bucket.length > 1) {
      const names = bucket.map((o) => o.rel).join(", ");
      for (const dup of bucket) {
        conflicts.push({
          file: dup.rel,
          id: dup.id,
          entityType: dup.entityType,
          reason: `Duplicate b4work_id found across multiple vault files (${names})`,
        });
      }
    } else if (bucket[0]) {
      uniqueOps.push(bucket[0]);
    }
  }

  // Deduplicate new foreign pages sharing the same explicit b4work_id
  const newPagesByExplicitId = new Map<string, PendingNewPageOp[]>();
  const uniqueNewPages: PendingNewPageOp[] = [];
  for (const np of pendingNewPages) {
    if (!np.explicitId) {
      uniqueNewPages.push(np);
      continue;
    }
    const bucket = newPagesByExplicitId.get(np.explicitId) ?? [];
    bucket.push(np);
    newPagesByExplicitId.set(np.explicitId, bucket);
  }
  for (const [dupId, bucket] of newPagesByExplicitId) {
    if (bucket.length > 1) {
      const names = bucket.map((o) => o.rel).join(", ");
      for (const dup of bucket) {
        conflicts.push({
          file: dup.rel,
          id: dupId,
          entityType: "page",
          reason: `Duplicate b4work_id found across multiple vault files (${names})`,
        });
      }
    } else if (bucket[0]) {
      uniqueNewPages.push(bucket[0]);
    }
  }

  // Files come first, so that no text ever points to one that isn't there
  for (const { body } of [...uniqueOps, ...uniqueNewPages]) files.keepFilesOf(body);
  warnings.push(...files.warnings);

  if (dryRun || (uniqueOps.length === 0 && uniqueNewPages.length === 0)) {
    const plannedPages = dryRun ? uniqueOps.filter((op) => op.entityType === "page").length : 0;
    const plannedItems = dryRun ? uniqueOps.filter((op) => op.entityType === "item").length : 0;
    const plannedCreated = dryRun ? uniqueNewPages.length : 0;
    return {
      sourceDir: root,
      batchId: null,
      pagesUpdated: plannedPages,
      ...(importNewPages || plannedCreated > 0 ? { pagesCreated: plannedCreated } : {}),
      itemsUpdated: plannedItems,
      filesAdded: files.added.size,
      unchanged,
      skipped,
      conflicts,
      unknownPageFiles,
      unknownItemFiles,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  // Phase 2: Apply ALL validated edits & new pages inside ONE atomic SQLite transaction!
  const batchId = options.batchId ?? randomUUID();
  const writeOpts: MutationOptions = {
    ...options,
    actor: options.actor ?? { type: "user", id: "vault-mirror" },
    batchId,
  };

  let pagesUpdated = 0;
  let pagesCreated = 0;
  let itemsUpdated = 0;
  const refreshedRecords: Array<{
    rel: string;
    file: string;
    entityType: "page" | "item";
    extraFmLines: string[];
    expectedDiskHash?: string;
    isNew?: boolean;
    fromOtherB4Work?: boolean;
    page?: Page;
    item?: Item;
  }> = [];

  core.runInTransaction(() => {
    for (const op of uniqueOps) {
      if (op.entityType === "page") {
        const updated = core.updatePage(
          op.id,
          {
            title: op.title,
            contentMd: op.body,
            expectedVersion: op.expectedVersion,
          },
          writeOpts,
        );
        pagesUpdated += 1;
        refreshedRecords.push({
          rel: op.rel,
          file: op.file,
          entityType: "page",
          extraFmLines: op.extraFmLines,
          expectedDiskHash: op.initialDiskHash,
          page: updated,
        });
      } else {
        const updated = core.updateItem(
          op.id,
          {
            ...(op.itemPatch ?? {}),
            title: op.title,
            description: op.body,
            expectedVersion: op.expectedVersion,
          },
          writeOpts,
        );
        itemsUpdated += 1;
        refreshedRecords.push({
          rel: op.rel,
          file: op.file,
          entityType: "item",
          extraFmLines: op.extraFmLines,
          expectedDiskHash: op.initialDiskHash,
          item: updated,
        });
      }
    }
    for (const np of uniqueNewPages) {
      const created = core.createPage(
        {
          ...(np.explicitId ? { id: np.explicitId } : {}),
          spaceId: np.spaceId,
          kind: np.kind,
          dateKey: np.dateKey,
          title: np.title,
          contentMd: np.body,
        },
        writeOpts,
      );
      pagesCreated += 1;
      refreshedRecords.push({
        rel: np.rel,
        file: np.file,
        entityType: "page",
        extraFmLines: np.extraFmLines,
        expectedDiskHash: np.initialDiskHash,
        isNew: true,
        fromOtherB4Work: np.fromOtherB4Work,
        page: created,
      });
    }
  });

  // Phase 3: Refresh file frontmatter version, manifest hashes & local mirror_state after commit
  // while preserving user Obsidian properties (and leaving foreign B4Work pages untouched on disk)!
  const spaces = core.listSpacesWithMeta();
  const slugBySpaceId = new Map(spaces.map((s) => [s.space.id, s.space.slug]));
  const statusById = new Map<string, string>();
  for (const s of spaces) {
    for (const st of s.statuses) statusById.set(st.id, st.name);
  }
  const latestLabelNameById = new Map(core.listLabels().map((l) => [l.id, l.name]));
  const latestManifest = readManifest(root);
  const stateUpserts: MirrorStateUpsert[] = [];
  let stampedAny = false;

  for (const rec of refreshedRecords) {
    if (rec.entityType === "page" && rec.page) {
      if (rec.fromOtherB4Work) {
        // Keep the other B4Work's file bytes untouched on disk so the other computer sees no
        // spurious version downgrade, and remember its hash locally in our mirror_state.
        if (rec.expectedDiskHash) {
          stateUpserts.push({
            entityType: "page",
            entityId: rec.page.id,
            relPathPosix: toPosixPath(rec.rel),
            contentHash: rec.expectedDiskHash,
            entityVersion: rec.page.version,
            ownedByExport: false,
          });
        }
        continue;
      }
      // Mid-import race guard: never clobber edits typed in Obsidian while importing!
      if (rec.expectedDiskHash) {
        const actionLabel = rec.isNew ? "created page" : "imported page";
        try {
          const curHash = sha256Hex(
            readMirrorFileSafe(
              root,
              rec.file,
              rec.isNew ? MAX_NEW_PAGE_BYTES : MAX_MIRROR_FILE_BYTES,
            ),
          );
          if (curHash !== rec.expectedDiskHash) {
            warnings.push(
              `${rec.rel}: ${actionLabel} in B4Work, but skipped stamping frontmatter because file changed on disk during import`,
            );
            continue;
          }
        } catch {
          warnings.push(
            `${rec.rel}: ${actionLabel} in B4Work, but could not re-read file to stamp frontmatter`,
          );
          continue;
        }
      }
      const slug = rec.page.spaceId ? (slugBySpaceId.get(rec.page.spaceId) ?? "space") : null;
      const contentMd = files.toFolder(rec.page.contentMd, toPosixPath(rec.rel));
      const content = renderPageMarkdown({ ...rec.page, contentMd }, slug, rec.extraFmLines);
      files.copyFilesOf(rec.page.contentMd);
      writeMirrorFileAtomic(root, rec.rel, content);
      const stampedHash = sha256Hex(content);
      latestManifest.files[rec.rel] = {
        id: rec.page.id,
        entityType: "page",
        dbVersion: rec.page.version,
        sha256: stampedHash,
        fmVersion: CURRENT_FM_VERSION,
      };
      stateUpserts.push({
        entityType: "page",
        entityId: rec.page.id,
        relPathPosix: toPosixPath(rec.rel),
        contentHash: stampedHash,
        entityVersion: rec.page.version,
        ownedByExport: !rec.isNew,
      });
      stampedAny = true;
    } else if (rec.entityType === "item" && rec.item) {
      if (rec.expectedDiskHash) {
        try {
          const curHash = sha256Hex(readMirrorFileSafe(root, rec.file));
          if (curHash !== rec.expectedDiskHash) {
            warnings.push(
              `${rec.rel}: imported item into B4Work, but skipped stamping frontmatter because file changed on disk during import`,
            );
            continue;
          }
        } catch {
          warnings.push(
            `${rec.rel}: imported item into B4Work, but could not re-read file to stamp frontmatter`,
          );
          continue;
        }
      }
      const slug = rec.item.spaceId ? (slugBySpaceId.get(rec.item.spaceId) ?? "space") : null;
      const statusName = rec.item.statusId ? (statusById.get(rec.item.statusId) ?? null) : null;
      const projectName = rec.item.projectId
        ? (core.getProject(rec.item.projectId)?.name ?? null)
        : null;
      const labelNames = rec.item.labelIds
        .map((lid) => latestLabelNameById.get(lid))
        .filter((n): n is string => Boolean(n))
        .sort((a, b) => a.localeCompare(b));
      const description = files.toFolder(rec.item.description, toPosixPath(rec.rel));
      const item = { ...rec.item, description };
      const content = renderItemMarkdown(
        item,
        slug,
        statusName,
        labelNames,
        rec.extraFmLines,
        projectName,
      );
      files.copyFilesOf(rec.item.description);
      writeMirrorFileAtomic(root, rec.rel, content);
      const stampedHash = sha256Hex(content);
      latestManifest.files[rec.rel] = {
        id: rec.item.id,
        entityType: "item",
        dbVersion: rec.item.version,
        sha256: stampedHash,
        fmVersion: CURRENT_FM_VERSION,
      };
      stateUpserts.push({
        entityType: "item",
        entityId: rec.item.id,
        relPathPosix: toPosixPath(rec.rel),
        contentHash: stampedHash,
        entityVersion: rec.item.version,
        ownedByExport: true,
      });
      stampedAny = true;
    }
  }
  if (stampedAny || files.added.size > 0) {
    latestManifest.attachments = files.toManifest();
    writeMirrorFileAtomic(root, MANIFEST_FILENAME, `${JSON.stringify(latestManifest, null, 2)}\n`);
  }
  persistMirrorState(
    core,
    baseline.folderKey,
    !baseline.hasLocalState && stateUpserts.length > 0 ? baseline.bridgeEntries : [],
    stateUpserts,
    [],
  );

  return {
    sourceDir: root,
    batchId,
    pagesUpdated,
    ...(importNewPages || pagesCreated > 0 ? { pagesCreated } : {}),
    itemsUpdated,
    filesAdded: files.added.size,
    unchanged,
    skipped,
    conflicts,
    unknownPageFiles,
    unknownItemFiles,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

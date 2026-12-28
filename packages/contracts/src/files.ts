/*
 * Files that are part of a text, such as a screenshot or an offer. The text points to them with an
 * address like "/files/3fa9c2e17b04d8153fa9c2e17b04d815/offer.pdf".
 */

/** Enough for a screenshot, a long document or a short recording. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Days an unreferenced file is kept before Settings offers to delete it (daily backups keep 14). */
export const UNUSED_FILE_MIN_AGE_DAYS = 30;

/** A file that is in B4Work now. */
export interface AddedFile {
  address: string;
  /** What it was called, such as "Offer (final).pdf" */
  name: string;
  sizeBytes: number;
}

export type FileUsageKind =
  | "item"
  | "page"
  | "page_revision"
  | "item_template"
  | "page_template"
  | "space"
  | "habit"
  | "cycle"
  | "focus"
  | "proposal";

export interface FileUsageRef {
  kind: FileUsageKind;
  id: string;
  title: string;
  spaceId: string | null;
  spaceName: string | null;
  spaceSlug?: string | null;
  /** True when the file is mentioned in a comment on an item. */
  inComment?: boolean;
  /** True when the item is archived. */
  archived?: boolean;
  /** True when the record is currently in Trash. */
  inTrash?: boolean;
  /** For pages: "doc" or "daily_log". */
  pageKind?: "doc" | "daily_log";
  dateKey?: string | null;
}

export type StoredFileStatus = "used" | "undo_history" | "recent_unused" | "unused";

export interface StoredFileEntry {
  storedName: string;
  /** Display filename found in texts mentioning this file, or null if never saved in any text. */
  name: string | null;
  /** Safe `/files/<id>/<name>` address for viewing or saving this file. */
  address: string;
  sizeBytes: number;
  /** When the file was added on disk (ISO timestamp from file mtime). */
  addedAt: string;
  /** Where this file is used (items, pages, older versions, templates, Trash, etc.). */
  usages: FileUsageRef[];
  status: StoredFileStatus;
}

export interface FileStorageSummary {
  /** Size of the SQLite data file (including WAL if present) on disk in bytes. */
  databaseSizeBytes: number;
  /** Number of stored files in `<dbDir>/files/`. */
  fileCount: number;
  /** Combined size of all stored files in `<dbDir>/files/` in bytes. */
  totalBytes: number;
  /** Unreferenced files older than 30 days that can safely be deleted. */
  unusedCount: number;
  unusedBytes: number;
  /** Unreferenced files added within the last 30 days (kept for recent backups). */
  recentUnusedCount: number;
  recentUnusedBytes: number;
  unusedMinAgeDays: number;
  /** Off-site backup folder path if configured, so cleanup dialogs can mention copies stay there. */
  offsiteBackupDir: string | null;
  /** Stored files sorted largest first, then newest first. */
  files: StoredFileEntry[];
}

export interface CleanupUnusedFilesResult {
  deletedCount: number;
  freedBytes: number;
  storage: FileStorageSummary;
}

export interface AboutStorageSummary {
  databaseSizeBytes: number;
  fileCount: number;
  totalFilesBytes: number;
}

export interface FileAddress {
  /** Made from the content, so the same file always has the same one */
  id: string;
  /** What someone calls the file who saves it */
  name: string;
}

const ADDRESS_RE = /^\/files\/([0-9a-f]{32})\/([^\s/\\?#]+)$/;

/** Reads the address of a file. Any other address gives null. */
export function readFileAddress(address: string): FileAddress | null {
  const [, id, name] = ADDRESS_RE.exec(address) ?? [];
  if (!id || !name) return null;
  let decoded = name;
  try {
    // Browsers and Markdown readers write "ü" as "%C3%BC"
    decoded = decodeURIComponent(name);
  } catch {
    decoded = name;
  }
  if (decoded === "." || decoded === ".." || /[/\\]/.test(decoded)) return null;
  return { id, name: decoded };
}

/** What browsers show by themselves, by the ending of its name. They save everything else. */
const SHOWN_TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** The ending of a name with its dot, such as ".pdf", or nothing. */
export function fileEnding(name: string): string {
  return /\.[a-z0-9]{1,10}$/i.exec(name)?.[0].toLowerCase() ?? "";
}

/** The type of a file that browsers show, or null for one that they save. Takes addresses too. */
export function shownType(name: string): string | null {
  return SHOWN_TYPES[fileEnding(name)] ?? null;
}

/** Whether a text shows the file itself, rather than a link to it. Takes addresses too. */
export function isPicture(name: string): boolean {
  return shownType(name)?.startsWith("image/") ?? false;
}

/** What a text says about a file. For a picture that is what it shows, which has no ending. */
export function fileWords({ address, name }: Pick<AddedFile, "address" | "name">): string {
  return isPicture(address) ? name.slice(0, name.length - fileEnding(name).length) : name;
}

/** Puts a file into a text: a picture shows up there, and to anything else there is a link. */
export function fileMarkdown(file: Pick<AddedFile, "address" | "name">): string {
  return `${isPicture(file.address) ? "!" : ""}[${plainWords(fileWords(file))}](${file.address})`;
}

/** Keeps the signs in a name from making it bold, or from ending the link. */
function plainWords(name: string): string {
  return name.replace(/[\\`*<~[\]]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");
}

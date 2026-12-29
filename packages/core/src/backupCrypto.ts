import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { B4WorkError } from "./errors.ts";
import {
  DEFAULT_COPY_CHUNK_BYTES,
  ensureSafeFilesDirAsync,
  hasSqliteMagicHeader,
  isEncryptedBackupFilename,
  MAX_STORED_FILE_BYTES,
  type OffsiteBackupInvalidReason,
  STORED_FILE_NAME_RE,
} from "./offsiteCommon.ts";

/*
 * Password-based authenticated encryption for off-site backup copies and attachments.
 *
 * Uses only Node's built-in `node:crypto` (zero external dependencies, safe to load inside the
 * isolated `offsiteWorker` child process without pulling in Zod or SQLite):
 * - Key derivation: `scrypt` (N=32768, r=8, p=1, 32-byte per-workspace random salt -> 32-byte key).
 * - File encryption: chunked `AES-256-GCM` with a per-file random 16-byte nonce (deriving a unique
 *   per-file 32-byte encryption key via HMAC-SHA256) and a fresh 12-byte random IV per chunk.
 * - Authenticated header line: plain-text self-identifying preamble (`B4WORK-ENCRYPTED-BACKUP v1 ...`)
 *   whose SHA-256 is bound into every chunk's AAD alongside the chunk index and final-chunk flag,
 *   preventing header tampering, chunk reordering, truncation, and trailing-byte injection.
 * - Attachment obfuscation: off-site files are stored as `<32-hex-hmac>.enc` (hiding both original
 *   extensions and unsalted content hashes), with the validated stored filename encrypted inside the
 *   authenticated payload envelope.
 * - Local key storage: the derived key (NEVER the user's password) lives in a private `0600` file
 *   (`backup.key`) beside `state.sqlite`, outside SQLite, exports, logs, and off-site copies.
 */

export const ENCRYPTED_BACKUP_HEADER_PREFIX = "B4WORK-ENCRYPTED-BACKUP ";
export const ENCRYPTED_BACKUP_HEADER_V1_PREFIX = "B4WORK-ENCRYPTED-BACKUP v1 ";
export const BACKUP_KEY_FILENAME = "backup.key";
export const BACKUP_PASSWORD_MIN_LENGTH = 8;
export const BACKUP_PASSWORD_MAX_LENGTH = 1024;

export const DEFAULT_SCRYPT_N = 32_768;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;
const MIN_SCRYPT_N = 1024;
const MAX_SCRYPT_N = 262_144;
const SCRYPT_BASE_MAXMEM = 128 * 1024 * 1024;

export const DEFAULT_ENCRYPTED_CHUNK_BYTES = DEFAULT_COPY_CHUNK_BYTES;
const MIN_CHUNK_BYTES = 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

const KEY_BYTES = 32;
const SALT_BYTES = 32;
const FILE_NONCE_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const CHUNK_FLAGS_BYTES = 1;
const CHUNK_LEN_BYTES = 4;
export const CHUNK_OVERHEAD_BYTES = CHUNK_FLAGS_BYTES + CHUNK_LEN_BYTES + IV_BYTES + AUTH_TAG_BYTES;
const CHUNK_FLAG_MORE = 0x00;
const CHUNK_FLAG_FINAL = 0x01;
const MAX_HEADER_LINE_BYTES = 4096;

const HEX_16_RE = /^[0-9a-f]{16}$/;
const HEX_32_RE = /^[0-9a-f]{32}$/;

export const ENCRYPTED_ATTACHMENT_FILE_RE = /^[0-9a-f]{32}\.b4work-enc$/;

export type BackupCryptoFailureReason =
  "PASSWORD_REQUIRED" | "WRONG_PASSWORD" | "TAMPERED" | "INVALID_FORMAT";

export class BackupCryptoError extends B4WorkError {
  readonly reason: BackupCryptoFailureReason;

  constructor(reason: BackupCryptoFailureReason, message: string) {
    super("VALIDATION", message, { reason });
    this.name = "BackupCryptoError";
    this.reason = reason;
  }
}

export function isBackupCryptoError(err: unknown): err is BackupCryptoError {
  return err instanceof BackupCryptoError;
}

/** Persisted inside `<dbDir>/backup.key` (mode `0600`). Never contains the user's password. */
export interface BackupEncryptionKeyRecord {
  v: 1;
  kdf: "scrypt";
  n: number;
  r: number;
  p: number;
  salt: string; // base64 32 bytes
  key: string; // base64 32 bytes derived key
  keyId: string; // 16-hex identifier derived from key
  createdAt: string;
}

/** IPC payload passed only to the isolated `offsiteWorker` child process when encryption is active. */
export interface OffsiteWorkerEncryptionMaterial {
  keyBase64: string;
  saltBase64: string;
  n: number;
  r: number;
  p: number;
  keyId: string;
  appVersion: string;
}

export interface EncryptedFileHeader {
  version: 1;
  alg: "aes-256-gcm";
  kdf: "scrypt";
  n: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  chunkSize: number;
  kind: "backup" | "file";
  appVersion: string;
  keyId: string;
  contentMac?: string;
  headerByteLength: number;
  headerHash: Buffer;
}

export type InspectEncryptedHeaderResult =
  | { isEncrypted: false }
  | { isEncrypted: true; valid: true; header: EncryptedFileHeader }
  | { isEncrypted: true; valid: false; error: string };

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function validateScryptParams(n: number, r: number, p: number, salt: Buffer): void {
  if (!isPowerOfTwo(n) || n < MIN_SCRYPT_N || n > MAX_SCRYPT_N) {
    throw new BackupCryptoError("INVALID_FORMAT", "Unsupported encryption parameters (scrypt N).");
  }
  if (!Number.isInteger(r) || r < 1 || r > 32) {
    throw new BackupCryptoError("INVALID_FORMAT", "Unsupported encryption parameters (scrypt r).");
  }
  if (!Number.isInteger(p) || p < 1 || p > 16) {
    throw new BackupCryptoError("INVALID_FORMAT", "Unsupported encryption parameters (scrypt p).");
  }
  if (salt.byteLength !== SALT_BYTES) {
    throw new BackupCryptoError("INVALID_FORMAT", "Invalid encryption salt length.");
  }
}

export function validateBackupPassword(password: string): void {
  if (typeof password !== "string" || password.length < BACKUP_PASSWORD_MIN_LENGTH) {
    throw new B4WorkError(
      "VALIDATION",
      `Use a password of at least ${BACKUP_PASSWORD_MIN_LENGTH} characters.`,
    );
  }
  if (password.length > BACKUP_PASSWORD_MAX_LENGTH) {
    throw new B4WorkError(
      "VALIDATION",
      `Password can be at most ${BACKUP_PASSWORD_MAX_LENGTH} characters.`,
    );
  }
}

export function computeKeyId(masterKey: Buffer): string {
  return createHmac("sha256", masterKey)
    .update("b4work-enc-v1:key-id", "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function keyIdsMatch(a: string, b: string): boolean {
  if (!HEX_16_RE.test(a) || !HEX_16_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "ascii"), Buffer.from(b, "ascii"));
}

function deriveFileEncryptionKey(masterKey: Buffer, fileNonce: Buffer): Buffer {
  return createHmac("sha256", masterKey)
    .update("b4work-enc-v1:enc-key:", "utf8")
    .update(fileNonce)
    .digest();
}

function deriveAttachmentNameKey(masterKey: Buffer): Buffer {
  return createHmac("sha256", masterKey).update("b4work-enc-v1:attachment-name", "utf8").digest();
}

function deriveContentMacKey(masterKey: Buffer): Buffer {
  return createHmac("sha256", masterKey).update("b4work-enc-v1:content-mac", "utf8").digest();
}

/** Deterministic opaque `<32-hex>.b4work-enc` name for an attachment, hiding both extension and content hash. */
export function encryptedAttachmentFilename(masterKey: Buffer, storedFilename: string): string {
  const mac = createHmac("sha256", deriveAttachmentNameKey(masterKey))
    .update(storedFilename, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${mac}.b4work-enc`;
}

export async function computeContentMacChunkedAsync(
  masterKey: Buffer,
  filePath: string,
  options: { chunkBytes?: number; onChunk?: () => void } = {},
): Promise<string> {
  const chunkSize = options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const hmac = createHmac("sha256", deriveContentMacKey(masterKey));
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      hmac.update(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
      options.onChunk?.();
    }
    return hmac.digest("hex").slice(0, 32);
  } finally {
    await handle.close();
  }
}

export function deriveBackupMasterKeySync(
  password: string,
  params: { salt: Buffer; n: number; r: number; p: number },
): Buffer {
  validateScryptParams(params.n, params.r, params.p, params.salt);
  const maxmem = Math.max(SCRYPT_BASE_MAXMEM, 256 * params.n * params.r);
  return scryptSync(Buffer.from(password, "utf8"), params.salt, KEY_BYTES, {
    N: params.n,
    r: params.r,
    p: params.p,
    maxmem,
  });
}

export function deriveBackupMasterKeyAsync(
  password: string,
  params: { salt: Buffer; n: number; r: number; p: number },
): Promise<Buffer> {
  validateScryptParams(params.n, params.r, params.p, params.salt);
  const maxmem = Math.max(SCRYPT_BASE_MAXMEM, 256 * params.n * params.r);
  return new Promise((resolveKey, rejectKey) => {
    scrypt(
      Buffer.from(password, "utf8"),
      params.salt,
      KEY_BYTES,
      { N: params.n, r: params.r, p: params.p, maxmem },
      (err, derived) => {
        if (err) rejectKey(err);
        else resolveKey(derived);
      },
    );
  });
}

export async function createBackupKeyRecord(
  password: string,
  options: { nowIso?: string; n?: number; r?: number; p?: number } = {},
): Promise<BackupEncryptionKeyRecord> {
  validateBackupPassword(password);
  const n = options.n ?? DEFAULT_SCRYPT_N;
  const r = options.r ?? DEFAULT_SCRYPT_R;
  const p = options.p ?? DEFAULT_SCRYPT_P;
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveBackupMasterKeyAsync(password, { salt, n, r, p });
  return {
    v: 1,
    kdf: "scrypt",
    n,
    r,
    p,
    salt: salt.toString("base64"),
    key: key.toString("base64"),
    keyId: computeKeyId(key),
    createdAt: options.nowIso ?? new Date().toISOString(),
  };
}

export function toWorkerEncryptionMaterial(
  record: BackupEncryptionKeyRecord,
  appVersion: string,
): OffsiteWorkerEncryptionMaterial {
  return {
    keyBase64: record.key,
    saltBase64: record.salt,
    n: record.n,
    r: record.r,
    p: record.p,
    keyId: record.keyId,
    appVersion,
  };
}

// ---------------------------------------------------------------------------
// Private `0600` key file beside the database (`<dbDir>/backup.key`)
// ---------------------------------------------------------------------------

export function getBackupKeyPath(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:") return null;
  return join(dirname(resolve(dbPath)), BACKUP_KEY_FILENAME);
}

function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

export function parseBackupKeyRecord(raw: unknown): BackupEncryptionKeyRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || obj.kdf !== "scrypt") return null;
  if (
    typeof obj.n !== "number" ||
    typeof obj.r !== "number" ||
    typeof obj.p !== "number" ||
    typeof obj.salt !== "string" ||
    typeof obj.key !== "string" ||
    typeof obj.keyId !== "string"
  ) {
    return null;
  }
  const saltBuf = Buffer.from(obj.salt, "base64");
  const keyBuf = Buffer.from(obj.key, "base64");
  if (saltBuf.byteLength !== SALT_BYTES || keyBuf.byteLength !== KEY_BYTES) return null;
  try {
    validateScryptParams(obj.n, obj.r, obj.p, saltBuf);
  } catch {
    return null;
  }
  if (!keyIdsMatch(computeKeyId(keyBuf), obj.keyId)) return null;
  const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : new Date(0).toISOString();
  return {
    v: 1,
    kdf: "scrypt",
    n: obj.n,
    r: obj.r,
    p: obj.p,
    salt: obj.salt,
    key: obj.key,
    keyId: obj.keyId,
    createdAt,
  };
}

/** Writes `<dbDir>/backup.key` atomically with `0600` permissions, refusing symlinks. */
export function writeBackupKeyFile(dbPath: string, record: BackupEncryptionKeyRecord): string {
  const keyPath = getBackupKeyPath(dbPath);
  if (!keyPath) {
    throw new B4WorkError(
      "VALIDATION",
      "Backup encryption is not available for an in-memory database",
    );
  }
  const dir = dirname(keyPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.backup-key-tmp-${randomUUID()}`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    const existing = lstatSafe(keyPath);
    if (existing?.isSymbolicLink()) {
      throw new B4WorkError("VALIDATION", "Refusing to overwrite symbolic link for backup.key");
    }
    renameSync(tmpPath, keyPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup race
    }
    throw err;
  }
  return keyPath;
}

/** Reads `<dbDir>/backup.key` (never following symlinks), or null if absent or invalid. */
export function readBackupKeyFile(dbPath: string): BackupEncryptionKeyRecord | null {
  const keyPath = getBackupKeyPath(dbPath);
  if (!keyPath) return null;
  const st = lstatSafe(keyPath);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const raw = JSON.parse(readFileSync(keyPath, "utf8"));
    return parseBackupKeyRecord(raw);
  } catch {
    return null;
  }
}

export function hasBackupKeyFile(dbPath: string): boolean {
  return readBackupKeyFile(dbPath) !== null;
}

export function deleteBackupKeyFile(dbPath: string): void {
  const keyPath = getBackupKeyPath(dbPath);
  if (!keyPath) return;
  try {
    const st = lstatSafe(keyPath);
    if (st && !st.isSymbolicLink()) {
      rmSync(keyPath, { force: true });
    }
  } catch {
    // ignore cleanup race
  }
}

export function inspectBackupKeyFilePermissions(dbPath: string): {
  exists: boolean;
  valid: boolean;
  mode: number | null;
  tooPermissive: boolean;
  path: string | null;
  error?: string;
} {
  const keyPath = getBackupKeyPath(dbPath);
  if (!keyPath) {
    return { exists: false, valid: false, mode: null, tooPermissive: false, path: null };
  }
  const st = lstatSafe(keyPath);
  if (!st) {
    return { exists: false, valid: false, mode: null, tooPermissive: false, path: keyPath };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      exists: true,
      valid: false,
      mode: null,
      tooPermissive: false,
      path: keyPath,
      error: "backup.key must be a regular file, not a symbolic link",
    };
  }
  const mode = process.platform === "win32" ? null : Number(st.mode) & 0o777;
  const tooPermissive = mode !== null && (mode & 0o077) !== 0;
  const parsed = readBackupKeyFile(dbPath);
  if (!parsed) {
    return {
      exists: true,
      valid: false,
      mode,
      tooPermissive,
      path: keyPath,
      error: "backup.key is damaged or unreadable",
    };
  }
  return { exists: true, valid: true, mode, tooPermissive, path: keyPath };
}

// ---------------------------------------------------------------------------
// Header serialization, parsing, and expected sizes
// ---------------------------------------------------------------------------

function buildChunkAad(
  headerHash: Buffer,
  chunkIndex: number,
  flags: number,
  chunkLen: number,
): Buffer {
  const aad = Buffer.allocUnsafe(32 + 8 + 1 + 4);
  headerHash.copy(aad, 0);
  aad.writeBigUInt64BE(BigInt(chunkIndex), 32);
  aad.writeUInt8(flags, 40);
  aad.writeUInt32BE(chunkLen, 41);
  return aad;
}

export function serializeHeaderLine(fields: {
  n: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  chunkSize: number;
  kind: "backup" | "file";
  appVersion: string;
  keyId: string;
  contentMac?: string;
}): { lineBytes: Buffer; headerHash: Buffer } {
  const payload = {
    alg: "aes-256-gcm" as const,
    kdf: "scrypt" as const,
    n: fields.n,
    r: fields.r,
    p: fields.p,
    salt: fields.salt,
    nonce: fields.nonce,
    chunkSize: fields.chunkSize,
    kind: fields.kind,
    appVersion: fields.appVersion,
    keyId: fields.keyId,
    ...(fields.contentMac ? { contentMac: fields.contentMac } : {}),
  };
  const line = `${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${JSON.stringify(payload)}\n`;
  const lineBytes = Buffer.from(line, "utf8");
  const headerHash = createHash("sha256").update(lineBytes).digest();
  return { lineBytes, headerHash };
}

const MIN_SALT_BASE64 = Buffer.alloc(SALT_BYTES).toString("base64");
const MIN_NONCE_BASE64 = Buffer.alloc(FILE_NONCE_BYTES).toString("base64");
const MIN_KEY_ID_HEX = "0".repeat(16);
const MIN_CONTENT_MAC_HEX = "0".repeat(32);

/** Exact minimum serialized v1 header line bytes for a `kind: "file"` attachment. */
export const MIN_VALID_FILE_HEADER_LINE_BYTES = serializeHeaderLine({
  n: MIN_SCRYPT_N,
  r: 1,
  p: 1,
  salt: MIN_SALT_BASE64,
  nonce: MIN_NONCE_BASE64,
  chunkSize: MIN_CHUNK_BYTES,
  kind: "file",
  appVersion: "",
  keyId: MIN_KEY_ID_HEX,
}).lineBytes.byteLength;

/** Exact minimum serialized v1 header line bytes for any valid v1 header (without `contentMac`). */
export const MIN_VALID_HEADER_LINE_BYTES = MIN_VALID_FILE_HEADER_LINE_BYTES;

/** Exact minimum serialized v1 header line bytes for an off-site `kind: "backup"` with `contentMac`. */
export const MIN_VALID_BACKUP_HEADER_LINE_BYTES = serializeHeaderLine({
  n: MIN_SCRYPT_N,
  r: 1,
  p: 1,
  salt: MIN_SALT_BASE64,
  nonce: MIN_NONCE_BASE64,
  chunkSize: MIN_CHUNK_BYTES,
  kind: "backup",
  appVersion: "",
  keyId: MIN_KEY_ID_HEX,
  contentMac: MIN_CONTENT_MAC_HEX,
}).lineBytes.byteLength;

/** Lower bound on any valid v1 encrypted file size in bytes (for non-hydrating `lstat` checks). */
export const MIN_ENCRYPTED_FILE_BYTES = MIN_VALID_HEADER_LINE_BYTES + CHUNK_OVERHEAD_BYTES;

export function parseEncryptedHeaderBuffer(buf: Buffer): InspectEncryptedHeaderResult {
  const prefixBytes = Buffer.from(ENCRYPTED_BACKUP_HEADER_PREFIX, "ascii");
  if (buf.byteLength < prefixBytes.byteLength) {
    return { isEncrypted: false };
  }
  if (!buf.subarray(0, prefixBytes.byteLength).equals(prefixBytes)) {
    return { isEncrypted: false };
  }

  const newlineIdx = buf.indexOf(0x0a);
  if (newlineIdx === -1 || newlineIdx >= MAX_HEADER_LINE_BYTES) {
    return {
      isEncrypted: true,
      valid: false,
      error: "This encrypted backup file is damaged or has an incomplete header.",
    };
  }

  const headerLineBytes = buf.subarray(0, newlineIdx + 1);
  const lineText = buf.subarray(0, newlineIdx).toString("utf8");
  if (!lineText.startsWith(ENCRYPTED_BACKUP_HEADER_V1_PREFIX)) {
    return {
      isEncrypted: true,
      valid: false,
      error: "This encrypted backup was made with an unsupported encryption version.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lineText.slice(ENCRYPTED_BACKUP_HEADER_V1_PREFIX.length));
  } catch {
    return {
      isEncrypted: true,
      valid: false,
      error: "This encrypted backup file is damaged.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { isEncrypted: true, valid: false, error: "This encrypted backup file is damaged." };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.alg !== "aes-256-gcm" || obj.kdf !== "scrypt") {
    return {
      isEncrypted: true,
      valid: false,
      error: "This encrypted backup uses an unsupported encryption method.",
    };
  }
  if (
    typeof obj.n !== "number" ||
    typeof obj.r !== "number" ||
    typeof obj.p !== "number" ||
    typeof obj.salt !== "string" ||
    typeof obj.nonce !== "string" ||
    typeof obj.chunkSize !== "number" ||
    (obj.kind !== "backup" && obj.kind !== "file") ||
    typeof obj.keyId !== "string" ||
    !HEX_16_RE.test(obj.keyId)
  ) {
    return { isEncrypted: true, valid: false, error: "This encrypted backup file is damaged." };
  }

  const saltBuf = Buffer.from(obj.salt, "base64");
  const nonceBuf = Buffer.from(obj.nonce, "base64");
  if (saltBuf.byteLength !== SALT_BYTES || nonceBuf.byteLength !== FILE_NONCE_BYTES) {
    return { isEncrypted: true, valid: false, error: "This encrypted backup file is damaged." };
  }
  if (
    !Number.isInteger(obj.chunkSize) ||
    obj.chunkSize < MIN_CHUNK_BYTES ||
    obj.chunkSize > MAX_CHUNK_BYTES
  ) {
    return { isEncrypted: true, valid: false, error: "This encrypted backup file is damaged." };
  }
  try {
    validateScryptParams(obj.n, obj.r, obj.p, saltBuf);
  } catch (err) {
    return {
      isEncrypted: true,
      valid: false,
      error: err instanceof Error ? err.message : "Unsupported encryption parameters.",
    };
  }

  const contentMac =
    typeof obj.contentMac === "string" && HEX_32_RE.test(obj.contentMac)
      ? obj.contentMac
      : undefined;
  const appVersion = typeof obj.appVersion === "string" ? obj.appVersion : "unknown";
  const headerHash = createHash("sha256").update(headerLineBytes).digest();

  return {
    isEncrypted: true,
    valid: true,
    header: {
      version: 1,
      alg: "aes-256-gcm",
      kdf: "scrypt",
      n: obj.n,
      r: obj.r,
      p: obj.p,
      salt: obj.salt,
      nonce: obj.nonce,
      chunkSize: obj.chunkSize,
      kind: obj.kind,
      appVersion,
      keyId: obj.keyId,
      ...(contentMac ? { contentMac } : {}),
      headerByteLength: headerLineBytes.byteLength,
      headerHash,
    },
  };
}

export function inspectEncryptedHeaderSync(filePath: string): InspectEncryptedHeaderResult {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_HEADER_LINE_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_HEADER_LINE_BYTES, 0);
    return parseEncryptedHeaderBuffer(buf.subarray(0, bytesRead));
  } catch {
    return { isEncrypted: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export async function inspectEncryptedHeaderAsync(
  filePath: string,
): Promise<InspectEncryptedHeaderResult> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_HEADER_LINE_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_HEADER_LINE_BYTES, 0);
    return parseEncryptedHeaderBuffer(buf.subarray(0, bytesRead));
  } catch {
    return { isEncrypted: false };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
  }
}

export function expectedEncryptedFileSize(
  headerByteLength: number,
  plainBytes: number,
  chunkSize: number,
): number {
  const numChunks = plainBytes === 0 ? 1 : Math.ceil(plainBytes / chunkSize);
  return headerByteLength + plainBytes + numChunks * CHUNK_OVERHEAD_BYTES;
}

export function expectedEncryptedAttachmentSize(
  headerByteLength: number,
  storedFilename: string,
  plainFileBytes: number,
  chunkSize: number,
): number {
  const envelopeBytes = 2 + Buffer.byteLength(storedFilename, "utf8") + plainFileBytes;
  return expectedEncryptedFileSize(headerByteLength, envelopeBytes, chunkSize);
}

/** Exact header line length produced by `encryptAttachmentFileChunkedAtomicAsync` for `material` and `chunkBytes`. */
export function encryptedAttachmentHeaderByteLength(
  material: OffsiteWorkerEncryptionMaterial,
  chunkBytes: number = DEFAULT_ENCRYPTED_CHUNK_BYTES,
): number {
  const chunkSize = Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, chunkBytes));
  return serializeHeaderLine({
    n: material.n,
    r: material.r,
    p: material.p,
    salt: material.saltBase64,
    nonce: MIN_NONCE_BASE64,
    chunkSize,
    kind: "file",
    appVersion: material.appVersion,
    keyId: material.keyId,
  }).lineBytes.byteLength;
}

export function minEncryptedBackupSize(plainBackupBytes: number): number {
  return expectedEncryptedFileSize(
    MIN_VALID_BACKUP_HEADER_LINE_BYTES,
    plainBackupBytes,
    DEFAULT_ENCRYPTED_CHUNK_BYTES,
  );
}

export function minEncryptedAttachmentSize(storedFilename: string, plainFileBytes: number): number {
  return expectedEncryptedAttachmentSize(
    MIN_VALID_FILE_HEADER_LINE_BYTES,
    storedFilename,
    plainFileBytes,
    DEFAULT_ENCRYPTED_CHUNK_BYTES,
  );
}

/**
 * Inspects whether a backup file is plain SQLite, a valid encrypted backup, empty, or invalid.
 * When `checkHeaders` is false (used on non-hydrating cloud-drive status listings), relies only
 * on filename and `lstat` size so cloud-only stubs are never downloaded.
 */
export function inspectBackupFileMeta(
  fullPath: string,
  sizeBytes: number,
  filename: string,
  checkHeaders: boolean,
): { encrypted: boolean; invalidReason?: OffsiteBackupInvalidReason } {
  const namedEncrypted = isEncryptedBackupFilename(filename);
  if (sizeBytes === 0) {
    return { encrypted: namedEncrypted, invalidReason: "empty" };
  }
  if (!checkHeaders) {
    if (namedEncrypted) {
      return {
        encrypted: true,
        invalidReason: sizeBytes < MIN_ENCRYPTED_FILE_BYTES ? "invalid" : undefined,
      };
    }
    return {
      encrypted: false,
      invalidReason: sizeBytes < 100 ? "invalid" : undefined,
    };
  }

  const encHeader = inspectEncryptedHeaderSync(fullPath);
  if (encHeader.isEncrypted) {
    if (
      encHeader.valid &&
      encHeader.header.kind === "backup" &&
      sizeBytes >=
        expectedEncryptedFileSize(
          encHeader.header.headerByteLength,
          100,
          encHeader.header.chunkSize,
        )
    ) {
      return { encrypted: true };
    }
    return { encrypted: true, invalidReason: "invalid" };
  }
  if (namedEncrypted) {
    return { encrypted: true, invalidReason: "invalid" };
  }
  if (sizeBytes < 100 || !hasSqliteMagicHeader(fullPath)) {
    return { encrypted: false, invalidReason: "invalid" };
  }
  return { encrypted: false };
}

// ---------------------------------------------------------------------------
// Streaming chunked AEAD encryption (atomic `.partial` + rename)
// ---------------------------------------------------------------------------

async function renameAtomicAsync(from: string, to: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt === maxAttempts - 1 ||
        (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
      ) {
        throw err;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 40 * (attempt + 1)));
    }
  }
}

async function writeAllAsync(handle: Awaited<ReturnType<typeof open>>, buf: Buffer): Promise<void> {
  let written = 0;
  while (written < buf.byteLength) {
    const res = await handle.write(buf, written, buf.byteLength - written);
    written += res.bytesWritten;
  }
}

async function readUpToAsync(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const { bytesRead } = await handle.read(buf, total, maxBytes - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total === maxBytes ? buf : buf.subarray(0, total);
}

function encryptSingleChunk(
  encKey: Buffer,
  headerHash: Buffer,
  chunkIndex: number,
  isFinal: boolean,
  plaintext: Buffer,
): Buffer {
  const flags = isFinal ? CHUNK_FLAG_FINAL : CHUNK_FLAG_MORE;
  const iv = randomBytes(IV_BYTES);
  const aad = buildChunkAad(headerHash, chunkIndex, flags, plaintext.byteLength);
  const cipher = createCipheriv("aes-256-gcm", encKey, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(aad);
  const ct1 = cipher.update(plaintext);
  const ct2 = cipher.final();
  const tag = cipher.getAuthTag();

  const frame = Buffer.allocUnsafe(
    CHUNK_FLAGS_BYTES + CHUNK_LEN_BYTES + IV_BYTES + plaintext.byteLength + AUTH_TAG_BYTES,
  );
  frame.writeUInt8(flags, 0);
  frame.writeUInt32BE(plaintext.byteLength, 1);
  iv.copy(frame, 5);
  ct1.copy(frame, 17);
  ct2.copy(frame, 17 + ct1.byteLength);
  tag.copy(frame, 17 + ct1.byteLength + ct2.byteLength);
  return frame;
}

/**
 * Encrypts a SQLite backup file atomically into `dstPath` using chunked AES-256-GCM.
 * Streams in `chunkSize` pieces so memory stays bounded and emits `onChunk` heartbeats.
 */
export async function encryptBackupFileChunkedAtomicAsync(
  srcPath: string,
  dstPath: string,
  material: OffsiteWorkerEncryptionMaterial,
  options: {
    contentMac?: string;
    chunkBytes?: number;
    onChunk?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ headerByteLength: number; totalBytes: number }> {
  const chunkSize = Math.max(
    MIN_CHUNK_BYTES,
    Math.min(MAX_CHUNK_BYTES, options.chunkBytes ?? DEFAULT_ENCRYPTED_CHUNK_BYTES),
  );
  const masterKey = Buffer.from(material.keyBase64, "base64");
  const fileNonce = randomBytes(FILE_NONCE_BYTES);
  const encKey = deriveFileEncryptionKey(masterKey, fileNonce);
  const { lineBytes, headerHash } = serializeHeaderLine({
    n: material.n,
    r: material.r,
    p: material.p,
    salt: material.saltBase64,
    nonce: fileNonce.toString("base64"),
    chunkSize,
    kind: "backup",
    appVersion: material.appVersion,
    keyId: material.keyId,
    contentMac: options.contentMac,
  });

  const partialPath = `${dstPath}.${randomUUID().slice(0, 8)}.partial`;
  let srcHandle: Awaited<ReturnType<typeof open>> | null = null;
  let dstHandle: Awaited<ReturnType<typeof open>> | null = null;
  let totalBytes = 0;

  try {
    srcHandle = await open(srcPath, "r");
    dstHandle = await open(partialPath, "wx", 0o600);
    await writeAllAsync(dstHandle, lineBytes);
    totalBytes += lineBytes.byteLength;

    let current = await readUpToAsync(srcHandle, chunkSize);
    let chunkIndex = 0;
    if (current.byteLength === 0) {
      const frame = encryptSingleChunk(encKey, headerHash, 0, true, Buffer.alloc(0));
      await writeAllAsync(dstHandle, frame);
      totalBytes += frame.byteLength;
      options.onChunk?.();
    } else {
      while (true) {
        if (options.signal?.aborted) throw new Error("Copy canceled");
        const next = await readUpToAsync(srcHandle, chunkSize);
        const isFinal = next.byteLength === 0;
        const frame = encryptSingleChunk(encKey, headerHash, chunkIndex, isFinal, current);
        await writeAllAsync(dstHandle, frame);
        totalBytes += frame.byteLength;
        options.onChunk?.();
        chunkIndex += 1;
        if (isFinal) break;
        current = next;
      }
    }

    await dstHandle.close();
    dstHandle = null;
    await srcHandle.close();
    srcHandle = null;

    try {
      const targetLst = await lstat(dstPath);
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in off-site folder",
        );
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    await renameAtomicAsync(partialPath, dstPath);
    return { headerByteLength: lineBytes.byteLength, totalBytes };
  } finally {
    if (dstHandle) {
      try {
        await dstHandle.close();
      } catch {
        // ignore
      }
    }
    if (srcHandle) {
      try {
        await srcHandle.close();
      } catch {
        // ignore
      }
    }
    try {
      await rm(partialPath, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Encrypts a content-addressed attachment atomically into `dstPath` (named `<opaque-hmac>.enc`),
 * embedding `[2-byte BE storedFilenameLen][storedFilename][file bytes]` inside the chunked
 * AES-256-GCM stream and verifying the source file's SHA-256 prefix before publishing.
 */
export async function encryptAttachmentFileChunkedAtomicAsync(
  srcPath: string,
  storedFilename: string,
  dstPath: string,
  material: OffsiteWorkerEncryptionMaterial,
  options: {
    verifyContentHash?: boolean;
    chunkBytes?: number;
    maxFileBytes?: number;
    onChunk?: () => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ headerByteLength: number; totalBytes: number }> {
  if (!STORED_FILE_NAME_RE.test(storedFilename)) {
    throw new B4WorkError("VALIDATION", `Invalid stored filename: ${storedFilename}`);
  }
  const maxFileBytes = options.maxFileBytes ?? MAX_STORED_FILE_BYTES;
  const srcLst = await lstat(srcPath);
  if (srcLst.isSymbolicLink() || !srcLst.isFile()) {
    throw new B4WorkError("VALIDATION", "Refusing to encrypt symbolic link or non-regular file");
  }
  if (srcLst.size > maxFileBytes) {
    throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
  }

  const chunkSize = Math.max(
    MIN_CHUNK_BYTES,
    Math.min(MAX_CHUNK_BYTES, options.chunkBytes ?? DEFAULT_ENCRYPTED_CHUNK_BYTES),
  );
  const masterKey = Buffer.from(material.keyBase64, "base64");
  const fileNonce = randomBytes(FILE_NONCE_BYTES);
  const encKey = deriveFileEncryptionKey(masterKey, fileNonce);
  const { lineBytes, headerHash } = serializeHeaderLine({
    n: material.n,
    r: material.r,
    p: material.p,
    salt: material.saltBase64,
    nonce: fileNonce.toString("base64"),
    chunkSize,
    kind: "file",
    appVersion: material.appVersion,
    keyId: material.keyId,
  });

  const nameBytes = Buffer.from(storedFilename, "utf8");
  const envelopePrefix = Buffer.allocUnsafe(2 + nameBytes.byteLength);
  envelopePrefix.writeUInt16BE(nameBytes.byteLength, 0);
  nameBytes.copy(envelopePrefix, 2);

  const partialPath = `${dstPath}.${randomUUID().slice(0, 8)}.part`;
  let srcHandle: Awaited<ReturnType<typeof open>> | null = null;
  let dstHandle: Awaited<ReturnType<typeof open>> | null = null;
  let totalBytes = 0;

  try {
    const openReadFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const openedSrc = await open(srcPath, openReadFlags);
    srcHandle = openedSrc;
    const srcStat = await openedSrc.stat();
    if (!srcStat.isFile()) {
      throw new B4WorkError("VALIDATION", "Refusing to encrypt non-regular file");
    }
    if (srcStat.size > maxFileBytes) {
      throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
    }

    dstHandle = await open(partialPath, "wx", 0o600);
    await writeAllAsync(dstHandle, lineBytes);
    totalBytes += lineBytes.byteLength;

    const sha256 = createHash("sha256");
    let prefixPending: Buffer | null = envelopePrefix;
    let bodyBytesRead = 0;

    const readNextEnvelopeChunk = async (): Promise<Buffer> => {
      if (prefixPending) {
        const prefix = prefixPending;
        prefixPending = null;
        const bodyCapacity = Math.max(0, chunkSize - prefix.byteLength);
        const firstBody =
          bodyCapacity > 0 ? await readUpToAsync(openedSrc, bodyCapacity) : Buffer.alloc(0);
        if (firstBody.byteLength > 0) {
          bodyBytesRead += firstBody.byteLength;
          if (bodyBytesRead > maxFileBytes) {
            throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
          }
          sha256.update(firstBody);
        }
        return firstBody.byteLength > 0 ? Buffer.concat([prefix, firstBody]) : prefix;
      }
      const raw = await readUpToAsync(openedSrc, chunkSize);
      if (raw.byteLength > 0) {
        bodyBytesRead += raw.byteLength;
        if (bodyBytesRead > maxFileBytes) {
          throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
        }
        sha256.update(raw);
      }
      return raw;
    };

    let current = await readNextEnvelopeChunk();
    let chunkIndex = 0;
    while (true) {
      if (options.signal?.aborted) throw new Error("Copy canceled");
      const next = await readNextEnvelopeChunk();
      const isFinal = next.byteLength === 0;
      const frame = encryptSingleChunk(encKey, headerHash, chunkIndex, isFinal, current);
      await writeAllAsync(dstHandle, frame);
      totalBytes += frame.byteLength;
      options.onChunk?.();
      chunkIndex += 1;
      if (isFinal) break;
      current = next;
    }

    if (options.verifyContentHash !== false) {
      const id = sha256.digest("hex").slice(0, 32);
      if (!storedFilename.startsWith(id)) {
        throw new Error("The file is damaged");
      }
    }

    await dstHandle.close();
    dstHandle = null;
    await srcHandle.close();
    srcHandle = null;

    try {
      const targetLst = await lstat(dstPath);
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in off-site folder",
        );
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    await renameAtomicAsync(partialPath, dstPath);
    return { headerByteLength: lineBytes.byteLength, totalBytes };
  } finally {
    if (dstHandle) {
      try {
        await dstHandle.close();
      } catch {
        // ignore
      }
    }
    if (srcHandle) {
      try {
        await srcHandle.close();
      } catch {
        // ignore
      }
    }
    try {
      await rm(partialPath, { force: true });
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Streaming chunked AEAD decryption (backups & attachments)
// ---------------------------------------------------------------------------

function readExactSync(fd: number, target: Buffer): number {
  let total = 0;
  while (total < target.byteLength) {
    const n = readSync(fd, target, total, target.byteLength - total, null);
    if (n === 0) break;
    total += n;
  }
  return total;
}

function writeAllSync(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.byteLength) {
    written += writeSync(fd, buf, written, buf.byteLength - written);
  }
}

export function resolveKeyForHeaderSync(
  header: EncryptedFileHeader,
  options: { password?: string; keyRecord?: BackupEncryptionKeyRecord | null },
): Buffer {
  if (options.password !== undefined) {
    const derived = deriveBackupMasterKeySync(options.password, {
      salt: Buffer.from(header.salt, "base64"),
      n: header.n,
      r: header.r,
      p: header.p,
    });
    if (!keyIdsMatch(computeKeyId(derived), header.keyId)) {
      throw new BackupCryptoError("WRONG_PASSWORD", "Wrong password.");
    }
    return derived;
  }

  if (options.keyRecord && keyIdsMatch(options.keyRecord.keyId, header.keyId)) {
    return Buffer.from(options.keyRecord.key, "base64");
  }

  throw new BackupCryptoError(
    "PASSWORD_REQUIRED",
    "This backup is encrypted. Enter the password to check or restore it.",
  );
}

/**
 * Decrypts a chunked AEAD encrypted backup file synchronously into `dstPath` (mode `0600`).
 * Verifies every chunk's AES-256-GCM tag, chunk sequence, header AAD binding, non-truncation,
 * and absence of trailing bytes. Removes `dstPath` on any failure.
 */
export function decryptBackupFileToPathSync(
  srcPath: string,
  dstPath: string,
  options: { password?: string; keyRecord?: BackupEncryptionKeyRecord | null },
): { header: EncryptedFileHeader; masterKey: Buffer } {
  const inspected = inspectEncryptedHeaderSync(srcPath);
  if (!inspected.isEncrypted) {
    throw new BackupCryptoError("INVALID_FORMAT", "File is not an encrypted B4Work backup.");
  }
  if (!inspected.valid) {
    throw new BackupCryptoError("TAMPERED", inspected.error);
  }
  const { header } = inspected;
  if (header.kind !== "backup") {
    throw new BackupCryptoError(
      "INVALID_FORMAT",
      "This encrypted file is an attachment, not a database backup.",
    );
  }

  const masterKey = resolveKeyForHeaderSync(header, options);
  const encKey = deriveFileEncryptionKey(masterKey, Buffer.from(header.nonce, "base64"));

  let srcFd: number | null = null;
  let dstFd: number | null = null;
  const tamperedMsg = "This encrypted backup file is damaged or has been changed.";

  try {
    srcFd = openSync(srcPath, "r");
    // Advance past header line
    const skipBuf = Buffer.allocUnsafe(header.headerByteLength);
    if (readExactSync(srcFd, skipBuf) !== header.headerByteLength) {
      throw new BackupCryptoError("TAMPERED", tamperedMsg);
    }

    dstFd = openSync(
      dstPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
      0o600,
    );

    const frameHead = Buffer.allocUnsafe(CHUNK_FLAGS_BYTES + CHUNK_LEN_BYTES + IV_BYTES);
    let chunkIndex = 0;
    let sawFinal = false;

    while (true) {
      const headRead = readExactSync(srcFd, frameHead);
      if (headRead === 0) {
        if (!sawFinal) throw new BackupCryptoError("TAMPERED", tamperedMsg);
        break;
      }
      if (sawFinal || headRead !== frameHead.byteLength) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }

      const flags = frameHead.readUInt8(0);
      if (flags !== CHUNK_FLAG_MORE && flags !== CHUNK_FLAG_FINAL) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const ctLen = frameHead.readUInt32BE(1);
      if (ctLen > header.chunkSize || (flags === CHUNK_FLAG_MORE && ctLen === 0)) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const iv = frameHead.subarray(5, 17);

      const bodyAndTag = Buffer.allocUnsafe(ctLen + AUTH_TAG_BYTES);
      if (readExactSync(srcFd, bodyAndTag) !== bodyAndTag.byteLength) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const ciphertext = bodyAndTag.subarray(0, ctLen);
      const authTag = bodyAndTag.subarray(ctLen);

      const aad = buildChunkAad(header.headerHash, chunkIndex, flags, ctLen);
      let plain1: Buffer;
      let plain2: Buffer;
      try {
        const decipher = createDecipheriv("aes-256-gcm", encKey, iv, {
          authTagLength: AUTH_TAG_BYTES,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        plain1 = decipher.update(ciphertext);
        plain2 = decipher.final();
      } catch {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }

      if (plain1.byteLength > 0) writeAllSync(dstFd, plain1);
      if (plain2.byteLength > 0) writeAllSync(dstFd, plain2);

      chunkIndex += 1;
      if (flags === CHUNK_FLAG_FINAL) {
        sawFinal = true;
      }
    }

    return { header, masterKey };
  } catch (err) {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
      dstFd = null;
    }
    try {
      rmSync(dstPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  } finally {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
    }
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Decrypts a single encrypted attachment `<opaque>.b4work-enc` from an off-site `files/` folder
 * directly into `targetFilesDir/<originalStoredFilename>`, verifying AEAD authentication tags,
 * envelope filename validity, content SHA-256 integrity, non-symlink directories/targets, and
 * `MAX_FILE_BYTES` size bounds before publishing atomically.
 */
export async function decryptAttachmentIntoDirAsync(
  srcPath: string,
  targetFilesDir: string,
  resolveKey: (header: EncryptedFileHeader) => Promise<Buffer | null>,
  options: { maxFileBytes?: number } = {},
): Promise<{ status: "copied" | "skipped"; storedFilename: string }> {
  const maxFileBytes = options.maxFileBytes ?? MAX_STORED_FILE_BYTES;
  await ensureSafeFilesDirAsync(targetFilesDir, { create: false });

  const srcLst = await lstat(srcPath);
  if (srcLst.isSymbolicLink() || !srcLst.isFile()) {
    throw new B4WorkError("VALIDATION", "Refusing to read symbolic link or non-regular file");
  }

  const tamperedMsg = "Encrypted file is damaged or has been changed.";

  const state: {
    srcHandle: Awaited<ReturnType<typeof open>> | null;
    dstHandle: Awaited<ReturnType<typeof open>> | null;
    partPath: string | null;
    storedFilename: string | null;
    headerPrefixBuf: Buffer;
    contentBytes: number;
  } = {
    srcHandle: null,
    dstHandle: null,
    partPath: null,
    storedFilename: null,
    headerPrefixBuf: Buffer.alloc(0),
    contentBytes: 0,
  };

  try {
    const readFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const srcHandle = await open(srcPath, readFlags);
    state.srcHandle = srcHandle;
    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile()) {
      throw new B4WorkError("VALIDATION", "Refusing to read non-regular file");
    }

    const headerProbe = Buffer.allocUnsafe(MAX_HEADER_LINE_BYTES);
    const { bytesRead: headerProbeRead } = await srcHandle.read(
      headerProbe,
      0,
      MAX_HEADER_LINE_BYTES,
      0,
    );
    const inspected = parseEncryptedHeaderBuffer(headerProbe.subarray(0, headerProbeRead));
    if (!inspected.isEncrypted || !inspected.valid) {
      throw new BackupCryptoError("TAMPERED", tamperedMsg);
    }
    const { header } = inspected;
    if (header.kind !== "file") {
      throw new BackupCryptoError("INVALID_FORMAT", "Encrypted file is not an attachment.");
    }

    const masterKey = await resolveKey(header);
    if (!masterKey) {
      throw new BackupCryptoError(
        "WRONG_PASSWORD",
        "Encrypted file could not be unlocked with this password.",
      );
    }

    const encKey = deriveFileEncryptionKey(masterKey, Buffer.from(header.nonce, "base64"));

    let readPos = header.headerByteLength;
    const readExactFromSrc = async (target: Buffer): Promise<number> => {
      let total = 0;
      while (total < target.byteLength) {
        const { bytesRead } = await srcHandle.read(
          target,
          total,
          target.byteLength - total,
          readPos,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
        readPos += bytesRead;
      }
      return total;
    };

    const frameHead = Buffer.allocUnsafe(CHUNK_FLAGS_BYTES + CHUNK_LEN_BYTES + IV_BYTES);
    const sha256 = createHash("sha256");
    let chunkIndex = 0;
    let sawFinal = false;

    const ensurePartOpen = async (): Promise<Awaited<ReturnType<typeof open>>> => {
      if (state.dstHandle) return state.dstHandle;
      await ensureSafeFilesDirAsync(targetFilesDir, { create: true, mode: 0o700 });
      state.partPath = join(targetFilesDir, `.decrypt-${randomUUID()}.part`);
      const writeFlags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0);
      state.dstHandle = await open(state.partPath, writeFlags, 0o600);
      return state.dstHandle;
    };

    const handlePlainBytes = async (chunkPlain: Buffer) => {
      let data = chunkPlain;
      if (state.storedFilename === null) {
        const combined =
          state.headerPrefixBuf.byteLength > 0
            ? Buffer.concat([state.headerPrefixBuf, data])
            : data;
        if (combined.byteLength < 2) {
          state.headerPrefixBuf = combined;
          return;
        }
        const nameLen = combined.readUInt16BE(0);
        if (nameLen === 0 || nameLen > 64) {
          throw new BackupCryptoError("TAMPERED", tamperedMsg);
        }
        if (combined.byteLength < 2 + nameLen) {
          state.headerPrefixBuf = combined;
          return;
        }
        const candidateName = combined.subarray(2, 2 + nameLen).toString("utf8");
        if (!STORED_FILE_NAME_RE.test(candidateName)) {
          throw new BackupCryptoError("TAMPERED", tamperedMsg);
        }
        state.storedFilename = candidateName;
        state.headerPrefixBuf = Buffer.alloc(0);
        data = combined.subarray(2 + nameLen);
      }
      if (data.byteLength > 0) {
        if (state.contentBytes + data.byteLength > maxFileBytes) {
          throw new B4WorkError(
            "PAYLOAD_TOO_LARGE",
            "Encrypted attachment exceeds maximum allowed size",
          );
        }
        const dst = await ensurePartOpen();
        sha256.update(data);
        await writeAllAsync(dst, data);
        state.contentBytes += data.byteLength;
      }
    };

    while (true) {
      const headRead = await readExactFromSrc(frameHead);
      if (headRead === 0) {
        if (!sawFinal) throw new BackupCryptoError("TAMPERED", tamperedMsg);
        break;
      }
      if (sawFinal || headRead !== frameHead.byteLength) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }

      const flags = frameHead.readUInt8(0);
      if (flags !== CHUNK_FLAG_MORE && flags !== CHUNK_FLAG_FINAL) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const ctLen = frameHead.readUInt32BE(1);
      if (ctLen > header.chunkSize || (flags === CHUNK_FLAG_MORE && ctLen === 0)) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const iv = frameHead.subarray(5, 17);

      const bodyAndTag = Buffer.allocUnsafe(ctLen + AUTH_TAG_BYTES);
      if ((await readExactFromSrc(bodyAndTag)) !== bodyAndTag.byteLength) {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }
      const ciphertext = bodyAndTag.subarray(0, ctLen);
      const authTag = bodyAndTag.subarray(ctLen);

      const aad = buildChunkAad(header.headerHash, chunkIndex, flags, ctLen);
      let plain: Buffer;
      try {
        const decipher = createDecipheriv("aes-256-gcm", encKey, iv, {
          authTagLength: AUTH_TAG_BYTES,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(authTag);
        const p1 = decipher.update(ciphertext);
        const p2 = decipher.final();
        plain = p2.byteLength > 0 ? Buffer.concat([p1, p2]) : p1;
      } catch {
        throw new BackupCryptoError("TAMPERED", tamperedMsg);
      }

      await handlePlainBytes(plain);

      chunkIndex += 1;
      if (flags === CHUNK_FLAG_FINAL) {
        sawFinal = true;
      }
    }

    const storedFilename = state.storedFilename;
    if (!storedFilename) {
      throw new BackupCryptoError("TAMPERED", tamperedMsg);
    }
    const id = sha256.digest("hex").slice(0, 32);
    if (!storedFilename.startsWith(id)) {
      throw new BackupCryptoError("TAMPERED", tamperedMsg);
    }

    if (state.dstHandle) {
      await state.dstHandle.close();
      state.dstHandle = null;
    } else {
      // 0-byte content shouldn't happen for valid B4Work uploads, but handle defensively
      const dst = await ensurePartOpen();
      await dst.close();
      state.dstHandle = null;
    }

    const finalPath = join(targetFilesDir, storedFilename);
    try {
      const existing = await lstat(finalPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in files folder",
        );
      }
      if (existing.size === state.contentBytes) {
        return { status: "skipped", storedFilename };
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    if (!state.partPath) {
      throw new BackupCryptoError("TAMPERED", tamperedMsg);
    }
    await renameAtomicAsync(state.partPath, finalPath);
    state.partPath = null;
    return { status: "copied", storedFilename };
  } finally {
    if (state.dstHandle) {
      try {
        await state.dstHandle.close();
      } catch {
        // ignore
      }
    }
    if (state.srcHandle) {
      try {
        await state.srcHandle.close();
      } catch {
        // ignore
      }
    }
    if (state.partPath) {
      try {
        await rm(state.partPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

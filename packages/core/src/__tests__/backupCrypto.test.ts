import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKUP_PASSWORD_MAX_LENGTH,
  BACKUP_PASSWORD_MIN_LENGTH,
  BackupCryptoError,
  CHUNK_OVERHEAD_BYTES,
  createBackupKeyRecord,
  decryptAttachmentIntoDirAsync,
  decryptBackupFileToPathSync,
  ENCRYPTED_BACKUP_HEADER_V1_PREFIX,
  encryptAttachmentFileChunkedAtomicAsync,
  encryptBackupFileChunkedAtomicAsync,
  getBackupKeyPath,
  inspectBackupFileMeta,
  inspectBackupKeyFilePermissions,
  MIN_ENCRYPTED_FILE_BYTES,
  MIN_VALID_BACKUP_HEADER_LINE_BYTES,
  MIN_VALID_FILE_HEADER_LINE_BYTES,
  minEncryptedAttachmentSize,
  minEncryptedBackupSize,
  parseEncryptedHeaderBuffer,
  readBackupKeyFile,
  serializeHeaderLine,
  toWorkerEncryptionMaterial,
  validateBackupPassword,
  writeBackupKeyFile,
} from "../backupCrypto.ts";

function makePatternBuffer(length: number, seed = 17): Buffer {
  const buf = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = (i * 31 + seed + (i >> 8)) & 0xff;
  }
  return buf;
}

function storedNameForContent(content: Buffer, ext = ".bin"): string {
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 32);
  return `${digest}${ext}`;
}

/** Splits an encrypted file buffer into its header line bytes and raw AEAD chunk frames. */
function splitEncryptedFrames(buf: Buffer): { header: Buffer; frames: Buffer[] } {
  const headerEnd = buf.indexOf(0x0a);
  if (headerEnd === -1) throw new Error("Missing encrypted header newline");
  const header = buf.subarray(0, headerEnd + 1);
  const frames: Buffer[] = [];
  let offset = headerEnd + 1;
  while (offset < buf.byteLength) {
    const ctLen = buf.readUInt32BE(offset + 1);
    const frameLen = CHUNK_OVERHEAD_BYTES + ctLen;
    frames.push(buf.subarray(offset, offset + frameLen));
    offset += frameLen;
  }
  return { header, frames };
}

/** Creates a symlink, returning false on Windows when symlink creation is denied by EPERM. */
function tryCreateSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      return false;
    }
    throw err;
  }
}

describe("backupCrypto low-level chunking, AAD binding, header parsing, key file safety, and password bounds", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-crypto-unit-")));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("round-trips untampered 0-byte, exact-chunk-boundary, and multi-chunk (>= 3 chunks) attachments and backups", async () => {
    const root = makeTempDir();
    const srcDir = join(root, "src");
    const encDir = join(root, "enc");
    const outDir = join(root, "out");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(encDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const keyRecord = await createBackupKeyRecord("round-trip-password-01", { n: 1024 });
    const masterKey = Buffer.from(keyRecord.key, "base64");
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
    const resolveKey = async () => masterKey;
    const chunkBytes = 1024;
    // Envelope prefix is 2-byte length + "<32-hex>.bin" (36 bytes) = 38 bytes
    const envelopePrefixBytes = 38;

    const attachmentCases = [
      { label: "0-byte attachment", bytes: Buffer.alloc(0), expectedChunks: 1 },
      {
        label: "exact single-chunk envelope boundary",
        bytes: makePatternBuffer(chunkBytes - envelopePrefixBytes, 1),
        expectedChunks: 1,
      },
      {
        label: "exact 3-chunk envelope boundary",
        bytes: makePatternBuffer(chunkBytes * 3 - envelopePrefixBytes, 2),
        expectedChunks: 3,
      },
      {
        label: "exact 3-chunk plaintext boundary (4 chunks with envelope)",
        bytes: makePatternBuffer(chunkBytes * 3, 3),
        expectedChunks: 4,
      },
      {
        label: "multi-chunk unaligned attachment (4 chunks)",
        bytes: makePatternBuffer(chunkBytes * 3 + 413, 4),
        expectedChunks: 4,
      },
    ];

    for (let i = 0; i < attachmentCases.length; i += 1) {
      const testCase = attachmentCases[i];
      if (!testCase) continue;
      const storedFilename = storedNameForContent(testCase.bytes, ".bin");
      const srcPath = join(srcDir, `${i}-${storedFilename}`);
      const encPath = join(encDir, `att-${i}.b4work-enc`);
      writeFileSync(srcPath, testCase.bytes);

      let chunksEncrypted = 0;
      await encryptAttachmentFileChunkedAtomicAsync(srcPath, storedFilename, encPath, material, {
        chunkBytes,
        onChunk: () => {
          chunksEncrypted += 1;
        },
      });
      expect(chunksEncrypted, testCase.label).toBe(testCase.expectedChunks);
      expect(splitEncryptedFrames(readFileSync(encPath)).frames.length, testCase.label).toBe(
        testCase.expectedChunks,
      );

      const caseOutDir = join(outDir, `case-${i}`);
      const first = await decryptAttachmentIntoDirAsync(encPath, caseOutDir, resolveKey);
      expect(first, testCase.label).toEqual({ status: "copied", storedFilename });
      expect(readFileSync(join(caseOutDir, storedFilename)), testCase.label).toEqual(
        testCase.bytes,
      );
      expect(readdirSync(caseOutDir), testCase.label).toEqual([storedFilename]);

      // Decrypting again into the same folder skips the existing identical-size file cleanly
      const second = await decryptAttachmentIntoDirAsync(encPath, caseOutDir, resolveKey);
      expect(second, testCase.label).toEqual({ status: "skipped", storedFilename });
    }

    // Also verify backup chunked round-trips across 0-byte, exact boundary, and >= 3 chunks
    for (const [idx, size] of [0, chunkBytes, chunkBytes * 3, chunkBytes * 3 + 271].entries()) {
      const plain = makePatternBuffer(size, 50 + idx);
      const srcBackup = join(srcDir, `backup-${idx}.sqlite`);
      const encBackup = join(encDir, `backup-${idx}.sqlite.enc`);
      const decBackup = join(outDir, `backup-${idx}.sqlite`);
      writeFileSync(srcBackup, plain);

      await encryptBackupFileChunkedAtomicAsync(srcBackup, encBackup, material, { chunkBytes });
      decryptBackupFileToPathSync(encBackup, decBackup, { keyRecord });
      expect(readFileSync(decBackup)).toEqual(plain);
    }
  });

  it("rejects chunk-swap and chunk-duplication tampering via chunkIndex AAD binding on both backups and attachments", async () => {
    const root = makeTempDir();
    const keyRecord = await createBackupKeyRecord("chunk-aad-password-02", { n: 1024 });
    const masterKey = Buffer.from(keyRecord.key, "base64");
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
    const resolveKey = async () => masterKey;
    const chunkBytes = 1024;

    // 1. Multi-chunk backup (4 chunks: chunks 0, 1, 2 are MORE with identical 1024-byte ctLen; chunk 3 is FINAL)
    const backupPlain = makePatternBuffer(chunkBytes * 3 + 200, 7);
    const srcBackup = join(root, "plain.sqlite");
    const encBackup = join(root, "orig.sqlite.enc");
    writeFileSync(srcBackup, backupPlain);
    await encryptBackupFileChunkedAtomicAsync(srcBackup, encBackup, material, { chunkBytes });

    const { header: bHead, frames: bFrames } = splitEncryptedFrames(readFileSync(encBackup));
    expect(bFrames.length).toBe(4);
    const [bf0, bf1, bf2, bf3] = bFrames;
    if (!bf0 || !bf1 || !bf2 || !bf3) throw new Error("Expected 4 backup frames");

    // Swap chunk 0 and chunk 1 (both MORE, same length -> only chunkIndex in AAD catches this!)
    const swappedBackup = join(root, "swapped.sqlite.enc");
    writeFileSync(swappedBackup, Buffer.concat([bHead, bf1, bf0, bf2, bf3]));
    const swappedOut = join(root, "swapped.sqlite");
    expect(() =>
      decryptBackupFileToPathSync(swappedBackup, swappedOut, { keyRecord }),
    ).toThrowError(BackupCryptoError);
    expect(existsSync(swappedOut)).toBe(false);

    // Duplicate chunk 0 at chunk 1 -> chunkIndex AAD catches this!
    const dupBackup = join(root, "dup.sqlite.enc");
    writeFileSync(dupBackup, Buffer.concat([bHead, bf0, bf0, bf1, bf2, bf3]));
    const dupOut = join(root, "dup.sqlite");
    expect(() => decryptBackupFileToPathSync(dupBackup, dupOut, { keyRecord })).toThrowError(
      BackupCryptoError,
    );
    expect(existsSync(dupOut)).toBe(false);

    // 2. Multi-chunk attachment (4 chunks: swap chunk 1 & chunk 2, and duplicate chunk 1)
    const attPlain = makePatternBuffer(chunkBytes * 3 + 300, 9);
    const storedFilename = storedNameForContent(attPlain, ".bin");
    const srcAtt = join(root, storedFilename);
    const encAtt = join(root, "orig.b4work-enc");
    writeFileSync(srcAtt, attPlain);
    await encryptAttachmentFileChunkedAtomicAsync(srcAtt, storedFilename, encAtt, material, {
      chunkBytes,
    });

    const { header: aHead, frames: aFrames } = splitEncryptedFrames(readFileSync(encAtt));
    expect(aFrames.length).toBe(4);
    const [af0, af1, af2, af3] = aFrames;
    if (!af0 || !af1 || !af2 || !af3) throw new Error("Expected 4 attachment frames");

    // Swap chunks 1 and 2 (after chunk 0 has already parsed storedFilename and opened `.part`)
    const swappedAtt = join(root, "swapped.b4work-enc");
    writeFileSync(swappedAtt, Buffer.concat([aHead, af0, af2, af1, af3]));
    const swappedAttOutDir = join(root, "out-swapped-att");
    await expect(
      decryptAttachmentIntoDirAsync(swappedAtt, swappedAttOutDir, resolveKey),
    ).rejects.toMatchObject({ name: "BackupCryptoError", reason: "TAMPERED" });
    expect(existsSync(swappedAttOutDir) ? readdirSync(swappedAttOutDir) : []).toEqual([]);

    // Duplicate chunk 1 at index 2
    const dupAtt = join(root, "dup.b4work-enc");
    writeFileSync(dupAtt, Buffer.concat([aHead, af0, af1, af1, af2, af3]));
    const dupAttOutDir = join(root, "out-dup-att");
    await expect(
      decryptAttachmentIntoDirAsync(dupAtt, dupAttOutDir, resolveKey),
    ).rejects.toMatchObject({ name: "BackupCryptoError", reason: "TAMPERED" });
    expect(existsSync(dupAttOutDir) ? readdirSync(dupAttOutDir) : []).toEqual([]);
  });

  it("rejects kind confusion between encrypted backups ('backup') and attachments ('file')", async () => {
    const root = makeTempDir();
    const keyRecord = await createBackupKeyRecord("kind-confusion-password-03", { n: 1024 });
    const masterKey = Buffer.from(keyRecord.key, "base64");
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
    const resolveKey = async () => masterKey;

    const payload = makePatternBuffer(512, 11);
    const storedFilename = storedNameForContent(payload, ".bin");
    const srcPath = join(root, storedFilename);
    writeFileSync(srcPath, payload);

    const encFile = join(root, "kind-file.b4work-enc");
    const encBackup = join(root, "b4work-2026-12-28-100000.sqlite.enc");
    await encryptAttachmentFileChunkedAtomicAsync(srcPath, storedFilename, encFile, material, {
      chunkBytes: 1024,
    });
    await encryptBackupFileChunkedAtomicAsync(srcPath, encBackup, material, { chunkBytes: 1024 });

    // Feeding a kind:"file" ciphertext to decryptBackupFileToPathSync fails with INVALID_FORMAT
    const outBackup = join(root, "wrong-kind-backup.sqlite");
    try {
      decryptBackupFileToPathSync(encFile, outBackup, { keyRecord });
      throw new Error("Expected kind confusion to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(BackupCryptoError);
      expect((err as BackupCryptoError).reason).toBe("INVALID_FORMAT");
      expect((err as Error).message).toMatch(/attachment, not a database backup/i);
    }
    expect(existsSync(outBackup)).toBe(false);

    // inspectBackupFileMeta with checkHeaders also flags a kind:"file" ciphertext as invalid backup
    const meta = inspectBackupFileMeta(
      encFile,
      readFileSync(encFile).byteLength,
      "b4work-2026-12-28-100000.sqlite.enc",
      true,
    );
    expect(meta).toEqual({ encrypted: true, invalidReason: "invalid" });

    // Feeding a kind:"backup" ciphertext to decryptAttachmentIntoDirAsync fails with INVALID_FORMAT
    const outFilesDir = join(root, "wrong-kind-files");
    await expect(
      decryptAttachmentIntoDirAsync(encBackup, outFilesDir, resolveKey),
    ).rejects.toMatchObject({
      name: "BackupCryptoError",
      reason: "INVALID_FORMAT",
    });
    expect(existsSync(outFilesDir) ? readdirSync(outFilesDir) : []).toEqual([]);
  });

  it("refuses symlinks in writeBackupKeyFile, readBackupKeyFile, and inspectBackupKeyFilePermissions", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "db");
    const dbPath = join(dbDir, "state.sqlite");
    mkdirSync(dbDir, { recursive: true });

    const keyRecord = await createBackupKeyRecord("symlink-guard-password-04", { n: 1024 });

    // In-memory DB returns null / throws cleanly
    expect(readBackupKeyFile(":memory:")).toBeNull();
    expect(() => writeBackupKeyFile(":memory:", keyRecord)).toThrow(/in-memory/i);
    expect(inspectBackupKeyFilePermissions(":memory:")).toMatchObject({
      exists: false,
      valid: false,
      path: null,
    });

    // Regular write/read/inspect works cleanly
    const writtenPath = writeBackupKeyFile(dbPath, keyRecord);
    expect(writtenPath).toBe(getBackupKeyPath(dbPath));
    expect(readBackupKeyFile(dbPath)).toEqual(keyRecord);
    const okInspect = inspectBackupKeyFilePermissions(dbPath);
    expect(okInspect.exists).toBe(true);
    expect(okInspect.valid).toBe(true);
    expect(okInspect.tooPermissive).toBe(false);

    if (process.platform !== "win32") {
      chmodSync(writtenPath, 0o644);
      const looseInspect = inspectBackupKeyFilePermissions(dbPath);
      expect(looseInspect.valid).toBe(true);
      expect(looseInspect.tooPermissive).toBe(true);
      expect(looseInspect.mode).toBe(0o644);
      chmodSync(writtenPath, 0o600);
    }

    // Damaged JSON in backup.key returns null on read and valid: false on inspect
    writeFileSync(writtenPath, "{damaged", "utf8");
    expect(readBackupKeyFile(dbPath)).toBeNull();
    expect(inspectBackupKeyFilePermissions(dbPath)).toMatchObject({
      exists: true,
      valid: false,
    });
    rmSync(writtenPath, { force: true });

    // Symlink at backup.key must be refused by write, read, and inspect
    const realTarget = join(root, "outside-target.key");
    writeFileSync(realTarget, `${JSON.stringify(keyRecord)}\n`, "utf8");
    const keyPath = getBackupKeyPath(dbPath);
    if (!keyPath) throw new Error("Expected backup.key path");

    if (tryCreateSymlink(realTarget, keyPath)) {
      expect(readBackupKeyFile(dbPath)).toBeNull();
      expect(inspectBackupKeyFilePermissions(dbPath)).toMatchObject({
        exists: true,
        valid: false,
        error: expect.stringMatching(/symbolic link/i),
      });
      expect(() => writeBackupKeyFile(dbPath, keyRecord)).toThrow(/symbolic link/i);
      // Temp file created during refused write must be cleaned up
      expect(readdirSync(dbDir).filter((name) => name.startsWith(".backup-key-tmp-"))).toEqual([]);
      // Original symlink target remains untouched
      expect(readFileSync(realTarget, "utf8")).toBe(`${JSON.stringify(keyRecord)}\n`);
    }
  });

  it("rejects malformed, unsupported-version, oversized, and invalid-parameter headers in parseEncryptedHeaderBuffer", () => {
    const validBase = {
      alg: "aes-256-gcm",
      kdf: "scrypt",
      n: 1024,
      r: 8,
      p: 1,
      salt: Buffer.alloc(32, 0x11).toString("base64"),
      nonce: Buffer.alloc(16, 0x22).toString("base64"),
      chunkSize: 4096,
      kind: "backup",
      appVersion: "1.8.0",
      keyId: "0123456789abcdef",
    };

    // Non-encrypted buffers return isEncrypted: false
    expect(parseEncryptedHeaderBuffer(Buffer.from("SQLite format 3\0", "ascii"))).toEqual({
      isEncrypted: false,
    });
    expect(parseEncryptedHeaderBuffer(Buffer.from("short", "ascii"))).toEqual({
      isEncrypted: false,
    });

    // Valid v1 header parses cleanly
    const goodLine = Buffer.from(
      `${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${JSON.stringify(validBase)}\n`,
      "utf8",
    );
    const parsedGood = parseEncryptedHeaderBuffer(goodLine);
    expect(parsedGood.isEncrypted).toBe(true);
    if (parsedGood.isEncrypted) {
      expect(parsedGood.valid).toBe(true);
      if (parsedGood.valid) {
        expect(parsedGood.header.kind).toBe("backup");
        expect(parsedGood.header.headerByteLength).toBe(goodLine.byteLength);
      }
    }

    // Missing newline & oversized header (>= 4096 bytes before newline)
    const noNewline = Buffer.from(
      `${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${JSON.stringify(validBase)}`,
      "utf8",
    );
    expect(parseEncryptedHeaderBuffer(noNewline)).toMatchObject({
      isEncrypted: true,
      valid: false,
      error: expect.stringMatching(/incomplete header/i),
    });

    const oversized = Buffer.from(
      `${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${JSON.stringify({ ...validBase, appVersion: "x".repeat(4200) })}\n`,
      "utf8",
    );
    expect(parseEncryptedHeaderBuffer(oversized)).toMatchObject({
      isEncrypted: true,
      valid: false,
      error: expect.stringMatching(/incomplete header/i),
    });

    // Unsupported encryption version (v2)
    const v2 = Buffer.from(`B4WORK-ENCRYPTED-BACKUP v2 ${JSON.stringify(validBase)}\n`, "utf8");
    expect(parseEncryptedHeaderBuffer(v2)).toMatchObject({
      isEncrypted: true,
      valid: false,
      error: expect.stringMatching(/unsupported encryption version/i),
    });

    // Malformed JSON and non-object JSON
    for (const badPayload of ["{not-json", "[]", "null", '"string"']) {
      expect(
        parseEncryptedHeaderBuffer(
          Buffer.from(`${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${badPayload}\n`, "utf8"),
        ),
      ).toMatchObject({ isEncrypted: true, valid: false });
    }

    // Unsupported alg/kdf, invalid kind, bad keyId/salt/nonce/chunkSize/scrypt params
    const badVariants: Array<Record<string, unknown>> = [
      { ...validBase, alg: "aes-128-gcm" },
      { ...validBase, kdf: "pbkdf2" },
      { ...validBase, kind: "unknown" },
      { ...validBase, keyId: "not-hex" },
      { ...validBase, salt: Buffer.alloc(16, 1).toString("base64") },
      { ...validBase, nonce: Buffer.alloc(8, 2).toString("base64") },
      { ...validBase, chunkSize: 512 }, // below MIN_CHUNK_BYTES (1024)
      { ...validBase, chunkSize: 32 * 1024 * 1024 }, // above MAX_CHUNK_BYTES (16 MiB)
      { ...validBase, n: 3000 }, // not a power of two
      { ...validBase, n: 512 }, // below MIN_SCRYPT_N
      { ...validBase, n: 524_288 }, // above MAX_SCRYPT_N
      { ...validBase, r: 0 },
      { ...validBase, p: 0 },
    ];
    for (const variant of badVariants) {
      const res = parseEncryptedHeaderBuffer(
        Buffer.from(`${ENCRYPTED_BACKUP_HEADER_V1_PREFIX}${JSON.stringify(variant)}\n`, "utf8"),
      );
      expect(res, JSON.stringify(variant)).toMatchObject({ isEncrypted: true, valid: false });
    }
  });

  it("enforces validateBackupPassword minimum and maximum length bounds", () => {
    expect(() => validateBackupPassword("")).toThrow(/at least 8 characters/i);
    expect(() => validateBackupPassword("a".repeat(BACKUP_PASSWORD_MIN_LENGTH - 1))).toThrow(
      /at least 8 characters/i,
    );
    expect(() => validateBackupPassword("a".repeat(BACKUP_PASSWORD_MIN_LENGTH))).not.toThrow();
    expect(() => validateBackupPassword("a".repeat(BACKUP_PASSWORD_MAX_LENGTH))).not.toThrow();
    expect(() => validateBackupPassword("a".repeat(BACKUP_PASSWORD_MAX_LENGTH + 1))).toThrow(
      /at most 1024 characters/i,
    );
  });

  it("cleans up .part temp files when attachment decryption fails mid-stream or on SHA-256 mismatch", async () => {
    const root = makeTempDir();
    const keyRecord = await createBackupKeyRecord("part-cleanup-password-05", { n: 1024 });
    const masterKey = Buffer.from(keyRecord.key, "base64");
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
    const resolveKey = async () => masterKey;
    const chunkBytes = 1024;

    // 1. Mid-stream AEAD failure on the final (4th) chunk AFTER chunks 0-2 have opened and written `.part`
    const plain = makePatternBuffer(chunkBytes * 3 + 250, 23);
    const storedFilename = storedNameForContent(plain, ".bin");
    const srcPath = join(root, storedFilename);
    const encPath = join(root, "valid-multi.b4work-enc");
    writeFileSync(srcPath, plain);
    await encryptAttachmentFileChunkedAtomicAsync(srcPath, storedFilename, encPath, material, {
      chunkBytes,
    });

    const raw = Buffer.from(readFileSync(encPath));
    // Flip last byte (inside final chunk's auth tag)
    raw[raw.byteLength - 1] = (raw[raw.byteLength - 1] ?? 0) ^ 0xff;
    const badTailEnc = join(root, "bad-tail.b4work-enc");
    writeFileSync(badTailEnc, raw);

    const outDir1 = join(root, "out-midstream-fail");
    mkdirSync(outDir1, { recursive: true });
    await expect(
      decryptAttachmentIntoDirAsync(badTailEnc, outDir1, resolveKey),
    ).rejects.toMatchObject({ name: "BackupCryptoError", reason: "TAMPERED" });
    expect(readdirSync(outDir1)).toEqual([]);

    // 2. Valid AEAD stream whose embedded storedFilename does NOT match SHA-256 of decrypted bytes
    const wrongHashName = `${"f".repeat(32)}.bin`;
    const encWrongHash = join(root, "wrong-sha.b4work-enc");
    await encryptAttachmentFileChunkedAtomicAsync(srcPath, wrongHashName, encWrongHash, material, {
      chunkBytes,
      verifyContentHash: false,
    });

    const outDir2 = join(root, "out-sha-fail");
    mkdirSync(outDir2, { recursive: true });
    await expect(
      decryptAttachmentIntoDirAsync(encWrongHash, outDir2, resolveKey),
    ).rejects.toMatchObject({ name: "BackupCryptoError", reason: "TAMPERED" });
    expect(readdirSync(outDir2)).toEqual([]);
  });

  it("derives exact minimum v1 header sizes directly from serializeHeaderLine and rejects GCM-tag-truncated files", async () => {
    const minFileHeader = serializeHeaderLine({
      n: 1024,
      r: 1,
      p: 1,
      salt: Buffer.alloc(32).toString("base64"),
      nonce: Buffer.alloc(16).toString("base64"),
      chunkSize: 1024,
      kind: "file",
      appVersion: "",
      keyId: "0".repeat(16),
    }).lineBytes.byteLength;
    const minBackupHeaderWithMac = serializeHeaderLine({
      n: 1024,
      r: 1,
      p: 1,
      salt: Buffer.alloc(32).toString("base64"),
      nonce: Buffer.alloc(16).toString("base64"),
      chunkSize: 1024,
      kind: "backup",
      appVersion: "",
      keyId: "0".repeat(16),
      contentMac: "0".repeat(32),
    }).lineBytes.byteLength;

    expect(MIN_VALID_FILE_HEADER_LINE_BYTES).toBe(minFileHeader);
    expect(MIN_VALID_BACKUP_HEADER_LINE_BYTES).toBe(minBackupHeaderWithMac);
    expect(MIN_VALID_FILE_HEADER_LINE_BYTES).toBeGreaterThanOrEqual(248);
    expect(MIN_VALID_BACKUP_HEADER_LINE_BYTES).toBeGreaterThanOrEqual(298);
    expect(MIN_ENCRYPTED_FILE_BYTES).toBe(minFileHeader + CHUNK_OVERHEAD_BYTES);

    // Real default-parameter encrypted attachment & backup: truncating the 16-byte GCM tag
    // MUST fall strictly below minEncryptedAttachmentSize / minEncryptedBackupSize!
    const root = makeTempDir();
    const keyRecord = await createBackupKeyRecord("min-header-bounds-password", { n: 32_768 });
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
    const content = makePatternBuffer(512, 42);
    const storedName = storedNameForContent(content, ".txt");
    const srcAtt = join(root, storedName);
    const encAtt = join(root, "att.b4work-enc");
    writeFileSync(srcAtt, content);
    const attMeta = await encryptAttachmentFileChunkedAtomicAsync(
      srcAtt,
      storedName,
      encAtt,
      material,
    );
    expect(attMeta.totalBytes).toBeGreaterThanOrEqual(
      minEncryptedAttachmentSize(storedName, content.byteLength),
    );
    expect(attMeta.totalBytes - 16).toBeLessThan(
      minEncryptedAttachmentSize(storedName, content.byteLength),
    );

    const encBackup = join(root, "b4work-2026-12-28-100000.sqlite.enc");
    const backupMeta = await encryptBackupFileChunkedAtomicAsync(srcAtt, encBackup, material, {
      contentMac: "a".repeat(32),
    });
    expect(backupMeta.totalBytes).toBeGreaterThanOrEqual(
      minEncryptedBackupSize(content.byteLength),
    );
    expect(backupMeta.totalBytes - 16).toBeLessThan(minEncryptedBackupSize(content.byteLength));

    // Non-hydrating inspectBackupFileMeta flags files shorter than MIN_ENCRYPTED_FILE_BYTES as invalid
    expect(
      inspectBackupFileMeta(
        encBackup,
        MIN_ENCRYPTED_FILE_BYTES - 1,
        "b4work-2026-12-28-100000.sqlite.enc",
        false,
      ),
    ).toEqual({ encrypted: true, invalidReason: "invalid" });
  });
});

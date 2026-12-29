import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  browseBackupsInFolderAsync,
  buildWorkspaceJsonExport,
  createSqliteBackup,
  disableOffsiteBackupEncryption,
  enableOffsiteBackupEncryption,
  getBackupOffsiteStatus,
  getBackupOffsiteStatusAsync,
  inspectUnencryptedOffsiteCopiesAsync,
  startOffsiteBackupSync,
  syncBackupsToOffsiteDir,
  verifySqliteBackup,
} from "../backup.ts";
import {
  createBackupKeyRecord,
  decryptAttachmentIntoDirAsync,
  ENCRYPTED_ATTACHMENT_FILE_RE,
  ENCRYPTED_BACKUP_HEADER_V1_PREFIX,
  encryptAttachmentFileChunkedAtomicAsync,
  encryptedAttachmentFilename,
  getBackupKeyPath,
  readBackupKeyFile,
  toWorkerEncryptionMaterial,
} from "../backupCrypto.ts";
import { addFile, findFile } from "../files.ts";
import {
  runOffsiteApplyEncryptionInWorker,
  setOffsiteWorkerTestHooks,
} from "../offsiteWorkerClient.ts";
import { restoreSqliteBackup } from "../restore.ts";

describe("Encrypted off-site backups and obfuscated attachments (#110)", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-enc-backup-")));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    setOffsiteWorkerTestHooks(null);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encrypts off-site backups and obfuscated attachments, keeps local backups plain, deletes all local data/key, and restores cleanly with right password while rejecting wrong password", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "local-data");
    const dbPath = join(dbDir, "state.sqlite");
    const offsiteDir = join(root, "cloud-drive", "B4Work Backups");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(join(root, "cloud-drive"), { recursive: true });

    const password = "correct horse battery staple";
    const secretItemTitle = "Renovate kitchen secret-marker-42";
    const secretNotes = "Confidential contractor quote for Alex";
    const secretFileBytes = Buffer.from("%PDF-1.4\nOffer kitchen estimate $98,765 for Alex\n");

    let attachmentAddress = "";
    let originalStoredFile = "";
    let encryptedBackupPath = "";
    let encryptedBackupName = "";
    let computerName = "";

    const core = new B4WorkCore(dbPath);
    try {
      const space = core.createSpace({ name: "Home", template: "project" });
      const added = addFile(core, { name: "offer-kitchen.pdf", content: secretFileBytes });
      attachmentAddress = added.address;
      const storedPath = findFile(core.filesDir, attachmentAddress);
      expect(storedPath).toBeTruthy();
      originalStoredFile = storedPath ? (storedPath.split(/[/\\]/).at(-1) ?? "") : "";
      expect(originalStoredFile).toMatch(/^[0-9a-f]{32}\.pdf$/);

      core.createItem({
        spaceId: space.space.id,
        title: secretItemTitle,
        description: `${secretNotes}\n\n[Offer](${attachmentAddress})`,
      });
      core.createPage({
        spaceId: space.space.id,
        title: "Kitchen Notes",
        contentMd: `Attached quote: [offer-kitchen.pdf](${attachmentAddress})`,
      });

      const localBackup = createSqliteBackup(core);

      // Local backup in backups/ MUST remain plain SQLite so local restore never asks for a password
      const localBackupPath = join(dbDir, "backups", localBackup.filename);
      const localHeader = readFileSync(localBackupPath).subarray(0, 16).toString("ascii");
      expect(localHeader).toBe("SQLite format 3\0");

      // Enable encryption during initial off-site folder setup (first copy lands encrypted)
      const enabled = await enableOffsiteBackupEncryption(core, {
        password,
        dir: offsiteDir,
        computerName: "Alex's laptop",
      });
      computerName = enabled.config.computerName ?? "";
      expect(computerName).toBe("Alex's laptop");
      expect(enabled.config.encrypt).toBe(true);
      expect(enabled.syncResult?.copied).toEqual([`${localBackup.filename}.enc`]);
      expect(enabled.syncResult?.copiedFiles).toBe(1);

      // Verify local 0600 backup.key exists and NEVER stores the user's password
      const keyPath = getBackupKeyPath(dbPath);
      expect(keyPath && existsSync(keyPath)).toBe(true);
      if (process.platform !== "win32" && keyPath) {
        expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      }
      const keyFileRaw = keyPath ? readFileSync(keyPath, "utf8") : "";
      expect(keyFileRaw).not.toContain(password);
      expect(readBackupKeyFile(dbPath)).not.toBeNull();

      // Password and key material NEVER appear in SQLite app_state or JSON export
      const rawOffsiteConfig = core.conn.db
        .prepare("SELECT value_json FROM app_state WHERE key = 'backup_offsite_config'")
        .get() as { value_json: string };
      expect(rawOffsiteConfig.value_json).not.toContain(password);
      expect(rawOffsiteConfig.value_json).not.toContain(readBackupKeyFile(dbPath)?.key ?? "x");
      const jsonExport = JSON.stringify(buildWorkspaceJsonExport(core));
      expect(jsonExport).not.toContain(password);
      expect(jsonExport).not.toContain(readBackupKeyFile(dbPath)?.key ?? "x");

      // Inspect off-site backup: self-identifying header, NO plaintext SQLite or item text!
      const computerDir = join(offsiteDir, computerName);
      const offsiteBackups = readdirSync(computerDir);
      expect(offsiteBackups).toEqual([`${localBackup.filename}.enc`]);
      encryptedBackupName = offsiteBackups[0] ?? "";
      encryptedBackupPath = join(computerDir, encryptedBackupName);

      const encBackupBuf = readFileSync(encryptedBackupPath);
      const firstLine = encBackupBuf.subarray(0, encBackupBuf.indexOf(0x0a)).toString("utf8");
      expect(firstLine.startsWith(ENCRYPTED_BACKUP_HEADER_V1_PREFIX)).toBe(true);
      expect(firstLine).toContain('"alg":"aes-256-gcm"');
      expect(firstLine).toContain('"kdf":"scrypt"');
      expect(encBackupBuf.includes(Buffer.from("SQLite format 3", "ascii"))).toBe(false);
      expect(encBackupBuf.includes(Buffer.from(secretItemTitle, "utf8"))).toBe(false);
      expect(encBackupBuf.includes(Buffer.from(secretNotes, "utf8"))).toBe(false);
      expect(encBackupBuf.includes(Buffer.from("offer-kitchen.pdf", "utf8"))).toBe(false);
      expect(encBackupBuf.includes(Buffer.from(password, "utf8"))).toBe(false);

      // Inspect off-site files/: opaque <32-hex>.enc name (no .pdf, no unsalted hash, no plaintext!)
      const offsiteFiles = readdirSync(join(offsiteDir, "files"));
      expect(offsiteFiles).toHaveLength(1);
      const opaqueName = offsiteFiles[0] ?? "";
      expect(opaqueName).toMatch(ENCRYPTED_ATTACHMENT_FILE_RE);
      expect(opaqueName.endsWith(".pdf")).toBe(false);
      expect(opaqueName.startsWith(originalStoredFile.slice(0, 16))).toBe(false);

      const encFileBuf = readFileSync(join(offsiteDir, "files", opaqueName));
      expect(encFileBuf.includes(Buffer.from("Offer kitchen estimate", "utf8"))).toBe(false);
      expect(encFileBuf.includes(Buffer.from("offer-kitchen.pdf", "utf8"))).toBe(false);
      expect(encFileBuf.includes(Buffer.from(originalStoredFile, "utf8"))).toBe(false);

      // Status checks (sync + worker async) report accurate counts and no duplicate onlyOffsite
      const syncStatus = getBackupOffsiteStatus(core);
      expect(syncStatus.config.encrypt).toBe(true);
      expect(syncStatus.encryptionKeyPresent).toBe(true);
      expect(syncStatus.syncedCount).toBe(1);
      expect(syncStatus.syncedFiles).toBe(1);
      expect(syncStatus.totalFiles).toBe(1);
      expect(syncStatus.onlyOffsite).toEqual([]);

      const asyncStatus = await getBackupOffsiteStatusAsync(core);
      expect(asyncStatus.config.encrypt).toBe(true);
      expect(asyncStatus.encryptionKeyPresent).toBe(true);
      expect(asyncStatus.syncedCount).toBe(1);
      expect(asyncStatus.syncedFiles).toBe(1);
      expect(asyncStatus.totalFiles).toBe(1);
      expect(asyncStatus.onlyOffsite).toEqual([]);

      // Re-sync is idempotent (skips both encrypted backup and encrypted attachment)
      const secondSync = await syncBackupsToOffsiteDir(core);
      expect(secondSync.copied).toEqual([]);
      expect(secondSync.skipped).toEqual([encryptedBackupName]);
      expect(secondSync.copiedFiles).toBe(0);

      // Verify on this computer automatically uses local 0600 backup.key
      const autoVerified = verifySqliteBackup(encryptedBackupPath, { dbPath });
      expect(autoVerified.ok).toBe(true);
      expect(autoVerified.encrypted).toBe(true);
      expect(autoVerified.counts.items).toBe(1);
    } finally {
      core.close();
    }

    // Delete ALL local data (DB, local backups, local files, AND backup.key) to simulate a new computer
    rmSync(dbDir, { recursive: true, force: true });
    expect(existsSync(dbDir)).toBe(false);

    // Browsing the off-site folder identifies the encrypted backup cleanly (NOT invalid!)
    const browsed = await browseBackupsInFolderAsync(offsiteDir);
    expect(browsed.backups).toHaveLength(1);
    expect(browsed.backups[0]).toMatchObject({
      filename: encryptedBackupName,
      computerName,
      encrypted: true,
    });
    expect(browsed.backups[0]?.invalidReason).toBeUndefined();

    const newDbDir = join(root, "new-computer-data");
    const newDbPath = join(newDbDir, "state.sqlite");
    mkdirSync(newDbDir, { recursive: true });

    // Without password on the new computer -> passwordRequired
    const noPwVerify = verifySqliteBackup(encryptedBackupPath, { dbPath: newDbPath });
    expect(noPwVerify.ok).toBe(false);
    expect(noPwVerify.encrypted).toBe(true);
    expect(noPwVerify.passwordRequired).toBe(true);
    expect(noPwVerify.wrongPassword).toBeUndefined();

    // Wrong password -> clearly flagged as wrong password
    const wrongPwVerify = verifySqliteBackup(encryptedBackupPath, {
      dbPath: newDbPath,
      password: "wrong-password-123",
    });
    expect(wrongPwVerify.ok).toBe(false);
    expect(wrongPwVerify.encrypted).toBe(true);
    expect(wrongPwVerify.passwordRequired).toBe(true);
    expect(wrongPwVerify.wrongPassword).toBe(true);
    expect(wrongPwVerify.errors[0]).toMatch(/wrong password/i);

    await expect(
      restoreSqliteBackup({
        backupPath: encryptedBackupPath,
        targetDbPath: newDbPath,
        password: "wrong-password-123",
      }),
    ).rejects.toThrow(/wrong password/i);
    expect(existsSync(newDbPath)).toBe(false);

    // Right password -> verifies and restores DB + decrypted attachment identically
    const rightPwVerify = verifySqliteBackup(encryptedBackupPath, {
      dbPath: newDbPath,
      password,
    });
    expect(rightPwVerify.ok).toBe(true);
    expect(rightPwVerify.encrypted).toBe(true);
    expect(rightPwVerify.counts.items).toBe(1);
    expect(rightPwVerify.counts.pages).toBe(1);

    const restored = await restoreSqliteBackup({
      backupPath: encryptedBackupPath,
      targetDbPath: newDbPath,
      password,
      backupComputerName: computerName,
    });
    expect(restored.copiedFiles).toBe(1);
    expect(restored.failedFiles).toBe(0);
    expect(restored.counts.items).toBe(1);

    const restoredCore = new B4WorkCore(newDbPath);
    try {
      const items = restoredCore.listItems();
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toBe(secretItemTitle);
      expect(items[0]?.description).toContain(secretNotes);
      const restoredFilePath = findFile(restoredCore.filesDir, attachmentAddress);
      expect(restoredFilePath).toBeTruthy();
      expect(restoredFilePath?.endsWith(originalStoredFile)).toBe(true);
      if (!restoredFilePath) throw new Error("Expected restored file");
      expect(readFileSync(restoredFilePath)).toEqual(secretFileBytes);
    } finally {
      restoredCore.close();
    }
  });

  it("detects single-byte tampering in encrypted backup body, header, truncation, trailing bytes, and encrypted attachments", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const dbPath = join(dbDir, "state.sqlite");
    const offsiteDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const password = "tamper-test-password-99";
    // Use small 4 KiB chunks to guarantee multi-chunk encryption/decryption
    setOffsiteWorkerTestHooks({ directives: { chunkBytes: 4096 } });

    const core = new B4WorkCore(dbPath);
    let encBackupPath = "";
    let encFilePath = "";
    try {
      const sp = core.createSpace({ name: "Vault", template: "project" });
      // Add enough data and a 12 KiB file so both backup and attachment span multiple AEAD chunks
      const bigAttachment = Buffer.alloc(12_000, 0x41);
      const added = addFile(core, { name: "multi-chunk.bin", content: bigAttachment });
      core.createItem({
        spaceId: sp.space.id,
        title: "Multi-chunk item",
        description: `File: ${added.address}\n${"x".repeat(6000)}`,
      });
      const localSnap = createSqliteBackup(core);
      const enabled = await enableOffsiteBackupEncryption(core, {
        password,
        dir: offsiteDir,
        computerName: "Studio",
      });
      encBackupPath = join(offsiteDir, "Studio", `${localSnap.filename}.enc`);
      expect(enabled.syncResult?.copied).toEqual([`${localSnap.filename}.enc`]);
      const files = readdirSync(join(offsiteDir, "files"));
      expect(files).toHaveLength(1);
      const firstFile = files[0];
      if (!firstFile) throw new Error("Expected encrypted attachment file");
      encFilePath = join(offsiteDir, "files", firstFile);
    } finally {
      core.close();
    }

    const originalBackupBytes = readFileSync(encBackupPath);
    const headerEnd = originalBackupBytes.indexOf(0x0a);
    expect(headerEnd).toBeGreaterThan(100);

    // 1. Flip 1 byte in the ciphertext body -> verify and restore MUST fail cleanly
    const flippedBodyPath = join(root, "b4work-2026-12-28-100000.sqlite.enc");
    const flippedBody = Buffer.from(originalBackupBytes);
    flippedBody[headerEnd + 40] = (flippedBody[headerEnd + 40] ?? 0) ^ 0x01;
    writeFileSync(flippedBodyPath, flippedBody);
    const bodyCheck = verifySqliteBackup(flippedBodyPath, { password });
    expect(bodyCheck.ok).toBe(false);
    expect(bodyCheck.encrypted).toBe(true);
    expect(bodyCheck.wrongPassword).toBeUndefined();
    expect(bodyCheck.errors[0]).toMatch(/damaged or has been changed/i);
    await expect(
      restoreSqliteBackup({
        backupPath: flippedBodyPath,
        targetDbPath: join(root, "restore-body", "state.sqlite"),
        password,
      }),
    ).rejects.toThrow(/damaged or has been changed/i);

    // 2. Flip 1 byte inside header JSON (`appVersion`) -> AAD mismatch MUST fail decryption
    const flippedHeaderPath = join(root, "b4work-2026-12-28-100001.sqlite.enc");
    const flippedHeader = Buffer.from(originalBackupBytes);
    const verIdx = flippedHeader.indexOf(Buffer.from('"appVersion":"', "ascii"));
    expect(verIdx).toBeGreaterThan(0);
    const targetByteIdx = verIdx + '"appVersion":"'.length;
    flippedHeader[targetByteIdx] = flippedHeader[targetByteIdx] === 0x31 ? 0x32 : 0x31;
    writeFileSync(flippedHeaderPath, flippedHeader);
    const headerCheck = verifySqliteBackup(flippedHeaderPath, { password });
    expect(headerCheck.ok).toBe(false);
    expect(headerCheck.errors[0]).toMatch(/damaged or has been changed/i);

    // 3. Truncate file after chunk 0 (before final chunk flag) -> MUST fail
    const truncatedPath = join(root, "b4work-2026-12-28-100002.sqlite.enc");
    const firstChunkTotalLen = headerEnd + 1 + 1 + 4 + 12 + 4096 + 16;
    expect(originalBackupBytes.byteLength).toBeGreaterThan(firstChunkTotalLen + 20);
    writeFileSync(truncatedPath, originalBackupBytes.subarray(0, firstChunkTotalLen));
    const truncCheck = verifySqliteBackup(truncatedPath, { password });
    expect(truncCheck.ok).toBe(false);
    expect(truncCheck.errors[0]).toMatch(/damaged or has been changed/i);

    // 4. Append 1 trailing byte after final chunk -> MUST fail
    const trailingPath = join(root, "b4work-2026-12-28-100003.sqlite.enc");
    writeFileSync(trailingPath, Buffer.concat([originalBackupBytes, Buffer.from([0x00])]));
    const trailCheck = verifySqliteBackup(trailingPath, { password });
    expect(trailCheck.ok).toBe(false);
    expect(trailCheck.errors[0]).toMatch(/damaged or has been changed/i);

    // 5. Flip 1 byte in the encrypted attachment file -> restore MUST detect AEAD tamper and not write corrupt file
    const origFileBytes = readFileSync(encFilePath);
    const tamperedFileBytes = Buffer.from(origFileBytes);
    const fileHeaderEnd = tamperedFileBytes.indexOf(0x0a);
    tamperedFileBytes[fileHeaderEnd + 30] = (tamperedFileBytes[fileHeaderEnd + 30] ?? 0) ^ 0xff;
    writeFileSync(encFilePath, tamperedFileBytes);

    const newTargetDir = join(root, "restore-tampered-file");
    mkdirSync(newTargetDir, { recursive: true });
    const res = await restoreSqliteBackup({
      backupPath: encBackupPath,
      targetDbPath: join(newTargetDir, "state.sqlite"),
      password,
    });
    expect(res.copiedFiles).toBe(0);
    expect(res.failedFiles).toBe(1);
    const restoredFilesDir = join(newTargetDir, "files");
    const writtenFiles = existsSync(restoredFilesDir) ? readdirSync(restoredFilesDir) : [];
    expect(writtenFiles).toEqual([]);
  });

  it("encrypts or deletes pre-existing unencrypted copies when enabling encryption, and turns off encryption cleanly", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-encrypt");
    const offsiteDir = join(root, "copies-encrypt");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const password = "migrate-password-2026";
    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      const sp = core.createSpace({ name: "Work", template: "project" });
      const file = addFile(core, { name: "diagram.png", content: Buffer.from("png-content-1") });
      core.createItem({
        spaceId: sp.space.id,
        title: "Old snapshot item",
        description: file.address,
      });
      const snap1 = createSqliteBackup(core);

      core.setBackupOffsiteConfig({ dir: offsiteDir, autoCopy: true, computerName: "Laptop" });
      await syncBackupsToOffsiteDir(core);

      // Remove snap1 locally so it exists ONLY as an unencrypted copy in the off-site folder
      rmSync(join(dbDir, "backups", snap1.filename));
      now = new Date("2026-12-21T09:00:00.000Z");
      core.createItem({ spaceId: sp.space.id, title: "New snapshot item" });
      const snap2 = createSqliteBackup(core);
      await syncBackupsToOffsiteDir(core);

      // Inspect detects both unencrypted backups + 1 unencrypted attachment
      const inspected = await inspectUnencryptedOffsiteCopiesAsync(core);
      expect(inspected).toEqual({ unencryptedBackups: 2, unencryptedFiles: 1 });

      // Enable with existingCopies: "encrypt" -> converts BOTH historical snap1 and snap2 + attachment
      const enabled = await enableOffsiteBackupEncryption(core, {
        password,
        existingCopies: "encrypt",
      });
      expect(enabled.migration).toEqual({
        encryptedBackups: 2,
        encryptedFiles: 1,
        deletedBackups: 0,
        deletedFiles: 0,
        failed: [],
      });

      const afterBackups = readdirSync(join(offsiteDir, "Laptop")).sort();
      expect(afterBackups).toEqual([`${snap1.filename}.enc`, `${snap2.filename}.enc`].sort());
      const afterFiles = readdirSync(join(offsiteDir, "files"));
      expect(afterFiles).toHaveLength(1);
      expect(afterFiles[0]).toMatch(ENCRYPTED_ATTACHMENT_FILE_RE);

      // Historical encrypted snap1 (no longer local) verifies cleanly with password!
      expect(
        verifySqliteBackup(join(offsiteDir, "Laptop", `${snap1.filename}.enc`), { password }).ok,
      ).toBe(true);

      // Turning encryption OFF deletes backup.key, keeps old encrypted copies restorable with password,
      // and writes new copies as plain SQLite.
      const disabled = disableOffsiteBackupEncryption(core);
      expect(disabled.encrypt).toBe(false);
      expect(readBackupKeyFile(core.dbPath)).toBeNull();

      now = new Date("2026-12-22T09:00:00.000Z");
      const snap3 = createSqliteBackup(core);
      const plainSync = await syncBackupsToOffsiteDir(core);
      expect(plainSync.copied).toContain(snap3.filename);
      expect(existsSync(join(offsiteDir, "Laptop", snap3.filename))).toBe(true);
      expect(
        verifySqliteBackup(join(offsiteDir, "Laptop", `${snap2.filename}.enc`), { password }).ok,
      ).toBe(true);
    } finally {
      core.close();
    }

    // Now test existingCopies: "delete"
    const dbDir2 = join(root, "data-delete");
    const offsiteDir2 = join(root, "copies-delete");
    mkdirSync(dbDir2, { recursive: true });
    mkdirSync(offsiteDir2, { recursive: true });

    let now2 = new Date("2026-12-20T09:00:00.000Z");
    const core2 = new B4WorkCore(join(dbDir2, "state.sqlite"), { clock: () => now2 });
    try {
      const sp = core2.createSpace({ name: "Personal", template: "project" });
      const file = addFile(core2, { name: "receipt.txt", content: Buffer.from("receipt-data") });
      core2.createItem({ spaceId: sp.space.id, title: "Receipt", description: file.address });
      const oldSnap = createSqliteBackup(core2);
      core2.setBackupOffsiteConfig({ dir: offsiteDir2, autoCopy: true, computerName: "Desk" });
      await syncBackupsToOffsiteDir(core2);

      // Delete oldSnap locally, create freshSnap locally (not yet synced)
      rmSync(join(dbDir2, "backups", oldSnap.filename));
      now2 = new Date("2026-12-21T09:00:00.000Z");
      const freshSnap = createSqliteBackup(core2);

      const enabled = await enableOffsiteBackupEncryption(core2, {
        password: "delete-then-encrypt-pw",
        existingCopies: "delete",
      });
      expect(enabled.migration).toEqual({
        encryptedBackups: 0,
        encryptedFiles: 0,
        deletedBackups: 1,
        deletedFiles: 1,
        failed: [],
      });
      // Old unencrypted snap is GONE; fresh encrypted snap and encrypted file are present!
      expect(readdirSync(join(offsiteDir2, "Desk"))).toEqual([`${freshSnap.filename}.enc`]);
      const files2 = readdirSync(join(offsiteDir2, "files"));
      expect(files2).toHaveLength(1);
      expect(files2[0]).toMatch(ENCRYPTED_ATTACHMENT_FILE_RE);
    } finally {
      core2.close();
    }
  });

  it("fails closed if backup.key is missing while encryption is enabled (never falls back to plaintext)", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-missing-key");
    const offsiteDir = join(root, "copies-missing-key");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      createSqliteBackup(core);
      await enableOffsiteBackupEncryption(core, {
        password: "fail-closed-password",
        dir: offsiteDir,
        computerName: "Box",
      });
      // Simulate backup.key deleted on disk
      const keyPath = getBackupKeyPath(core.dbPath);
      if (!keyPath) throw new Error("Expected backup.key path");
      rmSync(keyPath, { force: true });

      now = new Date("2026-12-20T12:00:00.000Z");
      const snap2 = createSqliteBackup(core);
      await expect(syncBackupsToOffsiteDir(core)).rejects.toThrow(/encryption key.*missing/i);
      // Plaintext snap2 MUST NOT have been copied!
      expect(existsSync(join(offsiteDir, "Box", snap2.filename))).toBe(false);
      expect(existsSync(join(offsiteDir, "Box", `${snap2.filename}.enc`))).toBe(false);
    } finally {
      core.close();
    }
  });

  it("syncs encrypted copies BEFORE deleting old copies, preserves other computers' subfolders, handles legacy folders, and never rolls back backup.key once files are encrypted", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-shared");
    const offsiteDir = join(root, "shared-cloud");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    let now = new Date("2026-12-18T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      const sp = core.createSpace({ name: "Shared", template: "project" });
      const added = addFile(core, {
        name: "note.txt",
        content: new TextEncoder().encode("shared-attachment"),
      });
      core.createItem({ spaceId: sp.space.id, title: "Shared item", description: added.address });
      const legacySnap = createSqliteBackup(core);

      // Seed a legacy top-level copy + another computer's subfolder BEFORE enabling encryption
      const legacyRootPath = join(offsiteDir, legacySnap.filename);
      copyFileSync(join(dbDir, "backups", legacySnap.filename), legacyRootPath);

      const otherComputerDir = join(offsiteDir, "Partner Mac");
      mkdirSync(otherComputerDir, { recursive: true });
      const otherComputerBackup = join(otherComputerDir, "b4work-2026-12-17-080000.sqlite");
      copyFileSync(join(dbDir, "backups", legacySnap.filename), otherComputerBackup);
      const otherBytesBefore = readFileSync(otherComputerBackup);

      // Remove legacySnap locally and create freshSnap locally; mark offsite as already established (expectedNonEmpty: true!)
      rmSync(join(dbDir, "backups", legacySnap.filename));
      now = new Date("2026-12-20T09:00:00.000Z");
      const freshSnap = createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: offsiteDir, autoCopy: true, computerName: "My Laptop" });
      core.recordBackupOffsiteSync({
        syncedAt: "2026-12-18T09:00:00.000Z",
        error: null,
        hasCopies: true,
      });

      // 1. If sync fails BEFORE writing any encrypted copy (e.g. hung folder), old plaintext copies
      //    MUST NOT be deleted and backup.key MUST be rolled back cleanly!
      setOffsiteWorkerTestHooks({ directives: { hangAccess: true } });
      await expect(
        enableOffsiteBackupEncryption(core, {
          password: "failed-first-attempt-pw",
          existingCopies: "delete",
          timeoutMs: 200,
        }),
      ).rejects.toThrow(/didn't respond|isn't answering/i);
      expect(existsSync(legacyRootPath)).toBe(true);
      expect(existsSync(otherComputerBackup)).toBe(true);
      expect(readBackupKeyFile(core.dbPath)).toBeNull();
      expect(core.getBackupOffsiteConfig().encrypt).toBe(false);

      // Wait for killed hung worker to exit cleanly before next run
      await new Promise((res) => setTimeout(res, 100));
      setOffsiteWorkerTestHooks(null);

      // 2. Enabling encryption with existingCopies: "delete" on a legacy established folder:
      //    - Syncs encrypted copy FIRST (no false expectedNonEmpty failure!)
      //    - Persists encrypt: true
      //    - Deletes legacy root copy while PRESERVING "Partner Mac"'s subfolder untouched!
      const enabled = await enableOffsiteBackupEncryption(core, {
        password: "good-shared-password-2026",
        existingCopies: "delete",
      });
      expect(enabled.config.encrypt).toBe(true);
      expect(enabled.syncResult?.copied).toEqual([`${freshSnap.filename}.enc`]);
      expect(enabled.migration).toMatchObject({
        deletedBackups: 1,
        failed: [],
      });
      expect(existsSync(legacyRootPath)).toBe(false);
      expect(existsSync(otherComputerBackup)).toBe(true);
      expect(readFileSync(otherComputerBackup).equals(otherBytesBefore)).toBe(true);
      expect(existsSync(join(offsiteDir, "My Laptop", `${freshSnap.filename}.enc`))).toBe(true);
      expect(
        verifySqliteBackup(join(offsiteDir, "My Laptop", `${freshSnap.filename}.enc`), {
          dbPath: core.dbPath,
        }).ok,
      ).toBe(true);

      // 3. Failure MID-SYNC after encrypted backup already landed MUST NEVER roll back backup.key!
      const dbDir2 = join(root, "data-no-rollback");
      const offsiteDir2 = join(root, "cloud-no-rollback");
      mkdirSync(dbDir2, { recursive: true });
      mkdirSync(offsiteDir2, { recursive: true });
      const core2 = new B4WorkCore(join(dbDir2, "state.sqlite"));
      try {
        addFile(core2, { name: "a.txt", content: new TextEncoder().encode("file-a") });
        addFile(core2, { name: "b.txt", content: new TextEncoder().encode("file-b") });
        const snap2 = createSqliteBackup(core2);

        // Stall on file index 1 AFTER the encrypted backup and file 0 have already landed!
        setOffsiteWorkerTestHooks({ directives: { fileCopyDelayMs: 25, stallOnFileIndex: 1 } });
        await expect(
          enableOffsiteBackupEncryption(core2, {
            password: "keep-key-after-partial-pw",
            dir: offsiteDir2,
            computerName: "PartialBox",
            timeoutMs: 250,
          }),
        ).rejects.toThrow(/didn't respond in time/i);

        // backup.key MUST stay on disk so the already-encrypted backup remains decryptable!
        const keptKey = readBackupKeyFile(core2.dbPath);
        expect(keptKey).not.toBeNull();
        const landedEnc = join(offsiteDir2, "PartialBox", `${snap2.filename}.enc`);
        expect(existsSync(landedEnc)).toBe(true);
        expect(verifySqliteBackup(landedEnc, { dbPath: core2.dbPath }).ok).toBe(true);
      } finally {
        core2.close();
      }
    } finally {
      core.close();
    }
  });

  it("serializes enableOffsiteBackupEncryption and apply_encryption against active syncs and overlapping apply_encryption runs", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-serial");
    const offsiteDir = join(root, "cloud-serial");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      for (let i = 0; i < 3; i += 1) {
        addFile(core, { name: `pic-${i}.txt`, content: new TextEncoder().encode(`pic-body-${i}`) });
      }
      const snap = createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: offsiteDir, autoCopy: true, computerName: "DeskPro" });

      const events: string[] = [];
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 60, applyEncryptionDelayMs: 80 },
        onSpawn: ({ op }) => {
          events.push(`spawn:${op}`);
        },
      });

      // Start a slow plaintext sync, and WHILE it is running, enable encryption with existingCopies: "delete"
      const plainSync = startOffsiteBackupSync(core);
      const enablePromise = enableOffsiteBackupEncryption(core, {
        password: "serialized-encryption-pw",
        existingCopies: "delete",
      });

      const [plainRes, enabled] = await Promise.all([plainSync.completionPromise, enablePromise]);
      expect(plainRes.copied).toEqual([snap.filename]);
      expect(enabled.config.encrypt).toBe(true);
      expect(enabled.syncResult?.copied).toEqual([`${snap.filename}.enc`]);
      // Order MUST be: plaintext sync -> encrypted sync -> apply_encryption (all serialized!)
      expect(events).toEqual(["spawn:sync", "spawn:sync", "spawn:apply_encryption"]);
      // Final folder has ONLY the encrypted backup and encrypted attachments (no leftover plaintext!)
      expect(readdirSync(join(offsiteDir, "DeskPro"))).toEqual([`${snap.filename}.enc`]);
      expect(
        readdirSync(join(offsiteDir, "files")).every((f) => ENCRYPTED_ATTACHMENT_FILE_RE.test(f)),
      ).toBe(true);

      // Overlapping direct runOffsiteApplyEncryptionInWorker calls also serialize cleanly
      const key = readBackupKeyFile(core.dbPath);
      if (!key) throw new Error("Expected backup.key");
      const material = toWorkerEncryptionMaterial(key, "1.8.0");
      const [a1, a2] = await Promise.all([
        runOffsiteApplyEncryptionInWorker({
          dir: offsiteDir,
          mode: "encrypt",
          encryption: material,
          dbPath: core.dbPath,
        }),
        runOffsiteApplyEncryptionInWorker({
          dir: offsiteDir,
          mode: "encrypt",
          encryption: material,
          dbPath: core.dbPath,
        }),
      ]);
      expect(a1.failed).toEqual([]);
      expect(a2.failed).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("rejects symlinked files/ dirs, symlinked finalPath targets, and oversized attachments in decryptAttachmentIntoDirAsync", async () => {
    const root = makeTempDir();
    const srcDir = join(root, "src");
    const encDir = join(root, "enc");
    const outsideDir = join(root, "outside");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(encDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const keyRecord = await createBackupKeyRecord("decrypt-guard-password-99");
    const masterKey = Buffer.from(keyRecord.key, "base64");
    const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");

    // Create a valid content-addressed file (512 bytes) and encrypt it
    const core = new B4WorkCore(join(root, "db", "state.sqlite"));
    let storedName = "";
    let srcFile = "";
    try {
      const added = addFile(core, { name: "payload.bin", content: Buffer.alloc(512, 0x33) });
      srcFile = findFile(core.filesDir, added.address) ?? "";
      storedName = srcFile.split(/[/\\]/).at(-1) ?? "";
    } finally {
      core.close();
    }
    const encFile = join(encDir, `${"a".repeat(32)}.b4work-enc`);
    await encryptAttachmentFileChunkedAtomicAsync(srcFile, storedName, encFile, material, {
      chunkBytes: 1024,
    });

    const resolveKey = async () => masterKey;

    // 1. Oversized plaintext (> maxFileBytes) is rejected during streaming decrypt with zero leftovers
    const boundedDir = join(root, "bounded-out");
    await expect(
      decryptAttachmentIntoDirAsync(encFile, boundedDir, resolveKey, { maxFileBytes: 128 }),
    ).rejects.toThrow(/maximum allowed size/i);
    expect(existsSync(boundedDir) ? readdirSync(boundedDir) : []).toEqual([]);

    if (process.platform !== "win32") {
      // 2. Symlinked targetFilesDir is rejected before writing anything
      const symlinkOutDir = join(root, "symlink-files-dir");
      symlinkSync(outsideDir, symlinkOutDir);
      await expect(
        decryptAttachmentIntoDirAsync(encFile, symlinkOutDir, resolveKey),
      ).rejects.toThrow(/symbolic link/i);
      expect(readdirSync(outsideDir)).toEqual([]);

      // 3. Existing symlink at finalPath is rejected instead of being overwritten
      const realOutDir = join(root, "real-files-dir");
      mkdirSync(realOutDir, { recursive: true });
      const victimFile = join(outsideDir, "victim.txt");
      writeFileSync(victimFile, "original-victim", "utf8");
      symlinkSync(victimFile, join(realOutDir, storedName));
      await expect(decryptAttachmentIntoDirAsync(encFile, realOutDir, resolveKey)).rejects.toThrow(
        /symlink or non-file/i,
      );
      expect(readFileSync(victimFile, "utf8")).toBe("original-victim");

      // 4. Symlinked srcPath is rejected
      const symlinkSrc = join(root, "symlink-src.b4work-enc");
      symlinkSync(encFile, symlinkSrc);
      const cleanOutDir = join(root, "clean-out");
      await expect(
        decryptAttachmentIntoDirAsync(symlinkSrc, cleanOutDir, resolveKey),
      ).rejects.toThrow(/symbolic link/i);
    }
  });

  it("heals truncated encrypted attachments during sync and re-encrypts instead of deleting plaintext during apply_encryption", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-heal");
    const offsiteDir = join(root, "copies-heal");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const password = "heal-truncated-attachment-pw";
    const fileBytesA = Buffer.from("important-attachment-payload-alpha-1234567890");
    const fileBytesB = Buffer.from("important-attachment-payload-beta-0987654321");

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    let encPathA = "";
    let storedNameA = "";
    let storedNameB = "";
    let encBackupPath = "";
    try {
      const sp = core.createSpace({ name: "Docs", template: "project" });
      const addedA = addFile(core, { name: "alpha.txt", content: fileBytesA });
      const addedB = addFile(core, { name: "beta.txt", content: fileBytesB });
      const localPathA = findFile(core.filesDir, addedA.address) ?? "";
      const localPathB = findFile(core.filesDir, addedB.address) ?? "";
      storedNameA = localPathA.split(/[/\\]/).at(-1) ?? "";
      storedNameB = localPathB.split(/[/\\]/).at(-1) ?? "";
      core.createItem({
        spaceId: sp.space.id,
        title: "Keep attachments intact",
        description: `${addedA.address} ${addedB.address}`,
      });
      const snap = createSqliteBackup(core);

      await enableOffsiteBackupEncryption(core, {
        password,
        dir: offsiteDir,
        computerName: "HealMac",
      });
      encBackupPath = join(offsiteDir, "HealMac", `${snap.filename}.enc`);

      const keyRecord = readBackupKeyFile(core.dbPath);
      if (!keyRecord) throw new Error("Expected backup.key");
      const masterKey = Buffer.from(keyRecord.key, "base64");
      const opaqueA = encryptedAttachmentFilename(masterKey, storedNameA);
      const opaqueB = encryptedAttachmentFilename(masterKey, storedNameB);
      encPathA = join(offsiteDir, "files", opaqueA);
      const encPathB = join(offsiteDir, "files", opaqueB);

      const intactA = readFileSync(encPathA);
      const intactB = readFileSync(encPathB);

      // 1. Truncate alpha by 20 bytes (missing full 16-byte GCM tag + 4 bytes ciphertext)
      //    and beta by just 1 byte (missing last byte of GCM tag).
      //    Routine encrypted sync MUST detect and heal BOTH!
      writeFileSync(encPathA, intactA.subarray(0, intactA.byteLength - 20));
      writeFileSync(encPathB, intactB.subarray(0, intactB.byteLength - 1));

      const healSync = await syncBackupsToOffsiteDir(core);
      expect(healSync.copiedFiles).toBe(2);
      expect(healSync.failed).toEqual([]);
      expect(statSync(encPathA).size).toBe(intactA.byteLength);
      expect(statSync(encPathB).size).toBe(intactB.byteLength);

      // 2. Now simulate `apply_encryption(mode: "encrypt")` when a truncated `.b4work-enc`
      //    (even truncated by only 1 byte, or encrypted under a different key!) sits next to
      //    the intact plaintext copy in `<offsite>/files/`: it MUST re-encrypt from plaintext
      //    BEFORE removing the plaintext, leaving a valid decryptable attachment!
      const plainOffsiteA = join(offsiteDir, "files", storedNameA);
      const plainOffsiteB = join(offsiteDir, "files", storedNameB);
      copyFileSync(localPathA, plainOffsiteA);
      copyFileSync(localPathB, plainOffsiteB);

      // Truncate alpha's .b4work-enc by 16 bytes (GCM tag) and replace beta's with wrong-key ciphertext
      writeFileSync(encPathA, readFileSync(encPathA).subarray(0, intactA.byteLength - 16));
      const wrongKey = await createBackupKeyRecord("other-key-password-99", { n: 1024 });
      await encryptAttachmentFileChunkedAtomicAsync(
        localPathB,
        storedNameB,
        encPathB,
        toWorkerEncryptionMaterial(wrongKey, "1.8.0"),
      );

      const applied = await runOffsiteApplyEncryptionInWorker({
        dir: offsiteDir,
        mode: "encrypt",
        encryption: toWorkerEncryptionMaterial(keyRecord, "1.8.0"),
        dbPath: core.dbPath,
      });
      expect(applied.encryptedFiles).toBe(2);
      expect(applied.failed).toEqual([]);
      expect(existsSync(plainOffsiteA)).toBe(false);
      expect(existsSync(plainOffsiteB)).toBe(false);
      expect(statSync(encPathA).size).toBe(intactA.byteLength);
      expect(statSync(encPathB).size).toBe(intactB.byteLength);
    } finally {
      core.close();
    }

    // Verify full restore decrypts BOTH healed attachments identically with zero failures
    const restoreDir = join(root, "restored-healed");
    const restored = await restoreSqliteBackup({
      backupPath: encBackupPath,
      targetDbPath: join(restoreDir, "state.sqlite"),
      password,
    });
    expect(restored.copiedFiles).toBe(2);
    expect(restored.failedFiles).toBe(0);
    expect(readFileSync(join(restoreDir, "files", storedNameA))).toEqual(fileBytesA);
    expect(readFileSync(join(restoreDir, "files", storedNameB))).toEqual(fileBytesB);
  });

  it("skips foreign-key encrypted attachments cleanly after password rotation and still flags missing referenced files", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data-rotate");
    const offsiteDir = join(root, "shared-rotate");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const password1 = "first-rotation-password";
    const password2 = "second-rotation-password";
    const bytes1 = Buffer.from("attachment-one-before-rotation");
    const bytes2 = Buffer.from("attachment-two-after-rotation");
    let now = new Date("2026-12-20T09:00:00.000Z");

    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    let addr1 = "";
    let addr2 = "";
    let snap1EncPath = "";
    let snap2EncPath = "";
    let plainSnapPath = "";
    try {
      const sp = core.createSpace({ name: "Archive", template: "project" });
      addr1 = addFile(core, { name: "doc1.txt", content: bytes1 }).address;
      core.createItem({ spaceId: sp.space.id, title: "Before rotation", description: addr1 });
      const snap1 = createSqliteBackup(core);

      // Phase 1: encrypt with password 1 (writes key-1 backup + key-1 attachment into shared files/)
      await enableOffsiteBackupEncryption(core, {
        password: password1,
        dir: offsiteDir,
        computerName: "RotateMac",
      });
      snap1EncPath = join(offsiteDir, "RotateMac", `${snap1.filename}.enc`);

      // Phase 2: rotate to password 2 and add a second attachment + backup
      now = new Date("2026-12-21T09:00:00.000Z");
      addr2 = addFile(core, { name: "doc2.txt", content: bytes2 }).address;
      core.createItem({ spaceId: sp.space.id, title: "After rotation", description: addr2 });
      const snap2 = createSqliteBackup(core);

      await enableOffsiteBackupEncryption(core, {
        password: password2,
        dir: offsiteDir,
        computerName: "RotateMac",
      });
      snap2EncPath = join(offsiteDir, "RotateMac", `${snap2.filename}.enc`);

      // Off-site files/ now holds ONLY the 3 encrypted attachments (1 under key 1, 2 under key 2)
      expect(readdirSync(join(offsiteDir, "files")).length).toBe(3);

      // 1. Restore key-2 backup on a fresh machine with password 2:
      //    key-1 attachment MUST be skipped without scrypt or failure!
      const freshKey2Db = join(root, "fresh-key2", "state.sqlite");
      const restored2 = await restoreSqliteBackup({
        backupPath: snap2EncPath,
        targetDbPath: freshKey2Db,
        password: password2,
      });
      expect(restored2.copiedFiles).toBe(2);
      expect(restored2.failedFiles).toBe(0);
      const coreKey2 = new B4WorkCore(freshKey2Db);
      try {
        expect(readFileSync(findFile(coreKey2.filesDir, addr1) ?? "")).toEqual(bytes1);
        expect(readFileSync(findFile(coreKey2.filesDir, addr2) ?? "")).toEqual(bytes2);
      } finally {
        coreKey2.close();
      }

      // 2. Restore key-1 backup on a fresh machine with password 1:
      //    key-2 attachments MUST be skipped cleanly (`failedFiles === 0`)!
      const freshKey1Db = join(root, "fresh-key1", "state.sqlite");
      const restored1 = await restoreSqliteBackup({
        backupPath: snap1EncPath,
        targetDbPath: freshKey1Db,
        password: password1,
      });
      expect(restored1.copiedFiles).toBe(1);
      expect(restored1.failedFiles).toBe(0);

      // 3. Also save a plain backup in another computer subfolder so we can test unencrypted restore
      //    from a shared folder that contains foreign-key `.b4work-enc` files!
      disableOffsiteBackupEncryption(core);
      now = new Date("2026-12-22T09:00:00.000Z");
      const plainSnap = createSqliteBackup(core);
      await syncBackupsToOffsiteDir(core, { computerName: "PlainMac" });
      plainSnapPath = join(offsiteDir, "PlainMac", plainSnap.filename);
    } finally {
      core.close();
    }

    const freshPlainDb = join(root, "fresh-plain", "state.sqlite");
    const restoredPlain = await restoreSqliteBackup({
      backupPath: plainSnapPath,
      targetDbPath: freshPlainDb,
    });
    expect(restoredPlain.failedFiles).toBe(0);

    // 4. If a referenced key-2 attachment is deleted from `<offsite>/files/` while key-1 files
    //    remain, restoring key-2 backup MUST report `failedFiles: 1` for the missing file!
    const filesDir = join(offsiteDir, "files");
    for (const name of readdirSync(filesDir)) {
      if (!ENCRYPTED_ATTACHMENT_FILE_RE.test(name)) {
        rmSync(join(filesDir, name), { force: true });
      }
    }
    // Remove one key-2 encrypted file (the newest backup has 2 key-2 files + 1 key-1 file)
    const encFiles = readdirSync(filesDir).filter((n) => ENCRYPTED_ATTACHMENT_FILE_RE.test(n));
    const key2Header = readFileSync(snap2EncPath)
      .subarray(0, readFileSync(snap2EncPath).indexOf(0x0a))
      .toString("utf8");
    const key2Id = JSON.parse(key2Header.slice(ENCRYPTED_BACKUP_HEADER_V1_PREFIX.length))
      .keyId as string;
    const key2FileToDelete = encFiles.find((name) => {
      const buf = readFileSync(join(filesDir, name));
      const line = buf.subarray(0, buf.indexOf(0x0a)).toString("utf8");
      return line.includes(`"keyId":"${key2Id}"`);
    });
    expect(key2FileToDelete).toBeDefined();
    if (key2FileToDelete) rmSync(join(filesDir, key2FileToDelete), { force: true });

    const freshMissingDb = join(root, "fresh-missing", "state.sqlite");
    const restoredMissing = await restoreSqliteBackup({
      backupPath: snap2EncPath,
      targetDbPath: freshMissingDb,
      password: password2,
    });
    expect(restoredMissing.copiedFiles).toBe(1);
    expect(restoredMissing.failedFiles).toBe(1);
  });
});

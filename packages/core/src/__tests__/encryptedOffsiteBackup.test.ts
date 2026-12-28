import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
  syncBackupsToOffsiteDir,
  verifySqliteBackup,
} from "../backup.ts";
import {
  ENCRYPTED_ATTACHMENT_FILE_RE,
  ENCRYPTED_BACKUP_HEADER_V1_PREFIX,
  getBackupKeyPath,
  readBackupKeyFile,
} from "../backupCrypto.ts";
import { addFile, findFile } from "../files.ts";
import { setOffsiteWorkerTestHooks } from "../offsiteWorkerClient.ts";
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
});

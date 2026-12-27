import { describe, expect, it } from "vitest";
import { B4WorkError } from "../errors.ts";
import {
  classifyStorageError,
  DISK_FULL_OPEN_MESSAGE,
  DISK_FULL_START_MESSAGE,
  DISK_FULL_WRITE_MESSAGE,
  diagnoseStartupStorageProblem,
  formatDisplayPath,
  isDatabaseCorruptionError,
  isDiskFullError,
  type StorageFsProbe,
} from "../storageErrors.ts";

function makeProbe(overrides: Partial<StorageFsProbe> = {}): StorageFsProbe {
  return {
    freeBytes: () => 50 * 1024 * 1024 * 1024,
    ownerUid: () => 501,
    currentUid: () => 501,
    checkWritable: () => ({ ok: true }),
    exists: () => true,
    isDirectory: (p) => !p.endsWith(".sqlite") && !p.endsWith("-wal") && !p.endsWith("-shm"),
    ...overrides,
  };
}

describe("storageErrors classification (#77)", () => {
  const homeDir = "/Users/alex";
  const dbPath = "/Users/alex/.b4work/state.sqlite";

  it("classifies SQLITE_FULL (13), ENOSPC, and EDQUOT as DISK_FULL (507)", () => {
    const cases: unknown[] = [
      Object.assign(new Error("database or disk is full"), { errcode: 13 }),
      Object.assign(new Error("SQLITE_FULL"), { code: "SQLITE_FULL" }),
      Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
      Object.assign(new Error("EDQUOT: disk quota exceeded"), { code: "EDQUOT" }),
    ];

    for (const err of cases) {
      expect(isDiskFullError(err)).toBe(true);
      expect(classifyStorageError(err, { dbPath, homeDir })).toEqual({
        kind: "disk_full",
        code: "DISK_FULL",
        httpStatus: 507,
        message: DISK_FULL_WRITE_MESSAGE,
        reason: "the disk is full",
        corrupt: false,
      });
    }

    const startRes = classifyStorageError(
      Object.assign(new Error("database or disk is full"), { errcode: 13 }),
      { dbPath, homeDir, operation: "start" },
    );
    expect(startRes).toMatchObject({
      kind: "disk_full",
      code: "DISK_FULL",
      httpStatus: 507,
      message: DISK_FULL_START_MESSAGE,
    });
    expect(startRes?.message).toMatch(/nothing is lost/i);

    const openRes = classifyStorageError(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }), {
      dbPath,
      homeDir,
      operation: "open",
    });
    expect(openRes?.message).toBe(DISK_FULL_OPEN_MESSAGE);
    expect(openRes?.message).toMatch(/nothing is lost/i);
  });

  it("classifies SQLITE_CORRUPT (11), extended corrupt codes, and SQLITE_NOTADB (26)", () => {
    const cases: unknown[] = [
      Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
      Object.assign(new Error("corrupt vtab"), { errcode: 267 }), // (267 & 0xff) === 11
      Object.assign(new Error("file is not a database"), { errcode: 26 }),
      Object.assign(new Error("SQLITE_NOTADB"), { code: "SQLITE_NOTADB" }),
    ];

    for (const err of cases) {
      expect(isDatabaseCorruptionError(err)).toBe(true);
      expect(classifyStorageError(err, { dbPath, homeDir })).toMatchObject({
        kind: "database_corrupt",
        code: "DATABASE_CORRUPT",
        httpStatus: 500,
        corrupt: true,
      });
    }

    const startRes = classifyStorageError(
      Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
      { dbPath, homeDir, operation: "start" },
    );
    expect(startRes?.message).toContain("~/.b4work/state.sqlite");
    expect(startRes?.message).toContain("b4work doctor");
    expect(startRes?.message).toContain("b4work backup restore");
  });

  it("classifies SQLITE_READONLY (8), EACCES, EPERM, and EROFS with path and ownership", () => {
    // Folder owned by root (uid 0) while process runs as uid 501
    const otherOwnerProbe = makeProbe({
      ownerUid: (p) => (p.includes("backups") ? 0 : 501),
      checkWritable: (p) => (p.includes("backups") ? { ok: false, code: "EACCES" } : { ok: true }),
    });
    const eaccesOnTemp = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
      path: "/Users/alex/.b4work/backups/b4work-2026-12-27-100000.sqlite.partial",
    });
    const resOtherOwner = classifyStorageError(eaccesOnTemp, {
      dbPath,
      homeDir,
      fsProbe: otherOwnerProbe,
    });
    expect(resOtherOwner).toMatchObject({
      kind: "permission_denied",
      code: "STORAGE_ERROR",
      httpStatus: 500,
      path: "~/.b4work/backups",
      ownedByOtherAccount: true,
    });
    expect(resOtherOwner?.message).toBe(
      "B4Work may not write to its folder: ~/.b4work/backups. It belongs to another account on this computer.",
    );

    // Same user, read-only permissions on files/ (temp .part filename stripped to folder)
    const sameOwnerReadOnlyProbe = makeProbe({
      ownerUid: () => 501,
      checkWritable: (p) => (p.includes("files") ? { ok: false, code: "EACCES" } : { ok: true }),
    });
    const epermFile = Object.assign(new Error("EPERM: operation not permitted"), {
      code: "EPERM",
      path: "/Users/alex/.b4work/files/abcdef0123456789abcdef0123456789.png.uuid.part",
    });
    const resSameOwner = classifyStorageError(epermFile, {
      dbPath,
      homeDir,
      fsProbe: sameOwnerReadOnlyProbe,
    });
    expect(resSameOwner).toMatchObject({
      kind: "permission_denied",
      code: "STORAGE_ERROR",
      path: "~/.b4work/files",
    });
    expect(resSameOwner?.ownedByOtherAccount).toBeUndefined();
    expect(resSameOwner?.message).toBe(
      "B4Work may not write to its folder: ~/.b4work/files. Check its permissions, or whether it belongs to another account on this computer.",
    );

    // SQLITE_READONLY (8) when state.sqlite itself is read-only
    const readonlyDbProbe = makeProbe({
      ownerUid: () => 501,
      checkWritable: (p) =>
        p.endsWith("state.sqlite") ? { ok: false, code: "EACCES" } : { ok: true },
    });
    const sqliteReadonly = Object.assign(new Error("attempt to write a readonly database"), {
      errcode: 1032, // SQLITE_READONLY_DBMOVED: (1032 & 0xff) === 8
    });
    const resDbReadonly = classifyStorageError(sqliteReadonly, {
      dbPath,
      homeDir,
      fsProbe: readonlyDbProbe,
    });
    expect(resDbReadonly).toMatchObject({
      kind: "permission_denied",
      code: "STORAGE_ERROR",
      path: "~/.b4work/state.sqlite",
    });
    expect(resDbReadonly?.message).toContain(
      "B4Work may not write to its file: ~/.b4work/state.sqlite",
    );

    // EROFS read-only filesystem
    const erofsErr = Object.assign(new Error("EROFS: read-only file system"), {
      code: "EROFS",
      path: "/Users/alex/.b4work/files/abc.part",
    });
    const resErofs = classifyStorageError(erofsErr, {
      dbPath,
      homeDir,
      fsProbe: makeProbe(),
    });
    expect(resErofs).toMatchObject({
      kind: "read_only_fs",
      code: "STORAGE_ERROR",
      path: "~/.b4work/files",
    });
    expect(resErofs?.message).toBe(
      "B4Work may not write to its folder: ~/.b4work/files. The disk is read-only.",
    );

    // Redacts host paths when redactPaths is true (for scoped agents)
    const redacted = classifyStorageError(eaccesOnTemp, {
      dbPath,
      homeDir,
      redactPaths: true,
      fsProbe: otherOwnerProbe,
    });
    expect(redacted?.path).toBeUndefined();
    expect(redacted?.message).not.toContain("/Users/");
    expect(redacted?.message).not.toContain("~/.b4work");
  });

  it("distinguishes SQLITE_CANTOPEN (14) caused by full disk vs permissions vs missing folder", () => {
    const cantOpen = Object.assign(new Error("unable to open database file"), { errcode: 14 });

    // 1. Full disk on start -> DISK_FULL saying nothing is lost
    const fullDiskRes = classifyStorageError(cantOpen, {
      dbPath,
      homeDir,
      operation: "start",
      fsProbe: makeProbe({ freeBytes: () => 0 }),
    });
    expect(fullDiskRes).toMatchObject({
      kind: "disk_full",
      code: "DISK_FULL",
      httpStatus: 507,
      message: DISK_FULL_START_MESSAGE,
    });
    expect(fullDiskRes?.message).toMatch(/nothing is lost/i);

    // 2. Permission denied / other account
    const permRes = classifyStorageError(cantOpen, {
      dbPath,
      homeDir,
      operation: "start",
      fsProbe: makeProbe({
        ownerUid: (p) => (p.endsWith(".b4work") ? 0 : 501),
        checkWritable: (p) =>
          p.endsWith(".b4work") ? { ok: false, code: "EACCES" } : { ok: true },
      }),
    });
    expect(permRes).toMatchObject({
      kind: "permission_denied",
      code: "STORAGE_ERROR",
      path: "~/.b4work",
      ownedByOtherAccount: true,
    });

    // 3. Read-only filesystem
    const rofsRes = classifyStorageError(cantOpen, {
      dbPath,
      homeDir,
      operation: "start",
      fsProbe: makeProbe({
        checkWritable: () => ({ ok: false, code: "EROFS" }),
      }),
    });
    expect(rofsRes).toMatchObject({
      kind: "read_only_fs",
      code: "STORAGE_ERROR",
    });

    // 4. Generic unopenable / missing path
    const missingRes = classifyStorageError(cantOpen, {
      dbPath,
      homeDir,
      operation: "start",
      fsProbe: makeProbe({ exists: () => false }),
    });
    expect(missingRes).toMatchObject({
      kind: "cant_open",
      code: "STORAGE_ERROR",
    });
    expect(missingRes?.message).toContain("B4Work could not open its database");
  });

  it("diagnoses silent startup failures on a full disk or unwritable folder", () => {
    expect(
      diagnoseStartupStorageProblem(dbPath, {
        homeDir,
        fsProbe: makeProbe({ freeBytes: () => 4096 }),
      }),
    ).toBe(DISK_FULL_START_MESSAGE);

    expect(
      diagnoseStartupStorageProblem(dbPath, {
        homeDir,
        fsProbe: makeProbe({
          ownerUid: () => 0,
          checkWritable: () => ({ ok: false, code: "EACCES" }),
        }),
      }),
    ).toContain("It belongs to another account on this computer.");

    expect(
      diagnoseStartupStorageProblem(dbPath, {
        homeDir,
        fsProbe: makeProbe(),
      }),
    ).toBeNull();
  });

  it("ignores non-storage errors and formats home paths with ~", () => {
    expect(classifyStorageError(new Error("unexpected bug"))).toBeNull();
    expect(classifyStorageError(new B4WorkError("VALIDATION", "Bad input"))).toBeNull();
    expect(classifyStorageError(new B4WorkError("NOT_FOUND", "Missing"))).toBeNull();
    expect(
      classifyStorageError(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })),
    ).toBeNull();

    expect(formatDisplayPath("/Users/alex/.b4work/backups", "/Users/alex")).toBe(
      "~/.b4work/backups",
    );
    expect(formatDisplayPath("C:\\Users\\alex\\.b4work\\backups", "C:\\Users\\alex")).toBe(
      "~/.b4work/backups",
    );
    expect(formatDisplayPath("c:\\users\\alex\\.b4work\\backups", "C:\\Users\\alex")).toBe(
      "~/.b4work/backups",
    );
    expect(formatDisplayPath("/Users/alex", "/Users/alex")).toBe("~");
    expect(formatDisplayPath("/var/data/b4work", "/Users/alex")).toBe("/var/data/b4work");
  });
});

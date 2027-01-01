import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export const MAX_TARBALL_COMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_TARBALL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_TARBALL_ENTRIES = 2_000;

const BLOCK_SIZE = 512;

export interface ExtractedRelease {
  releaseDir: string;
  version: string;
  fileCount: number;
}

function readAsciiString(buf: Buffer, start: number, end: number): string {
  const nul = buf.indexOf(0, start);
  const stop = nul !== -1 && nul < end ? nul : end;
  return buf.subarray(start, stop).toString("utf8");
}

function parseTarNumber(buf: Buffer, start: number, length: number): number {
  const first = buf[start];
  if (first !== undefined && (first & 0x80) !== 0) {
    // GNU base-256 big-endian encoding for large sizes
    let value = 0;
    for (let i = start + 1; i < start + length; i += 1) {
      value = value * 256 + (buf[i] ?? 0);
    }
    return value;
  }
  const raw = readAsciiString(buf, start, start + length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error("Release archive has a corrupted header field.");
  }
  return Number.parseInt(raw, 8);
}

function verifyHeaderChecksum(block: Buffer): boolean {
  const raw = readAsciiString(block, 148, 156).trim();
  if (!raw || !/^[0-7]+$/.test(raw)) return false;
  const expected = Number.parseInt(raw, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  return expected === unsignedSum || expected === signedSum;
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(data: Buffer): { path?: string; size?: number } {
  const parsed: { path?: string; size?: number } = {};
  let byteIndex = 0;
  while (byteIndex < data.length) {
    const space = data.indexOf(0x20, byteIndex);
    if (space === -1) break;
    const rawLen = data.subarray(byteIndex, space).toString("ascii");
    if (!/^\d+$/.test(rawLen)) {
      throw new Error("Release archive has a malformed extended header.");
    }
    const len = Number.parseInt(rawLen, 10);
    if (!Number.isSafeInteger(len) || len <= space - byteIndex + 1) {
      throw new Error("Release archive has a malformed extended header.");
    }
    const byteEnd = byteIndex + len;
    if (byteEnd > data.length) {
      throw new Error("Release archive has a truncated extended header.");
    }
    const recordEnd = data[byteEnd - 1] === 0x0a ? byteEnd - 1 : byteEnd;
    const record = data.subarray(space + 1, recordEnd).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === "path") parsed.path = value;
      else if (key === "size") {
        if (!/^\d+$/.test(value)) {
          throw new Error("Release archive has an invalid file size.");
        }
        const size = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new Error("Release archive has an invalid file size.");
        }
        parsed.size = size;
      }
    }
    byteIndex = byteEnd;
  }
  return parsed;
}

function resolveSafeEntryPath(rootDir: string, rawPath: string): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error("Release archive contains an unsafe file path.");
  }
  let normalized = rawPath;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+$/, "");
  if (!normalized || normalized === ".") return rootDir;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Release archive contains an absolute file path.");
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("Release archive contains an invalid path segment.");
    }
  }
  const target = resolve(rootDir, ...segments);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (target !== rootDir && !target.startsWith(rootPrefix)) {
    throw new Error("Release archive escapes its target folder.");
  }
  return target;
}

/**
 * Safely decompresses and extracts a `b4work.tgz` release archive built by `npm pack`, rejecting
 * symlinks, hard links, path traversal, zip bombs, and version mismatches.
 */
export function extractReleaseTarball(
  tgzBuffer: Buffer,
  destDir: string,
  expectedVersion: string,
): ExtractedRelease {
  if (tgzBuffer.length === 0) {
    throw new Error("Downloaded release package is empty.");
  }
  if (tgzBuffer.length > MAX_TARBALL_COMPRESSED_BYTES) {
    throw new Error("Downloaded release package is larger than expected.");
  }

  let tar: Buffer;
  try {
    tar = gunzipSync(tgzBuffer, { maxOutputLength: MAX_TARBALL_UNCOMPRESSED_BYTES });
  } catch {
    throw new Error("Downloaded release package is corrupted or too large.");
  }

  const rootDir = resolve(destDir);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });

  let offset = 0;
  let entries = 0;
  let fileCount = 0;
  let nextPax: { path?: string; size?: number } | null = null;
  let nextLongName: string | null = null;

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    if (isAllZeroBlock(header)) {
      if (
        offset + BLOCK_SIZE <= tar.length &&
        isAllZeroBlock(tar.subarray(offset, offset + BLOCK_SIZE))
      ) {
        break;
      }
      continue;
    }

    if (!verifyHeaderChecksum(header)) {
      throw new Error("Release archive failed integrity verification.");
    }

    entries += 1;
    if (entries > MAX_TARBALL_ENTRIES) {
      throw new Error("Release archive contains too many files.");
    }

    const typeByte = header[156] ?? 0;
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const headerSize = parseTarNumber(header, 124, 12);
    const size = nextPax?.size ?? headerSize;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error("Release archive is truncated.");
    }

    const data = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    if (typeflag === "x") {
      nextPax = parsePaxRecords(data);
      continue;
    }
    if (typeflag === "g") {
      continue;
    }
    if (typeflag === "L") {
      nextLongName = readAsciiString(data, 0, data.length);
      continue;
    }

    const name = readAsciiString(header, 0, 100);
    const prefix = readAsciiString(header, 345, 500);
    const defaultPath = prefix ? `${prefix}/${name}` : name;
    const rawPath = nextPax?.path ?? nextLongName ?? defaultPath;
    nextPax = null;
    nextLongName = null;

    if (typeflag === "5") {
      const targetDir = resolveSafeEntryPath(rootDir, rawPath);
      mkdirSync(targetDir, { recursive: true });
      continue;
    }

    if (typeflag !== "0") {
      throw new Error(`Release archive contains an unsupported entry type (${typeflag}).`);
    }

    const targetPath = resolveSafeEntryPath(rootDir, rawPath);
    if (targetPath === rootDir) {
      throw new Error("Release archive contains an invalid root file entry.");
    }
    const mode = parseTarNumber(header, 100, 8);
    // Keep user/group read+execute safe; never allow setuid/setgid/world-write bits
    const safeMode = (mode & 0o100) !== 0 ? 0o755 : 0o644;
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, data, { mode: safeMode });
    fileCount += 1;
  }

  const releaseDir = join(rootDir, "package");
  const manifestPath = join(releaseDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error("Release archive is missing package.json.");
  }

  let manifest: { name?: unknown; version?: unknown };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
  } catch {
    throw new Error("Release archive has an unreadable package.json.");
  }

  if (manifest.name !== "b4work" || typeof manifest.version !== "string") {
    throw new Error("Downloaded archive is not a valid B4Work release.");
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(
      `Downloaded package is version ${manifest.version}, expected ${expectedVersion}.`,
    );
  }

  const requiredFiles = [
    join(releaseDir, "b4work.mjs"),
    join(releaseDir, "lib", "cli.js"),
    join(releaseDir, "web", "index.html"),
  ];
  for (const file of requiredFiles) {
    if (!existsSync(file)) {
      throw new Error("Downloaded release package is incomplete.");
    }
  }

  return { releaseDir, version: manifest.version, fileCount };
}

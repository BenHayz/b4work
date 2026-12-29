import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackupOffsiteStatus, BackupVerifyResult } from "@b4work/contracts";
import {
  addFile,
  B4WorkCore,
  createSqliteBackup,
  enableOffsiteBackupEncryption,
  findFile,
  getBackupKeyPath,
  readBackupKeyFile,
} from "@b4work/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { inspectWorkspaceHealth } from "../cli-commands.ts";

const HUMAN_TOKEN = "human-enc-backup-test-token-0001";
const AGENT_TOKEN = "agent-enc-backup-test-token-0002";
const CLI_ENTRY = fileURLToPath(new URL("../cli.ts", import.meta.url));

const headers = (token: string, json = true): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  ...(json ? { "Content-Type": "application/json" } : {}),
});

function runCli(
  args: string[],
  options: { env?: Record<string, string>; stdin?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.once("error", rejectRun);
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

describe("Encrypted off-site backups: HTTP security, CLI verify/restore, and doctor (#110)", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-enc-http-cli-")));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("enforces human-only 403 on all encryption endpoints, never leaks key material, and verifies/restores via POST with password", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "db");
    const offsiteDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const sp = core.createSpace({ name: "Private", template: "project" });
      core.createItem({ spaceId: sp.space.id, title: "Tax documents" });
      const snap = createSqliteBackup(core);

      const app = createApp(core, {
        authToken: HUMAN_TOKEN,
        agentToken: AGENT_TOKEN,
        backupHomeDir: root,
      });

      // 1. Scoped agent token is refused with 403 on every encryption and backup route
      for (const req of [
        app.request("/api/backups/offsite/encryption/inspect", {
          method: "POST",
          headers: headers(AGENT_TOKEN),
          body: "{}",
        }),
        app.request("/api/backups/offsite/encryption", {
          method: "POST",
          headers: headers(AGENT_TOKEN),
          body: JSON.stringify({ password: "agent-cannot-enable", dir: offsiteDir }),
        }),
        app.request("/api/backups/offsite/encryption", {
          method: "DELETE",
          headers: headers(AGENT_TOKEN),
        }),
        app.request(`/api/backups/${encodeURIComponent(snap.filename)}/verify`, {
          method: "POST",
          headers: headers(AGENT_TOKEN),
          body: JSON.stringify({ password: "secret-password" }),
        }),
      ]) {
        const res = await req;
        expect(res.status).toBe(403);
      }

      // 2. Human enables encryption and copies encrypted backup
      const pw = "very-strong-passphrase-42";
      const enableRes = await app.request("/api/backups/offsite/encryption", {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({ password: pw, dir: offsiteDir, computerName: "Workstation" }),
      });
      expect(enableRes.status).toBe(200);
      const enableRaw = await enableRes.text();
      const keyRecord = readBackupKeyFile(core.dbPath);
      expect(keyRecord).not.toBeNull();
      expect(enableRaw).not.toContain(pw);
      expect(enableRaw).not.toContain(keyRecord?.key ?? "x");
      expect(enableRaw).not.toContain(keyRecord?.salt ?? "x");

      const enableJson = JSON.parse(enableRaw) as { offsite: BackupOffsiteStatus };
      expect(enableJson.offsite.config.encrypt).toBe(true);
      expect(enableJson.offsite.encryptionKeyPresent).toBe(true);
      expect(enableJson.offsite.syncedCount).toBe(1);

      // 3. Neither /api/backups/offsite nor /api/bootstrap ever leaks password or key material
      const offsiteRes = await app.request("/api/backups/offsite", {
        headers: headers(HUMAN_TOKEN, false),
      });
      const offsiteRaw = await offsiteRes.text();
      expect(offsiteRaw).not.toContain(pw);
      expect(offsiteRaw).not.toContain(keyRecord?.key ?? "x");

      const bootRes = await app.request("/api/bootstrap", {
        headers: headers(HUMAN_TOKEN, false),
      });
      const bootRaw = await bootRes.text();
      expect(bootRaw).not.toContain(pw);
      expect(bootRaw).not.toContain(keyRecord?.key ?? "x");

      // 4. Disable encryption -> deletes backup.key, existing encrypted backup now requires password
      const delRes = await app.request("/api/backups/offsite/encryption", {
        method: "DELETE",
        headers: headers(HUMAN_TOKEN, false),
      });
      expect(delRes.status).toBe(200);
      expect(readBackupKeyFile(core.dbPath)).toBeNull();

      const encName = `${snap.filename}.enc`;
      const noPwRes = await app.request(
        `/api/backups/${encodeURIComponent(encName)}/verify?source=offsite&computer=Workstation`,
        { headers: headers(HUMAN_TOKEN, false) },
      );
      expect(noPwRes.status).toBe(200);
      const noPwJson = (await noPwRes.json()) as { verification: BackupVerifyResult };
      expect(noPwJson.verification.ok).toBe(false);
      expect(noPwJson.verification.encrypted).toBe(true);
      expect(noPwJson.verification.passwordRequired).toBe(true);

      // Wrong password via POST /verify -> wrongPassword: true
      const badPwRes = await app.request(`/api/backups/${encodeURIComponent(encName)}/verify`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "offsite",
          computerName: "Workstation",
          password: "wrong-password",
        }),
      });
      expect(badPwRes.status).toBe(200);
      const badPwJson = (await badPwRes.json()) as { verification: BackupVerifyResult };
      expect(badPwJson.verification.ok).toBe(false);
      expect(badPwJson.verification.wrongPassword).toBe(true);

      // Right password via POST /verify -> ok: true, encrypted: true
      const goodPwRes = await app.request(`/api/backups/${encodeURIComponent(encName)}/verify`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "offsite",
          computerName: "Workstation",
          password: pw,
        }),
      });
      expect(goodPwRes.status).toBe(200);
      const goodPwJson = (await goodPwRes.json()) as { verification: BackupVerifyResult };
      expect(goodPwJson.verification.ok).toBe(true);
      expect(goodPwJson.verification.encrypted).toBe(true);
      expect(goodPwJson.verification.counts.items).toBe(1);

      // Restore via POST /restore with password after mutating current DB
      core.createItem({ spaceId: sp.space.id, title: "After backup item" });
      expect(core.listItems()).toHaveLength(2);

      const restoreRes = await app.request(`/api/backups/${encodeURIComponent(encName)}/restore`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "offsite",
          computerName: "Workstation",
          password: pw,
        }),
      });
      expect(restoreRes.status).toBe(200);
      expect(core.listItems()).toHaveLength(1);
      expect(core.listItems()[0]?.title).toBe("Tax documents");
    } finally {
      core.close();
    }
  });

  it("verifies and restores encrypted backups via CLI (--password-file and stdin) and reports status & tampering in `b4work doctor`", async () => {
    const root = makeTempDir();
    const fakeHome = join(root, "home");
    const dbDir = join(root, "source-data");
    const dbPath = join(dbDir, "state.sqlite");
    const offsiteDir = join(root, "cloud-copies");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const password = "cli-backup-password-77";
    const filePayload = Buffer.from("Attached PDF bytes for CLI restore test");
    let attachmentAddress = "";
    let encBackupPath = "";

    const core = new B4WorkCore(dbPath);
    try {
      const sp = core.createSpace({ name: "Home", template: "project" });
      const added = addFile(core, { name: "invoice-home.pdf", content: filePayload });
      attachmentAddress = added.address;
      core.createItem({
        spaceId: sp.space.id,
        title: "Pay invoice",
        description: `See [invoice](${attachmentAddress})`,
      });
      const snap = createSqliteBackup(core);
      await enableOffsiteBackupEncryption(core, {
        password,
        dir: offsiteDir,
        computerName: "MacBook",
      });
      encBackupPath = join(offsiteDir, "MacBook", `${snap.filename}.enc`);
    } finally {
      core.close();
    }

    // 1. `b4work doctor` reports OK for valid encrypted off-site copy
    const healthy = inspectWorkspaceHealth(dbPath, new Date(), { homeDir: fakeHome });
    const encCheck = healthy.checks.find((c) => c.id === "backup_offsite_encryption");
    expect(encCheck?.status).toBe("ok");
    expect(encCheck?.detail).toMatch(/verified/i);

    // 2. `b4work doctor` warns if backup.key has loose permissions (on POSIX)
    const keyPath = getBackupKeyPath(dbPath);
    if (process.platform !== "win32" && keyPath) {
      chmodSync(keyPath, 0o644);
      const loose = inspectWorkspaceHealth(dbPath, new Date(), { homeDir: fakeHome });
      const looseCheck = loose.checks.find((c) => c.id === "backup_offsite_encryption");
      expect(looseCheck?.status).toBe("warn");
      expect(looseCheck?.detail).toMatch(/0644/);
      chmodSync(keyPath, 0o600);
    }

    // 3. CLI `b4work backup verify` on a fresh machine (no local backup.key)
    const newDataDir = join(root, "new-computer");
    const newDbPath = join(newDataDir, "state.sqlite");
    mkdirSync(newDataDir, { recursive: true });

    const pwFile = join(root, "pw.txt");
    const wrongPwFile = join(root, "wrong-pw.txt");
    writeFileSync(pwFile, `${password}\n`, { mode: 0o600 });
    writeFileSync(wrongPwFile, "wrong-password-cli\n", { mode: 0o600 });

    const cliEnv = { HOME: fakeHome, B4WORK_DB_PATH: newDbPath };

    const verifyOk = await runCli(
      ["backup", "verify", encBackupPath, "--password-file", pwFile, "--json"],
      { env: cliEnv },
    );
    expect(verifyOk.code).toBe(0);
    const verifyJson = JSON.parse(verifyOk.stdout) as BackupVerifyResult;
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.encrypted).toBe(true);
    expect(verifyJson.counts.items).toBe(1);

    // Also works via piped stdin (`--password-stdin`)
    const verifyStdin = await runCli(["backup", "verify", encBackupPath, "--password-stdin"], {
      env: cliEnv,
      stdin: `${password}\n`,
    });
    expect(verifyStdin.code).toBe(0);
    expect(verifyStdin.stdout).toMatch(/Encrypted backup valid/i);

    // Wrong password exits non-zero cleanly
    const verifyWrong = await runCli(
      ["backup", "verify", encBackupPath, "--password-file", wrongPwFile],
      { env: cliEnv },
    );
    expect(verifyWrong.code).toBe(1);
    expect(verifyWrong.stderr).toMatch(/wrong password/i);

    // 4. CLI `b4work backup restore` rejects wrong password without creating target DB
    const restoreWrong = await runCli(
      ["backup", "restore", encBackupPath, "--password-file", wrongPwFile, "--db", newDbPath],
      { env: cliEnv },
    );
    expect(restoreWrong.code).toBe(1);
    expect(restoreWrong.stderr).toMatch(/wrong password/i);
    expect(existsSync(newDbPath)).toBe(false);

    // 5. CLI `b4work backup restore` succeeds with right password (restoring DB + decrypted file!)
    const restoreOk = await runCli(
      ["backup", "restore", encBackupPath, "--password-stdin", "--db", newDbPath],
      { env: cliEnv, stdin: `${password}\n` },
    );
    expect(restoreOk.code).toBe(0);
    expect(restoreOk.stdout).toContain(`Restored ${newDbPath}`);

    const restoredCore = new B4WorkCore(newDbPath);
    try {
      expect(restoredCore.listItems().map((i) => i.title)).toEqual(["Pay invoice"]);
      const restoredFile = findFile(restoredCore.filesDir, attachmentAddress);
      expect(restoredFile).toBeTruthy();
      if (!restoredFile || !restoredCore.filesDir) throw new Error("Expected restored file");
      expect(readFileSync(restoredFile)).toEqual(filePayload);
      expect(readdirSync(restoredCore.filesDir)).toHaveLength(1);
    } finally {
      restoredCore.close();
    }

    // 6. Flip 1 byte in the off-site encrypted backup -> `b4work doctor` AND CLI `verify` report FAIL
    const rawEnc = readFileSync(encBackupPath);
    const tampered = Buffer.from(rawEnc);
    const bodyStart = tampered.indexOf(0x0a) + 35;
    tampered[bodyStart] = (tampered[bodyStart] ?? 0) ^ 0x04;
    writeFileSync(encBackupPath, tampered);

    const doctorDamaged = inspectWorkspaceHealth(dbPath, new Date(), { homeDir: fakeHome });
    const damagedCheck = doctorDamaged.checks.find((c) => c.id === "backup_offsite_encryption");
    expect(damagedCheck?.status).toBe("fail");
    expect(damagedCheck?.detail).toMatch(/failed verification|damaged or has been changed/i);

    const verifyTampered = await runCli(
      ["backup", "verify", encBackupPath, "--password-file", pwFile],
      { env: cliEnv },
    );
    expect(verifyTampered.code).toBe(1);
    expect(verifyTampered.stderr).toMatch(/damaged or has been changed/i);

    // 7. Missing backup.key -> `b4work doctor` reports FAIL
    if (keyPath) rmSync(keyPath, { force: true });
    const doctorMissingKey = inspectWorkspaceHealth(dbPath, new Date(), { homeDir: fakeHome });
    const missingKeyCheck = doctorMissingKey.checks.find(
      (c) => c.id === "backup_offsite_encryption",
    );
    expect(missingKeyCheck?.status).toBe("fail");
    expect(missingKeyCheck?.detail).toMatch(/backup\.key.*missing/i);
  });

  it("verifies and restores encrypted backups from an arbitrary folder (source: 'folder') via HTTP without local backup.key", async () => {
    const root = makeTempDir();
    const srcDbDir = join(root, "source-machine");
    const folderDir = join(root, "usb-backup-folder");
    const dstDbDir = join(root, "fresh-machine");
    mkdirSync(srcDbDir, { recursive: true });
    mkdirSync(folderDir, { recursive: true });
    mkdirSync(dstDbDir, { recursive: true });

    const password = "folder-source-password-88";
    const filePayload = Buffer.from("Encrypted attachment restored via source=folder");
    let attachmentAddress = "";
    let encFilename = "";

    // Create an encrypted backup + attachment in `folderDir` on a source machine, then close it
    const srcCore = new B4WorkCore(join(srcDbDir, "state.sqlite"));
    try {
      const sp = srcCore.createSpace({ name: "Archive", template: "project" });
      const added = addFile(srcCore, { name: "receipt.pdf", content: filePayload });
      attachmentAddress = added.address;
      srcCore.createItem({
        spaceId: sp.space.id,
        title: "Keep warranty receipt",
        description: `Attached: [receipt](${attachmentAddress})`,
      });
      const snap = createSqliteBackup(srcCore);
      encFilename = `${snap.filename}.enc`;
      await enableOffsiteBackupEncryption(srcCore, {
        password,
        dir: folderDir,
        computerName: "Old Laptop",
      });
    } finally {
      srcCore.close();
    }

    // Open a completely fresh workspace with NO offsite config and NO local backup.key
    const dstCore = new B4WorkCore(join(dstDbDir, "state.sqlite"));
    try {
      const sp = dstCore.createSpace({ name: "Current", template: "project" });
      dstCore.createItem({ spaceId: sp.space.id, title: "Unsaved scratch item" });
      expect(readBackupKeyFile(dstCore.dbPath)).toBeNull();

      const app = createApp(dstCore, {
        authToken: HUMAN_TOKEN,
        agentToken: AGENT_TOKEN,
        backupHomeDir: root,
      });

      // 1. POST /verify with source: "folder" and no password -> passwordRequired
      const noPwRes = await app.request(`/api/backups/${encodeURIComponent(encFilename)}/verify`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "folder",
          dir: folderDir,
          computerName: "Old Laptop",
        }),
      });
      expect(noPwRes.status).toBe(200);
      const noPwJson = (await noPwRes.json()) as { verification: BackupVerifyResult };
      expect(noPwJson.verification.ok).toBe(false);
      expect(noPwJson.verification.encrypted).toBe(true);
      expect(noPwJson.verification.passwordRequired).toBe(true);
      expect(noPwJson.verification.filePath).toBe(encFilename);

      // 2. POST /verify with wrong password -> wrongPassword: true
      const badPwRes = await app.request(`/api/backups/${encodeURIComponent(encFilename)}/verify`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "folder",
          dir: folderDir,
          computerName: "Old Laptop",
          password: "wrong-folder-password",
        }),
      });
      expect(badPwRes.status).toBe(200);
      const badPwJson = (await badPwRes.json()) as { verification: BackupVerifyResult };
      expect(badPwJson.verification.ok).toBe(false);
      expect(badPwJson.verification.wrongPassword).toBe(true);

      // 3. POST /verify with right password -> ok: true, counts verified, path sanitized
      const okRes = await app.request(`/api/backups/${encodeURIComponent(encFilename)}/verify`, {
        method: "POST",
        headers: headers(HUMAN_TOKEN),
        body: JSON.stringify({
          source: "folder",
          dir: folderDir,
          computerName: "Old Laptop",
          password,
        }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { verification: BackupVerifyResult };
      expect(okJson.verification.ok).toBe(true);
      expect(okJson.verification.encrypted).toBe(true);
      expect(okJson.verification.counts.items).toBe(1);
      expect(okJson.verification.filePath).toBe(encFilename);

      // 4. POST /restore with wrong password fails cleanly without altering current workspace
      const badRestore = await app.request(
        `/api/backups/${encodeURIComponent(encFilename)}/restore`,
        {
          method: "POST",
          headers: headers(HUMAN_TOKEN),
          body: JSON.stringify({
            source: "folder",
            dir: folderDir,
            computerName: "Old Laptop",
            password: "wrong-folder-password",
          }),
        },
      );
      expect(badRestore.status).toBe(422);
      expect(await badRestore.text()).toMatch(/wrong password/i);
      expect(dstCore.listItems().map((i) => i.title)).toEqual(["Unsaved scratch item"]);

      // 5. POST /restore with right password restores both DB and decrypted attachment
      const okRestore = await app.request(
        `/api/backups/${encodeURIComponent(encFilename)}/restore`,
        {
          method: "POST",
          headers: headers(HUMAN_TOKEN),
          body: JSON.stringify({
            source: "folder",
            dir: folderDir,
            computerName: "Old Laptop",
            password,
          }),
        },
      );
      expect(okRestore.status).toBe(200);
      expect(dstCore.listItems().map((i) => i.title)).toEqual(["Keep warranty receipt"]);
      const restoredFile = findFile(dstCore.filesDir, attachmentAddress);
      expect(restoredFile).toBeTruthy();
      if (!restoredFile)
        throw new Error("Expected decrypted attachment after source=folder restore");
      expect(readFileSync(restoredFile)).toEqual(filePayload);
    } finally {
      dstCore.close();
    }
  });
});

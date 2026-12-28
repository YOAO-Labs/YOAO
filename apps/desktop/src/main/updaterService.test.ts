import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writePersistedDataSchemaVersion } from "./runtimeBundle.js";
import { sha256File } from "./updaterLifecycle.js";
import {
  compareSemver,
  DesktopUpdaterService,
  parseUpdateFeedManifest,
  verifyOsPackageSignature,
} from "./updaterService.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("D4c updaterService: OS signature verification, feed checks, PG rollback, and safe uninstall", () => {
  it("validates HTTPS update feed manifests and semver comparison", () => {
    const valid = parseUpdateFeedManifest({
      version: "0.2.0",
      schemaVersion: 5,
      platform: "linux",
      arch: "x64",
      downloadUrl: "https://releases.yoao.ai/desktop/YOAO-0.2.0.AppImage",
      signatureUrl: "https://releases.yoao.ai/desktop/YOAO-0.2.0.AppImage.asc",
      sha256: "a".repeat(64),
      requiredDiskBytes: 1024,
    });
    expect(valid.version).toBe("0.2.0");
    expect(compareSemver("0.2.0", "0.1.0")).toBeGreaterThan(0);
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0);

    expect(() =>
      parseUpdateFeedManifest({
        version: "0.2.0",
        schemaVersion: 5,
        platform: "linux",
        arch: "x64",
        downloadUrl: "http://insecure.example.com/pkg.AppImage",
        sha256: "a".repeat(64),
      }),
    ).toThrow(/HTTPS/);
  });

  it("verifies macOS Developer ID + notarization and Windows Authenticode via OS commands", async () => {
    const dir = makeTempDir("yoao-sig-");
    const artifact = path.join(dir, "YOAO.dmg");
    fs.writeFileSync(artifact, "binary-payload");

    const macSignedAndNotarized = await verifyOsPackageSignature({
      filePath: artifact,
      platform: "darwin",
      exec: vi.fn(async () => ({ stdout: "accepted", stderr: "" })),
    });
    expect(macSignedAndNotarized.signatureStatus).toBe("verified_developer_id");
    expect(macSignedAndNotarized.notarizationStatus).toBe("notarized");

    const macSignedOnly = await verifyOsPackageSignature({
      filePath: artifact,
      platform: "darwin",
      exec: vi.fn(async (bin) => {
        if (bin === "spctl") throw new Error("rejected");
        return { stdout: "", stderr: "" };
      }),
    });
    expect(macSignedOnly.signatureStatus).toBe("verified_developer_id");
    expect(macSignedOnly.notarizationStatus).toBe("unnotarized_local_dev");

    const winValid = await verifyOsPackageSignature({
      filePath: artifact,
      platform: "win32",
      exec: vi.fn(async () => ({ stdout: "Valid\r\n", stderr: "" })),
    });
    expect(winValid.signatureStatus).toBe("verified_authenticode");

    const winUnsigned = await verifyOsPackageSignature({
      filePath: artifact,
      platform: "win32",
      exec: vi.fn(async () => ({ stdout: "NotSigned\r\n", stderr: "" })),
    });
    expect(winUnsigned.signatureStatus).toBe("unsigned_local_dev");
  });

  it("verifies a real Linux GPG detached signature and rejects tampered bytes", async () => {
    if (process.platform !== "linux") return;
    let hasGpg = false;
    try {
      execFileSync("gpg", ["--version"], { stdio: "ignore" });
      hasGpg = true;
    } catch {
      hasGpg = false;
    }
    if (!hasGpg) return;

    const dir = makeTempDir("yoao-gpg-");
    const gpgHome = path.join(dir, "gnupg");
    fs.mkdirSync(gpgHome, { mode: 0o700 });
    const env = { ...process.env, GNUPGHOME: gpgHome };

    const keyBatch = [
      "%no-protection",
      "Key-Type: RSA",
      "Key-Length: 2048",
      "Name-Real: YOAO Local Test Signer",
      "Name-Email: test-signer@yoao.local",
      "Expire-Date: 0",
      "%commit",
    ].join("\n");
    execFileSync("gpg", ["--batch", "--generate-key"], { input: keyBatch, env, stdio: "pipe" });

    const artifact = path.join(dir, "YOAO-Personal.AppImage");
    const sigPath = `${artifact}.asc`;
    fs.writeFileSync(artifact, "authentic-appimage-bytes");
    execFileSync(
      "gpg",
      [
        "--batch",
        "--yes",
        "--armor",
        "--detach-sign",
        "--local-user",
        "test-signer@yoao.local",
        "--output",
        sigPath,
        artifact,
      ],
      { env, stdio: "pipe" },
    );

    const validRes = await verifyOsPackageSignature({
      filePath: artifact,
      signaturePath: sigPath,
      platform: "linux",
      env,
    });
    expect(validRes.signatureStatus).toBe("verified_gpg");

    fs.writeFileSync(artifact, "tampered-appimage-bytes");
    const tamperedRes = await verifyOsPackageSignature({
      filePath: artifact,
      signaturePath: sigPath,
      platform: "linux",
      env,
    });
    expect(tamperedRes.signatureStatus).toBe("invalid_signature");
  });

  it("executes transactional update with pg_dump/pg_restore rollback on migration failure", async () => {
    const root = makeTempDir("yoao-upd-svc-");
    const appDir = path.join(root, "app");
    const userDataDir = path.join(root, "user-data");
    const pkgFile = path.join(root, "YOAO-0.2.0.AppImage");
    const sigFile = `${pkgFile}.asc`;
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(path.join(userDataDir, "app-state"), { recursive: true });
    fs.writeFileSync(pkgFile, "pkg-v2");
    fs.writeFileSync(sigFile, "sig-v2");
    writePersistedDataSchemaVersion(path.join(userDataDir, "app-state"), 4, "0.1.0");

    const calls: string[] = [];
    const execMock = vi.fn(async (bin: string, args: string[]) => {
      calls.push(`${bin}:${args[0]}`);
      if (bin === "pg_dump") {
        const outIdx = args.indexOf("-f");
        if (outIdx !== -1) fs.writeFileSync(args[outIdx + 1], "pg-custom-dump");
      }
      return { stdout: "ok", stderr: "" };
    });
    const stopHost = vi.fn(async () => {
      calls.push("stopHost");
    });

    const svc = new DesktopUpdaterService({
      appDir,
      userDataDir,
      appVersion: "0.1.0",
      platform: "linux",
      arch: "x64",
      exec: execMock,
      stopHostBeforeUpdate: stopHost,
      postgresBackup: {
        pgDumpBinary: "pg_dump",
        pgRestoreBinary: "pg_restore",
        databaseUrl: "postgresql://127.0.0.1:15432/yoao",
      },
      listAuthorizedRootHandles: async () => ["root_1", "root_2"],
    });

    const feedCheck = await svc.checkForUpdates("http://insecure.local/feed.json");
    expect(feedCheck.ok).toBe(false);
    expect(feedCheck.error).toBe("update_feed_must_use_https");

    const res = await svc.applyVerifiedUpdate({
      filePath: pkgFile,
      expectedSha256: sha256File(pkgFile),
      version: "0.2.0",
      targetSchemaVersion: 5,
      signaturePath: sigFile,
      requiredDiskBytes: 1024,
      hasUnsavedWork: false,
      activeJobCount: 0,
      applyAppAndMigrate: async () => {
        throw new Error("alembic_upgrade_failed");
      },
    });

    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(res.activeAppVersion).toBe("0.1.0");
    expect(stopHost).toHaveBeenCalledTimes(1);
    expect(calls).toContain("gpg:--batch");
    expect(calls).toContain("pg_dump:-Fc");
    expect(calls).toContain("pg_restore:--list");
    expect(calls).toContain("pg_restore:--clean");

    const uninstallPlan = await svc.prepareUninstallPlan();
    expect(uninstallPlan.preservesUserDataByDefault).toBe(true);
    expect(uninstallPlan.authorizedOriginalsPreserved).toBe(true);
    expect(uninstallPlan.authorizedRootCount).toBe(2);
  });
});

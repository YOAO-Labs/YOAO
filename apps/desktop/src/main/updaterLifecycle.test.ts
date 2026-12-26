import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertAppCanOpenDataSchema,
  executeTransactionalUpdate,
  executeUninstall,
  hasDistributionCredentialLeak,
  resolveDesktopLayout,
  sha256File,
  verifyUpdatePackage,
} from "./updaterLifecycle.js";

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

describe("D4c package verification, transactional upgrade/rollback, and safe uninstall", () => {
  it("rejects corrupted packages, invalid signatures, unsigned release claims, and credential leaks", () => {
    const dir = makeTempDir("yoao-d4c-pkg-");
    const dmg = path.join(dir, "YOAO-Personal.dmg");
    fs.writeFileSync(dmg, "real-dmg-bytes");
    const digest = sha256File(dmg);

    const corrupted = verifyUpdatePackage({
      filePath: dmg,
      expectedSha256: "0".repeat(64),
      version: "0.2.0",
      targetSchemaVersion: 5,
      signatureStatus: "verified_developer_id",
      notarizationStatus: "notarized",
    });
    expect(corrupted.ok).toBe(false);
    expect(corrupted.reason).toBe("package_corrupted_sha256_mismatch");

    const badSig = verifyUpdatePackage({
      filePath: dmg,
      expectedSha256: digest,
      version: "0.2.0",
      targetSchemaVersion: 5,
      signatureStatus: "invalid_signature",
      notarizationStatus: "notarized",
    });
    expect(badSig.ok).toBe(false);
    expect(badSig.reason).toBe("invalid_package_signature");

    const unsignedLocal = verifyUpdatePackage({
      filePath: dmg,
      expectedSha256: digest,
      version: "0.2.0",
      targetSchemaVersion: 5,
      signatureStatus: "unsigned_local_dev",
      notarizationStatus: "unnotarized_local_dev",
      allowUnsignedLocalDev: true,
    });
    expect(unsignedLocal.ok).toBe(true);
    expect(unsignedLocal.releaseEligible).toBe(false);

    expect(hasDistributionCredentialLeak("CSC_KEY_PASSWORD=secret")).toBe(true);
    expect(hasDistributionCredentialLeak("clean build log")).toBe(false);
  });

  it("rolls back both app and data on migration failure and blocks old app from opening newer schema", async () => {
    const root = makeTempDir("yoao-d4c-upd-");
    const layout = resolveDesktopLayout(
      path.join(root, "Applications/YOAO.app"),
      path.join(root, "UserData"),
    );
    fs.mkdirSync(layout.appStateDir, { recursive: true });
    fs.mkdirSync(layout.modelsDir, { recursive: true });
    fs.mkdirSync(layout.pluginsDir, { recursive: true });
    fs.writeFileSync(
      path.join(layout.appStateDir, "state.json"),
      JSON.stringify({ schema: 4, projects: 1 }),
    );
    fs.writeFileSync(path.join(layout.modelsDir, "yolo11s.pt"), "immutable-model-weights");
    const modelDigestBefore = sha256File(path.join(layout.modelsDir, "yolo11s.pt"));

    const pkgPath = path.join(root, "YOAO-0.2.0.dmg");
    fs.writeFileSync(pkgPath, "dmg-v2");
    const pkgDigest = sha256File(pkgPath);

    const blockedSpace = await executeTransactionalUpdate({
      layout,
      pkg: {
        filePath: pkgPath,
        expectedSha256: pkgDigest,
        version: "0.2.0",
        targetSchemaVersion: 5,
        signatureStatus: "verified_developer_id",
        notarizationStatus: "notarized",
      },
      preCheck: {
        availableDiskBytes: 100,
        requiredDiskBytes: 10_000,
        hasUnsavedWork: true,
        activeJobCount: 1,
        currentAppVersion: "0.1.0",
        currentSchemaVersion: 4,
        targetSchemaVersion: 5,
      },
      availableRestoreBytes: 10_000,
      applyAppAndMigrate: async () => undefined,
    });
    expect(blockedSpace.ok).toBe(false);
    expect(blockedSpace.error).toContain("insufficient_disk_space");
    expect(blockedSpace.error).toContain("unsaved_work_present");
    expect(blockedSpace.error).toContain("inflight_jobs_active");

    const restoreSpaceFail = await executeTransactionalUpdate({
      layout,
      pkg: {
        filePath: pkgPath,
        expectedSha256: pkgDigest,
        version: "0.2.0",
        targetSchemaVersion: 5,
        signatureStatus: "verified_developer_id",
        notarizationStatus: "notarized",
      },
      preCheck: {
        availableDiskBytes: 100_000,
        requiredDiskBytes: 10_000,
        hasUnsavedWork: false,
        activeJobCount: 0,
        currentAppVersion: "0.1.0",
        currentSchemaVersion: 4,
        targetSchemaVersion: 5,
      },
      availableRestoreBytes: 1,
      applyAppAndMigrate: async () => undefined,
    });
    expect(restoreSpaceFail.ok).toBe(false);
    expect(restoreSpaceFail.error).toBe("insufficient_restore_disk_space");

    const failedMigration = await executeTransactionalUpdate({
      layout,
      pkg: {
        filePath: pkgPath,
        expectedSha256: pkgDigest,
        version: "0.2.0",
        targetSchemaVersion: 5,
        signatureStatus: "verified_developer_id",
        notarizationStatus: "notarized",
      },
      preCheck: {
        availableDiskBytes: 100_000,
        requiredDiskBytes: 10_000,
        hasUnsavedWork: false,
        activeJobCount: 0,
        currentAppVersion: "0.1.0",
        currentSchemaVersion: 4,
        targetSchemaVersion: 5,
      },
      availableRestoreBytes: 100_000,
      applyAppAndMigrate: async () => {
        fs.writeFileSync(
          path.join(layout.appStateDir, "state.json"),
          JSON.stringify({ schema: 5, corrupted: true }),
        );
        throw new Error("migration_failed_midway");
      },
    });
    expect(failedMigration.ok).toBe(false);
    expect(failedMigration.rolledBack).toBe(true);
    expect(failedMigration.activeAppVersion).toBe("0.1.0");
    expect(failedMigration.activeSchemaVersion).toBe(4);
    expect(
      JSON.parse(fs.readFileSync(path.join(layout.appStateDir, "state.json"), "utf8")),
    ).toEqual({
      schema: 4,
      projects: 1,
    });
    expect(sha256File(path.join(layout.modelsDir, "yolo11s.pt"))).toBe(modelDigestBefore);

    expect(() => assertAppCanOpenDataSchema(4, 5)).toThrow(/Incompatible data schema/);
  });

  it("uninstalls app while preserving data by default and never deletes authorized originals", () => {
    const root = makeTempDir("yoao-d4c-uninst-");
    const originalsDir = path.join(root, "UserPhotos");
    fs.mkdirSync(originalsDir, { recursive: true });
    const photoPath = path.join(originalsDir, "raw.png");
    fs.writeFileSync(photoPath, "precious-original-photo");
    const photoSha = sha256File(photoPath);

    const layout = resolveDesktopLayout(path.join(root, "YOAO.app"), path.join(root, "AppData"));
    fs.mkdirSync(layout.appDir, { recursive: true });
    fs.mkdirSync(layout.appStateDir, { recursive: true });
    fs.writeFileSync(path.join(layout.appDir, "YOAO"), "bin");
    fs.writeFileSync(path.join(layout.appStateDir, "db.meta"), "kept");

    const defaultRes = executeUninstall({
      layout,
      authorizedOriginalRoots: [originalsDir],
      deleteAppOwnedData: false,
      explicitUserConfirmation: false,
    });
    expect(defaultRes.appRemoved).toBe(true);
    expect(defaultRes.userDataRemoved).toBe(false);
    expect(fs.existsSync(layout.appDir)).toBe(false);
    expect(fs.existsSync(path.join(layout.appStateDir, "db.meta"))).toBe(true);
    expect(sha256File(photoPath)).toBe(photoSha);

    const fullDelete = executeUninstall({
      layout,
      authorizedOriginalRoots: [originalsDir],
      deleteAppOwnedData: true,
      explicitUserConfirmation: true,
    });
    expect(fullDelete.userDataRemoved).toBe(true);
    expect(fullDelete.authorizedOriginalsPreserved).toBe(true);
    expect(fs.existsSync(layout.userDataDir)).toBe(false);
    expect(fs.existsSync(photoPath)).toBe(true);
    expect(sha256File(photoPath)).toBe(photoSha);
  });
});

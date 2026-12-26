import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface DesktopDirectoryLayout {
  readonly appDir: string;
  readonly userDataDir: string;
  readonly appStateDir: string;
  readonly pluginsDir: string;
  readonly modelsDir: string;
  readonly runtimeDir: string;
  readonly backupsDir: string;
}

export function resolveDesktopLayout(appDir: string, userDataDir: string): DesktopDirectoryLayout {
  const resolvedApp = path.resolve(appDir);
  const resolvedData = path.resolve(userDataDir);
  if (
    resolvedApp === resolvedData ||
    resolvedData.startsWith(resolvedApp + path.sep) ||
    resolvedApp.startsWith(resolvedData + path.sep)
  ) {
    throw new Error("Application directory and user data directory must be strictly separated");
  }
  return {
    appDir: resolvedApp,
    userDataDir: resolvedData,
    appStateDir: path.join(resolvedData, "app-state"),
    pluginsDir: path.join(resolvedData, "plugins"),
    modelsDir: path.join(resolvedData, "models"),
    runtimeDir: path.join(resolvedData, "runtime"),
    backupsDir: path.join(resolvedData, "backups"),
  };
}

export type PackageSignatureStatus =
  | "verified_developer_id"
  | "verified_authenticode"
  | "verified_gpg"
  | "unsigned_local_dev"
  | "invalid_signature";

export type NotarizationStatus = "notarized" | "not_applicable" | "unnotarized_local_dev";

export interface UpdatePackageDescriptor {
  readonly filePath: string;
  readonly expectedSha256: string;
  readonly version: string;
  readonly targetSchemaVersion: number;
  readonly signatureStatus: PackageSignatureStatus;
  readonly notarizationStatus: NotarizationStatus;
  readonly allowUnsignedLocalDev?: boolean;
}

export interface PackageVerificationResult {
  readonly ok: boolean;
  readonly releaseEligible: boolean;
  readonly actualSha256: string | null;
  readonly reason: string | null;
}

const FORBIDDEN_DIST_SECRET_PATTERNS = [
  /CSC_KEY_PASSWORD\s*=/i,
  /APPLE_APP_SPECIFIC_PASSWORD\s*=/i,
  /NOTARY_API_KEY/i,
  /-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/,
];

export function hasDistributionCredentialLeak(text: string): boolean {
  return FORBIDDEN_DIST_SECRET_PATTERNS.some((re) => re.test(text));
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function verifyUpdatePackage(pkg: UpdatePackageDescriptor): PackageVerificationResult {
  if (!fs.existsSync(pkg.filePath)) {
    return { ok: false, releaseEligible: false, actualSha256: null, reason: "package_missing" };
  }
  const actualSha256 = sha256File(pkg.filePath);
  if (actualSha256 !== pkg.expectedSha256.toLowerCase()) {
    return {
      ok: false,
      releaseEligible: false,
      actualSha256,
      reason: "package_corrupted_sha256_mismatch",
    };
  }
  if (pkg.signatureStatus === "invalid_signature") {
    return {
      ok: false,
      releaseEligible: false,
      actualSha256,
      reason: "invalid_package_signature",
    };
  }
  const isUnsigned = pkg.signatureStatus === "unsigned_local_dev";
  const isUnnotarized = pkg.notarizationStatus === "unnotarized_local_dev";
  if (isUnsigned && !pkg.allowUnsignedLocalDev) {
    return {
      ok: false,
      releaseEligible: false,
      actualSha256,
      reason: "unsigned_package_rejected",
    };
  }
  const releaseEligible = !isUnsigned && !isUnnotarized;
  return { ok: true, releaseEligible, actualSha256, reason: null };
}

export interface PreUpdateCheckInput {
  readonly availableDiskBytes: number;
  readonly requiredDiskBytes: number;
  readonly hasUnsavedWork: boolean;
  readonly activeJobCount: number;
  readonly currentAppVersion: string;
  readonly currentSchemaVersion: number;
  readonly targetSchemaVersion: number;
}

export interface PreUpdateCheckResult {
  readonly ok: boolean;
  readonly blockers: string[];
}

export function runPreUpdateChecks(input: PreUpdateCheckInput): PreUpdateCheckResult {
  const blockers: string[] = [];
  if (input.availableDiskBytes < input.requiredDiskBytes) {
    blockers.push("insufficient_disk_space");
  }
  if (input.hasUnsavedWork) {
    blockers.push("unsaved_work_present");
  }
  if (input.activeJobCount > 0) {
    blockers.push("inflight_jobs_active");
  }
  if (input.targetSchemaVersion < input.currentSchemaVersion) {
    blockers.push("incompatible_schema_downgrade");
  }
  return { ok: blockers.length === 0, blockers };
}

export function assertAppCanOpenDataSchema(
  appSupportedMaxSchema: number,
  dataSchemaVersion: number,
): void {
  if (dataSchemaVersion > appSupportedMaxSchema) {
    throw new Error(
      `Incompatible data schema ${dataSchemaVersion} for app supporting up to ${appSupportedMaxSchema}`,
    );
  }
}

interface BackupManifest {
  readonly createdAt: string;
  readonly appVersion: string;
  readonly schemaVersion: number;
  readonly files: Array<{ relPath: string; sha256: string; sizeBytes: number }>;
}

function collectFilesRecursive(rootDir: string, currentDir = rootDir): string[] {
  if (!fs.existsSync(currentDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(rootDir, full));
    } else if (entry.isFile()) {
      results.push(path.relative(rootDir, full));
    }
  }
  return results.sort();
}

export function createVerifiedBackup(
  layout: DesktopDirectoryLayout,
  meta: { appVersion: string; schemaVersion: number },
): { backupDir: string; manifest: BackupManifest } {
  fs.mkdirSync(layout.backupsDir, { recursive: true });
  const backupDir = path.join(
    layout.backupsDir,
    `backup-${meta.appVersion}-s${meta.schemaVersion}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
  );
  const stateBackup = path.join(backupDir, "app-state");
  fs.mkdirSync(stateBackup, { recursive: true });

  const files: Array<{ relPath: string; sha256: string; sizeBytes: number }> = [];
  for (const relPath of collectFilesRecursive(layout.appStateDir)) {
    const src = path.join(layout.appStateDir, relPath);
    const dst = path.join(stateBackup, relPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    const stat = fs.statSync(dst);
    files.push({ relPath, sha256: sha256File(dst), sizeBytes: stat.size });
  }

  const manifest: BackupManifest = {
    createdAt: new Date().toISOString(),
    appVersion: meta.appVersion,
    schemaVersion: meta.schemaVersion,
    files,
  };
  fs.writeFileSync(
    path.join(backupDir, "backup-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    { mode: 0o600 },
  );
  return { backupDir, manifest };
}

export function verifyBackupRestorable(
  backupDir: string,
  availableRestoreBytes: number,
): { ok: boolean; reason: string | null; requiredBytes: number } {
  const manifestPath = path.join(backupDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: "backup_manifest_missing", requiredBytes: 0 };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BackupManifest;
  let requiredBytes = 0;
  for (const item of manifest.files) {
    const filePath = path.join(backupDir, "app-state", item.relPath);
    if (!fs.existsSync(filePath)) {
      return { ok: false, reason: `backup_file_missing:${item.relPath}`, requiredBytes };
    }
    if (sha256File(filePath) !== item.sha256) {
      return { ok: false, reason: `backup_file_corrupted:${item.relPath}`, requiredBytes };
    }
    requiredBytes += item.sizeBytes;
  }
  if (availableRestoreBytes < requiredBytes) {
    return { ok: false, reason: "insufficient_restore_disk_space", requiredBytes };
  }
  return { ok: true, reason: null, requiredBytes };
}

export function restoreFromBackup(
  layout: DesktopDirectoryLayout,
  backupDir: string,
): BackupManifest {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(backupDir, "backup-manifest.json"), "utf8"),
  ) as BackupManifest;
  fs.rmSync(layout.appStateDir, { recursive: true, force: true });
  fs.mkdirSync(layout.appStateDir, { recursive: true });
  for (const item of manifest.files) {
    const src = path.join(backupDir, "app-state", item.relPath);
    const dst = path.join(layout.appStateDir, item.relPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  fs.mkdirSync(layout.appDir, { recursive: true });
  fs.writeFileSync(
    path.join(layout.appDir, "version.json"),
    JSON.stringify({ appVersion: manifest.appVersion, schemaVersion: manifest.schemaVersion }) +
      "\n",
  );
  return manifest;
}

export interface TransactionalUpdateResult {
  readonly ok: boolean;
  readonly rolledBack: boolean;
  readonly activeAppVersion: string;
  readonly activeSchemaVersion: number;
  readonly backupDir: string | null;
  readonly error: string | null;
}

export async function executeTransactionalUpdate(options: {
  readonly layout: DesktopDirectoryLayout;
  readonly pkg: UpdatePackageDescriptor;
  readonly preCheck: PreUpdateCheckInput;
  readonly availableRestoreBytes: number;
  readonly applyAppAndMigrate: (targetVersion: string, targetSchema: number) => Promise<void>;
}): Promise<TransactionalUpdateResult> {
  const pkgCheck = verifyUpdatePackage(options.pkg);
  if (!pkgCheck.ok) {
    return {
      ok: false,
      rolledBack: false,
      activeAppVersion: options.preCheck.currentAppVersion,
      activeSchemaVersion: options.preCheck.currentSchemaVersion,
      backupDir: null,
      error: pkgCheck.reason,
    };
  }
  const pre = runPreUpdateChecks(options.preCheck);
  if (!pre.ok) {
    return {
      ok: false,
      rolledBack: false,
      activeAppVersion: options.preCheck.currentAppVersion,
      activeSchemaVersion: options.preCheck.currentSchemaVersion,
      backupDir: null,
      error: pre.blockers.join(","),
    };
  }

  const { backupDir } = createVerifiedBackup(options.layout, {
    appVersion: options.preCheck.currentAppVersion,
    schemaVersion: options.preCheck.currentSchemaVersion,
  });
  const backupCheck = verifyBackupRestorable(backupDir, options.availableRestoreBytes);
  if (!backupCheck.ok) {
    return {
      ok: false,
      rolledBack: false,
      activeAppVersion: options.preCheck.currentAppVersion,
      activeSchemaVersion: options.preCheck.currentSchemaVersion,
      backupDir,
      error: backupCheck.reason,
    };
  }

  try {
    await options.applyAppAndMigrate(options.pkg.version, options.pkg.targetSchemaVersion);
    fs.mkdirSync(options.layout.appDir, { recursive: true });
    fs.writeFileSync(
      path.join(options.layout.appDir, "version.json"),
      JSON.stringify({
        appVersion: options.pkg.version,
        schemaVersion: options.pkg.targetSchemaVersion,
      }) + "\n",
    );
    return {
      ok: true,
      rolledBack: false,
      activeAppVersion: options.pkg.version,
      activeSchemaVersion: options.pkg.targetSchemaVersion,
      backupDir,
      error: null,
    };
  } catch (err) {
    const restored = restoreFromBackup(options.layout, backupDir);
    return {
      ok: false,
      rolledBack: true,
      activeAppVersion: restored.appVersion,
      activeSchemaVersion: restored.schemaVersion,
      backupDir,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface UninstallOptions {
  readonly layout: DesktopDirectoryLayout;
  readonly authorizedOriginalRoots: readonly string[];
  readonly deleteAppOwnedData: boolean;
  readonly explicitUserConfirmation: boolean;
}

export interface UninstallResult {
  readonly appRemoved: boolean;
  readonly userDataRemoved: boolean;
  readonly authorizedOriginalsPreserved: true;
}

export function executeUninstall(options: UninstallOptions): UninstallResult {
  const resolvedOriginals = options.authorizedOriginalRoots.map((p) => path.resolve(p));
  const checkDisjoint = (target: string) => {
    const resolvedTarget = path.resolve(target);
    for (const orig of resolvedOriginals) {
      if (
        orig === resolvedTarget ||
        orig.startsWith(resolvedTarget + path.sep) ||
        resolvedTarget.startsWith(orig + path.sep)
      ) {
        throw new Error("Refusing uninstall target overlapping authorized user originals");
      }
    }
  };

  checkDisjoint(options.layout.appDir);
  if (fs.existsSync(options.layout.appDir)) {
    fs.rmSync(options.layout.appDir, { recursive: true, force: true });
  }

  let userDataRemoved = false;
  if (options.deleteAppOwnedData && options.explicitUserConfirmation) {
    checkDisjoint(options.layout.userDataDir);
    if (fs.existsSync(options.layout.userDataDir)) {
      fs.rmSync(options.layout.userDataDir, { recursive: true, force: true });
    }
    userDataRemoved = true;
  }

  return {
    appRemoved: true,
    userDataRemoved,
    authorizedOriginalsPreserved: true,
  };
}

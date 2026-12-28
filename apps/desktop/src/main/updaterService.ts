import { execFile as nodeExecFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DesktopReleaseInfo,
  DesktopUninstallPlan,
  DesktopUpdateCheckResult,
} from "../shared/ipc.js";
import {
  APP_SUPPORTED_MAX_SCHEMA,
  readBundledReleaseMetadata,
  readPersistedDataSchemaVersion,
  writePersistedDataSchemaVersion,
} from "./runtimeBundle.js";
import { isSafeExternalUrl } from "./security.js";
import {
  executeTransactionalUpdate,
  executeUninstall,
  resolveDesktopLayout,
  verifyUpdatePackage,
  type NotarizationStatus,
  type PackageSignatureStatus,
  type PackageVerificationResult,
  type TransactionalUpdateResult,
  type UninstallResult,
} from "./updaterLifecycle.js";

const execFileAsync = promisify(nodeExecFile);

export type CommandExec = (
  binary: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const defaultCommandExec: CommandExec = async (binary, args, options) => {
  const { stdout, stderr } = await execFileAsync(binary, args, {
    timeout: options?.timeoutMs ?? 30_000,
    env: options?.env,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

export interface UpdateFeedManifest {
  readonly version: string;
  readonly schemaVersion: number;
  readonly platform: string;
  readonly arch: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly signatureUrl?: string;
  readonly requiredDiskBytes: number;
  readonly releaseNotes?: string;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

export function parseUpdateFeedManifest(raw: unknown): UpdateFeedManifest {
  if (!raw || typeof raw !== "object") {
    throw new Error("Update manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const schemaVersion =
    typeof obj.schemaVersion === "number" && Number.isInteger(obj.schemaVersion)
      ? obj.schemaVersion
      : NaN;
  const platform = typeof obj.platform === "string" ? obj.platform.trim() : "";
  const arch = typeof obj.arch === "string" ? obj.arch.trim() : "";
  const downloadUrl = typeof obj.downloadUrl === "string" ? obj.downloadUrl.trim() : "";
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256.trim().toLowerCase() : "";
  const signatureUrl =
    typeof obj.signatureUrl === "string" && obj.signatureUrl.trim().length > 0
      ? obj.signatureUrl.trim()
      : undefined;
  const requiredDiskBytes =
    typeof obj.requiredDiskBytes === "number" && obj.requiredDiskBytes >= 0
      ? obj.requiredDiskBytes
      : 512 * 1024 * 1024;
  const releaseNotes = typeof obj.releaseNotes === "string" ? obj.releaseNotes : undefined;

  if (!version || !platform || !arch || Number.isNaN(schemaVersion) || schemaVersion < 1) {
    throw new Error("Update manifest is missing required version/platform/arch/schemaVersion");
  }
  if (!isSafeExternalUrl(downloadUrl)) {
    throw new Error("Update manifest downloadUrl must use HTTPS");
  }
  if (signatureUrl && !isSafeExternalUrl(signatureUrl)) {
    throw new Error("Update manifest signatureUrl must use HTTPS");
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error("Update manifest sha256 must be a 64-character hex digest");
  }

  return {
    version,
    schemaVersion,
    platform,
    arch,
    downloadUrl,
    sha256,
    signatureUrl,
    requiredDiskBytes,
    releaseNotes,
  };
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface OsSignatureCheckResult {
  readonly signatureStatus: PackageSignatureStatus;
  readonly notarizationStatus: NotarizationStatus;
  readonly detail: string;
}

export async function verifyOsPackageSignature(options: {
  readonly filePath: string;
  readonly signaturePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly exec?: CommandExec;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<OsSignatureCheckResult> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultCommandExec;

  if (!fs.existsSync(options.filePath)) {
    return {
      signatureStatus: "invalid_signature",
      notarizationStatus: platform === "darwin" ? "unnotarized_local_dev" : "not_applicable",
      detail: "package_missing",
    };
  }

  if (platform === "darwin") {
    try {
      await exec("codesign", ["--verify", "--deep", "--strict", options.filePath], {
        env: options.env,
      });
    } catch {
      return {
        signatureStatus: "invalid_signature",
        notarizationStatus: "unnotarized_local_dev",
        detail: "codesign_verify_failed",
      };
    }
    try {
      await exec("spctl", ["--assess", "--type", "execute", "--verbose=2", options.filePath], {
        env: options.env,
      });
      return {
        signatureStatus: "verified_developer_id",
        notarizationStatus: "notarized",
        detail: "codesign_and_spctl_verified",
      };
    } catch {
      return {
        signatureStatus: "verified_developer_id",
        notarizationStatus: "unnotarized_local_dev",
        detail: "signed_but_not_notarized",
      };
    }
  }

  if (platform === "win32") {
    try {
      const escaped = options.filePath.replace(/'/g, "''");
      const res = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-AuthenticodeSignature -LiteralPath '${escaped}').Status`,
        ],
        { env: options.env },
      );
      const status = res.stdout.trim();
      if (status === "Valid") {
        return {
          signatureStatus: "verified_authenticode",
          notarizationStatus: "not_applicable",
          detail: "authenticode_valid",
        };
      }
      if (status === "NotSigned") {
        return {
          signatureStatus: "unsigned_local_dev",
          notarizationStatus: "not_applicable",
          detail: "authenticode_not_signed",
        };
      }
      return {
        signatureStatus: "invalid_signature",
        notarizationStatus: "not_applicable",
        detail: `authenticode_status:${status}`,
      };
    } catch {
      return {
        signatureStatus: "invalid_signature",
        notarizationStatus: "not_applicable",
        detail: "authenticode_probe_failed",
      };
    }
  }

  if (!options.signaturePath) {
    return {
      signatureStatus: "unsigned_local_dev",
      notarizationStatus: "not_applicable",
      detail: "gpg_signature_not_provided",
    };
  }
  if (!fs.existsSync(options.signaturePath)) {
    return {
      signatureStatus: "invalid_signature",
      notarizationStatus: "not_applicable",
      detail: "gpg_signature_file_missing",
    };
  }
  try {
    await exec("gpg", ["--batch", "--verify", options.signaturePath, options.filePath], {
      env: options.env,
    });
    return {
      signatureStatus: "verified_gpg",
      notarizationStatus: "not_applicable",
      detail: "gpg_signature_verified",
    };
  } catch {
    return {
      signatureStatus: "invalid_signature",
      notarizationStatus: "not_applicable",
      detail: "gpg_verify_failed",
    };
  }
}

export function getAvailableDiskBytes(targetDir: string): number {
  const existing = fs.existsSync(targetDir) ? targetDir : path.dirname(targetDir);
  const statfs = fs.statfsSync(existing);
  return Number(statfs.bavail) * Number(statfs.bsize);
}

export interface PostgresBackupConfig {
  readonly pgDumpBinary: string;
  readonly pgRestoreBinary: string;
  readonly databaseUrl: string;
}

export interface DesktopUpdaterServiceOptions {
  readonly appDir: string;
  readonly userDataDir: string;
  readonly resourcesDir?: string | null;
  readonly appVersion: string;
  readonly supportedMaxSchema?: number;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly exec?: CommandExec;
  readonly fetchJson?: (url: string) => Promise<unknown>;
  readonly listAuthorizedRootHandles?: () => Promise<string[]>;
  readonly stopHostBeforeUpdate?: () => Promise<void>;
  readonly postgresBackup?: PostgresBackupConfig;
}

export class DesktopUpdaterService {
  private readonly options: DesktopUpdaterServiceOptions;
  private readonly exec: CommandExec;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly supportedMaxSchema: number;

  constructor(options: DesktopUpdaterServiceOptions) {
    this.options = options;
    this.exec = options.exec ?? defaultCommandExec;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.supportedMaxSchema = options.supportedMaxSchema ?? APP_SUPPORTED_MAX_SCHEMA;
  }

  getLayout() {
    return resolveDesktopLayout(this.options.appDir, this.options.userDataDir);
  }

  getReleaseInfo(): DesktopReleaseInfo {
    const meta = readBundledReleaseMetadata(this.options.resourcesDir, this.options.appVersion);
    const layout = this.getLayout();
    const persistedSchemaVersion = readPersistedDataSchemaVersion(layout.appStateDir);
    return {
      ...meta,
      supportedMaxSchema: this.supportedMaxSchema,
      persistedDataSchemaVersion: persistedSchemaVersion,
    };
  }

  async checkForUpdates(feedUrl: string): Promise<DesktopUpdateCheckResult> {
    if (!isSafeExternalUrl(feedUrl)) {
      return {
        ok: false,
        updateAvailable: false,
        currentVersion: this.options.appVersion,
        latestVersion: null,
        downloadUrl: null,
        sha256: null,
        targetSchemaVersion: null,
        error: "update_feed_must_use_https",
      };
    }
    try {
      const fetchJson =
        this.options.fetchJson ??
        (async (url: string) => {
          const res = await fetch(url, { headers: { Accept: "application/json" } });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          return res.json();
        });
      const raw = await fetchJson(feedUrl);
      const manifest = parseUpdateFeedManifest(raw);
      if (manifest.platform !== this.platform || manifest.arch !== this.arch) {
        return {
          ok: false,
          updateAvailable: false,
          currentVersion: this.options.appVersion,
          latestVersion: manifest.version,
          downloadUrl: null,
          sha256: null,
          targetSchemaVersion: manifest.schemaVersion,
          error: `platform_mismatch:${manifest.platform}/${manifest.arch}`,
        };
      }
      const updateAvailable = compareSemver(manifest.version, this.options.appVersion) > 0;
      return {
        ok: true,
        updateAvailable,
        currentVersion: this.options.appVersion,
        latestVersion: manifest.version,
        downloadUrl: manifest.downloadUrl,
        sha256: manifest.sha256,
        targetSchemaVersion: manifest.schemaVersion,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        updateAvailable: false,
        currentVersion: this.options.appVersion,
        latestVersion: null,
        downloadUrl: null,
        sha256: null,
        targetSchemaVersion: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async verifyLocalPackage(options: {
    readonly filePath: string;
    readonly expectedSha256: string;
    readonly version: string;
    readonly targetSchemaVersion: number;
    readonly signaturePath?: string;
    readonly allowUnsignedLocalDev?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  }): Promise<PackageVerificationResult & OsSignatureCheckResult> {
    const sig = await verifyOsPackageSignature({
      filePath: options.filePath,
      signaturePath: options.signaturePath,
      platform: this.platform,
      exec: this.exec,
      env: options.env,
    });
    const verified = verifyUpdatePackage({
      filePath: options.filePath,
      expectedSha256: options.expectedSha256,
      version: options.version,
      targetSchemaVersion: options.targetSchemaVersion,
      signatureStatus: sig.signatureStatus,
      notarizationStatus: sig.notarizationStatus,
      allowUnsignedLocalDev: options.allowUnsignedLocalDev,
    });
    return { ...verified, ...sig };
  }

  async applyVerifiedUpdate(options: {
    readonly filePath: string;
    readonly expectedSha256: string;
    readonly version: string;
    readonly targetSchemaVersion: number;
    readonly signaturePath?: string;
    readonly allowUnsignedLocalDev?: boolean;
    readonly requiredDiskBytes: number;
    readonly hasUnsavedWork: boolean;
    readonly activeJobCount: number;
    readonly applyAppAndMigrate: (targetVersion: string, targetSchema: number) => Promise<void>;
    readonly env?: NodeJS.ProcessEnv;
  }): Promise<TransactionalUpdateResult> {
    const layout = this.getLayout();
    const sig = await verifyOsPackageSignature({
      filePath: options.filePath,
      signaturePath: options.signaturePath,
      platform: this.platform,
      exec: this.exec,
      env: options.env,
    });
    const availableDiskBytes = getAvailableDiskBytes(layout.userDataDir);
    const currentSchemaVersion =
      readPersistedDataSchemaVersion(layout.appStateDir) ?? this.supportedMaxSchema;

    let pgDumpFile: string | null = null;
    const pgCfg = this.options.postgresBackup;

    return executeTransactionalUpdate({
      layout,
      pkg: {
        filePath: options.filePath,
        expectedSha256: options.expectedSha256,
        version: options.version,
        targetSchemaVersion: options.targetSchemaVersion,
        signatureStatus: sig.signatureStatus,
        notarizationStatus: sig.notarizationStatus,
        allowUnsignedLocalDev: options.allowUnsignedLocalDev,
      },
      preCheck: {
        availableDiskBytes,
        requiredDiskBytes: options.requiredDiskBytes,
        hasUnsavedWork: options.hasUnsavedWork,
        activeJobCount: options.activeJobCount,
        currentAppVersion: this.options.appVersion,
        currentSchemaVersion,
        targetSchemaVersion: options.targetSchemaVersion,
      },
      availableRestoreBytes: availableDiskBytes,
      applyAppAndMigrate: async (targetVersion, targetSchema) => {
        if (this.options.stopHostBeforeUpdate) {
          await this.options.stopHostBeforeUpdate();
        }
        if (pgCfg) {
          fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
          pgDumpFile = path.join(layout.backupsDir, `pg-backup-${Date.now()}.dump`);
          await this.exec(pgCfg.pgDumpBinary, ["-Fc", "-f", pgDumpFile, pgCfg.databaseUrl]);
          await this.exec(pgCfg.pgRestoreBinary, ["--list", pgDumpFile]);
        }
        try {
          await options.applyAppAndMigrate(targetVersion, targetSchema);
          writePersistedDataSchemaVersion(layout.appStateDir, targetSchema, targetVersion);
        } catch (err) {
          if (pgCfg && pgDumpFile && fs.existsSync(pgDumpFile)) {
            await this.exec(pgCfg.pgRestoreBinary, [
              "--clean",
              "--if-exists",
              "-d",
              pgCfg.databaseUrl,
              pgDumpFile,
            ]);
          }
          throw err;
        }
      },
    });
  }

  async prepareUninstallPlan(): Promise<DesktopUninstallPlan> {
    const layout = this.getLayout();
    const authorizedRootHandles = this.options.listAuthorizedRootHandles
      ? await this.options.listAuthorizedRootHandles()
      : [];
    return {
      appDir: layout.appDir,
      userDataDir: layout.userDataDir,
      preservesUserDataByDefault: true,
      authorizedOriginalsPreserved: true,
      authorizedRootCount: authorizedRootHandles.length,
    };
  }

  runSafeUninstall(options: {
    readonly authorizedOriginalRoots: readonly string[];
    readonly deleteAppOwnedData: boolean;
    readonly explicitUserConfirmation: boolean;
  }): UninstallResult {
    return executeUninstall({
      layout: this.getLayout(),
      authorizedOriginalRoots: options.authorizedOriginalRoots,
      deleteAppOwnedData: options.deleteAppOwnedData,
      explicitUserConfirmation: options.explicitUserConfirmation,
    });
  }
}

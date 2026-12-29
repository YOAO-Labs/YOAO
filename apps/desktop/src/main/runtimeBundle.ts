import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertAppCanOpenDataSchema,
  resolveDesktopLayout,
  type NotarizationStatus,
  type PackageSignatureStatus,
} from "./updaterLifecycle.js";

export const APP_SUPPORTED_MAX_SCHEMA = 4;
const WINDOWS_RUNTIME_RESTRICTING_SID = "S-1-9-1498366287-1";

export interface BundledReleaseMetadata {
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly signing: PackageSignatureStatus;
  readonly notarization: NotarizationStatus;
  readonly releaseEligible: boolean;
  readonly bundledComponents: string[];
  readonly runtimeIncluded: boolean;
  readonly complianceBlockers: string[];
  readonly licenses: Record<string, string>;
}

export interface BundledRuntimeManifestComponent {
  readonly name: string;
  readonly version?: string;
  readonly relativePath: string;
  readonly sha256?: string;
  readonly license: string;
  readonly relocatable: boolean;
}

export interface BundledRuntimeManifest {
  readonly schemaVersion: number;
  readonly platform: string;
  readonly arch: string;
  readonly generatedAt: string;
  readonly components: Record<string, BundledRuntimeManifestComponent>;
  readonly compliance: {
    readonly ok: boolean;
    readonly blockers: string[];
  };
}

export interface DiscoveredBundledRuntime {
  readonly resourcesDir: string;
  readonly hostBinary: string | null;
  readonly webDistDir: string | null;
  readonly runtimeDir: string | null;
  readonly iccProfilePath: string | null;
  readonly pythonBinary: string | null;
  readonly uvBinary: string | null;
  readonly ffmpegBinary: string | null;
  readonly ffprobeBinary: string | null;
  readonly mediaLibDir: string | null;
  readonly postgresBinDir: string | null;
  readonly rustfsBinary: string | null;
  readonly queueBinary: string | null;
  readonly queueDotnetRoot: string | null;
  readonly hostScriptPath: string | null;
  readonly manifest: BundledRuntimeManifest | null;
  readonly hasManagedRuntime: boolean;
}

function exeName(base: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${base}.exe` : base;
}

function existingFile(candidate: string): string | null {
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function existingDir(candidate: string): string | null {
  try {
    return fs.statSync(candidate).isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

export function resolveDefaultDesktopUserDataDir(options: {
  platform?: NodeJS.Platform;
  explicitUserDataArg?: string;
  localAppData?: string;
  appData?: string;
}): string | undefined {
  if (options.explicitUserDataArg && options.explicitUserDataArg.trim().length > 0) {
    return undefined;
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return undefined;
  }
  const baseDir =
    (options.localAppData && options.localAppData.trim()) ||
    (options.appData && options.appData.trim());
  if (!baseDir) {
    return undefined;
  }
  return path.join(baseDir, "YOAO Personal");
}

export function resolveDesktopResourcesDir(options: {
  explicitArg?: string;
  envValue?: string;
  processResourcesPath?: string;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
}): string | undefined {
  if (options.explicitArg && options.explicitArg.trim().length > 0) {
    return options.explicitArg.trim();
  }
  if (options.envValue && options.envValue.trim().length > 0) {
    return options.envValue.trim();
  }
  if (!options.processResourcesPath) {
    return undefined;
  }
  if (options.isPackaged) {
    return options.processResourcesPath;
  }
  const platform = options.platform ?? process.platform;
  if (
    existingFile(path.join(options.processResourcesPath, "release-metadata.json")) ||
    existingFile(path.join(options.processResourcesPath, "bin", exeName("yoao-host", platform)))
  ) {
    return options.processResourcesPath;
  }
  return undefined;
}

export function resolveBundledHostBinary(options: {
  explicitArg?: string;
  envValue?: string;
  resourcesDir?: string | null;
  platform?: NodeJS.Platform;
}): string {
  if (options.explicitArg && options.explicitArg.trim().length > 0) {
    return options.explicitArg.trim();
  }
  if (options.envValue && options.envValue.trim().length > 0) {
    return options.envValue.trim();
  }
  const platform = options.platform ?? process.platform;
  if (options.resourcesDir) {
    const candidate = path.join(options.resourcesDir, "bin", exeName("yoao-host", platform));
    if (existingFile(candidate)) {
      return candidate;
    }
  }
  return exeName("yoao-host", platform);
}

export function discoverBundledRuntime(
  resourcesDir: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): DiscoveredBundledRuntime | null {
  if (!resourcesDir || !existingDir(resourcesDir)) {
    return null;
  }
  const resolvedResources = path.resolve(resourcesDir);
  const hostBinary = existingFile(
    path.join(resolvedResources, "bin", exeName("yoao-host", platform)),
  );
  const webDistDir = existingFile(path.join(resolvedResources, "web-dist", "index.html"))
    ? path.join(resolvedResources, "web-dist")
    : null;
  const runtimeDir = existingDir(path.join(resolvedResources, "runtime"));
  const iccProfilePath =
    existingFile(path.join(resolvedResources, "assets", "icc", "sRGB-CC0.icc")) ??
    (runtimeDir ? existingFile(path.join(runtimeDir, "media", "sRGB-CC0.icc")) : null);

  let manifest: BundledRuntimeManifest | null = null;
  if (runtimeDir) {
    const manifestPath = path.join(runtimeDir, "manifest.json");
    if (existingFile(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as BundledRuntimeManifest;
      } catch {
        manifest = null;
      }
    }
  }

  const pythonBinary = runtimeDir
    ? (existingFile(
        path.join(
          runtimeDir,
          "python",
          platform === "win32" ? "Scripts" : "bin",
          exeName("python", platform),
        ),
      ) ??
      existingFile(path.join(runtimeDir, "python", exeName("python", platform))) ??
      existingFile(path.join(runtimeDir, "python", "bin", "python3")))
    : null;

  const uvBinary = runtimeDir
    ? existingFile(path.join(runtimeDir, "bin", exeName("uv", platform)))
    : null;

  const ffmpegBinary = runtimeDir
    ? (existingFile(path.join(runtimeDir, "media", "bin", exeName("ffmpeg", platform))) ??
      existingFile(path.join(runtimeDir, "media", exeName("ffmpeg", platform))))
    : null;

  const ffprobeBinary = runtimeDir
    ? (existingFile(path.join(runtimeDir, "media", "bin", exeName("ffprobe", platform))) ??
      existingFile(path.join(runtimeDir, "media", exeName("ffprobe", platform))))
    : null;

  const mediaLibDir = runtimeDir ? existingDir(path.join(runtimeDir, "media", "lib")) : null;

  const postgresBinCandidate = runtimeDir
    ? path.join(runtimeDir, "infra", "postgres", "bin")
    : null;
  const postgresBinDir =
    postgresBinCandidate &&
    existingFile(path.join(postgresBinCandidate, exeName("postgres", platform)))
      ? postgresBinCandidate
      : null;

  const rustfsBinary = runtimeDir
    ? existingFile(path.join(runtimeDir, "infra", "rustfs", exeName("rustfs", platform)))
    : null;

  let manifestQueueCandidate: string | null = null;
  const manifestQueueRel = manifest?.components?.queue?.relativePath;
  if (runtimeDir && typeof manifestQueueRel === "string" && manifestQueueRel.trim().length > 0) {
    const resolvedRuntime = path.resolve(runtimeDir);
    const normalizedRel = manifestQueueRel.replace(/\\/g, path.sep);
    const candidate = path.resolve(resolvedRuntime, normalizedRel);
    if (candidate.startsWith(resolvedRuntime + path.sep)) {
      manifestQueueCandidate = existingFile(candidate);
    }
  }

  const queueBinary = runtimeDir
    ? platform === "win32"
      ? (manifestQueueCandidate ??
        existingFile(path.join(runtimeDir, "infra", "queue", "net10.0", "GarnetServer.exe")) ??
        existingFile(path.join(runtimeDir, "infra", "queue", "GarnetServer.exe")))
      : (manifestQueueCandidate ??
        existingFile(path.join(runtimeDir, "infra", "queue", "valkey-server")))
    : null;

  const queueDotnetRoot =
    runtimeDir && platform === "win32"
      ? existingDir(path.join(runtimeDir, "infra", "dotnet"))
      : null;

  const hostScriptPath = runtimeDir
    ? (existingFile(path.join(runtimeDir, "ops", "yoao-host.py")) ??
      existingFile(path.join(runtimeDir, "scripts", "ops", "yoao-host.py")))
    : null;

  const hasManagedRuntime = Boolean(
    hostBinary &&
    webDistDir &&
    runtimeDir &&
    pythonBinary &&
    postgresBinDir &&
    queueBinary &&
    (platform !== "win32" || queueDotnetRoot),
  );

  return {
    resourcesDir: resolvedResources,
    hostBinary,
    webDistDir,
    runtimeDir,
    iccProfilePath,
    pythonBinary,
    uvBinary,
    ffmpegBinary,
    ffprobeBinary,
    mediaLibDir,
    postgresBinDir,
    rustfsBinary,
    queueBinary,
    queueDotnetRoot,
    hostScriptPath,
    manifest,
    hasManagedRuntime,
  };
}

export interface BootstrappedRuntimeConfig {
  readonly configPath: string;
  readonly envFilePath: string;
  readonly bootstrapTokenFile: string;
  readonly dataDir: string;
  readonly cacheDir: string;
  readonly tmpDir: string;
  readonly stateDir: string;
  readonly postgresDataDir: string;
  readonly postgresPassword: string;
  readonly postgresPort: number;
  readonly appUrl: string;
}

function parseSimpleEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

export function managedHostStateDir(userDataDir: string): string {
  return path.join(userDataDir, "data", "host");
}

export function ensureBundledRuntimeConfig(options: {
  runtime: DiscoveredBundledRuntime;
  appDir: string;
  userDataDir: string;
  apiPort?: number;
  postgresPort?: number;
  s3Port?: number;
  queuePort?: number;
}): BootstrappedRuntimeConfig {
  const { runtime } = options;
  if (!runtime.runtimeDir || !runtime.pythonBinary) {
    throw new Error("Bundled runtime is missing runtime directory or Python binary");
  }
  if (runtime.hasManagedRuntime && !runtime.rustfsBinary) {
    throw new Error("RustFS setup is required before managed startup");
  }
  fs.mkdirSync(options.userDataDir, { recursive: true, mode: 0o700 });
  const effectiveUserDataDir =
    process.platform === "win32"
      ? fs.realpathSync.native(options.userDataDir)
      : options.userDataDir;
  const layout = resolveDesktopLayout(options.appDir, effectiveUserDataDir);
  const dataDir = path.join(layout.userDataDir, "data");
  const cacheDir = path.join(layout.userDataDir, "cache");
  const tmpDir = path.join(layout.userDataDir, "tmp");
  const configDir = layout.appStateDir;
  const stateDir = managedHostStateDir(layout.userDataDir);
  const postgresDataDir = path.join(dataDir, "infra", "postgres");

  for (const dir of [dataDir, cacheDir, tmpDir, configDir, stateDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const apiPort = options.apiPort ?? 18000;
  const postgresPort = options.postgresPort ?? 15432;
  const s3Port = options.s3Port ?? 19000;
  const queuePort = options.queuePort ?? 16379;

  const envFilePath = path.join(configDir, "desktop.env");
  const existingEnv = parseSimpleEnvFile(envFilePath);

  const secretKey = existingEnv.SECRET_KEY || crypto.randomBytes(32).toString("hex");
  const pgPassword = existingEnv.POSTGRES_PASSWORD || crypto.randomBytes(20).toString("hex");
  const redisPassword =
    existingEnv.YOAO_MANAGED_REDIS_PASSWORD || crypto.randomBytes(20).toString("hex");
  const s3AccessKey = existingEnv.S3_ACCESS_KEY || `yoao_${crypto.randomBytes(10).toString("hex")}`;
  const s3SecretKey = existingEnv.S3_SECRET_KEY || crypto.randomBytes(24).toString("hex");

  const databaseUrl = `postgresql+asyncpg://yoao_admin:${pgPassword}@127.0.0.1:${postgresPort}/yoao`;
  const workerRoles = {
    ASSETS_CELERY_VIDEO_DATABASE_URL: "yoao_asset_media_worker_client",
    ASSETS_CELERY_IMAGE_DATABASE_URL: "yoao_asset_image_worker_client",
    JOBS_DISPATCH_DATABASE_URL: "yoao_jobs_dispatch_relay_client",
    JOBS_PUBLICATION_DATABASE_URL: "yoao_jobs_publication_client",
    EXPORT_EXECUTION_DATABASE_URL: "yoao_export_execution_client",
  };
  const redisUrl = `redis://:${redisPassword}@127.0.0.1:${queuePort}/0`;
  const s3EndpointHostPort = `127.0.0.1:${s3Port}`;

  const mergedEnv: Record<string, string> = {
    ...existingEnv,
    YOAO_EDITION: "personal",
    YOAO_RUNTIME: "desktop",
    YOAO_DISABLE_DOTENV: "1",
    SECRET_KEY: secretKey,
    POSTGRES_USER: "yoao_admin",
    POSTGRES_PASSWORD: pgPassword,
    POSTGRES_DB: "yoao",
    DATABASE_URL: databaseUrl,
    MIGRATION_DATABASE_URL: databaseUrl,
    YOAO_MANAGED_REDIS_PASSWORD: redisPassword,
    REDIS_URL: redisUrl,
    CELERY_BROKER_URL: redisUrl,
    CELERY_RESULT_BACKEND: redisUrl,
    S3_ENDPOINT: s3EndpointHostPort,
    S3_USE_SSL: "false",
    S3_ACCESS_KEY: s3AccessKey,
    S3_SECRET_KEY: s3SecretKey,
    S3_BUCKET: "yoao-personal",
  };
  for (const [key, role] of Object.entries(workerRoles)) {
    const password = existingEnv[key]
      ? new URL(existingEnv[key]).password
      : crypto.randomBytes(24).toString("hex");
    mergedEnv[key] = `postgresql://${role}:${password}@127.0.0.1:${postgresPort}/yoao`;
  }
  if (runtime.iccProfilePath) {
    mergedEnv.IMAGE_PYRAMID_SRGB_PROFILE = runtime.iccProfilePath;
  }
  if (runtime.mediaLibDir) {
    mergedEnv.VIPSHOME = path.dirname(runtime.mediaLibDir);
    if (process.platform === "darwin") {
      mergedEnv.DYLD_FALLBACK_LIBRARY_PATH = runtime.mediaLibDir;
    } else if (process.platform === "linux") {
      mergedEnv.LD_LIBRARY_PATH = runtime.mediaLibDir;
    } else if (process.platform === "win32") {
      mergedEnv.YOAO_LIBVIPS_DIR = runtime.mediaLibDir;
    }
  }
  const envLines = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(envFilePath, envLines.join("\n") + "\n", { mode: 0o600 });

  const configPath = path.join(configDir, "runtime-config.json");
  const configPayload = {
    schema_version: 1,
    program_dir: runtime.runtimeDir,
    data_dir: dataDir,
    cache_dir: cacheDir,
    tmp_dir: tmpDir,
    env_file: envFilePath,
    tools: {
      python: runtime.pythonBinary,
      uv: runtime.uvBinary,
      ffmpeg: runtime.ffmpegBinary,
      ffprobe: runtime.ffprobeBinary,
    },
    bind_host: "127.0.0.1",
    ports: {
      api: apiPort,
    },
    runner_allowed_ports: "18100-18120",
    services: ["plugin-deployer"],
    dependencies: {
      database_url: databaseUrl,
      redis_url: redisUrl,
      s3_endpoint: s3EndpointHostPort,
      extra_endpoints: {},
    },
    compact: true,
    managed_infra: {
      enabled: runtime.hasManagedRuntime,
      edition: "personal",
      runtime_mode: "desktop",
      postgres_port: postgresPort,
      s3_port: s3Port,
      queue_port: queuePort,
      postgres_bin_dir: runtime.postgresBinDir,
      s3_bin: runtime.rustfsBinary,
      queue_bin: runtime.queueBinary,
      queue_dotnet_root: runtime.queueDotnetRoot,
      windows_task_memory_kib: 1_048_576,
      spa_dist_dir: runtime.webDistDir,
      s3_proxy_prefix: "/s3",
    },
  };

  fs.writeFileSync(configPath, JSON.stringify(configPayload, null, 2) + "\n", { mode: 0o600 });

  return {
    configPath,
    envFilePath,
    bootstrapTokenFile: path.join(stateDir, "launch-session.token"),
    dataDir,
    cacheDir,
    tmpDir,
    stateDir,
    postgresDataDir,
    postgresPassword: pgPassword,
    postgresPort,
    appUrl: `http://127.0.0.1:${apiPort}`,
  };
}

function ensureWindowsPrivateDirs(pythonBinary: string, dirs: string[]): void {
  if (dirs.length === 0) return;
  execFileSync(
    pythonBinary,
    [
      "-IB",
      "-c",
      "import sys, yoao_native; [yoao_native.ensure_private_dir(p) for p in sys.argv[1:]]",
      ...dirs,
    ],
    { stdio: "pipe", timeout: 30_000 },
  );
}

export function prepareManagedWindowsRuntimePermissions(options: {
  runtime: DiscoveredBundledRuntime;
  bootstrapped: BootstrappedRuntimeConfig;
  platform?: NodeJS.Platform;
}): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return;
  }
  const { runtime, bootstrapped } = options;
  if (runtime.pythonBinary) {
    const privateDirs = [
      bootstrapped.dataDir,
      bootstrapped.cacheDir,
      bootstrapped.tmpDir,
      bootstrapped.stateDir,
    ];
    const infraDir = path.join(bootstrapped.dataDir, "infra");
    if (fs.existsSync(infraDir)) {
      privateDirs.push(infraDir);
    }
    ensureWindowsPrivateDirs(runtime.pythonBinary, privateDirs);
  }

  if (runtime.runtimeDir) {
    try {
      const stat = fs.lstatSync(runtime.runtimeDir);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const icaclsBin = path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "icacls.exe",
        );
        const currentAcl = execFileSync(icaclsBin, [runtime.runtimeDir], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 15_000,
        });
        if (!currentAcl.includes(WINDOWS_RUNTIME_RESTRICTING_SID)) {
          const psBin = path.join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          );
          const psScript = [
            "$p = $env:YOAO_TARGET_RUNTIME_DIR",
            "$acl = Get-Acl -LiteralPath $p",
            `$sid = [System.Security.Principal.SecurityIdentifier]'${WINDOWS_RUNTIME_RESTRICTING_SID}'`,
            "$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow')",
            "$acl.AddAccessRule($rule)",
            "Set-Acl -LiteralPath $p -AclObject $acl",
          ].join("; ");
          execFileSync(
            psBin,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
            {
              env: { ...process.env, YOAO_TARGET_RUNTIME_DIR: runtime.runtimeDir },
              stdio: "ignore",
              timeout: 60_000,
            },
          );
        }
      }
    } catch {
      return;
    }
  }
}

export function initializeManagedPostgresIfNeeded(options: {
  runtime: DiscoveredBundledRuntime;
  bootstrapped: BootstrappedRuntimeConfig;
  platform?: NodeJS.Platform;
}): boolean {
  const platform = options.platform ?? process.platform;
  const { runtime, bootstrapped } = options;
  if (!runtime.postgresBinDir) {
    return false;
  }
  const pgVersionFile = path.join(bootstrapped.postgresDataDir, "PG_VERSION");
  if (fs.existsSync(pgVersionFile)) {
    return false;
  }

  const initScript = runtime.runtimeDir
    ? path.join(runtime.runtimeDir, "ops", "yoao-init.py")
    : null;
  if (
    runtime.pythonBinary &&
    initScript &&
    fs.existsSync(initScript) &&
    !fs.existsSync(path.join(bootstrapped.dataDir, "keys"))
  ) {
    const initEnv: NodeJS.ProcessEnv = {
      ...process.env,
      YOAO_RUNTIME_CONFIG: bootstrapped.configPath,
    };
    if (runtime.runtimeDir) {
      const appPyPath = path.join(runtime.runtimeDir, "app");
      initEnv.PYTHONPATH = initEnv.PYTHONPATH
        ? `${appPyPath}${path.delimiter}${initEnv.PYTHONPATH}`
        : appPyPath;
    }
    execFileSync(
      runtime.pythonBinary,
      [
        initScript,
        "--config",
        bootstrapped.configPath,
        "init",
        "--mode",
        "bare-metal",
        "--allow-no-docker",
      ],
      { env: initEnv, stdio: "pipe", timeout: 60_000 },
    );
  }

  const ownerMarkerPath = path.join(bootstrapped.dataDir, ".yoao-workspace-owner.json");
  if (!fs.existsSync(ownerMarkerPath)) {
    fs.writeFileSync(
      ownerMarkerPath,
      JSON.stringify(
        {
          schema_version: 1,
          edition: "personal",
          data_dir: bootstrapped.dataDir,
          service_slot: "desktop",
          host_boot_id: os.hostname(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
  }

  const infraDir = path.join(bootstrapped.dataDir, "infra");
  if (platform === "win32" && runtime.pythonBinary) {
    ensureWindowsPrivateDirs(runtime.pythonBinary, [infraDir, bootstrapped.postgresDataDir]);
  } else {
    fs.mkdirSync(infraDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(bootstrapped.postgresDataDir, { recursive: true, mode: 0o700 });
  }
  const initdbBin = path.join(runtime.postgresBinDir, exeName("initdb", platform));
  const pgCtlBin = path.join(runtime.postgresBinDir, exeName("pg_ctl", platform));
  const psqlBin = path.join(runtime.postgresBinDir, exeName("psql", platform));
  const pwFile = path.join(
    bootstrapped.tmpDir,
    `pg-init-${crypto.randomBytes(6).toString("hex")}.pw`,
  );

  const initLog = path.join(bootstrapped.tmpDir, "pg-init-bootstrap.log");
  const password = `${bootstrapped.postgresPassword}\n`;
  if (platform === "win32" && runtime.pythonBinary) {
    execFileSync(
      runtime.pythonBinary,
      [
        "-IB",
        "-c",
        "import sys, yoao_native; yoao_native.atomic_write_bytes(sys.argv[2], b''); " +
          "yoao_native.atomic_create_private(sys.argv[1], sys.stdin.buffer.read())",
        pwFile,
        initLog,
      ],
      { input: password, stdio: "pipe", timeout: 30_000 },
    );
  } else {
    fs.writeFileSync(pwFile, password, { mode: 0o600 });
  }
  try {
    execFileSync(
      initdbBin,
      [
        "-D",
        bootstrapped.postgresDataDir,
        "-U",
        "yoao_admin",
        `--pwfile=${pwFile}`,
        "--auth=scram-sha-256",
        "--encoding=UTF8",
        "--no-locale",
      ],
      { stdio: "pipe", timeout: 60_000 },
    );
  } finally {
    fs.rmSync(pwFile, { force: true });
  }

  const pgOpts = `-h 127.0.0.1 -p ${bootstrapped.postgresPort} -c unix_socket_directories=`;
  execFileSync(
    pgCtlBin,
    ["-D", bootstrapped.postgresDataDir, "-l", initLog, "-o", pgOpts, "start", "-w", "-t", "30"],
    { stdio: "ignore", timeout: 40_000 },
  );
  try {
    const pgEnv = { ...process.env, PGPASSWORD: bootstrapped.postgresPassword };
    execFileSync(
      psqlBin,
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(bootstrapped.postgresPort),
        "-U",
        "yoao_admin",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE DATABASE yoao;",
      ],
      { env: pgEnv, stdio: "pipe", timeout: 20_000 },
    );
    execFileSync(
      psqlBin,
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(bootstrapped.postgresPort),
        "-U",
        "yoao_admin",
        "-d",
        "yoao",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS btree_gist;",
      ],
      { env: pgEnv, stdio: "pipe", timeout: 20_000 },
    );
  } finally {
    execFileSync(
      pgCtlBin,
      ["-D", bootstrapped.postgresDataDir, "stop", "-m", "fast", "-w", "-t", "20"],
      { stdio: "pipe", timeout: 30_000 },
    );
  }
  return true;
}

export function readPersistedDataSchemaVersion(appStateDir: string): number | null {
  const schemaFile = path.join(appStateDir, "data-schema.json");
  if (!existingFile(schemaFile)) {
    return null;
  }
  const raw = JSON.parse(fs.readFileSync(schemaFile, "utf8")) as { schemaVersion?: unknown };
  return typeof raw.schemaVersion === "number" && Number.isInteger(raw.schemaVersion)
    ? raw.schemaVersion
    : null;
}

export function writePersistedDataSchemaVersion(
  appStateDir: string,
  schemaVersion: number,
  appVersion: string,
): void {
  fs.mkdirSync(appStateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(appStateDir, "data-schema.json"),
    JSON.stringify({ schemaVersion, appVersion, updatedAt: new Date().toISOString() }, null, 2) +
      "\n",
    { mode: 0o600 },
  );
}

export function assertPersistedSchemaCompatible(
  appStateDir: string,
  maxSupportedSchema = APP_SUPPORTED_MAX_SCHEMA,
): void {
  const persisted = readPersistedDataSchemaVersion(appStateDir);
  if (persisted !== null) {
    assertAppCanOpenDataSchema(maxSupportedSchema, persisted);
  }
}

export function readBundledReleaseMetadata(
  resourcesDir: string | null | undefined,
  fallbackVersion = "0.1.0",
): BundledReleaseMetadata {
  if (resourcesDir) {
    const metaPath = path.join(resourcesDir, "release-metadata.json");
    if (existingFile(metaPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(metaPath, "utf8"),
        ) as Partial<BundledReleaseMetadata>;
        return {
          name: parsed.name ?? "YOAO Personal",
          version: parsed.version ?? fallbackVersion,
          platform: parsed.platform ?? process.platform,
          arch: parsed.arch ?? process.arch,
          signing: parsed.signing ?? "unsigned_local_dev",
          notarization:
            parsed.notarization ??
            (process.platform === "darwin" ? "unnotarized_local_dev" : "not_applicable"),
          releaseEligible: Boolean(parsed.releaseEligible),
          bundledComponents: Array.isArray(parsed.bundledComponents)
            ? parsed.bundledComponents
            : [],
          runtimeIncluded: Boolean(parsed.runtimeIncluded),
          complianceBlockers: Array.isArray(parsed.complianceBlockers)
            ? parsed.complianceBlockers
            : [],
          licenses: parsed.licenses ?? {},
        };
      } catch {}
    }
  }
  return {
    name: "YOAO Personal",
    version: fallbackVersion,
    platform: process.platform,
    arch: process.arch,
    signing: "unsigned_local_dev",
    notarization: process.platform === "darwin" ? "unnotarized_local_dev" : "not_applicable",
    releaseEligible: false,
    bundledComponents: ["electron-35", "apps/desktop"],
    runtimeIncluded: false,
    complianceBlockers: ["unpackaged_dev_runtime"],
    licenses: {},
  };
}

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildThirdPartyNotices,
  copyTree,
  desktopDir,
  hasCommand,
  hasFlag,
  inspectFfmpegLicense,
  parseArg,
  repoRoot,
  scanTreeForCredentialLeaks,
  sha256File,
} from "./package-common.mjs";
import { colocateWindowsDlls, relocateLinuxTree, relocateMacosTree } from "./relocate-libs.mjs";

const platform = parseArg("--platform", process.platform);
const arch = parseArg("--arch", process.arch);
const targetKey = `${platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux"}-${arch}`;
const outDir = path.resolve(
  parseArg("--out-dir", path.join(desktopDir, `assembled-runtime-${targetKey}`)),
);
const cacheDir = path.resolve(
  parseArg("--cache-dir", path.join(os.homedir(), ".cache", "yoao-desktop-runtime")),
);
const strictCompliance = hasFlag("--strict");
const skipDownload = hasFlag("--offline");

const sourcesPath = path.join(desktopDir, "packaging", "runtime-sources.json");
const allSources = JSON.parse(fs.readFileSync(sourcesPath, "utf8"));
const platformSources = allSources.platforms[targetKey];
if (!platformSources) {
  console.error(`Unsupported platform target: ${targetKey}`);
  process.exit(1);
}

function exeName(base) {
  return platform === "win32" ? `${base}.exe` : base;
}

function sha512File(filePath) {
  const hash = crypto.createHash("sha512");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function ensureDownloaded(name, spec) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const ext = spec.url.endsWith(".tar.xz")
    ? ".tar.xz"
    : spec.url.endsWith(".tar.gz")
      ? ".tar.gz"
      : path.extname(new URL(spec.url).pathname) || ".bin";
  const filePath = path.join(cacheDir, `${targetKey}-${name}-${spec.version}${ext}`);

  const verify = () => {
    if (spec.sha256) {
      const actual = sha256File(filePath);
      if (actual !== spec.sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${name}: expected ${spec.sha256}, got ${actual}`);
      }
    }
    if (spec.sha512) {
      const actual = sha512File(filePath);
      if (actual !== spec.sha512.toLowerCase()) {
        throw new Error(`SHA-512 mismatch for ${name}: expected ${spec.sha512}, got ${actual}`);
      }
    }
  };

  if (fs.existsSync(filePath)) {
    try {
      verify();
      return filePath;
    } catch {
      fs.rmSync(filePath, { force: true });
    }
  }

  if (skipDownload) {
    throw new Error(`Offline mode enabled and cached archive missing: ${filePath}`);
  }

  console.error(`[assemble-runtime] Downloading ${name} (${spec.version}) from ${spec.url}`);
  const tmpFile = `${filePath}.part`;
  execFileSync("curl", ["-fsSL", "--retry", "3", "-o", tmpFile, spec.url], { stdio: "inherit" });
  fs.renameSync(tmpFile, filePath);
  verify();
  return filePath;
}

function windowsSystemTar() {
  return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
}

function extractArchive(archivePath, dstDir) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  if (archivePath.endsWith(".zip")) {
    if (platform === "win32") {
      execFileSync(windowsSystemTar(), ["-xf", archivePath, "-C", dstDir]);
    } else if (hasCommand("unzip")) {
      execFileSync("unzip", ["-q", archivePath, "-d", dstDir]);
    } else {
      execFileSync("python3", ["-m", "zipfile", "-e", archivePath, dstDir]);
    }
  } else if (archivePath.endsWith(".bz2")) {
    execFileSync("tar", ["-xjf", archivePath, "-C", dstDir]);
  } else if (archivePath.endsWith(".tar.xz")) {
    if (platform === "win32") {
      execFileSync(windowsSystemTar(), ["-xJf", archivePath, "-C", dstDir]);
    } else {
      execFileSync("tar", ["-xJf", archivePath, "-C", dstDir]);
    }
  } else if (archivePath.endsWith(".tar.gz") || archivePath.endsWith(".tgz")) {
    if (platform === "win32") {
      execFileSync(windowsSystemTar(), ["-xzf", archivePath, "-C", dstDir]);
    } else {
      execFileSync("tar", ["-xzf", archivePath, "-C", dstDir]);
    }
  } else {
    throw new Error(`Unsupported archive format: ${archivePath}`);
  }
}

function findFileRecursive(rootDir, predicate, maxDepth = 5) {
  function walk(dir, depth) {
    if (depth > maxDepth || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && predicate(entry.name, full)) {
        return full;
      }
      if (entry.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }
  return walk(rootDir, 0);
}

function copyMatchingFiles(srcDir, dstDir, filterFn) {
  if (!fs.existsSync(srcDir)) return [];
  fs.mkdirSync(dstDir, { recursive: true });
  const copied = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!filterFn(entry)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst);
      copied.push(dst);
    } else {
      const real = fs.realpathSync(src);
      fs.copyFileSync(real, dst);
      if (platform !== "win32") {
        fs.chmodSync(dst, 0o755);
      }
      copied.push(dst);
    }
  }
  return copied;
}

const macPrefix = path.join(desktopDir, "packaging", "macos", ".pixi", "envs", "default");

function detectPostgresPrefix() {
  const explicit = parseArg("--postgres-prefix", process.env.YOAO_POSTGRES_PREFIX);
  if (explicit) return path.resolve(explicit);

  if (platform !== "win32") {
    const spec = allSources.postgresSource;
    const src = path.join(workTmp, "pg-src");
    const dest = path.join(workTmp, "pg-install");
    extractArchive(ensureDownloaded("postgres", spec), src);
    const cwd = path.join(src, `postgresql-${spec.version}`);
    fs.copyFileSync(path.join(cwd, "COPYRIGHT"), path.join(outDir, "POSTGRESQL-LICENSE.txt"));
    const opts = { cwd, stdio: "inherit" };
    const flags = [
      "--quiet",
      "--prefix=/usr/local/pgsql",
      "--without-icu",
      "--without-readline",
      "--with-openssl",
      "--disable-rpath",
    ];
    if (platform === "darwin") {
      flags.push(
        `--with-includes=${macPrefix}/include`,
        `--with-libraries=${macPrefix}/lib`,
        `LDFLAGS=-Wl,-rpath,${macPrefix}/lib -Wl,-headerpad_max_install_names`,
      );
    }
    execFileSync("./configure", flags, opts);
    execFileSync("make", ["-s", `-j${Math.min(10, os.availableParallelism())}`], opts);
    for (const dir of [".", "contrib/pgcrypto", "contrib/btree_gist"]) {
      execFileSync("make", ["-s", "-C", dir, "install", `DESTDIR=${dest}`], opts);
    }
    return path.join(dest, "usr/local/pgsql");
  }

  const candidates = [
    path.join(os.homedir(), ".local/share/yoao-dev-infra/.pixi/envs/default/Library"),
    "C:\\Program Files\\PostgreSQL\\16",
  ];
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, "bin", exeName("postgres")))) {
      return cand;
    }
  }
  return null;
}

function detectLibvipsDir() {
  const explicit = parseArg("--libvips-dir", process.env.YOAO_LIBVIPS_DIR);
  if (explicit && fs.existsSync(explicit)) return path.resolve(explicit);

  const candidates =
    platform === "darwin"
      ? [
          path.join(macPrefix, "lib"),
          "/opt/homebrew/opt/vips/lib",
          "/opt/homebrew/lib",
          path.join(os.homedir(), ".local/share/yoao-dev-infra/.pixi/envs/default/lib"),
        ]
      : platform === "win32"
        ? [path.join(os.homedir(), ".local/share/yoao-dev-infra/.pixi/envs/default/Library/bin")]
        : [
            path.join(os.homedir(), ".local/share/yoao-dev-infra/.pixi/envs/default/lib"),
            "/usr/lib/x86_64-linux-gnu",
          ];
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    const hasVips = fs
      .readdirSync(cand)
      .some((f) => /^libvips(\.so\.42|\.42\.dylib|-42\.dll)/.test(f));
    if (hasVips) return cand;
  }
  return null;
}

function detectCommandPath(cmd) {
  try {
    const out = execFileSync(platform === "win32" ? "where" : "which", [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const workTmp = fs.mkdtempSync(path.join(os.tmpdir(), "yoao-assemble-"));

const components = {};
const blockers = [];

try {
  const pgPrefix = detectPostgresPrefix();
  if (!pgPrefix) {
    blockers.push("missing_postgres_prefix");
  } else {
    console.error(`[assemble-runtime] Assembling PostgreSQL 16 from ${pgPrefix}`);
    const pgDst = path.join(outDir, "infra", "postgres");
    const pgBinDst = path.join(pgDst, "bin");
    const pgLibDst = path.join(pgDst, "lib");
    const pgShareDst = path.join(pgDst, "share");
    fs.mkdirSync(pgBinDst, { recursive: true });
    fs.mkdirSync(pgLibDst, { recursive: true });
    fs.mkdirSync(pgShareDst, { recursive: true });

    const pgBins = [
      "postgres",
      "pg_ctl",
      "initdb",
      "pg_dump",
      "pg_restore",
      "psql",
      "pg_isready",
      "createdb",
      "createuser",
    ];
    const copiedPgBins = [];
    for (const bin of pgBins) {
      const src = path.join(pgPrefix, "bin", exeName(bin));
      if (fs.existsSync(src)) {
        const dst = path.join(pgBinDst, exeName(bin));
        fs.copyFileSync(fs.realpathSync(src), dst);
        if (platform !== "win32") fs.chmodSync(dst, 0o755);
        copiedPgBins.push(dst);
      }
    }

    const pgPluginSrcDir = fs.existsSync(path.join(pgPrefix, "lib", "postgresql"))
      ? path.join(pgPrefix, "lib", "postgresql")
      : path.join(pgPrefix, "lib");
    const pgPluginDstDir = pgPluginSrcDir.endsWith(path.join("lib", "postgresql"))
      ? path.join(pgLibDst, "postgresql")
      : pgLibDst;
    const pgPluginExts =
      platform === "win32" ? [".dll"] : platform === "darwin" ? [".dylib", ".so"] : [".so"];
    const pgPluginPattern =
      /^(pgcrypto|btree_gist|plpgsql|dict_snowball|libpqwalreceiver|utf8_and_|latin|cyrillic|euc_|ascii_and_mic|libpg|pg_)/;
    const copiedPlugins = copyMatchingFiles(pgPluginSrcDir, pgPluginDstDir, (entry) => {
      if (!entry.isFile() && !entry.isSymbolicLink()) return false;
      const ext = path.extname(entry.name);
      return pgPluginExts.includes(ext) && pgPluginPattern.test(entry.name);
    });

    const shareSubdir =
      ["postgresql", "postgresql@16", ""].find((dir) =>
        fs.existsSync(path.join(pgPrefix, "share", dir, "postgres.bki")),
      ) ?? "";
    const pgShareSrc = path.join(pgPrefix, "share", shareSubdir);
    const pgShareTarget = path.join(pgShareDst, shareSubdir);
    fs.mkdirSync(pgShareTarget, { recursive: true });
    for (const item of [
      "postgres.bki",
      "postgresql.conf.sample",
      "pg_hba.conf.sample",
      "pg_ident.conf.sample",
      "information_schema.sql",
      "system_functions.sql",
      "system_views.sql",
      "system_constraints.sql",
      "fix-CVE-2024-4317.sql",
      "snowball_create.sql",
      "sql_features.txt",
      "conversion_create.sql",
      "errcodes.txt",
      "extension",
      "timezone",
      "timezonesets",
      "tsearch_data",
    ]) {
      const src = path.join(pgShareSrc, item);
      if (fs.existsSync(src)) {
        copyTree(src, path.join(pgShareTarget, item));
      }
    }

    for (const requiredShare of ["postgres.bki", "system_functions.sql", "system_views.sql"]) {
      if (!fs.existsSync(path.join(pgShareTarget, requiredShare))) {
        blockers.push(`postgres_missing_share:${requiredShare}`);
      }
    }

    let pgReloc = { ok: true, copiedCount: 0, unresolved: [], leakedHostPaths: [] };
    if (platform === "linux") {
      pgReloc = relocateLinuxTree({
        binaries: copiedPgBins,
        pluginSos: copiedPlugins,
        targetLibDir: pgLibDst,
        extraSearchDirs: [path.join(pgPrefix, "lib")],
        binaryRpath: "$ORIGIN/../lib",
        pluginRpath: pgPluginDstDir === pgLibDst ? "$ORIGIN" : "$ORIGIN/..:$ORIGIN",
      });
    } else if (platform === "darwin") {
      pgReloc = relocateMacosTree({
        binaries: copiedPgBins,
        pluginDylibs: copiedPlugins,
        targetLibDir: pgLibDst,
        extraSearchDirs: [
          path.join(pgPrefix, "lib"),
          path.join(macPrefix, "lib"),
          "/opt/homebrew/lib",
        ],
      });
    } else if (platform === "win32") {
      colocateWindowsDlls({
        targetDir: pgBinDst,
        searchDirs: [
          path.join(pgPrefix, "bin"),
          path.join(pgPrefix, "lib"),
          path.resolve(pgPrefix, ".."),
        ],
      });
    }

    if (!pgReloc.ok) {
      blockers.push(
        ...pgReloc.unresolved.map((u) => `postgres:unresolved:${u}`),
        ...pgReloc.leakedHostPaths.map((l) => `postgres:host_leak:${l}`),
      );
    }

    const initdbBin = path.join(pgBinDst, exeName("initdb"));
    const isRootUnix =
      platform !== "win32" && typeof process.getuid === "function" && process.getuid() === 0;
    if (fs.existsSync(initdbBin) && !isRootUnix) {
      const smokePgRoot = path.join(workTmp, "pg-initdb-smoke");
      const smokePgData = path.join(smokePgRoot, "data");
      const smokePwFile = path.join(smokePgRoot, "pg.pw");
      fs.mkdirSync(smokePgRoot, { recursive: true });
      fs.writeFileSync(smokePwFile, "yoao_smoke_pw_12345\n", { mode: 0o600 });
      try {
        if (platform === "win32") {
          try {
            execFileSync(
              path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"),
              [smokePgRoot, "/grant", "BUILTIN\\Users:(OI)(CI)F", "/Q"],
              { stdio: "ignore" },
            );
          } catch {}
        }
        if (platform !== "win32") {
          const probe = spawnSync(initdbBin, ["-D", smokePgData, "-s"], {
            encoding: "utf8",
            timeout: 60_000,
          });
          const share = probe.stderr?.match(/^share_path=(.+)$/m)?.[1];
          if (probe.status !== 0 || !share || share !== fs.realpathSync(pgShareTarget)) {
            blockers.push("postgres_share_not_relocated");
          }
        }
        execFileSync(
          initdbBin,
          [
            "-D",
            smokePgData,
            "-U",
            "yoao_admin",
            `--pwfile=${smokePwFile}`,
            "--auth=scram-sha-256",
            "--encoding=UTF8",
            "--no-locale",
          ],
          { stdio: "pipe", timeout: 60_000 },
        );
        if (!fs.existsSync(path.join(smokePgData, "PG_VERSION"))) {
          blockers.push("postgres_initdb_smoke_missing_pg_version");
        }
      } catch (err) {
        const stderr =
          typeof err === "object" && err !== null && "stderr" in err
            ? String(err.stderr ?? "")
                .trim()
                .slice(0, 300)
            : String(err);
        blockers.push(`postgres_initdb_smoke_failed:${stderr}`);
      } finally {
        fs.rmSync(smokePgRoot, { recursive: true, force: true });
      }
    }

    const pgMainBin = path.join(pgBinDst, exeName("postgres"));
    const pgVersion = execFileSync(pgMainBin, ["--version"], { encoding: "utf8" })
      .trim()
      .split(/\s+/)[2];
    if (!pgVersion?.startsWith("16.")) blockers.push("postgres_wrong_version");
    components.postgres = {
      name: "postgres",
      version: pgVersion,
      relativePath: path.join("infra", "postgres"),
      sha256: sha256File(pgMainBin),
      license: "PostgreSQL License",
      relocatable: pgReloc.ok,
      relocatedLibCount: pgReloc.copiedCount,
    };
  }

  const explicitQueue = parseArg("--queue-bin", process.env.YOAO_QUEUE_BIN);
  if (platform === "win32") {
    const garnetZip = ensureDownloaded("garnet", platformSources.queue);
    const garnetDst = path.join(outDir, "infra", "queue");
    extractArchive(garnetZip, garnetDst);
    const dotnetZip = ensureDownloaded("dotnet", platformSources.dotnet);
    const dotnetDst = path.join(outDir, "infra", "dotnet");
    extractArchive(dotnetZip, dotnetDst);
    const garnetExe = findFileRecursive(garnetDst, (n) => n === "GarnetServer.exe");
    if (!garnetExe) {
      blockers.push("garnet_binary_missing");
    } else {
      components.queue = {
        name: "garnet",
        version: platformSources.queue.version,
        relativePath: path.relative(outDir, garnetExe),
        sha256: sha256File(garnetExe),
        license: "MIT (Garnet) + Microsoft .NET Runtime",
        relocatable: true,
      };
    }
  } else {
    let valkeySrc = explicitQueue && fs.existsSync(explicitQueue) ? explicitQueue : null;
    if (!valkeySrc && platform === "linux" && platformSources.queue?.url) {
      const tgz = ensureDownloaded("valkey", platformSources.queue);
      const extractDir = path.join(workTmp, "valkey");
      extractArchive(tgz, extractDir);
      valkeySrc = findFileRecursive(extractDir, (n) => n === "valkey-server");
    } else if (!valkeySrc && platform === "darwin") {
      for (const cand of [
        "/opt/homebrew/opt/valkey/bin/valkey-server",
        "/usr/local/opt/valkey/bin/valkey-server",
        detectCommandPath("valkey-server"),
      ]) {
        if (cand && fs.existsSync(cand)) {
          valkeySrc = cand;
          break;
        }
      }
    }
    if (!valkeySrc) {
      blockers.push("missing_valkey_binary");
    } else {
      console.error(`[assemble-runtime] Staging Valkey from ${valkeySrc}`);
      const queueDir = path.join(outDir, "infra", "queue");
      const queueLibDir = path.join(queueDir, "lib");
      fs.mkdirSync(queueDir, { recursive: true });
      const valkeyDst = path.join(queueDir, "valkey-server");
      fs.copyFileSync(fs.realpathSync(valkeySrc), valkeyDst);
      fs.chmodSync(valkeyDst, 0o755);

      let qReloc = { ok: true, copiedCount: 0, unresolved: [], leakedHostPaths: [] };
      if (platform === "linux") {
        qReloc = relocateLinuxTree({
          binaries: [valkeyDst],
          targetLibDir: queueLibDir,
          binaryRpath: "$ORIGIN/lib",
        });
      } else if (platform === "darwin") {
        qReloc = relocateMacosTree({
          binaries: [valkeyDst],
          targetLibDir: queueLibDir,
          extraSearchDirs: ["/opt/homebrew/opt/openssl@3/lib", "/opt/homebrew/lib"],
        });
      }
      if (!qReloc.ok) {
        blockers.push(
          ...qReloc.unresolved.map((u) => `valkey:unresolved:${u}`),
          ...qReloc.leakedHostPaths.map((l) => `valkey:host_leak:${l}`),
        );
      }
      components.queue = {
        name: "valkey",
        version: platformSources.queue.version,
        relativePath: path.join("infra", "queue", "valkey-server"),
        sha256: sha256File(valkeyDst),
        license: "BSD-3-Clause",
        relocatable: qReloc.ok,
        relocatedLibCount: qReloc.copiedCount,
      };
    }
  }

  const explicitFfmpeg = parseArg(
    "--ffmpeg-bin",
    process.env.YOAO_FFMPEG_LGPL_BIN ??
      (platform === "darwin" ? path.join(macPrefix, "bin", "ffmpeg") : undefined),
  );
  const explicitFfprobe = parseArg(
    "--ffprobe-bin",
    process.env.YOAO_FFPROBE_LGPL_BIN ??
      (platform === "darwin" ? path.join(macPrefix, "bin", "ffprobe") : undefined),
  );
  let ffmpegSrc = explicitFfmpeg && fs.existsSync(explicitFfmpeg) ? explicitFfmpeg : null;
  let ffprobeSrc = explicitFfprobe && fs.existsSync(explicitFfprobe) ? explicitFfprobe : null;

  if ((!ffmpegSrc || !ffprobeSrc) && platformSources.ffmpeg?.url) {
    const archive = ensureDownloaded("ffmpeg-lgpl", platformSources.ffmpeg);
    const extractDir = path.join(workTmp, "ffmpeg-lgpl");
    extractArchive(archive, extractDir);
    ffmpegSrc = ffmpegSrc ?? findFileRecursive(extractDir, (n) => n === exeName("ffmpeg"));
    ffprobeSrc = ffprobeSrc ?? findFileRecursive(extractDir, (n) => n === exeName("ffprobe"));
  }

  if (!ffmpegSrc || !ffprobeSrc) {
    blockers.push("missing_lgpl_ffmpeg_or_ffprobe");
  } else {
    console.error(`[assemble-runtime] Staging LGPL FFmpeg from ${ffmpegSrc}`);
    const mediaBinDir = path.join(outDir, "media", "bin");
    const mediaLibDir = path.join(outDir, "media", "lib");
    fs.mkdirSync(mediaBinDir, { recursive: true });
    const ffmpegDst = path.join(mediaBinDir, exeName("ffmpeg"));
    const ffprobeDst = path.join(mediaBinDir, exeName("ffprobe"));
    fs.copyFileSync(fs.realpathSync(ffmpegSrc), ffmpegDst);
    fs.copyFileSync(fs.realpathSync(ffprobeSrc), ffprobeDst);
    if (platform !== "win32") {
      fs.chmodSync(ffmpegDst, 0o755);
      fs.chmodSync(ffprobeDst, 0o755);
    }

    if (platform === "darwin") {
      const fReloc = relocateMacosTree({
        binaries: [ffmpegDst, ffprobeDst],
        targetLibDir: mediaLibDir,
        extraSearchDirs: [path.resolve(path.dirname(ffmpegSrc), "..", "lib"), "/opt/homebrew/lib"],
      });
      if (!fReloc.ok) {
        blockers.push(...fReloc.unresolved.map((u) => `ffmpeg:unresolved:${u}`));
        blockers.push(...fReloc.leakedHostPaths.map((l) => `ffmpeg:host_leak:${l}`));
      }
    } else if (platform === "linux") {
      const fReloc = relocateLinuxTree({
        binaries: [ffmpegDst, ffprobeDst],
        targetLibDir: mediaLibDir,
      });
      if (!fReloc.ok) {
        blockers.push(...fReloc.unresolved.map((u) => `ffmpeg:unresolved:${u}`));
      }
    }

    for (const [name, file] of Object.entries({ ffmpeg: ffmpegDst, ffprobe: ffprobeDst })) {
      const lic = inspectFfmpegLicense(file);
      if (!lic.compliantLgpl) blockers.push(`${name}_license_blocker:${lic.reason}`);
      components[name] = {
        name,
        version: lic.version ?? platformSources.ffmpeg.version,
        relativePath: path.join("media", "bin", exeName(name)),
        sha256: sha256File(file),
        license: lic.license ?? `BLOCKED (${lic.reason})`,
        relocatable: true,
      };
    }
  }

  if (
    platform === "darwin" &&
    ffmpegSrc === path.join(macPrefix, "bin", "ffmpeg") &&
    ffprobeSrc === path.join(macPrefix, "bin", "ffprobe")
  ) {
    const spec = platformSources.ffmpeg.source;
    const metaDir = path.join(macPrefix, "conda-meta");
    const meta = fs
      .readdirSync(metaDir)
      .find((name) => name.startsWith("ffmpeg-") && name.endsWith(".json"));
    if (!meta) throw new Error("Missing locked FFmpeg package metadata");
    const pkg = JSON.parse(fs.readFileSync(path.join(metaDir, meta), "utf8"));
    const recipe = path.join(pkg.extracted_package_dir, "info", "recipe");
    if (!fs.readFileSync(path.join(recipe, "meta.yaml"), "utf8").includes(spec.sha256)) {
      throw new Error("FFmpeg source does not match the locked conda-forge recipe");
    }
    const archive = path.join(outDir, "ffmpeg-source.zip");
    execFileSync("zip", ["-qj", archive, ensureDownloaded("ffmpeg-source", spec)]);
    execFileSync("zip", ["-qr", archive, "recipe"], { cwd: path.dirname(recipe) });
    components.ffmpeg.sourceSha256 = sha256File(archive);
  }

  const vipsSrcDir = detectLibvipsDir();
  const mediaLibDir = path.join(outDir, "media", "lib");
  fs.mkdirSync(mediaLibDir, { recursive: true });
  if (!vipsSrcDir) {
    blockers.push("missing_libvips_dir");
  } else {
    console.error(`[assemble-runtime] Assembling & relocating libvips from ${vipsSrcDir}`);
    const vipsRootName =
      platform === "darwin"
        ? "libvips.42.dylib"
        : platform === "win32"
          ? "libvips-42.dll"
          : "libvips.so.42";
    const vipsRootSrc = path.join(vipsSrcDir, vipsRootName);
    if (!fs.existsSync(vipsRootSrc)) {
      blockers.push(`missing_${vipsRootName}`);
    } else {
      const vipsDst = path.join(mediaLibDir, vipsRootName);
      fs.copyFileSync(fs.realpathSync(vipsRootSrc), vipsDst);
      if (platform !== "win32") fs.chmodSync(vipsDst, 0o755);

      let vReloc = { ok: true, copiedCount: 0, unresolved: [], leakedHostPaths: [] };
      if (platform === "linux") {
        vReloc = relocateLinuxTree({
          pluginSos: [vipsDst],
          targetLibDir: mediaLibDir,
          extraSearchDirs: [vipsSrcDir],
          pluginRpath: "$ORIGIN",
        });
      } else if (platform === "darwin") {
        vReloc = relocateMacosTree({
          pluginDylibs: [vipsDst],
          targetLibDir: mediaLibDir,
          extraSearchDirs: [vipsSrcDir, "/opt/homebrew/lib"],
        });
      } else if (platform === "win32") {
        colocateWindowsDlls({
          targetDir: mediaLibDir,
          searchDirs: [vipsSrcDir, path.resolve(vipsSrcDir, "..", "..")],
        });
      }
      if (!vReloc.ok) {
        blockers.push(
          ...vReloc.unresolved.map((u) => `libvips:unresolved:${u}`),
          ...vReloc.leakedHostPaths.map((l) => `libvips:host_leak:${l}`),
        );
      }
      components.libvips = {
        name: "libvips",
        version: platformSources.libvips.version,
        relativePath: path.join("media", "lib", vipsRootName),
        sha256: sha256File(vipsDst),
        license: "LGPL-2.1+",
        relocatable: vReloc.ok,
        relocatedLibCount: vReloc.copiedCount,
      };
    }
  }

  const iccSrc = path.join(desktopDir, "assets", "icc", "sRGB-CC0.icc");
  const iccDst = path.join(outDir, "media", "sRGB-CC0.icc");
  fs.mkdirSync(path.dirname(iccDst), { recursive: true });
  fs.copyFileSync(iccSrc, iccDst);
  components.icc = {
    name: "icc",
    version: "sRGB-IEC61966-2.1",
    relativePath: path.join("media", "sRGB-CC0.icc"),
    sha256: sha256File(iccDst),
    license: "CC0-1.0",
    relocatable: true,
  };

  const uvBin = parseArg("--uv-bin") || detectCommandPath("uv");
  if (!uvBin || !fs.existsSync(uvBin)) {
    blockers.push("missing_uv_binary");
  } else {
    const uvDst = path.join(outDir, "bin", exeName("uv"));
    fs.mkdirSync(path.dirname(uvDst), { recursive: true });
    fs.copyFileSync(fs.realpathSync(uvBin), uvDst);
    if (platform !== "win32") fs.chmodSync(uvDst, 0o755);
    components.uv = {
      name: "uv",
      relativePath: path.join("bin", exeName("uv")),
      sha256: sha256File(uvDst),
      license: "MIT / Apache-2.0",
      relocatable: true,
    };

    console.error("[assemble-runtime] Building standalone relocatable Python 3.12 runtime");
    let pyExePath = execFileSync(uvBin, ["python", "find", "3.12"], { encoding: "utf8" }).trim();
    pyExePath = fs.realpathSync(pyExePath);
    const pyStandaloneRoot =
      platform === "win32" ? path.dirname(pyExePath) : path.resolve(path.dirname(pyExePath), "..");

    const pyDstRoot = path.join(outDir, "python");
    fs.cpSync(pyStandaloneRoot, pyDstRoot, { recursive: true, verbatimSymlinks: true });

    const bundledPy =
      platform === "win32"
        ? path.join(pyDstRoot, "python.exe")
        : path.join(pyDstRoot, "bin", "python3.12");
    if (platform !== "win32") {
      for (const linkName of ["python", "python3"]) {
        const linkPath = path.join(pyDstRoot, "bin", linkName);
        fs.rmSync(linkPath, { force: true });
        fs.symlinkSync("python3.12", linkPath);
      }
    }

    const sitePkgs =
      platform === "win32"
        ? path.join(pyDstRoot, "Lib", "site-packages")
        : path.join(pyDstRoot, "lib", "python3.12", "site-packages");
    fs.mkdirSync(sitePkgs, { recursive: true });
    const externallyManaged =
      platform === "win32"
        ? path.join(pyDstRoot, "Lib", "EXTERNALLY-MANAGED")
        : path.join(pyDstRoot, "lib", "python3.12", "EXTERNALLY-MANAGED");
    if (fs.existsSync(externallyManaged)) {
      fs.rmSync(externallyManaged, { force: true });
    }

    const reqTxt = path.join(workTmp, "api-requirements.txt");
    execFileSync(
      uvBin,
      [
        "export",
        "--project",
        path.join(repoRoot, "apps", "api"),
        "--frozen",
        "--no-dev",
        "--no-editable",
        "--no-emit-project",
        "--no-hashes",
        "-o",
        reqTxt,
      ],
      { cwd: repoRoot, stdio: "inherit" },
    );

    const rawLines = fs.readFileSync(reqTxt, "utf8").split(/\r?\n/);
    const filteredLines = [];
    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (
        trimmed.startsWith("-e ") ||
        trimmed.includes("file://") ||
        trimmed.startsWith("./") ||
        trimmed.startsWith("../")
      ) {
        continue;
      }
      filteredLines.push(trimmed);
    }
    const cleanReqTxt = path.join(workTmp, "api-clean-reqs.txt");
    fs.writeFileSync(cleanReqTxt, filteredLines.join("\n") + "\n");

    const localPackages = [
      "packages/server-core",
      "packages/site-storage",
      "packages/python-sdk",
      "apps/inference",
      "apps/media",
      "apps/mask-store",
      "apps/storage-gateway",
      "apps/media-probe",
    ].map((rel) => {
      const source = path.join(repoRoot, rel);
      const staging = path.join(workTmp, "packages-src", rel);
      fs.cpSync(source, staging, {
        recursive: true,
        filter: (file) => {
          const name = path.basename(file);
          if (name === "__pycache__" || name.endsWith(".egg-info")) return false;
          return (
            path.dirname(file) !== source ||
            name === "src" ||
            name === "contracts" ||
            fs.statSync(file).isFile()
          );
        },
      });
      return staging;
    });

    execFileSync(
      uvBin,
      [
        "pip",
        "install",
        "--python",
        bundledPy,
        "--target",
        sitePkgs,
        "--no-deps",
        ...localPackages,
      ],
      { cwd: repoRoot, stdio: "inherit" },
    );
    execFileSync(
      uvBin,
      ["pip", "install", "--python", bundledPy, "--target", sitePkgs, "-r", cleanReqTxt],
      { cwd: repoRoot, stdio: "inherit" },
    );

    const explicitNativeWheel = parseArg("--yoao-native-wheel", process.env.YOAO_NATIVE_WHEEL);
    let nativeWheelPath =
      explicitNativeWheel && fs.existsSync(explicitNativeWheel)
        ? path.resolve(explicitNativeWheel)
        : null;
    if (!nativeWheelPath) {
      const nativeCargoToml = path.join(
        repoRoot,
        "native",
        "crates",
        "yoao-native-py",
        "Cargo.toml",
      );
      if (fs.existsSync(nativeCargoToml)) {
        console.error("[assemble-runtime] Building yoao_native wheel for bundled Python 3.12");
        const nativeWheelDir = path.join(workTmp, "yoao-native-wheels");
        fs.mkdirSync(nativeWheelDir, { recursive: true });
        const maturinArgs = [
          "tool",
          "run",
          ...(skipDownload ? ["--offline"] : []),
          "maturin",
          "build",
          "--locked",
          ...(skipDownload ? ["--offline"] : []),
          "--release",
          "--manifest-path",
          nativeCargoToml,
          "--interpreter",
          bundledPy,
          "--out",
          nativeWheelDir,
        ];
        execFileSync(uvBin, maturinArgs, { cwd: repoRoot, stdio: "inherit" });
        const builtWheel = fs
          .readdirSync(nativeWheelDir)
          .find((name) => name.startsWith("yoao_native-") && name.endsWith(".whl"));
        if (builtWheel) {
          nativeWheelPath = path.join(nativeWheelDir, builtWheel);
        }
      }
    }
    if (nativeWheelPath) {
      execFileSync(
        uvBin,
        [
          "pip",
          "install",
          "--python",
          bundledPy,
          "--target",
          sitePkgs,
          "--no-deps",
          "--reinstall",
          nativeWheelPath,
        ],
        { cwd: repoRoot, stdio: "inherit" },
      );
    } else {
      const existingVenvSite =
        platform === "win32"
          ? path.join(repoRoot, "apps", "api", ".venv", "Lib", "site-packages")
          : path.join(repoRoot, "apps", "api", ".venv", "lib", "python3.12", "site-packages");
      const srcPkg = path.join(existingVenvSite, "yoao_native");
      if (fs.existsSync(srcPkg) && !fs.existsSync(path.join(sitePkgs, "yoao_native"))) {
        copyTree(srcPkg, path.join(sitePkgs, "yoao_native"));
      }
    }
    if (!fs.existsSync(path.join(sitePkgs, "yoao_native"))) {
      blockers.push("missing_yoao_native_extension");
    }

    if (platform !== "win32") {
      const pyBinDir = path.join(pyDstRoot, "bin");
      for (const entry of fs.readdirSync(pyBinDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(pyBinDir, entry.name);
        const fd = fs.openSync(full, "r");
        const head = Buffer.alloc(128);
        const n = fs.readSync(fd, head, 0, 128, 0);
        fs.closeSync(fd);
        const firstLine = head.subarray(0, n).toString("utf8").split("\n")[0];
        if (
          firstLine.startsWith("#!") &&
          firstLine.includes("python") &&
          firstLine.includes(outDir)
        ) {
          const rest = fs.readFileSync(full, "utf8").split("\n").slice(1).join("\n");
          fs.writeFileSync(full, `#!/usr/bin/env python3\n${rest}`, { mode: 0o755 });
        }
      }
    }

    const appDst = path.join(outDir, "app");
    fs.mkdirSync(appDst, { recursive: true });
    copyTree(path.join(repoRoot, "apps", "api", "app"), path.join(appDst, "app"));
    fs.copyFileSync(
      path.join(repoRoot, "apps", "api", "alembic.ini"),
      path.join(appDst, "alembic.ini"),
    );
    copyTree(path.join(repoRoot, "apps", "api", "alembic"), path.join(appDst, "alembic"));
    fs.mkdirSync(path.join(appDst, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(appDst, "scripts", "__init__.py"), "");
    fs.copyFileSync(
      path.join(repoRoot, "apps", "api", "scripts", "bootstrap_personal_local.py"),
      path.join(appDst, "scripts", "bootstrap_personal_local.py"),
    );

    const grantsDst = path.join(outDir, "infra", "docker");
    fs.mkdirSync(grantsDst, { recursive: true });
    const dockerInfraDir = path.join(repoRoot, "infra", "docker");
    for (const entry of fs.readdirSync(dockerInfraDir)) {
      if (entry.endsWith("-grants.sql")) {
        fs.copyFileSync(path.join(dockerInfraDir, entry), path.join(grantsDst, entry));
      }
    }

    const opsDst = path.join(outDir, "ops");
    fs.mkdirSync(opsDst, { recursive: true });
    for (const name of [
      "yoao-host.py",
      "yoao_host.py",
      "yoao_runtime_config.py",
      "yoao_credentials.py",
      "yoao-init.py",
      "yoao_windows_role.py",
      "plugin-deployer-runner.py",
      "macos_sandbox.py",
    ]) {
      const src = path.join(repoRoot, "scripts", "ops", name);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(opsDst, name));
      }
    }
    if (platform === "win32" && !fs.existsSync(path.join(opsDst, "yoao_windows_role.py"))) {
      blockers.push("missing_yoao_windows_role_launcher");
    }

    const relAppFromSite = path.relative(sitePkgs, appDst);
    fs.writeFileSync(path.join(sitePkgs, "yoao_runtime_app.pth"), `${relAppFromSite}\n`, "utf8");

    function prunePycache(dir) {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__pycache__" || entry.name === "tests") {
            fs.rmSync(full, { recursive: true, force: true });
          } else {
            prunePycache(full);
          }
        }
      }
    }
    prunePycache(appDst);
    prunePycache(opsDst);

    const trackEvalEntry = path.join(
      appDst,
      "app",
      "vendor",
      "TrackEval",
      "trackeval_metrics",
      "__init__.py",
    );
    if (!fs.existsSync(trackEvalEntry)) {
      blockers.push("missing_trackeval_submodule");
    }

    const importEnv = {
      ...process.env,
      VIPSHOME: path.join(outDir, "media"),
      YOAO_DISABLE_DOTENV: "1",
      YOAO_EDITION: "personal",
      YOAO_RUNTIME: "desktop",
      SECRET_KEY: "0".repeat(64),
      DATABASE_URL: "postgresql+asyncpg://yoao_admin:probe@127.0.0.1:15432/yoao",
    };
    delete importEnv.PYTHONPATH;
    if (platform === "linux") {
      importEnv.LD_LIBRARY_PATH = mediaLibDir;
    } else if (platform === "darwin") {
      importEnv.DYLD_FALLBACK_LIBRARY_PATH = mediaLibDir;
    } else if (platform === "win32") {
      importEnv.PATH = `${process.env.SystemRoot || "C:\\Windows"}\\System32;${process.env.SystemRoot || "C:\\Windows"}`;
      importEnv.YOAO_LIBVIPS_DIR = mediaLibDir;
    }
    execFileSync(
      bundledPy,
      [
        "-IB",
        "-c",
        "import sys; " +
          `assert sys.prefix.startswith(${JSON.stringify(path.resolve(pyDstRoot))}), f"prefix leaked: {sys.prefix}"; ` +
          "from app.services.media_process import prepare_windows_libvips_dll_path; " +
          "prepare_windows_libvips_dll_path(); " +
          "import app.assembly.runtime_manifest, app.main, app.workers.celery_app, yoao_native, yoao_site_storage, yoao_site_storage.roots, yoao.contracts.inference.paths, pyvips, duckdb, pycocotools; " +
          "from importlib.resources import files; " +
          "assert files('yoao.contracts.inference').joinpath('backend_probe.schema.json').is_file(), 'SDK inference schema unavailable'; " +
          "assert yoao_site_storage.NATIVE_SAFE_ROOT_AVAILABLE, 'yoao_native safe root unavailable'; " +
          "img = pyvips.Image.black(8, 8, bands=3); " +
          "assert img.width == 8; " +
          "print('ASSEMBLED_PYTHON_AND_LIBVIPS_OK', sys.prefix)",
      ],
      { env: importEnv, stdio: "inherit" },
    );

    components.python = {
      name: "python",
      version: "3.12-standalone",
      relativePath: "python",
      sha256: sha256File(bundledPy),
      license: "PSF-2.0",
      relocatable: true,
    };
  }

  const resolvedOut = path.resolve(outDir);
  function auditSymlinks(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        const resolvedTarget = path.resolve(path.dirname(full), target);
        if (!resolvedTarget.startsWith(resolvedOut + path.sep) && resolvedTarget !== resolvedOut) {
          blockers.push(`escaping_symlink:${path.relative(resolvedOut, full)}->${target}`);
        }
      } else if (entry.isDirectory()) {
        auditSymlinks(full);
      }
    }
  }
  auditSymlinks(resolvedOut);

  const leaks = scanTreeForCredentialLeaks(outDir);
  if (leaks.length > 0) {
    blockers.push(...leaks.map((l) => `credential_leak:${l}`));
  }

  const manifest = {
    schemaVersion: 1,
    platform,
    arch,
    targetKey,
    generatedAt: new Date().toISOString(),
    components,
    compliance: {
      ok: blockers.length === 0,
      blockers,
    },
  };

  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(
    path.join(outDir, "THIRD-PARTY-NOTICES.txt"),
    buildThirdPartyNotices(platform, manifest),
  );

  process.stdout.write(
    JSON.stringify({ ok: blockers.length === 0, outDir, manifest }, null, 2) + "\n",
  );
  if (strictCompliance && blockers.length > 0) {
    console.error(`Assembly compliance failed: ${blockers.join(", ")}`);
    process.exit(1);
  }
} finally {
  fs.rmSync(workTmp, { recursive: true, force: true });
}

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const desktopDir = path.resolve(__dirname, "..");
export const repoRoot = path.resolve(desktopDir, "..", "..");

const FORBIDDEN_DIST_SECRET_PATTERNS = [
  /CSC_KEY_PASSWORD\s*=\s*\S+/i,
  /APPLE_APP_SPECIFIC_PASSWORD\s*=\s*\S+/i,
  /NOTARY_API_KEY\s*[:=]\s*\S+/i,
  /WIN_CSC_KEY_PASSWORD\s*=\s*\S+/i,
  /-----BEGIN (?:RSA |EC |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\r\n]+[A-Za-z0-9+/=\s:-]{32,}-----END (?:RSA |EC |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/,
];

export function parseArg(flag, fallback = undefined) {
  const prefix = `${flag}=`;
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === flag && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
  }
  return fallback;
}

export function hasFlag(flag) {
  return process.argv.includes(flag);
}

export function normalizeReleaseArch(arch = process.arch) {
  if (arch === "x64" || arch === "x86_64") return "amd64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return arch;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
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

export function copyTree(src, dst) {
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

export function hasCommand(cmd) {
  try {
    if (process.platform === "win32") {
      execFileSync("where", [cmd], { stdio: "ignore" });
    } else {
      execFileSync("sh", ["-c", `command -v "${cmd}" >/dev/null 2>&1`], { stdio: "ignore" });
    }
    return true;
  } catch {
    return false;
  }
}

export function hasDistributionCredentialLeak(text) {
  return FORBIDDEN_DIST_SECRET_PATTERNS.some((re) => re.test(text));
}

export function scanTreeForCredentialLeaks(rootDir) {
  const leaks = [];
  const maxTextSize = 2 * 1024 * 1024;
  const textExtensions = new Set([
    ".json",
    ".txt",
    ".md",
    ".yml",
    ".yaml",
    ".env",
    ".ini",
    ".cfg",
    ".desktop",
    ".plist",
    ".sh",
    ".ps1",
    ".cmd",
    ".bat",
    ".nsi",
    ".js",
    ".cjs",
    ".mjs",
  ]);
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!textExtensions.has(ext)) continue;
        const stat = fs.statSync(full);
        if (stat.size > maxTextSize) continue;
        const text = fs.readFileSync(full, "utf8");
        if (hasDistributionCredentialLeak(text)) {
          leaks.push(path.relative(rootDir, full));
        }
      }
    }
  }
  if (fs.existsSync(rootDir)) {
    walk(rootDir);
  }
  return leaks;
}

export function inspectFfmpegLicense(ffmpegBin) {
  if (!ffmpegBin || !fs.existsSync(ffmpegBin)) {
    return { checked: false, compliantLgpl: false, reason: "ffmpeg_missing" };
  }
  try {
    const probeOptions = {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    };
    const out = execFileSync(ffmpegBin, ["-version"], probeOptions);
    const hasGpl = /--enable-gpl\b/.test(out);
    const hasNonfree = /--enable-nonfree\b/.test(out);
    if (hasNonfree) {
      return { checked: true, compliantLgpl: false, reason: "ffmpeg_nonfree_enabled" };
    }
    if (hasGpl) {
      return { checked: true, compliantLgpl: false, reason: "ffmpeg_gpl_enabled" };
    }
    const notice = execFileSync(ffmpegBin, ["-L"], probeOptions);
    const major = notice.match(
      /GNU Lesser General Public License[^]*?either version (2\.1|3(?:\.0)?) of the License/i,
    )?.[1];
    if (!major) return { checked: true, compliantLgpl: false, reason: "ffmpeg_lgpl_unconfirmed" };
    return {
      checked: true,
      compliantLgpl: true,
      reason: null,
      version: out.match(/^ff(?:mpeg|probe) version (\S+)/)?.[1],
      license: major === "2.1" ? "LGPL-2.1-or-later" : "LGPL-3.0-or-later",
    };
  } catch (err) {
    return {
      checked: false,
      compliantLgpl: false,
      reason: `ffmpeg_probe_failed:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function auditBinaryRelocatability(binaryPath, platform = process.platform) {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return { relocatable: false, issues: ["binary_missing"] };
  }
  if (platform === "darwin" && hasCommand("otool")) {
    try {
      const out = execFileSync("otool", ["-L", binaryPath], {
        encoding: "utf8",
        timeout: 10_000,
      });
      const issues = [];
      for (const rawLine of out.split(/\r?\n/).slice(1)) {
        const dep = rawLine.trim().split(/\s+/)[0];
        if (!dep) continue;
        if (
          dep.startsWith("/opt/homebrew/") ||
          dep.startsWith("/usr/local/") ||
          dep.startsWith("/opt/local/")
        ) {
          issues.push(`non_relocatable_dylib:${dep}`);
        }
      }
      return { relocatable: issues.length === 0, issues };
    } catch {
      return { relocatable: false, issues: ["otool_failed"] };
    }
  }
  if (platform === "linux" && hasCommand("ldd")) {
    try {
      const out = execFileSync("ldd", [binaryPath], {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (/not a dynamic executable|statically linked/i.test(out)) {
        return { relocatable: true, issues: [] };
      }
      const issues = [];
      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.includes("=> not found")) {
          issues.push(`unresolved_so:${line.split(/\s+/)[0]}`);
        }
      }
      return { relocatable: issues.length === 0, issues };
    } catch (err) {
      const stderr =
        typeof err === "object" && err !== null && "stderr" in err ? String(err.stderr ?? "") : "";
      const stdout =
        typeof err === "object" && err !== null && "stdout" in err ? String(err.stdout ?? "") : "";
      if (/not a dynamic executable|statically linked/i.test(stdout + stderr)) {
        return { relocatable: true, issues: [] };
      }
      return { relocatable: false, issues: ["ldd_failed"] };
    }
  }
  return { relocatable: true, issues: [] };
}

export function bundleSharedAssets(resourcesDir) {
  const bundled = [];

  const iccSrcDir = path.join(desktopDir, "assets", "icc");
  const iccFile = path.join(iccSrcDir, "sRGB-CC0.icc");
  if (!fs.existsSync(iccFile)) {
    throw new Error(`Missing vendored CC0 ICC profile: ${iccFile}`);
  }
  const iccDstDir = path.join(resourcesDir, "assets", "icc");
  fs.mkdirSync(iccDstDir, { recursive: true });
  copyTree(iccSrcDir, iccDstDir);
  bundled.push("icc-srgb-cc0");

  const iconsDstDir = path.join(resourcesDir, "icons");
  fs.mkdirSync(iconsDstDir, { recursive: true });
  const webPublic = path.join(repoRoot, "apps", "web", "public");
  for (const [srcName, dstName] of [
    ["android-chrome-512x512.png", "yoao-personal.png"],
    ["favicon.ico", "yoao-personal.ico"],
  ]) {
    const src = path.join(webPublic, srcName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(iconsDstDir, dstName));
    }
  }

  return bundled;
}

export function integrateRuntimeIntoResources(resourcesDir, runtimeDirArg, platform) {
  const complianceBlockers = [];
  const bundledComponents = [];
  let runtimeIncluded = false;
  let runtimeManifest = null;

  if (runtimeDirArg && fs.existsSync(runtimeDirArg)) {
    const dstRuntime = path.join(resourcesDir, "runtime");
    copyTree(runtimeDirArg, dstRuntime);
    runtimeIncluded = true;
    bundledComponents.push("runtime");

    const manifestPath = path.join(dstRuntime, "manifest.json");
    if (fs.existsSync(manifestPath)) {
      runtimeManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      for (const comp of Object.keys(runtimeManifest.components ?? {})) {
        bundledComponents.push(`runtime:${comp}`);
      }
      for (const blocker of runtimeManifest.compliance?.blockers ?? []) {
        complianceBlockers.push(blocker);
      }
    } else {
      complianceBlockers.push("runtime_manifest_missing");
    }

    const noticesPath = path.join(dstRuntime, "THIRD-PARTY-NOTICES.txt");
    if (fs.existsSync(noticesPath)) {
      fs.copyFileSync(noticesPath, path.join(resourcesDir, "THIRD-PARTY-NOTICES.txt"));
    } else {
      complianceBlockers.push("third_party_notices_missing");
    }
  } else {
    complianceBlockers.push("runtime_bundle_not_included");
  }

  if (!fs.existsSync(path.join(resourcesDir, "THIRD-PARTY-NOTICES.txt"))) {
    fs.writeFileSync(
      path.join(resourcesDir, "THIRD-PARTY-NOTICES.txt"),
      buildThirdPartyNotices(platform, runtimeManifest),
      "utf8",
    );
  }

  return {
    runtimeIncluded,
    runtimeManifest,
    bundledComponents,
    complianceBlockers,
  };
}

export function buildThirdPartyNotices(platform, runtimeManifest = null) {
  const lines = [
    "YOAO Personal Desktop — Third-Party Software Notices",
    "====================================================",
    "",
    "- Electron 35: MIT License (https://github.com/electron/electron)",
    "- YOAO Personal / yoao-host: Repository LICENSE",
    "- sRGB-CC0.icc: CC0 1.0 Universal (Public Domain Dedication)",
    "- PostgreSQL 16: PostgreSQL License (when bundled)",
    platform === "win32"
      ? "- Microsoft Garnet: MIT License + .NET Runtime redistribution terms (when bundled)"
      : "- Valkey 9: BSD-3-Clause License (when bundled)",
    "- Python / uv: PSF-2.0 / MIT / Apache-2.0 (when bundled)",
    "- FFmpeg / FFprobe: see component licenses below (https://ffmpeg.org/)",
    "- libvips / pyvips: LGPL-2.1+ (dynamic library) / MIT",
    "- pycocotools / DuckDB: BSD-2-Clause / MIT",
  ];
  if (runtimeManifest?.components) {
    lines.push("", "Bundled Runtime Component Digests:", "----------------------------------");
    for (const [key, comp] of Object.entries(runtimeManifest.components)) {
      lines.push(
        `- ${key}: license=${comp.license}, relocatable=${comp.relocatable}${
          comp.sha256 ? `, sha256=${comp.sha256}` : ""
        }`,
      );
    }
  }
  const { ffmpeg, ffprobe } = runtimeManifest?.components ?? {};
  if (ffmpeg?.sourceSha256) {
    lines.push(
      "",
      "FFmpeg source, build recipe and patches: macos-arm64-ffmpeg-source.zip alongside the DMG.",
      "YOAO relocates dynamic library paths and re-signs the macOS binaries.",
      `Source archive SHA-256: ${ffmpeg.sourceSha256}`,
    );
  }
  const licenses = [ffmpeg?.license, ffprobe?.license];
  const texts = [];
  if (licenses.includes("LGPL-2.1-or-later")) texts.push("COPYING.LGPLv2.1");
  if (licenses.includes("LGPL-3.0-or-later")) texts.push("COPYING.LGPLv3", "COPYING.GPLv3");
  for (const file of texts) {
    lines.push("", fs.readFileSync(path.join(desktopDir, "packaging", "licenses", file), "utf8"));
  }
  return lines.join("\n") + "\n";
}

export function writeSha256Sidecar(artifactPath, digest) {
  const sidecarPath = `${artifactPath}.sha256`;
  fs.writeFileSync(sidecarPath, `${digest}  ${path.basename(artifactPath)}\n`, "utf8");
  return sidecarPath;
}

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditBinaryRelocatability,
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

const platform = parseArg("--platform", process.platform);
const arch = parseArg("--arch", process.arch);
const outDir = path.resolve(
  parseArg("--out-dir", path.join(desktopDir, `staged-runtime-${platform}-${arch}`)),
);
const strictRelease = hasFlag("--strict-release");

const postgresDir = parseArg("--postgres-dir");
const rustfsBin = parseArg("--rustfs-bin");
const queueBin = parseArg("--queue-bin");
const dotnetDir = parseArg("--dotnet-dir");
const pythonDir = parseArg("--python-dir");
const uvBin = parseArg("--uv-bin");
const ffmpegBin = parseArg("--ffmpeg-bin");
const ffprobeBin = parseArg("--ffprobe-bin");
const libvipsDir = parseArg("--libvips-dir");
const iccFile = parseArg("--icc-file", path.join(desktopDir, "assets", "icc", "sRGB-CC0.icc"));
const opsDir = parseArg("--ops-dir", path.join(repoRoot, "scripts", "ops"));
const stripRustfs = hasFlag("--strip-rustfs");

function exeName(base) {
  return platform === "win32" ? `${base}.exe` : base;
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const components = {};
const blockers = [];

function registerFileComponent(key, srcPath, relDst, license, opts = {}) {
  const dstPath = path.join(outDir, relDst);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
  if (platform !== "win32" && opts.executable) {
    fs.chmodSync(dstPath, 0o755);
  }
  if (opts.strip && platform !== "win32" && hasCommand("strip")) {
    try {
      execFileSync("strip", [dstPath], { stdio: "ignore" });
    } catch {}
  }
  const reloc = opts.auditRelocatable
    ? auditBinaryRelocatability(dstPath, platform)
    : { relocatable: true, issues: [] };
  if (!reloc.relocatable) {
    for (const issue of reloc.issues) {
      blockers.push(`${key}:${issue}`);
    }
  }
  components[key] = {
    name: key,
    relativePath: relDst,
    sha256: sha256File(dstPath),
    sizeBytes: fs.statSync(dstPath).size,
    license,
    relocatable: reloc.relocatable,
  };
  return dstPath;
}

if (postgresDir && fs.existsSync(postgresDir)) {
  const pgDst = path.join(outDir, "infra", "postgres");
  copyTree(postgresDir, pgDst);
  const pgBin = path.join(pgDst, "bin", exeName("postgres"));
  if (!fs.existsSync(pgBin)) {
    blockers.push("postgres_binary_missing");
  } else {
    const reloc = auditBinaryRelocatability(pgBin, platform);
    if (!reloc.relocatable) {
      blockers.push(...reloc.issues.map((i) => `postgres:${i}`));
    }
    components.postgres = {
      name: "postgres",
      relativePath: path.join("infra", "postgres"),
      sha256: sha256File(pgBin),
      license: "PostgreSQL License",
      relocatable: reloc.relocatable,
    };
  }
} else {
  blockers.push("missing_postgres_bundle");
}

if (rustfsBin && fs.existsSync(rustfsBin)) {
  const dst = registerFileComponent(
    "rustfs",
    rustfsBin,
    path.join("infra", "rustfs", exeName("rustfs")),
    "Apache-2.0",
    { executable: true, strip: stripRustfs, auditRelocatable: true },
  );
  if (platform !== "win32" && hasCommand("file")) {
    try {
      const desc = execFileSync("file", [dst], { encoding: "utf8" });
      if (/with debug_info|not stripped/i.test(desc)) {
        blockers.push("rustfs_binary_contains_debug_symbols");
      }
    } catch {}
  }
} else {
  blockers.push("missing_rustfs_bundle");
}

if (queueBin && fs.existsSync(queueBin)) {
  const baseName = path.basename(queueBin).toLowerCase();
  if (baseName.includes("redis")) {
    blockers.push("forbidden_redis_license_use_valkey_or_garnet");
  }
  const expectedName = platform === "win32" ? "GarnetServer.exe" : "valkey-server";
  const license = platform === "win32" ? "MIT (Garnet) + Microsoft .NET Runtime" : "BSD-3-Clause";
  registerFileComponent("queue", queueBin, path.join("infra", "queue", expectedName), license, {
    executable: true,
    auditRelocatable: true,
  });
  if (platform === "win32") {
    if (dotnetDir && fs.existsSync(dotnetDir)) {
      copyTree(dotnetDir, path.join(outDir, "infra", "dotnet"));
      components.dotnet = {
        name: "dotnet",
        relativePath: path.join("infra", "dotnet"),
        license: "MIT / Microsoft .NET Runtime",
        relocatable: true,
      };
    } else {
      blockers.push("missing_windows_private_dotnet_runtime");
    }
  }
} else {
  blockers.push(platform === "win32" ? "missing_garnet_bundle" : "missing_valkey_bundle");
}

if (pythonDir && fs.existsSync(pythonDir)) {
  const pyDst = path.join(outDir, "python");
  copyTree(pythonDir, pyDst);
  const pyExe =
    platform === "win32"
      ? path.join(pyDst, "Scripts", "python.exe")
      : path.join(pyDst, "bin", "python");
  const pyFallback =
    platform === "win32" ? path.join(pyDst, "python.exe") : path.join(pyDst, "bin", "python3");
  const resolvedPy = fs.existsSync(pyExe) ? pyExe : fs.existsSync(pyFallback) ? pyFallback : null;
  if (!resolvedPy) {
    blockers.push("python_executable_missing_in_bundle");
  } else {
    components.python = {
      name: "python",
      relativePath: "python",
      sha256: sha256File(resolvedPy),
      license: "PSF-2.0",
      relocatable: true,
    };
  }
} else {
  blockers.push("missing_python_runtime_bundle");
}

if (uvBin && fs.existsSync(uvBin)) {
  registerFileComponent("uv", uvBin, path.join("bin", exeName("uv")), "MIT / Apache-2.0", {
    executable: true,
    auditRelocatable: true,
  });
} else {
  blockers.push("missing_uv_binary");
}

if (opsDir && fs.existsSync(opsDir)) {
  const opsDst = path.join(outDir, "ops");
  fs.mkdirSync(opsDst, { recursive: true });
  for (const name of [
    "yoao-host.py",
    "yoao_host.py",
    "yoao_runtime_config.py",
    "yoao_credentials.py",
    "yoao-init.py",
    "plugin-deployer-runner.py",
    "macos_sandbox.py",
  ]) {
    const src = path.join(opsDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(opsDst, name));
    }
  }
  components.ops = {
    name: "ops",
    relativePath: "ops",
    license: "Repository LICENSE",
    relocatable: true,
  };
}

if (ffmpegBin && fs.existsSync(ffmpegBin)) {
  const dst = registerFileComponent(
    "ffmpeg",
    ffmpegBin,
    path.join("media", "bin", exeName("ffmpeg")),
    "LGPL-2.1+",
    { executable: true, auditRelocatable: true },
  );
  const lic = inspectFfmpegLicense(dst);
  if (!lic.compliantLgpl) {
    blockers.push(`ffmpeg_license_blocker:${lic.reason}`);
    components.ffmpeg.license = `BLOCKED (${lic.reason})`;
  }
} else {
  blockers.push("missing_ffmpeg_lgpl_binary");
}

if (ffprobeBin && fs.existsSync(ffprobeBin)) {
  registerFileComponent(
    "ffprobe",
    ffprobeBin,
    path.join("media", "bin", exeName("ffprobe")),
    "LGPL-2.1+",
    { executable: true, auditRelocatable: true },
  );
} else {
  blockers.push("missing_ffprobe_lgpl_binary");
}

if (libvipsDir && fs.existsSync(libvipsDir)) {
  const vipsDst = path.join(outDir, "media", "libvips");
  copyTree(libvipsDir, vipsDst);
  components.libvips = {
    name: "libvips",
    relativePath: path.join("media", "libvips"),
    license: "LGPL-2.1+",
    relocatable: true,
  };
} else {
  blockers.push("missing_libvips_bundle");
}

if (iccFile && fs.existsSync(iccFile)) {
  if (/ColorSync|Windows\/System32/i.test(iccFile)) {
    blockers.push("forbidden_system_icc_use_cc0_profile");
  }
  registerFileComponent("icc", iccFile, path.join("media", "sRGB-CC0.icc"), "CC0-1.0", {
    executable: false,
    auditRelocatable: false,
  });
} else {
  blockers.push("missing_cc0_icc_profile");
}

const credentialLeaks = scanTreeForCredentialLeaks(outDir);
if (credentialLeaks.length > 0) {
  blockers.push(...credentialLeaks.map((f) => `credential_leak:${f}`));
}

const manifest = {
  schemaVersion: 1,
  platform,
  arch,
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
if (strictRelease && blockers.length > 0) {
  console.error(
    `Strict release staging failed with ${blockers.length} blocker(s): ${blockers.join(", ")}`,
  );
  process.exit(1);
}

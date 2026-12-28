import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const LINUX_SYSTEM_ALLOWLIST = new Set([
  "linux-vdso.so.1",
  "ld-linux-x86-64.so.2",
  "ld-linux-aarch64.so.1",
  "libc.so.6",
  "libm.so.6",
  "libdl.so.2",
  "librt.so.1",
  "libpthread.so.0",
  "libresolv.so.2",
  "libutil.so.1",
  "libgcc_s.so.1",
  "libstdc++.so.6",
  "libnsl.so.1",
  "libcrypt.so.1",
  "libanl.so.1",
  "libBrokenLocale.so.1",
]);

function parseLddOutput(raw) {
  const deps = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.includes("=>")) {
      const [left, right] = trimmed.split("=>").map((s) => s.trim());
      const resolved = right.split(/\s+/)[0];
      if (!resolved || resolved === "not") {
        deps.push({ soname: left, resolved: null });
      } else {
        deps.push({ soname: left, resolved });
      }
    } else if (trimmed.startsWith("/")) {
      const resolved = trimmed.split(/\s+/)[0];
      deps.push({ soname: path.basename(resolved), resolved });
    }
  }
  return deps;
}

function runLdd(targetPath, extraLibDirs = []) {
  const env = { ...process.env };
  if (extraLibDirs.length > 0) {
    const prev = env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : "";
    env.LD_LIBRARY_PATH = `${extraLibDirs.join(":")}${prev}`;
  }
  try {
    const out = execFileSync("ldd", [targetPath], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (/not a dynamic executable|statically linked/i.test(out)) {
      return [];
    }
    return parseLddOutput(out);
  } catch (err) {
    const combined = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    if (/not a dynamic executable|statically linked/i.test(combined)) {
      return [];
    }
    throw err;
  }
}

export function relocateLinuxTree({
  binaries = [],
  pluginSos = [],
  targetLibDir,
  extraSearchDirs = [],
  binaryRpath = "$ORIGIN/../lib",
  pluginRpath = "$ORIGIN/..:$ORIGIN",
}) {
  fs.mkdirSync(targetLibDir, { recursive: true });
  const copied = new Map();

  const queue = [];

  const allRoots = [...binaries, ...pluginSos].filter((p) => fs.existsSync(p));
  for (const root of allRoots) {
    queue.push(root);
  }

  const visited = new Set();
  const searchDirs = [targetLibDir, ...extraSearchDirs.filter((d) => d && fs.existsSync(d))];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);

    const deps = runLdd(current, searchDirs);
    for (const dep of deps) {
      if (LINUX_SYSTEM_ALLOWLIST.has(dep.soname)) continue;
      if (copied.has(dep.soname)) continue;

      let srcPath = dep.resolved;
      if (!srcPath || !fs.existsSync(srcPath)) {
        for (const dir of searchDirs) {
          const cand = path.join(dir, dep.soname);
          if (fs.existsSync(cand)) {
            srcPath = cand;
            break;
          }
        }
      }
      if (!srcPath || !fs.existsSync(srcPath)) {
        continue;
      }

      const realSrc = fs.realpathSync(srcPath);
      const dstPath = path.join(targetLibDir, dep.soname);
      if (!fs.existsSync(dstPath)) {
        fs.copyFileSync(realSrc, dstPath);
        fs.chmodSync(dstPath, 0o755);
      }
      copied.set(dep.soname, dstPath);
      queue.push(dstPath);
    }
  }

  for (const libPath of copied.values()) {
    try {
      execFileSync("patchelf", ["--force-rpath", "--set-rpath", "$ORIGIN", libPath], {
        stdio: "ignore",
      });
    } catch {}
  }
  for (const plugin of pluginSos) {
    if (!fs.existsSync(plugin)) continue;
    try {
      execFileSync("patchelf", ["--force-rpath", "--set-rpath", pluginRpath, plugin], {
        stdio: "ignore",
      });
    } catch {}
  }
  for (const bin of binaries) {
    if (!fs.existsSync(bin)) continue;
    try {
      execFileSync("patchelf", ["--force-rpath", "--set-rpath", binaryRpath, bin], {
        stdio: "ignore",
      });
    } catch {}
  }

  const unresolved = [];
  const leakedHostPaths = [];
  const cleanEnv = { ...process.env };
  delete cleanEnv.LD_LIBRARY_PATH;

  for (const target of [...binaries, ...pluginSos]) {
    if (!fs.existsSync(target)) continue;
    let out = "";
    try {
      out = execFileSync("ldd", [target], {
        encoding: "utf8",
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const combined = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      if (/not a dynamic executable|statically linked/i.test(combined)) continue;
      unresolved.push(`${path.basename(target)}:ldd_error`);
      continue;
    }
    if (/not a dynamic executable|statically linked/i.test(out)) continue;
    for (const dep of parseLddOutput(out)) {
      if (LINUX_SYSTEM_ALLOWLIST.has(dep.soname)) continue;
      if (!dep.resolved) {
        unresolved.push(`${path.basename(target)}:${dep.soname}`);
      } else if (
        dep.resolved.includes("/.pixi/") ||
        dep.resolved.includes("/conda") ||
        dep.resolved.includes("/home/")
      ) {
        const resolvedDep = path.resolve(dep.resolved);
        const resolvedTarget = path.resolve(targetLibDir);
        if (resolvedDep !== resolvedTarget && !resolvedDep.startsWith(resolvedTarget + path.sep)) {
          leakedHostPaths.push(`${path.basename(target)}:${dep.resolved}`);
        }
      }
    }
  }

  return {
    copiedCount: copied.size,
    copiedLibs: [...copied.keys()].sort(),
    unresolved,
    leakedHostPaths,
    ok: unresolved.length === 0 && leakedHostPaths.length === 0,
  };
}

export function relocateMacosTree({
  binaries = [],
  pluginDylibs = [],
  targetLibDir,
  extraSearchDirs = [],
  binaryLoaderRpath = "@loader_path/../lib",
  pluginLoaderRpath = "@loader_path/..",
}) {
  fs.mkdirSync(targetLibDir, { recursive: true });
  const copied = new Map();
  const queue = [...binaries, ...pluginDylibs].filter((p) => fs.existsSync(p));
  const visited = new Set();

  function listOtoolDeps(target) {
    const out = execFileSync("otool", ["-L", target], { encoding: "utf8" });
    return out
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean);
  }

  function isSystemMacLib(dep) {
    return (
      dep.startsWith("/usr/lib/") ||
      dep.startsWith("/System/Library/") ||
      dep.startsWith("@executable_path/")
    );
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);

    let deps = [];
    try {
      deps = listOtoolDeps(current);
    } catch {
      continue;
    }
    for (const dep of deps) {
      if (isSystemMacLib(dep)) continue;
      const base = path.basename(dep);
      if (copied.has(base)) continue;

      let srcPath = fs.existsSync(dep) ? dep : null;
      if (!srcPath) {
        for (const dir of [targetLibDir, ...extraSearchDirs]) {
          if (!dir) continue;
          const cand = path.join(dir, base);
          if (fs.existsSync(cand)) {
            srcPath = cand;
            break;
          }
        }
      }
      if (!srcPath) continue;

      const realSrc = fs.realpathSync(srcPath);
      const dstPath = path.join(targetLibDir, base);
      if (!fs.existsSync(dstPath)) {
        fs.copyFileSync(realSrc, dstPath);
        fs.chmodSync(dstPath, 0o755);
      }
      copied.set(base, dstPath);
      queue.push(dstPath);
    }
  }

  function rewriteTarget(target, rpathToAdd, isDylib) {
    if (!fs.existsSync(target)) return;
    if (isDylib) {
      execFileSync("install_name_tool", ["-id", `@rpath/${path.basename(target)}`, target], {
        stdio: "ignore",
      });
    }
    for (const dep of listOtoolDeps(target)) {
      if (isSystemMacLib(dep)) continue;
      const base = path.basename(dep);
      if (copied.has(base)) {
        execFileSync("install_name_tool", ["-change", dep, `@rpath/${base}`, target], {
          stdio: "ignore",
        });
      }
    }
    try {
      execFileSync("install_name_tool", ["-add_rpath", rpathToAdd, target], { stdio: "ignore" });
    } catch {}
    execFileSync("codesign", ["-f", "-s", "-", target], { stdio: "ignore" });
  }

  for (const dylib of copied.values()) {
    rewriteTarget(dylib, "@loader_path", true);
  }
  for (const plugin of pluginDylibs) {
    rewriteTarget(plugin, pluginLoaderRpath, true);
  }
  for (const bin of binaries) {
    rewriteTarget(bin, binaryLoaderRpath, false);
  }

  const leakedHostPaths = [];
  for (const target of [...binaries, ...pluginDylibs, ...copied.values()]) {
    for (const dep of listOtoolDeps(target)) {
      if (
        dep.startsWith("/opt/homebrew/") ||
        dep.startsWith("/usr/local/") ||
        dep.startsWith("/opt/local/")
      ) {
        leakedHostPaths.push(`${path.basename(target)}:${dep}`);
      }
    }
  }

  return {
    copiedCount: copied.size,
    copiedLibs: [...copied.keys()].sort(),
    unresolved: [],
    leakedHostPaths,
    ok: leakedHostPaths.length === 0,
  };
}

export function colocateWindowsDlls({ targetDir, searchDirs = [] }) {
  fs.mkdirSync(targetDir, { recursive: true });
  const copied = [];
  for (const dir of searchDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".dll")) continue;
      const dst = path.join(targetDir, entry.name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(path.join(dir, entry.name), dst);
        copied.push(entry.name);
      }
    }
  }
  return { copiedCount: copied.length, copiedLibs: copied.sort(), ok: true };
}

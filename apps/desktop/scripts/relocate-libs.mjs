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
}) {
  fs.mkdirSync(targetLibDir, { recursive: true });
  const copied = new Map();
  const unresolved = [];
  const queue = new Map([...binaries, ...pluginDylibs].map((file) => [file, file]));

  function listOtoolDeps(target) {
    return execFileSync("otool", ["-L", target], { encoding: "utf8" })
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim().split(" (compatibility version")[0])
      .filter(Boolean);
  }

  for (const [target, source] of queue) {
    const args = binaries.includes(target) ? [] : ["-id", `@rpath/${path.basename(target)}`];
    for (const dep of listOtoolDeps(target)) {
      if (dep.startsWith("/usr/lib/") || dep.startsWith("/System/Library/")) continue;
      const base = path.basename(dep);
      if (base === path.basename(target)) continue;
      const dst = path.join(targetLibDir, base);
      if (!copied.has(base)) {
        const src = [
          dep.replace(/^@loader_path\//, path.dirname(source) + "/"),
          dst,
          ...extraSearchDirs.map((dir) => path.join(dir, base)),
        ].find((file) => path.isAbsolute(file) && fs.existsSync(file));
        if (!src) {
          unresolved.push(`${path.basename(target)}:${dep}`);
          continue;
        }
        const realSrc = fs.realpathSync(src);
        if (!fs.existsSync(dst)) {
          fs.copyFileSync(realSrc, dst);
          fs.chmodSync(dst, 0o755);
        }
        copied.set(base, dst);
        queue.set(dst, realSrc);
      }
      const relocated = `@loader_path/${path.relative(path.dirname(target), dst)}`;
      if (dep !== relocated) args.push("-change", dep, relocated);
    }
    const commands = execFileSync("otool", ["-l", target], { encoding: "utf8" });
    for (const match of commands.matchAll(/cmd LC_RPATH\s+cmdsize \d+\s+path (\/.*?) \(offset/g)) {
      args.push("-delete_rpath", match[1]);
    }
    if (args.length) execFileSync("install_name_tool", [...args, target], { stdio: "pipe" });
    execFileSync("codesign", ["-f", "-s", "-", target], { stdio: "pipe" });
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
    unresolved,
    leakedHostPaths,
    ok: unresolved.length === 0 && leakedHostPaths.length === 0,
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

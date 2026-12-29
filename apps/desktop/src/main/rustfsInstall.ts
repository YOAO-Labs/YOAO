import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { platforms } from "../../packaging/runtime-sources.json";

export function rustfsSource(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
) {
  const key = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
  const target = `${key}-${arch}`;
  if (target !== "linux-x64" && target !== "macos-arm64" && target !== "windows-x64") {
    throw new RustfsSetupError(`不支持此平台的 RustFS 组件（${target}）`);
  }
  return { ...platforms[target].rustfs, name: platform === "win32" ? "rustfs.exe" : "rustfs" };
}

type Source = ReturnType<typeof rustfsSource>;

export class RustfsSetupError extends Error {}

async function verifiedRustfs(file: string, source: Source): Promise<boolean> {
  if (!path.isAbsolute(file)) return false;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, constants.X_OK);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex") === source.binarySha256;
  } catch {
    return false;
  }
}

export async function findRustfs(dir: string, source: Source): Promise<string | null> {
  const selected = await fs.readFile(path.join(dir, "selected-path"), "utf8").catch(() => "");
  if (selected && (await verifiedRustfs(selected, source))) return selected;
  const installed = path.join(dir, source.name);
  return (await verifiedRustfs(installed, source)) ? installed : null;
}

export async function selectRustfs(
  dir: string,
  source: Source,
  file: string,
  signal?: AbortSignal,
) {
  if (!(await verifiedRustfs(file, source))) {
    throw new RustfsSetupError(
      `请选择官方 RustFS ${source.version} 的 ${source.name} 可执行文件，或改用自动安装。`,
    );
  }
  signal?.throwIfAborted();
  await fs.writeFile(path.join(dir, "selected-path"), file, { mode: 0o600 });
  return file;
}

const extract = `
import shutil, sys, zipfile
archive, name, target = sys.argv[1:]
with zipfile.ZipFile(archive) as z, z.open(name) as src, open(target, "xb") as dst:
    shutil.copyfileobj(src, dst, 1024 * 1024)
`;

export async function installRustfs(
  dir: string,
  source: Source,
  python: string,
  fetchArchive: (url: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
  progress: (message: string, percent?: number) => void,
): Promise<string> {
  const temp = await fs.mkdtemp(path.join(dir, ".install-"));
  try {
    const archive = path.join(temp, "rustfs.zip");
    const executable = path.join(temp, source.name);
    const response = await fetchArchive(source.url, {
      signal,
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok || !response.body)
      throw new RustfsSetupError(`下载失败（HTTP ${response.status}），请重试。`);
    const total = Number(response.headers.get("content-length"));
    let bytes = 0;
    let lastMiB = -1;
    const hash = createHash("sha256");
    await pipeline(
      response.body as import("node:stream/web").ReadableStream<Uint8Array>,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.byteLength;
          if (bytes > 512 * 1024 * 1024) throw new RustfsSetupError("下载文件大小异常，请重试。");
          const mib = Math.floor(bytes / 1024 / 1024);
          if (mib !== lastMiB) {
            lastMiB = mib;
            progress(
              `已下载 ${mib} MiB`,
              total > 0 ? Math.floor((bytes * 100) / total) : undefined,
            );
          }
          yield chunk;
        }
      },
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (hash.digest("hex") !== source.sha256)
      throw new RustfsSetupError("下载文件校验失败，请重试。");
    progress("正在解压并校验 RustFS…");
    await promisify(execFile)(
      python,
      ["-I", "-S", "-c", extract, archive, source.name, executable],
      {
        windowsHide: true,
        signal,
      },
    );
    await fs.chmod(executable, 0o755);
    if (!(await verifiedRustfs(executable, source)))
      throw new RustfsSetupError("程序校验失败，请重新下载。");
    signal.throwIfAborted();
    const target = path.join(dir, source.name);
    await fs.rename(executable, target);
    await fs.rm(path.join(dir, "selected-path"), { force: true });
    return target;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

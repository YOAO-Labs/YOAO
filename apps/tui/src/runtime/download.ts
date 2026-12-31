import { mkdir, rename, rmdir, stat, unlink, writeFile } from "fs/promises";
import type { JobDetail } from "../features/jobs.ts";

type Artifact = NonNullable<JobDetail["download"]>;
export type Download = (server: string, file: Artifact, signal: AbortSignal) => Promise<string>;
type Run = (
  command: string,
  args: string[],
  opts: { cwd: string },
) => Promise<{ code?: number | null }>;

function address(server: string, file: Artifact) {
  if (!file.expiresAt || !(Date.parse(file.expiresAt) > Date.now()))
    throw new Error("下载链接已过期或有效期未知，请重新核对作业");
  if (!URL.canParse(file.url, server)) throw new Error("下载地址不可用");
  const url = new URL(file.url, server);
  const local = ["localhost", "127.0.0.1", "[::1]"];
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        local.includes(url.hostname) &&
        local.includes(new URL(server).hostname)
      ))
  )
    throw new Error("已拒绝不安全的下载地址");
  return url.href;
}

async function writeZip(
  response: Response,
  directory: string,
  size: number | undefined,
  run: Run,
  signal: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (response.status !== 200 || !reader) throw new Error("download");
  const header = response.headers.get("Content-Length");
  const expected = size ?? (header === null ? undefined : Number(header));
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 4))
    throw new Error("size");
  const block = new Uint8Array(Math.min(4 * 1024 * 1024, expected ?? Infinity));
  const partial = `${directory}/result.part`;
  const chunk = `${directory}/chunk`;
  let used = 0,
    total = 0,
    started = false;
  async function flush() {
    if (!started) {
      if (
        used < 4 ||
        block[0] !== 0x50 ||
        block[1] !== 0x4b ||
        !((block[2] === 3 && block[3] === 4) || (block[2] === 5 && block[3] === 6))
      )
        throw new Error("zip");
      started = true;
      await writeFile(partial, block.subarray(0, used));
    } else {
      try {
        await writeFile(chunk, block.subarray(0, used));
        const result = await run(
          "/usr/bin/dd",
          ["if=chunk", "of=result.part", "bs=1M", "oflag=append", "conv=notrunc", "status=none"],
          { cwd: directory },
        );
        if (result.code !== 0) throw new Error("append");
      } finally {
        await unlink(chunk);
      }
    }
    used = 0;
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (expected !== undefined && total > expected) throw new Error("size");
      for (let at = 0; at < value.length; ) {
        const count = Math.min(block.length - used, value.length - at);
        block.set(value.subarray(at, at + count), used);
        at += count;
        used += count;
        if (used === block.length) await flush();
      }
    }
    if (!total || (expected !== undefined && expected !== total)) throw new Error("incomplete");
    if (used) await flush();
    if ((await stat(partial)).size !== total) throw new Error("size");
    signal.throwIfAborted();
    await rename(partial, `${directory}/result.zip`);
  } catch (error) {
    if (started) await unlink(partial);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function downloader(root: string | null, run: Run): Download {
  return async (server, file, signal) => {
    if (!root) throw new Error("终端主机没有可用的数据目录");
    const url = address(server, file);
    const base = `${root}/exports`;
    const dir = `${base}/${crypto.randomUUID()}`;
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(600000)]);
    try {
      await mkdir(base, { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      try {
        const response = await fetch(url, {
          credentials: "omit",
          redirect: "error",
          signal: active,
        });
        await writeZip(response, dir, file.size, run, active);
      } catch (error) {
        await rmdir(dir);
        throw error;
      }
    } catch {
      signal.throwIfAborted();
      throw new Error("下载未完成，请核对链接有效期、网络和终端主机磁盘空间");
    } finally {
      controller.abort();
    }
    return `${dir}/result.zip`;
  };
}

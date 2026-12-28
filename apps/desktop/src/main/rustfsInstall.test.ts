import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findRustfs, installRustfs, rustfsSource, selectRustfs } from "./rustfsInstall.js";

const python = process.platform === "win32" ? "python" : "python3";
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const source = { ...rustfsSource("linux", "x64"), binarySha256: digest("test-binary") };
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "yoao rustfs-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("first-run RustFS setup", () => {
  it.each([
    ["darwin", "arm64", "macos-aarch64", "rustfs"],
    ["linux", "x64", "linux-x86_64-musl", "rustfs"],
    ["win32", "x64", "windows-x86_64", "rustfs.exe"],
  ] as const)("pins the %s archive and executable", (platform, arch, target, name) => {
    const source = rustfsSource(platform, arch);
    expect(source.url).toBe(
      `https://github.com/rustfs/rustfs/releases/download/${source.version}/rustfs-${target}-v${source.version}.zip`,
    );
    expect(source.name).toBe(name);
    expect(source.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(source.binarySha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("doesn't download another architecture as a fallback", () => {
    expect(() => rustfsSource("darwin", "x64")).toThrow();
  });

  it("remembers an existing executable without copying and rechecks it before reuse", async () => {
    const external = path.join(dir, "本地程序");
    fs.writeFileSync(external, "test-binary", { mode: 0o755 });
    expect(await selectRustfs(dir, source, external)).toBe(external);
    expect(await findRustfs(dir, source)).toBe(external);
    fs.writeFileSync(external, "replacement");
    expect(await findRustfs(dir, source)).toBeNull();
    await expect(selectRustfs(dir, source, external)).rejects.toThrow("官方");
    fs.unlinkSync(external);
    expect(await findRustfs(dir, source)).toBeNull();
  });

  it("extracts only the pinned executable and leaves a usable install on failure", async () => {
    const archive = execFileSync(python, [
      "-I",
      "-S",
      "-c",
      `
import io, sys, zipfile
data = io.BytesIO()
with zipfile.ZipFile(data, "w") as z:
    z.writestr("rustfs", b"test-binary")
    z.writestr("../unwanted", b"different")
sys.stdout.buffer.write(data.getvalue())
`,
    ]);
    const pin = { ...source, sha256: digest(archive) };
    const install = (input: typeof pin, signal = new AbortController().signal) =>
      installRustfs(
        dir,
        input,
        python,
        async () => new Response(archive),
        signal,
        () => {},
      );
    const file = await install(pin);
    expect(await findRustfs(dir, pin)).toBe(file);
    await expect(install({ ...pin, sha256: digest("wrong") })).rejects.toThrow("下载文件校验失败");
    await expect(install({ ...pin, binarySha256: digest("wrong") })).rejects.toThrow(
      "程序校验失败",
    );
    await expect(install(pin, AbortSignal.abort())).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual(["rustfs"]);
    expect(fs.readFileSync(file, "utf8")).toBe("test-binary");
  });
});

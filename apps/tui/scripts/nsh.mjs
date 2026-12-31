import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const version = "0.12.0";
const args = process.argv.slice(2);
const installed = execFileSync("nsh", ["--version"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
const root = dirname(
  dirname(realpathSync(execFileSync("which", ["nsh"], { encoding: "utf8" }).trim())),
);
const runtime = JSON.parse(readFileSync(join(root, "components/tui.json"), "utf8"));
if (
  installed.trim() !== `nsh ${version} (7b4d3a7)` ||
  runtime.version !== version ||
  runtime.commit !== "7b4d3a7"
)
  throw new Error(`需要 NSH ${version}（含匹配的 TUI 运行时）`);

function run(tool, options) {
  const result = spawnSync(tool, options, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run("pnpm", ["--filter", "@yoao/api-types", "codegen"]);
if (args[0] === "package") run("nsh", ["check"]);
run("nsh", args);
if (args[0] === "package") {
  const archiveName = process.env.YOAO_TUI_ARCHIVE_NAME?.trim() || "yoao-tui.tar.gz";
  if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(archiveName) || archiveName.includes("..")) {
    throw new Error(`非法归档文件名：${archiveName}`);
  }
  const archivePath = join("dist", archiveName);
  renameSync("dist/yoao-tui/yoaotui", "dist/yoao-tui/yoao-tui");
  copyFileSync("../../LICENSE", "dist/yoao-tui/LICENSE");
  copyFileSync(join(root, "LICENSE-APACHE"), "dist/yoao-tui/LICENSE-NSH");
  run("tar", ["-czf", archivePath, "-C", "dist", "yoao-tui"]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
  writeFileSync(`${archivePath}.sha256`, `${hash.digest("hex")}  ${archiveName}\n`);
}

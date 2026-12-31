import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, checkDevGuide } from "../checks/check-dev-guide.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const scriptPath = join(repoRoot, "scripts/checks/check-dev-guide.mjs");

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

test("repository DEV.md satisfies line and byte budgets", () => {
  const result = runCli([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DEV\.md budget OK:/);
});

test("checkDevGuide enforces exact line and byte boundaries", () => {
  const exactLines = Array.from({ length: DEFAULT_MAX_LINES }, () => "x").join("\n") + "\n";
  assert.equal(checkDevGuide(exactLines).ok, true);

  const plusOneLine = Array.from({ length: DEFAULT_MAX_LINES + 1 }, () => "x").join("\n") + "\n";
  const lineFail = checkDevGuide(plusOneLine);
  assert.equal(lineFail.ok, false);
  assert.deepEqual(lineFail.violations, [
    `lines ${DEFAULT_MAX_LINES + 1} > limit ${DEFAULT_MAX_LINES}`,
  ]);

  const exactBytes = "a".repeat(DEFAULT_MAX_BYTES);
  assert.equal(checkDevGuide(exactBytes).ok, true);

  const plusOneByte = "a".repeat(DEFAULT_MAX_BYTES + 1);
  const byteFail = checkDevGuide(plusOneByte);
  assert.equal(byteFail.ok, false);
  assert.deepEqual(byteFail.violations, [
    `bytes ${DEFAULT_MAX_BYTES + 1} > limit ${DEFAULT_MAX_BYTES}`,
  ]);
});

test("CLI fails with line and byte diagnostics for oversized files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dev-guide-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const tooManyLines = join(dir, "lines.md");
  writeFileSync(tooManyLines, "line\n".repeat(12), "utf8");
  const linesResult = runCli(["--file", tooManyLines, "--max-lines", "10", "--max-bytes", "8192"]);
  assert.equal(linesResult.status, 1);
  assert.match(linesResult.stderr, /lines 12 > limit 10/);

  const tooManyBytes = join(dir, "bytes.md");
  writeFileSync(tooManyBytes, "中".repeat(50), "utf8");
  const bytesResult = runCli(["--file", tooManyBytes, "--max-lines", "10", "--max-bytes", "100"]);
  assert.equal(bytesResult.status, 1);
  assert.match(bytesResult.stderr, /bytes 150 > limit 100/);
});

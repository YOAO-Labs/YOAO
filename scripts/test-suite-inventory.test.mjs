import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditTestRoots } from "./test-suite-inventory.mjs";

function withRoots(paths, check) {
  const root = mkdtempSync(join(tmpdir(), "test-suite-inventory-"));
  try {
    for (const path of paths) {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, "test_probe.py"), "");
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a new owner test root cannot silently escape CI ownership", () => {
  withRoots(["apps/jobs/tests", "apps/new-owner/tests"], (root) => {
    const inventory = auditTestRoots(root, {
      ml_cpu: [],
      owner_contracts: [{ directory: "apps/jobs" }],
      other_test_roots: [],
    });
    assert.deepEqual(inventory.unmapped, ["apps/new-owner/tests"]);
  });
});

test("platform roots retain owners without collecting independent plugin repositories or vendor tests", () => {
  withRoots(
    [
      "apps/_shared/task_contract/tests",
      "plugins/custom-plugin/tests",
      "packages/sdk/tests",
      "apps/api/experiments/tests",
      "apps/yolo-backend/vendor/upstream/tests",
    ],
    (root) => {
      const inventory = auditTestRoots(root, {
        ml_cpu: [{ paths: ["apps/_shared/task_contract/"] }],
        owner_contracts: [],
        other_test_roots: [{ paths: ["packages/sdk/tests", "apps/api/experiments/tests"] }],
      });
      assert.deepEqual(inventory.unmapped, []);
      assert.deepEqual(inventory.discovered, [
        "apps/_shared/task_contract/tests",
        "apps/api/experiments/tests",
        "packages/sdk/tests",
      ]);
    },
  );
});

test("retired roots containing only bytecode do not reappear as active suites", () => {
  withRoots(["apps/jobs/tests"], (root) => {
    const retired = join(root, "apps/_shared/retired/tests/__pycache__");
    mkdirSync(retired, { recursive: true });
    writeFileSync(join(retired, "test_old.cpython-312.pyc"), "");
    const inventory = auditTestRoots(root, {
      ml_cpu: [],
      owner_contracts: [{ directory: "apps/jobs" }],
      other_test_roots: [],
    });
    assert.deepEqual(inventory, {
      discovered: ["apps/jobs/tests"],
      unmapped: [],
    });
  });
});

test("the owner matrix retains every suite and gives it a unique short ID", () => {
  const script = fileURLToPath(new URL("./test-suite-inventory.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [script, "--owner-matrix"], { encoding: "utf8" });
  assert.match(output, /^matrix=/);
  const { include } = JSON.parse(output.slice("matrix=".length));
  const registry = JSON.parse(readFileSync(new URL("./test-suites.json", import.meta.url), "utf8"));
  assert.deepEqual(
    include.map(({ id, ...suite }) => suite),
    registry.owner_contracts,
  );
  const names = new Map(include.map(({ directory, id }) => [directory, id]));
  assert.equal(names.get("apps/assets-media"), "assets-media");
  assert.equal(names.get("apps/_shared/audit_contract"), "audit-contract");
  assert.equal(new Set(names.values()).size, include.length);
  for (const id of names.values()) assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});

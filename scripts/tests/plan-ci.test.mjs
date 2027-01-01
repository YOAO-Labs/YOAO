import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseGitNameStatusZ, planCi } from "../ci/plan-ci.mjs";

const PLAN_SCRIPT = fileURLToPath(new URL("../ci/plan-ci.mjs", import.meta.url));

test("docs-only PR and dev push run only Docs and docs-scoped Lint", () => {
  for (const eventName of ["pull_request", "push"]) {
    const plan = planCi({
      eventName,
      tier: "pr",
      paths: [
        "README.md",
        "CHANGELOG.md",
        "ROADMAP.md",
        "docs/adr/0215-multimodal-2d-camera-annotation-model.md",
        ".agents/skills/yoao-release/SKILL.md",
        "apps/web/e2e/README.md",
      ],
    });
    assert.equal(plan.tier, "pr", eventName);
    assert.equal(plan.mode, "docs-only", eventName);
    assert.equal(plan.jobs.docs, true, eventName);
    assert.equal(plan.jobs.lint, true, eventName);
    assert.equal(plan.jobs.lint_scope, "docs", eventName);
    assert.equal(plan.jobs.web, false, eventName);
    assert.equal(plan.jobs.vitest, false, eventName);
    assert.equal(plan.jobs.pytest, false, eventName);
    assert.equal(plan.jobs.test_s3, false, eventName);
    assert.equal(plan.jobs.e2e_build, false, eventName);
    assert.equal(plan.jobs.e2e_suites, false, eventName);
    assert.equal(plan.e2e_required.classification, "docs-only", eventName);
    assert.deepEqual(plan.e2e_required.suites, [], eventName);
  }
});

test("dev push uses change-based PR selection and never runs full matrix", () => {
  const plan = planCi({
    eventName: "push",
    tier: "pr",
    paths: ["apps/api/app/services/projects.py"],
  });
  assert.equal(plan.tier, "pr");
  assert.equal(plan.mode, "selective");
  assert.equal(plan.jobs.pytest, true);
  assert.equal(plan.jobs.pytest_mode, "pr");
  assert.equal(plan.jobs.pytest_shard_count, 3);
  assert.equal(plan.matrices.pytest.include.length, 3);
  assert.equal(plan.jobs.backend_migration_checks, true);
  assert.equal(plan.jobs.web, false);
  assert.equal(plan.jobs.vitest, false);
  assert.deepEqual(plan.expected_receipts.e2e_suites, ["smoke"]);
});

test("web change runs Web, Vitest 3 shards, and bounded E2E smoke plus targeted owners", () => {
  const plan = planCi({
    eventName: "pull_request",
    paths: ["apps/web/src/pages/Datasets/DatasetsPage.tsx"],
  });
  assert.equal(plan.mode, "selective");
  assert.equal(plan.jobs.web, true);
  assert.equal(plan.jobs.vitest, true);
  assert.deepEqual(plan.expected_receipts.vitest_shards, [1, 2, 3]);
  assert.equal(plan.jobs.pytest, false);
  assert.equal(plan.jobs.e2e_build, true);
  assert.equal(plan.jobs.e2e_suites, true);
  assert.deepEqual(plan.expected_receipts.e2e_suites.toSorted(), ["operational-lists", "smoke"]);
});

test("shared API type generator changes run Web and Vitest without API tests", () => {
  const plan = planCi({
    eventName: "pull_request",
    paths: ["packages/api-types/openapi-ts.config.ts"],
  });
  assert.equal(plan.jobs.web, true);
  assert.equal(plan.jobs.tui, true);
  assert.equal(plan.jobs.vitest, true);
  assert.equal(plan.jobs.pytest, false);
  assert.deepEqual(plan.expected_receipts.e2e_suites, ["smoke"]);
});

test("TUI-only changes run Lint and TUI without Web, API, or browser E2E", () => {
  const plan = planCi({
    eventName: "pull_request",
    paths: ["apps/tui/src/features/projects.ts"],
  });
  assert.equal(plan.mode, "selective");
  assert.equal(plan.jobs.lint, true);
  assert.equal(plan.jobs.tui, true);
  assert.equal(plan.jobs.web, false);
  assert.equal(plan.jobs.vitest, false);
  assert.equal(plan.jobs.pytest, false);
  assert.equal(plan.jobs.e2e_suites, false);
  assert.equal(plan.e2e_required.classification, "non-browser");
});

test("isolated unit and API test changes skip browser E2E with test-only manifest", () => {
  const webUnit = planCi({
    eventName: "pull_request",
    paths: ["apps/web/src/api/client.test.ts"],
  });
  assert.equal(webUnit.jobs.web, true);
  assert.equal(webUnit.jobs.vitest, true);
  assert.equal(webUnit.jobs.e2e_suites, false);
  assert.equal(webUnit.e2e_required.classification, "test-only");

  const apiTest = planCi({
    eventName: "pull_request",
    paths: ["apps/api/tests/test_storage_usage_accounting.py"],
  });
  assert.equal(apiTest.jobs.pytest, true);
  assert.equal(apiTest.jobs.pytest_shard_count, 3);
  assert.deepEqual(apiTest.expected_receipts.pytest_changed_tests, [
    "tests/test_storage_usage_accounting.py",
  ]);
  assert.equal(apiTest.jobs.e2e_suites, false);
  assert.equal(apiTest.e2e_required.classification, "test-only");
});

test("SDK markdown and protocol paths trigger Python SDK and ML CPU, never docs-only", () => {
  const mdPlan = planCi({
    eventName: "pull_request",
    paths: ["packages/python-sdk/src/yoao/AGENT_GUIDE.md"],
  });
  assert.equal(mdPlan.mode, "selective");
  assert.equal(mdPlan.jobs.python_sdk_pytest, true);
  assert.equal(mdPlan.jobs.e2e_suites, false);
  assert.equal(mdPlan.e2e_required.classification, "non-browser");

  const protoPlan = planCi({
    eventName: "pull_request",
    paths: ["packages/python-sdk/contracts/protocol_v2/schemas.py"],
  });
  assert.equal(protoPlan.jobs.python_sdk_pytest, true);
  assert.equal(protoPlan.jobs.ml_cpu, true);
  assert.deepEqual(
    protoPlan.matrices.ml_cpu.include.map((s) => s.suite),
    ["shared-protocol-v2"],
  );
});

test("contract snapshot expands to API schema, Web, Vitest, and Python SDK", () => {
  const plan = planCi({
    eventName: "pull_request",
    paths: ["apps/api/openapi.snapshot.json"],
  });
  assert.equal(plan.jobs.backend_migration_checks, true);
  assert.equal(plan.jobs.web, true);
  assert.equal(plan.jobs.vitest, true);
  assert.equal(plan.jobs.python_sdk_pytest, true);
  assert.ok(plan.high_risk_warnings.length > 0);
});

test("owner routing selects only touched owner or all owners on shared server-core", () => {
  const single = planCi({
    eventName: "pull_request",
    paths: ["apps/media/src/yoao_media/frames.py"],
  });
  assert.equal(single.jobs.owner_contract_tests, true);
  assert.deepEqual(
    single.matrices.owner.include.map((o) => o.id),
    ["media"],
  );
  assert.equal(single.jobs.pytest, false);

  const shared = planCi({
    eventName: "pull_request",
    paths: ["packages/server-core/src/yoao_server_core/pg_role_guard.py"],
  });
  assert.equal(shared.jobs.owner_contract_tests, true);
  assert.equal(shared.matrices.owner.include.length, 6);
  assert.equal(shared.jobs.pytest, true);
  assert.equal(shared.jobs.backend_migration_checks, true);
});

test("unknown paths, empty diff, unresolvable base, and CI rules fall back to broad-pr", () => {
  for (const [label, opts] of [
    ["unknown top-level", { eventName: "pull_request", paths: ["mystery-dir/file.txt"] }],
    ["non-md in ROADMAP", { eventName: "pull_request", paths: ["ROADMAP/check.mjs"] }],
    ["empty diff", { eventName: "pull_request", paths: [] }],
    ["unresolvable push base", { eventName: "push", paths: [], baseResolved: false }],
    ["CI workflow edit", { eventName: "pull_request", paths: [".github/workflows/ci.yml"] }],
    [
      "SDK integration",
      { eventName: "pull_request", paths: [".github/workflows/sdk-integration.yml"] },
    ],
    ["SDK distribution", { eventName: "push", paths: ["scripts/ci/test-sdk-distributions.py"] }],
    [
      "shard plan edit",
      { eventName: "pull_request", paths: ["apps/api/tests/ci-shard-plan.json"] },
    ],
  ]) {
    const plan = planCi(opts);
    assert.equal(plan.tier, "pr", label);
    assert.equal(plan.mode, "broad-pr", label);
    assert.equal(plan.jobs.docs, true, label);
    assert.equal(plan.jobs.lint, true, label);
    assert.equal(plan.jobs.web, true, label);
    assert.equal(plan.jobs.vitest, true, label);
    assert.equal(plan.jobs.pytest, true, label);
    assert.equal(plan.jobs.pytest_shard_count, 3, label);
    assert.equal(plan.jobs.python_sdk_pytest, true, label);
    assert.equal(plan.jobs.owner_contract_tests, true, label);
    assert.equal(plan.jobs.ml_cpu, true, label);
    assert.equal(plan.jobs.e2e_suites, true, label);
    assert.ok(plan.expected_receipts.e2e_suites.includes("smoke"), label);
  }
});

test("E2E spec change runs E2E changed while deleted spec falls back to smoke", () => {
  const modified = planCi({
    eventName: "pull_request",
    paths: ["apps/web/e2e/tests/auth.spec.ts"],
  });
  assert.deepEqual(modified.expected_receipts.e2e_suites, ["changed"]);
  assert.match(modified.matrices.e2e.include[0].command, /e2e\/tests\/auth\.spec\.ts/);
  assert.equal(modified.matrices.e2e.include[0].requireAllTests, true);

  const deleted = planCi({
    eventName: "pull_request",
    paths: ["apps/web/e2e/tests/auth.spec.ts"],
    deletedPaths: ["apps/web/e2e/tests/auth.spec.ts"],
  });
  assert.deepEqual(deleted.expected_receipts.e2e_suites, ["smoke"]);
});

test("schedule and manual tier=full select full 4-shard backend and 32 E2E suites", () => {
  for (const opts of [
    { eventName: "schedule" },
    { eventName: "workflow_dispatch", tier: "full" },
  ]) {
    const plan = planCi(opts);
    assert.equal(plan.tier, "full");
    assert.equal(plan.mode, "full");
    assert.equal(plan.jobs.pytest_mode, "full");
    assert.equal(plan.jobs.pytest_shard_count, 4);
    assert.deepEqual(plan.expected_receipts.pytest_shards, [0, 1, 2, 3]);
    assert.equal(plan.matrices.e2e.include.length, 32);
    assert.equal(plan.expected_receipts.e2e_suites.length, 33);
    assert.ok(plan.expected_receipts.e2e_suites.includes("mask-worker"));
  }
});

test("parseGitNameStatusZ captures both sides of renames in both --no-renames and R-status forms", () => {
  const noRenames = parseGitNameStatusZ(
    "D\0apps/media/src/probe.py\0A\0apps/api/app/services/probe.py\0",
  );
  assert.deepEqual(noRenames.paths, ["apps/api/app/services/probe.py", "apps/media/src/probe.py"]);
  assert.deepEqual(noRenames.deletedPaths, ["apps/media/src/probe.py"]);

  const detected = parseGitNameStatusZ("R100\0apps/web/src/Login.tsx\0docs/login-notes.md\0");
  assert.deepEqual(detected.paths, ["apps/web/src/Login.tsx", "docs/login-notes.md"]);
  assert.deepEqual(detected.deletedPaths, ["apps/web/src/Login.tsx"]);
});

test("CLI handles cross-domain git mv, dev push, manual pr, and unresolvable base", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-ci-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  git("init");
  git("config", "user.name", "CI Plan Test");
  git("config", "user.email", "ci@example.invalid");
  mkdirSync(join(cwd, "apps/media/src"), { recursive: true });
  mkdirSync(join(cwd, "docs"), { recursive: true });
  writeFileSync(join(cwd, "apps/media/src/probe.py"), "x = 1\n");
  writeFileSync(join(cwd, "docs/index.md"), "# docs\n");
  git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  mkdirSync(join(cwd, "apps/api/app/services"), { recursive: true });
  git("mv", "apps/media/src/probe.py", "apps/api/app/services/probe.py");
  git(
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "cross-domain move",
  );

  const planPath = join(cwd, "ci-plan.json");
  const res = spawnSync(
    process.execPath,
    [
      PLAN_SCRIPT,
      "--event",
      "pull_request",
      "--base",
      baseSha,
      "--receipt",
      "sha/1/1",
      "--plan-out",
      planPath,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  assert.equal(plan.mode, "selective");
  assert.equal(plan.jobs.owner_contract_tests, true);
  assert.deepEqual(
    plan.matrices.owner.include.map((o) => o.id),
    ["media"],
  );
  assert.equal(plan.jobs.pytest, true);
  assert.equal(plan.jobs.pytest_shard_count, 3);
  assert.equal(plan.jobs.backend_migration_checks, true);
  assert.deepEqual(plan.expected_receipts.e2e_suites, ["smoke"]);

  const pushBase = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "docs/index.md"), "# updated docs\n");
  git("add", "docs/index.md");
  git("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-m", "docs");

  const pushPlanPath = join(cwd, "push-plan.json");
  const pushRes = spawnSync(
    process.execPath,
    [
      PLAN_SCRIPT,
      "--event",
      "push",
      "--base",
      pushBase,
      "--receipt",
      "sha/2/1",
      "--plan-out",
      pushPlanPath,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(pushRes.status, 0, pushRes.stderr);
  const pushPlan = JSON.parse(readFileSync(pushPlanPath, "utf8"));
  assert.equal(pushPlan.mode, "docs-only");
  assert.equal(pushPlan.jobs.docs, true);
  assert.equal(pushPlan.jobs.pytest, false);
  assert.equal(pushPlan.jobs.e2e_suites, false);

  const manualPrPath = join(cwd, "manual-pr-plan.json");
  const manualPr = spawnSync(
    process.execPath,
    [
      PLAN_SCRIPT,
      "--event",
      "workflow_dispatch",
      "--tier",
      "pr",
      "--receipt",
      "sha/3/1",
      "--plan-out",
      manualPrPath,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(manualPr.status, 0, manualPr.stderr);
  assert.equal(JSON.parse(readFileSync(manualPrPath, "utf8")).mode, "docs-only");

  const zeroPushPath = join(cwd, "zero-push-plan.json");
  const zeroPush = spawnSync(
    process.execPath,
    [
      PLAN_SCRIPT,
      "--event",
      "push",
      "--base",
      "0".repeat(40),
      "--receipt",
      "sha/4/1",
      "--plan-out",
      zeroPushPath,
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(zeroPush.status, 0, zeroPush.stderr);
  assert.equal(JSON.parse(readFileSync(zeroPushPath, "utf8")).mode, "broad-pr");
});

test("any SDK change selects monorepo Plugin SDK matrix across Python 3.10-3.12 and JS", () => {
  for (const changed of [
    "packages/python-sdk/src/yoao/client.py",
    "packages/plugin-sdk-python/src/yoao_plugin_sdk/manifest.py",
    "packages/plugin-sdk-js/src/manifest.mjs",
  ]) {
    const plan = planCi({
      eventName: "pull_request",
      tier: "pr",
      paths: [changed],
    });
    assert.equal(plan.jobs.plugin_sdk_pytest, true, changed);
    assert.deepEqual(plan.expected_receipts.plugin_sdk_pythons, ["3.10", "3.11", "3.12"], changed);
    assert.equal(plan.expected_receipts.plugin_sdk_js, true, changed);
    assert.deepEqual(
      plan.matrices.plugin_sdk.include,
      [
        { python: "3.10", run_js: false },
        { python: "3.11", run_js: false },
        { python: "3.12", run_js: true },
      ],
      changed,
    );
  }
  const jsPlan = planCi({
    eventName: "pull_request",
    tier: "pr",
    paths: ["packages/plugin-sdk-js/src/contracts.mjs"],
  });
  assert.equal(jsPlan.jobs.web, true);
  assert.equal(jsPlan.jobs.vitest, true);
  assert.equal(jsPlan.jobs.e2e_suites, true);
  assert.deepEqual(jsPlan.expected_receipts.e2e_suites, ["smoke"]);
});

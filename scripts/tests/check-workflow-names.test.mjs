import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkflows } from "../checks/check-workflow-names.mjs";

const workflow = (body, file = "docs-check.yml", name = "Docs check") => ({
  file,
  text: `name: ${name}\njobs:\n${body}\n`,
});

test("accepts quoted names, comments, acronyms and nested step names", () => {
  assert.deepEqual(
    checkWorkflows([
      workflow(`  check:
    name: "Python SDK tests" # public check name
    steps:
      - name: arbitrary step title + tools
        run: echo ok
  other:
    name: 'ML examples tests'
  plan:
    name: Plan
  shard:
    name: Pytest 2`),
    ]),
    [],
  );
});

test("requires explicit names even when steps have names", () => {
  const findings = checkWorkflows([
    workflow(`  check:
    steps:
      - name: Docs validation`),
  ]);
  assert.ok(findings.some((f) => f.msg.includes("must set an explicit name") && f.line === 3));
});

test("rejects redundant, dynamic, and incorrectly cased display names", () => {
  for (const name of [
    "validate",
    "Docs/Validation",
    "Docs / validation",
    "Docs Validation",
    "Docs check",
    "Docs check result",
    "Docs build / Tests",
    "Docs ${{ github.event_name }}",
    "Docs + build",
    ">-",
  ]) {
    assert.ok(checkWorkflows([workflow(`  check:\n    name: ${name}`)]).length, name);
  }
});

test("requires one simple matrix ID in the name of a matrix job", () => {
  const matrixJob = (name) =>
    workflow(`  check:
    name: ${name}
    strategy: # build shards
      matrix: \${{ fromJSON(needs.plan.outputs.shards) }}`);
  assert.deepEqual(checkWorkflows([matrixJob("Pytest ${{ matrix.shard }}")]), []);
  for (const name of [
    "Pytest",
    "Pytest ${{ matrix.shard || 1 }}",
    "Pytest ${{ matrix.suite.name }}",
    "Pytest ${{ matrix['shard'] }}",
    "Pytest ${{ matrix.shard }} ${{ matrix.python }}",
  ]) {
    assert.ok(checkWorkflows([matrixJob(name)]).length, name);
  }
  assert.ok(
    checkWorkflows([
      workflow(`  check:
    name: Example \${{ matrix.shard }}
    env:
      matrix: "only an environment variable"
    strategy:
      fail-fast: false`),
    ]).some((f) => f.msg.includes("requires a matrix job")),
  );
});

test("enforces static length limits for workflow, job, and matrix job names", () => {
  const input = workflow(
    `  check:
    name: Validation example names
  shard:
    strategy:
      matrix:
        shard: [1, 2]
    name: Validation example tests \${{ matrix.shard }}`,
    "docs-check.yml",
    "Workflow title exact",
  );
  assert.deepEqual(checkWorkflows([input]), []);
  input.text = input.text
    .replace("Workflow title exact", "Workflow title twenty")
    .replaceAll("Validation example", "Validation examples");
  assert.deepEqual(
    checkWorkflows([input]).map(({ line, msg }) => [line, msg]),
    [
      [1, "name must be at most 20 characters"],
      [4, "name must be at most 24 characters"],
      [9, "name must be at most 24 characters"],
    ],
  );
});

test("rejects duplicate display names across workflows", () => {
  const findings = checkWorkflows([
    workflow("  check:\n    name: Docs build"),
    workflow("  build:\n    name: 'Docs build'", "docs-deploy.yml"),
  ]);
  assert.ok(findings.some((f) => f.msg.includes('duplicate job name "Docs build"')));
});

test("treats matrix templates with different expression spacing as duplicate names", () => {
  const body = (name) =>
    `  test:
    name: ${name}
    strategy:
      matrix:
        shard: [1, 2]`;
  const first = workflow(body("Pytest ${{matrix.shard}}"));
  const other = workflow(body("'Pytest ${{ matrix.shard }}'"), "docs-deploy.yml");
  assert.deepEqual(
    checkWorkflows([first, other]).map(({ msg }) => msg),
    [
      'duplicate job name "Pytest ${{ matrix.shard }}"; already used at .github/workflows/docs-check.yml:4',
    ],
  );
});

test("checks filename and top-level casing", () => {
  const input = workflow("  check:\n    name: Docs validation", "claude.yml");
  input.text = input.text.replace("Docs check", "Docs Check");
  assert.equal(checkWorkflows([input]).length, 2);
});

test("rejects unsupported job layout instead of silently skipping it", () => {
  for (const body of [
    "  check: { name: 'Docs validation' }",
    "    check:\n      name: Docs validation",
    "  check:\n   name: Docs validation",
    "  check:\n    name: Docs validation\n    strategy: {matrix: {shard: [1, 2]}}",
  ]) {
    assert.ok(checkWorkflows([workflow(body)]).length);
  }
});

test("ends the jobs mapping before other top-level mappings", () => {
  const input = workflow("  check:\n    name: Docs validation\nconcurrency:\n  group: docs");
  assert.deepEqual(checkWorkflows([input]), []);
});

test("requires two distinct calling workflows to share a local reusable workflow", () => {
  const first = workflow(`  validate:
    name: Validate
    uses: './.github/workflows/shared-checks.yml' # reusable
  publish:
    name: Publish
    uses: ./.github/workflows/shared-checks.yml`);
  const second = workflow(
    `  audit:
    name: Audit
    uses: ./.github/workflows/shared-checks.yml`,
    "apps-check.yml",
    "Apps check",
  );
  assert.deepEqual(
    checkWorkflows([first]).map(({ msg }) => msg),
    ["inline \`shared-checks.yml\` because it has only one calling workflow"],
  );
  assert.deepEqual(checkWorkflows([first, second]), []);
});

test("CI bans job-level reusable workflow calls but accepts step actions", () => {
  const ci = (body) => workflow(body, "ci.yml", "CI");
  assert.deepEqual(
    checkWorkflows([
      ci(`  lint:
    name: Lint
    steps:
      - uses: actions/checkout@v6`),
    ]),
    [],
  );
  for (const uses of [
    "./.github/workflows/shared-checks.yml",
    "org/repo/.github/workflows/shared-checks.yml@main",
  ]) {
    assert.ok(
      checkWorkflows([
        ci(`  shared:
    name: Shared
    uses: ${uses}`),
        workflow(`  audit:
    name: Audit
    uses: ${uses}`),
      ]).some((f) => f.path === ".github/workflows/ci.yml" && f.msg.includes("must run inline")),
    );
  }
});

test("CLI runs through a symlink in strict and advisory modes", async () => {
  const { mkdtempSync, mkdirSync, copyFileSync, symlinkSync, writeFileSync, rmSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "workflow-names-"));
  try {
    mkdirSync(join(root, "scripts/checks"), { recursive: true });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const script = join(root, "check-workflow-names.mjs");
    copyFileSync(
      new URL("../checks/check-workflow-names.mjs", import.meta.url),
      join(root, "scripts/checks/check-workflow-names.mjs"),
    );
    symlinkSync("scripts/checks/check-workflow-names.mjs", script);
    const file = join(root, ".github/workflows/docs-check.yml");
    writeFileSync(file, workflow("  check:\n    runs-on: ubuntu-latest").text);
    const strict = spawnSync(process.execPath, [script, "--strict"], { encoding: "utf8" });
    assert.equal(strict.status, 1);
    assert.equal(strict.stderr, "");
    assert.match(strict.stdout, /::error file=/);
    const advisory = spawnSync(process.execPath, [script], { encoding: "utf8" });
    assert.equal(advisory.status, 0);
    assert.equal(advisory.stderr, "");
    assert.match(advisory.stdout, /::warning file=/);
    writeFileSync(file, workflow("  check:\n    name: Docs validation").text);
    const valid = spawnSync(process.execPath, [script, "--strict"], { encoding: "utf8" });
    assert.equal(valid.status, 0);
    assert.equal(valid.stderr, "");
    assert.match(valid.stdout, /全部合规/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { selectTieredE2E } from "./plan-e2e-suites.mjs";

const REGISTRY_URL = new URL("./test-suites.json", import.meta.url);
const ZERO_SHA = /^0+$/;
const FULL_SHA = /^[a-f0-9]{40}$/i;

export const CI_IGNORED_API_TESTS = new Set([
  "tests/test_gpu_membership_activation.py",
  "tests/test_gpu_backend_fence.py",
  "tests/test_gpu_rollout_control.py",
  "tests/test_gpu_plugin_admission_native.py",
  "tests/test_gpu_arbiter_proof_recovery.py",
  "tests/test_project_role_audit.py",
]);

const DOCS_ROOT_FILES = new Set([
  "README.md",
  "DEV.md",
  "ROADMAP.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "LICENSE",
  "CLAUDE.md",
  "AGENTS.md",
  "skills-lock.json",
]);

const REPO_CONFIG_FILES = new Set([
  ".pre-commit-config.yaml",
  ".gitignore",
  ".gitmodules",
  "ruff.toml",
  "packages/ruff.toml",
  "prettier.config.mjs",
  ".prettierignore",
  ".mcp.json",
]);

const WEB_ROOT_FILES = new Set([
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  ".npmrc",
  ".nvmrc",
]);

const WORKTREE_SCRIPT_PATHS = [
  /^scripts\/dev-worktree\.mjs$/,
  /^scripts\/worktree_.*\.py$/,
  /^scripts\/verify_worktree_.*\.py$/,
  /^scripts\/orca-worktree-setup\.sh$/,
  /^scripts\/ops\/(?:development-restart|production-health-recover)\.py$/,
  /^scripts\/tests\/(?:test_development_restart|test_production_health_recover|test-orca-worktree-setup|test_worktree_.*)\.py$/,
  /^scripts\/tests\/dev-worktree\.test\.mjs$/,
  /^orca\.yaml$/,
];

const SCHEMA_SCRIPT_PATHS = [
  /^scripts\/validate_migrations\.py$/,
  /^scripts\/tests\/test_alembic_migration_policy\.py$/,
  /^scripts\/ops\/export_(?:openapi|capability_registry)\.py$/,
];

const ISOLATED_WEB_TEST = /^apps\/web\/src\/.+\.(?:test|spec)\.[jt]sx?$/;
const WEB_TEST_SUPPORT =
  /\/(?:__fixtures__|fixtures|helpers|mocks|test|test-utils|testUtils|build|config)\//;

export function loadRegistry() {
  return JSON.parse(readFileSync(REGISTRY_URL, "utf8"));
}

export function parseGitNameStatusZ(raw) {
  const tokens = raw.split("\0");
  const paths = [];
  const deleted = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    if (!status) {
      index += 1;
      continue;
    }
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath) {
        paths.push(oldPath);
        if (code === "R") deleted.push(oldPath);
      }
      if (newPath) paths.push(newPath);
      index += 3;
    } else {
      const filePath = tokens[index + 1];
      if (filePath) {
        paths.push(filePath);
        if (code === "D") deleted.push(filePath);
      }
      index += 2;
    }
  }
  return {
    paths: [...new Set(paths)].sort(),
    deletedPaths: [...new Set(deleted)].sort(),
  };
}

function ownerEntryId(directory) {
  return basename(directory).replaceAll("_", "-");
}

function isCiRulePath(path) {
  return (
    path.startsWith(".github/workflows/") ||
    path.startsWith(".github/actions/") ||
    path === ".github/e2e-s3.yml" ||
    path.startsWith("scripts/ci/") ||
    path === "scripts/checks/check-workflow-names.mjs" ||
    path === "apps/api/tests/pytest_sharding.py" ||
    path === "apps/api/tests/plan_shards.py" ||
    path === "apps/api/tests/ci-shard-plan.json"
  );
}

function isDocsPath(path) {
  if (DOCS_ROOT_FILES.has(path)) return true;
  if (path.startsWith(".agents/") || path.startsWith(".claude/") || path.startsWith(".codex/")) {
    return true;
  }
  if (/^\.github\/.*\.md$/.test(path)) return true;
  if (/^ROADMAP\/.*\.md$/.test(path)) return true;
  if (path.startsWith("docs/")) {
    return !/\.(?:py|mjs|cjs|js|ts|tsx|sh)$/.test(path);
  }
  if (
    path.endsWith(".md") &&
    !path.startsWith("packages/python-sdk/") &&
    !path.startsWith("examples/")
  ) {
    return true;
  }
  return false;
}

function isRuntimeConfigPath(path) {
  return (
    path === ".env.example" ||
    path === ".dockerignore" ||
    /^docker-compose[^/]*\.ya?ml$/.test(path) ||
    path.startsWith("infra/") ||
    path.startsWith("config/")
  );
}

function buildPytestMatrix(shardCount) {
  return {
    include: Array.from({ length: shardCount }, (_, index) => ({
      shard: index + 1,
      index,
    })),
  };
}

function buildOwnerMatrix(registry, selectedIds) {
  const all = registry.owner_contracts.map((suite) => ({
    ...suite,
    id: ownerEntryId(suite.directory),
  }));
  if (!selectedIds) return { include: all };
  return { include: all.filter((suite) => selectedIds.has(suite.id)) };
}

function buildMlCpuMatrix(registry, selectedIds) {
  const all = registry.ml_cpu.map(({ id, python }) => ({ suite: id, python }));
  if (!selectedIds) return { include: all };
  return { include: all.filter(({ suite }) => selectedIds.has(suite)) };
}

function buildPluginSdkMatrix(registry, enabled) {
  if (!enabled) return { include: [] };
  const versions = registry.plugin_sdk_python_versions || ["3.10", "3.11", "3.12"];
  const jsPython = versions.at(-1);
  return {
    include: versions.map((python) => ({
      python,
      run_js: python === jsPython,
    })),
  };
}

export function planCi({
  eventName,
  tier = "pr",
  paths = [],
  deletedPaths = [],
  baseResolved = true,
  receipt = "",
  registry = loadRegistry(),
} = {}) {
  const supportedEvents = new Set(["pull_request", "push", "schedule", "workflow_dispatch"]);
  if (!supportedEvents.has(eventName)) {
    throw new Error(`Unsupported CI event: ${eventName}`);
  }
  const effectiveTier =
    eventName === "schedule" || (eventName === "workflow_dispatch" && tier === "full")
      ? "full"
      : tier === "pr" || eventName === "pull_request" || eventName === "push"
        ? "pr"
        : null;
  if (!effectiveTier) {
    throw new Error(`Unsupported CI tier: ${tier}`);
  }

  const normalizedPaths = [...new Set(paths)].sort();
  const normalizedDeleted = [...new Set(deletedPaths)].sort();
  const deletedSet = new Set(normalizedDeleted);

  if (effectiveTier === "full") {
    const e2e = selectTieredE2E(normalizedPaths, { full: true });
    const ownerMatrix = buildOwnerMatrix(registry, null);
    const mlCpuMatrix = buildMlCpuMatrix(registry, null);
    const pluginSdkMatrix = buildPluginSdkMatrix(registry, true);
    const pytestMatrix = buildPytestMatrix(4);
    const vitestMatrix = { shard: [1, 2, 3] };
    return {
      schema_version: 1,
      receipt,
      event: eventName,
      tier: "full",
      mode: "full",
      domains: ["all"],
      changed_paths: normalizedPaths,
      unknown_paths: [],
      high_risk_warnings: [],
      reasons: [
        eventName === "schedule"
          ? "Weekly nocturnal full verification run."
          : "Manual full-tier verification run.",
      ],
      jobs: {
        docs: true,
        lint: true,
        lint_scope: "full",
        web: true,
        tui: true,
        vitest: true,
        test_s3: true,
        pytest: true,
        pytest_shard_count: 4,
        pytest_mode: "full",
        backend_migration_checks: true,
        backend_script_tests: true,
        worktree_tests: true,
        examples_pytest: true,
        python_sdk_pytest: true,
        plugin_sdk_pytest: true,
        storage_agent_tests: true,
        training_executor_tests: true,
        owner_contract_tests: ownerMatrix.include.length > 0,
        ml_cpu: mlCpuMatrix.include.length > 0,
        e2e_build: true,
        e2e_suites: true,
        timeline_layout: true,
      },
      matrices: {
        vitest: vitestMatrix,
        pytest: pytestMatrix,
        owner: ownerMatrix,
        ml_cpu: mlCpuMatrix,
        plugin_sdk: pluginSdkMatrix,
        e2e: e2e.matrix,
      },
      e2e_required: e2e.required,
      e2e_reasons: e2e.reasons,
      expected_receipts: {
        vitest_shards: [1, 2, 3],
        pytest_shards: [0, 1, 2, 3],
        pytest_changed_tests: [],
        plugin_sdk_pythons: pluginSdkMatrix.include.map(({ python }) => python),
        plugin_sdk_js: true,
        e2e_suites: e2e.required.suites.map(({ suite }) => suite),
      },
    };
  }

  const domains = new Set();
  const unknownPaths = [];
  const highRiskWarnings = new Set();
  const reasons = [];
  const selectedOwners = new Set();
  const selectedMlCpu = new Set();
  const changedApiTests = new Set();

  let broadPr = false;
  let needsDocs = false;
  let needsLint = false;
  let needsFullLint = false;
  let needsWeb = false;
  let needsTui = false;
  let needsVitest = false;
  let needsPytest = false;
  let needsSchema = false;
  let needsScripts = false;
  let needsWorktree = false;
  let needsExamples = false;
  let needsSdk = false;
  let needsPluginSdk = false;
  let needsStorageAgent = false;
  let needsTrainingExecutor = false;
  let needsSmoke = false;
  let touchedE2e = false;
  let allOwners = false;
  let allMlCpu = false;

  if (!baseResolved) {
    broadPr = true;
    reasons.push("Base commit could not be resolved; enabling all PR-tier jobs conservatively.");
    highRiskWarnings.add("Base commit unresolvable; consider running manual tier=full.");
  } else if (normalizedPaths.length === 0) {
    broadPr = true;
    reasons.push("Empty diff; enabling all PR-tier jobs conservatively.");
  }

  for (const path of normalizedPaths) {
    for (const suite of registry.ml_cpu) {
      if (suite.paths.some((prefix) => path === prefix || path.startsWith(prefix))) {
        selectedMlCpu.add(suite.id);
        domains.add("ml-cpu");
        needsLint = true;
        needsFullLint = true;
      }
    }

    if (isCiRulePath(path)) {
      domains.add("ci-rules");
      broadPr = true;
      highRiskWarnings.add(
        `CI rules or sharding changed (${path}); consider running manual tier=full before merge.`,
      );
      continue;
    }

    if (
      path === "apps/api/openapi.snapshot.json" ||
      path === "apps/api/capability-registry.snapshot.json"
    ) {
      domains.add("contracts");
      needsLint = true;
      needsFullLint = true;
      needsSchema = true;
      needsWeb = true;
      needsTui = true;
      needsVitest = true;
      needsSdk = true;
      needsPluginSdk = true;
      highRiskWarnings.add(`Contract snapshot changed (${path}).`);
      continue;
    }

    if (path.startsWith("apps/tui/")) {
      domains.add("tui");
      needsLint = true;
      needsFullLint = true;
      needsTui = true;
      if (path === "apps/tui/package.json" || path === "apps/tui/nsh.json") {
        highRiskWarnings.add(`TUI manifest changed (${path}).`);
      }
      continue;
    }

    if (path.startsWith("packages/python-sdk/")) {
      domains.add("sdk");
      needsLint = true;
      needsFullLint = true;
      needsSdk = true;
      needsPluginSdk = true;
      continue;
    }

    if (path.startsWith("packages/plugin-sdk-python/")) {
      domains.add("plugin-sdk");
      needsLint = true;
      needsFullLint = true;
      needsPluginSdk = true;
      continue;
    }

    if (path.startsWith("packages/plugin-sdk-js/")) {
      domains.add("plugin-sdk");
      domains.add("web");
      needsLint = true;
      needsFullLint = true;
      needsPluginSdk = true;
      needsWeb = true;
      needsVitest = true;
      needsSmoke = true;
      continue;
    }

    if (isDocsPath(path)) {
      domains.add("docs");
      needsDocs = true;
      needsLint = true;
      continue;
    }

    if (path.startsWith("packages/server-core/")) {
      domains.add("owner-shared");
      allOwners = true;
      needsLint = true;
      needsFullLint = true;
      needsPytest = true;
      needsSchema = true;
      continue;
    }

    const matchedOwner = registry.owner_contracts.find(
      ({ directory }) => path === directory || path.startsWith(`${directory}/`),
    );
    if (matchedOwner) {
      const id = ownerEntryId(matchedOwner.directory);
      domains.add(`owner:${id}`);
      selectedOwners.add(id);
      needsLint = true;
      needsFullLint = true;
      continue;
    }

    if (path.startsWith("apps/storage-agent/") || path.startsWith("packages/site-storage/")) {
      domains.add("storage-agent");
      needsLint = true;
      needsFullLint = true;
      needsStorageAgent = true;
      if (path.startsWith("packages/site-storage/")) {
        needsPytest = true;
      }
      continue;
    }

    if (path.startsWith("apps/training-executor/")) {
      domains.add("training-executor");
      needsLint = true;
      needsFullLint = true;
      needsTrainingExecutor = true;
      continue;
    }

    if (path.startsWith("examples/ml-backend/")) {
      domains.add("ml-examples");
      needsLint = true;
      needsFullLint = true;
      needsExamples = true;
      continue;
    }

    if (path.startsWith("apps/web/e2e/")) {
      domains.add("e2e");
      needsLint = true;
      needsFullLint = true;
      if (path === "apps/web/e2e/layout/video-playback-overlay.spec.ts") {
        needsWeb = true;
      } else if (
        /^apps\/web\/e2e\/tests\/[A-Za-z0-9._-]+\.spec\.ts$/.test(path) ||
        path.startsWith("apps/web/e2e/browser-integration/")
      ) {
        touchedE2e = true;
        if (deletedSet.has(path)) {
          needsSmoke = true;
        }
      } else {
        touchedE2e = true;
        needsSmoke = true;
        highRiskWarnings.add(
          `Shared E2E harness changed (${path}); consider running manual tier=full.`,
        );
      }
      continue;
    }

    if (
      path.startsWith("apps/web/") ||
      path.startsWith("packages/api-types/") ||
      path.startsWith("packages/plugin-catalog/") ||
      WEB_ROOT_FILES.has(path) ||
      path.startsWith("patches/")
    ) {
      needsLint = true;
      needsFullLint = true;
      needsWeb = true;
      needsVitest = true;
      if (
        path.startsWith("packages/api-types/") ||
        path.startsWith("packages/plugin-catalog/") ||
        WEB_ROOT_FILES.has(path)
      ) {
        needsTui = true;
      }
      if (ISOLATED_WEB_TEST.test(path) && !WEB_TEST_SUPPORT.test(path)) {
        domains.add("web-unit-test");
      } else {
        domains.add("web");
        needsSmoke = true;
        if (
          path === "pnpm-lock.yaml" ||
          path === "package.json" ||
          path === "apps/web/package.json" ||
          path === "packages/api-types/package.json"
        ) {
          highRiskWarnings.add(`Frontend dependency manifest changed (${path}).`);
        }
      }
      continue;
    }

    if (path.startsWith("apps/api/tests/")) {
      domains.add("api-tests");
      needsLint = true;
      needsFullLint = true;
      needsPytest = true;
      const rel = path.slice("apps/api/".length);
      if (/^tests\/test_[^/]+\.py$/.test(rel) && !deletedSet.has(path)) {
        if (!CI_IGNORED_API_TESTS.has(rel)) {
          changedApiTests.add(rel);
        }
      } else if (!/^tests\/test_[^/]+\.py$/.test(rel)) {
        highRiskWarnings.add(
          `Shared API test support changed (${path}); consider running manual tier=full.`,
        );
      }
      continue;
    }

    if (path.startsWith("apps/api/")) {
      domains.add("api");
      needsLint = true;
      needsFullLint = true;
      needsSchema = true;
      needsPytest = true;
      needsSmoke = true;
      if (
        path.startsWith("apps/api/alembic/") ||
        path.startsWith("apps/api/app/core/security") ||
        path === "apps/api/app/deps.py" ||
        path.startsWith("apps/api/app/api/v1/auth") ||
        path === "apps/api/uv.lock" ||
        path === "apps/api/pyproject.toml"
      ) {
        highRiskWarnings.add(
          `High-risk API boundary changed (${path}); consider running manual tier=full.`,
        );
      }
      continue;
    }

    if (WORKTREE_SCRIPT_PATHS.some((pattern) => pattern.test(path))) {
      domains.add("worktree");
      needsLint = true;
      needsFullLint = true;
      needsScripts = true;
      needsWorktree = true;
      continue;
    }

    if (SCHEMA_SCRIPT_PATHS.some((pattern) => pattern.test(path))) {
      domains.add("schema-scripts");
      needsLint = true;
      needsFullLint = true;
      needsScripts = true;
      needsSchema = true;
      highRiskWarnings.add(`Migration or schema script changed (${path}).`);
      continue;
    }

    if (path.startsWith("scripts/checks/")) {
      domains.add("scripts");
      needsDocs = true;
      needsLint = true;
      needsFullLint = true;
      needsScripts = true;
      continue;
    }

    if (path.startsWith("scripts/")) {
      domains.add("scripts");
      needsLint = true;
      needsFullLint = true;
      needsScripts = true;
      continue;
    }

    if (isRuntimeConfigPath(path)) {
      domains.add("runtime-config");
      needsLint = true;
      needsFullLint = true;
      needsSmoke = true;
      highRiskWarnings.add(
        `Runtime or container configuration changed (${path}); consider running manual tier=full.`,
      );
      continue;
    }

    if (REPO_CONFIG_FILES.has(path)) {
      domains.add("repo-config");
      needsLint = true;
      needsFullLint = true;
      continue;
    }

    unknownPaths.push(path);
    domains.add("unknown");
    broadPr = true;
  }

  if (unknownPaths.length > 0) {
    reasons.push(
      `Unknown path(s) require conservative PR-tier fallback: ${unknownPaths.join(", ")}.`,
    );
    highRiskWarnings.add(
      `Unmapped path(s) (${unknownPaths.join(", ")}) triggered broad PR checks.`,
    );
  }

  if (broadPr) {
    needsDocs = true;
    needsLint = true;
    needsFullLint = true;
    needsWeb = true;
    needsTui = true;
    needsVitest = true;
    needsPytest = true;
    needsSchema = true;
    needsScripts = true;
    needsWorktree = true;
    needsExamples = true;
    needsSdk = true;
    needsPluginSdk = true;
    needsStorageAgent = true;
    needsTrainingExecutor = true;
    needsSmoke = true;
    allOwners = true;
    allMlCpu = true;
  }

  const docsOnly = !broadPr && domains.size === 1 && domains.has("docs");
  const testOnly =
    !broadPr &&
    domains.size > 0 &&
    [...domains].every((d) => d === "docs" || d === "web-unit-test" || d === "api-tests");

  const emptyClassification = docsOnly ? "docs-only" : testOnly ? "test-only" : "non-browser";
  const emptyReason = docsOnly
    ? "Docs-only change; no browser or application test suites required."
    : testOnly
      ? "Only isolated unit or API test files changed; browser E2E not required."
      : `Changed domains (${[...domains].sort().join(", ")}) do not touch browser runtime paths.`;

  const e2e =
    docsOnly || (testOnly && !touchedE2e)
      ? {
          matrix: { include: [] },
          required: {
            classification: emptyClassification,
            reason: emptyReason,
            suites: [],
          },
          suites: [],
          timelineLayout: false,
          reasons: [{ suite: "(none)", selected: false, because: emptyReason }],
        }
      : selectTieredE2E(normalizedPaths, {
          full: false,
          includeSmoke: needsSmoke,
          deletedPaths: normalizedDeleted,
          emptyClassification,
          emptyReason,
        });

  const runE2eSuites = e2e.matrix.include.length > 0;
  const runE2eBuild = runE2eSuites;
  const runTestS3 = needsPytest || needsWorktree || runE2eSuites;

  const ownerMatrix = buildOwnerMatrix(registry, allOwners ? null : selectedOwners);
  const mlCpuMatrix = buildMlCpuMatrix(registry, allMlCpu ? null : selectedMlCpu);
  const pluginSdkMatrix = buildPluginSdkMatrix(registry, needsPluginSdk);
  const pytestMatrix = needsPytest ? buildPytestMatrix(3) : { include: [] };
  const vitestMatrix = needsVitest ? { shard: [1, 2, 3] } : { shard: [] };
  const mode = broadPr ? "broad-pr" : docsOnly ? "docs-only" : "selective";

  if (reasons.length === 0) {
    reasons.push(
      docsOnly
        ? "Docs-only PR/push selection."
        : `Change-based PR-tier selection for domains: ${[...domains].sort().join(", ")}.`,
    );
  }

  const changedApiList = [...changedApiTests].sort();

  return {
    schema_version: 1,
    receipt,
    event: eventName,
    tier: "pr",
    mode,
    domains: [...domains].sort(),
    changed_paths: normalizedPaths,
    unknown_paths: unknownPaths,
    high_risk_warnings: [...highRiskWarnings].sort(),
    reasons,
    jobs: {
      docs: needsDocs,
      lint: needsLint || true,
      lint_scope: docsOnly ? "docs" : "full",
      web: needsWeb,
      tui: needsTui,
      vitest: needsVitest,
      test_s3: runTestS3,
      pytest: needsPytest,
      pytest_shard_count: needsPytest ? 3 : 0,
      pytest_mode: needsPytest ? "pr" : "none",
      backend_migration_checks: needsSchema,
      backend_script_tests: needsScripts,
      worktree_tests: needsWorktree,
      examples_pytest: needsExamples,
      python_sdk_pytest: needsSdk,
      plugin_sdk_pytest: needsPluginSdk,
      storage_agent_tests: needsStorageAgent,
      training_executor_tests: needsTrainingExecutor,
      owner_contract_tests: ownerMatrix.include.length > 0,
      ml_cpu: mlCpuMatrix.include.length > 0,
      e2e_build: runE2eBuild,
      e2e_suites: runE2eSuites,
      timeline_layout: needsWeb && (e2e.timelineLayout || broadPr),
    },
    matrices: {
      vitest: vitestMatrix,
      pytest: pytestMatrix,
      owner: ownerMatrix,
      ml_cpu: mlCpuMatrix,
      plugin_sdk: pluginSdkMatrix,
      e2e: e2e.matrix,
    },
    e2e_required: e2e.required,
    e2e_reasons: e2e.reasons,
    expected_receipts: {
      vitest_shards: needsVitest ? [1, 2, 3] : [],
      pytest_shards: needsPytest ? [0, 1, 2] : [],
      pytest_changed_tests: changedApiList,
      plugin_sdk_pythons: pluginSdkMatrix.include.map(({ python }) => python),
      plugin_sdk_js: needsPluginSdk,
      e2e_suites: e2e.required.suites.map(({ suite }) => suite),
    },
  };
}

function commitExists(ref, cwd) {
  if (!ref || ZERO_SHA.test(ref)) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function resolveRef(ref, cwd) {
  if (!ref || ZERO_SHA.test(ref)) return null;
  try {
    const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return FULL_SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function collectGitChanges({
  eventName,
  tier,
  baseRef,
  headRef = "HEAD",
  cwd = process.cwd(),
}) {
  if (eventName === "schedule" || (eventName === "workflow_dispatch" && tier === "full")) {
    return { baseResolved: true, baseSha: null, paths: [], deletedPaths: [] };
  }
  let resolvedBase = resolveRef(baseRef, cwd);
  if (!resolvedBase && eventName === "workflow_dispatch" && tier === "pr") {
    const headSha = resolveRef(headRef, cwd);
    for (const candidate of ["origin/dev", "dev"]) {
      if (!commitExists(candidate, cwd)) continue;
      try {
        const mergeBase = execFileSync("git", ["merge-base", candidate, headRef], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (FULL_SHA.test(mergeBase) && mergeBase !== headSha) {
          resolvedBase = mergeBase;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!resolvedBase) {
      resolvedBase = resolveRef(`${headRef}^`, cwd);
    }
  }
  if (!resolvedBase || !commitExists(headRef, cwd)) {
    return { baseResolved: false, baseSha: null, paths: [], deletedPaths: [] };
  }
  const raw = execFileSync(
    "git",
    ["diff", "--name-status", "-z", "--no-renames", resolvedBase, headRef, "--"],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const { paths, deletedPaths } = parseGitNameStatusZ(raw);
  return { baseResolved: true, baseSha: resolvedBase, paths, deletedPaths };
}

export function formatGithubOutputs(plan, planPath) {
  const j = plan.jobs;
  const pairs = [
    ["tier", plan.tier],
    ["mode", plan.mode],
    ["plan-path", planPath],
    ["run-docs", String(j.docs)],
    ["run-lint", String(j.lint)],
    ["lint-scope", j.lint_scope],
    ["run-web", String(j.web)],
    ["run-tui", String(j.tui)],
    ["run-vitest", String(j.vitest)],
    ["run-test-s3", String(j.test_s3)],
    ["run-pytest", String(j.pytest)],
    ["pytest-shard-count", String(j.pytest_shard_count)],
    ["pytest-mode", j.pytest_mode],
    ["pytest-changed-tests", plan.expected_receipts.pytest_changed_tests.join(",")],
    ["run-backend-migration-checks", String(j.backend_migration_checks)],
    ["run-backend-script-tests", String(j.backend_script_tests)],
    ["run-worktree-tests", String(j.worktree_tests)],
    ["run-examples-pytest", String(j.examples_pytest)],
    ["run-python-sdk-pytest", String(j.python_sdk_pytest)],
    ["run-plugin-sdk-pytest", String(j.plugin_sdk_pytest)],
    ["run-storage-agent-tests", String(j.storage_agent_tests)],
    ["run-training-executor-tests", String(j.training_executor_tests)],
    ["run-owner-contract-tests", String(j.owner_contract_tests)],
    ["run-ml-cpu", String(j.ml_cpu)],
    ["run-e2e-build", String(j.e2e_build)],
    ["run-e2e-suites", String(j.e2e_suites)],
    ["run-timeline-layout", String(j.timeline_layout)],
    ["vitest-matrix", JSON.stringify(plan.matrices.vitest)],
    ["pytest-matrix", JSON.stringify(plan.matrices.pytest)],
    ["owner-matrix", JSON.stringify(plan.matrices.owner)],
    ["ml-cpu-matrix", JSON.stringify(plan.matrices.ml_cpu)],
    ["plugin-sdk-matrix", JSON.stringify(plan.matrices.plugin_sdk)],
    ["e2e-matrix", JSON.stringify(plan.matrices.e2e)],
    ["e2e-required", JSON.stringify(plan.e2e_required)],
  ];
  return `${pairs.map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
}

export function formatStepSummary(plan) {
  const enabled = Object.entries(plan.jobs)
    .filter(([key, value]) => typeof value === "boolean" && value && key !== "timeline_layout")
    .map(([key]) => key);
  const lines = [
    `### CI Plan (${plan.tier} / ${plan.mode})`,
    "",
    `- Event: \`${plan.event}\``,
    `- Domains: ${plan.domains.map((d) => `\`${d}\``).join(", ") || "(none)"}`,
    `- Changed files: ${plan.changed_paths.length}`,
    `- Enabled jobs (${enabled.length}): ${enabled.map((name) => `\`${name}\``).join(", ")}`,
    `- Pytest: \`${plan.jobs.pytest_mode}\` (${plan.jobs.pytest_shard_count} shards)`,
    `- E2E suites (${plan.expected_receipts.e2e_suites.length}): ${plan.expected_receipts.e2e_suites.join(", ") || "(none)"}`,
  ];
  if (plan.expected_receipts.pytest_changed_tests.length > 0) {
    lines.push(
      `- Pulled-back API tests: ${plan.expected_receipts.pytest_changed_tests.map((p) => `\`${p}\``).join(", ")}`,
    );
  }
  if (plan.reasons.length > 0) {
    lines.push("", "**Selection reasons**", ...plan.reasons.map((r) => `- ${r}`));
  }
  if (plan.high_risk_warnings.length > 0) {
    lines.push(
      "",
      "> [!WARNING]",
      "> High-risk paths changed. Consider running `gh workflow run ci.yml --ref <branch> -f tier=full` before merging:",
      ...plan.high_risk_warnings.map((w) => `> - ${w}`),
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const options = {
    event: process.env.GITHUB_EVENT_NAME || "pull_request",
    tier: process.env.CI_TIER || "pr",
    base: "",
    head: "HEAD",
    receipt: process.env.CI_PLAN_RECEIPT || "",
    planOut: process.env.CI_PLAN_PATH || "ci-plan.json",
    summaryPath: process.env.GITHUB_STEP_SUMMARY || "",
    pathsFile: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--event") options.event = argv[++i];
    else if (arg === "--tier") options.tier = argv[++i];
    else if (arg === "--base") options.base = argv[++i];
    else if (arg === "--head") options.head = argv[++i];
    else if (arg === "--receipt") options.receipt = argv[++i];
    else if (arg === "--plan-out") options.planOut = argv[++i];
    else if (arg === "--summary") options.summaryPath = argv[++i];
    else if (arg === "--paths-file") options.pathsFile = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

export function cli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  let changeInfo;
  if (options.pathsFile) {
    const lines = readFileSync(options.pathsFile, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    changeInfo = { baseResolved: true, paths: lines, deletedPaths: [] };
  } else {
    changeInfo = collectGitChanges({
      eventName: options.event,
      tier: options.tier,
      baseRef: options.base,
      headRef: options.head,
    });
  }
  const plan = planCi({
    eventName: options.event,
    tier: options.tier,
    paths: changeInfo.paths,
    deletedPaths: changeInfo.deletedPaths,
    baseResolved: changeInfo.baseResolved,
    receipt: options.receipt,
  });
  writeFileSync(options.planOut, `${JSON.stringify(plan, null, 2)}\n`);
  process.stdout.write(formatGithubOutputs(plan, options.planOut));
  if (options.summaryPath) {
    appendFileSync(options.summaryPath, formatStepSummary(plan));
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = cli();
}

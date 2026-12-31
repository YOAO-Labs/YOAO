#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

const ARTIFACTS = [
  {
    inputs: [
      "apps/api/openapi.snapshot.json",
      "packages/api-types/openapi-ts.config.ts",
      "packages/api-types/package.json",
      "pnpm-lock.yaml",
    ],
    generated: "packages/api-types/src/generated/types.gen.ts",
  },
  {
    inputs: [
      "apps/api/capability-registry.snapshot.json",
      "apps/web/scripts/gen-capability-vocab.mjs",
    ],
    generated: "apps/web/src/api/generated/capabilityVocab.gen.ts",
  },
];

function runCodegen() {
  const result = spawnSync("pnpm", ["codegen"], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: true,
  });
  process.exit(result.status ?? 1);
}

if (process.env.OPENAPI_URL) {
  console.log("[codegen-if-changed] OPENAPI_URL set, regenerating");
  runCodegen();
}

for (const { inputs, generated } of ARTIFACTS) {
  const output = resolve(repoRoot, generated);
  if (!existsSync(output)) {
    console.log(`[codegen-if-changed] missing ${generated}, regenerating`);
    runCodegen();
  }

  const generatedTime = statSync(output).mtimeMs;
  for (const input of inputs) {
    const source = resolve(repoRoot, input);
    if (!existsSync(source) || statSync(source).mtimeMs > generatedTime) {
      console.log(`[codegen-if-changed] ${input} stale or missing, regenerating`);
      runCodegen();
    }
  }
}

console.log("[codegen-if-changed] generated artifacts up to date");

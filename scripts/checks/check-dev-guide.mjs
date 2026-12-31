#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

export const DEFAULT_MAX_LINES = 100;
export const DEFAULT_MAX_BYTES = 8192;

export function checkDevGuide(
  content,
  { maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES } = {},
) {
  const trimmed = content.trimEnd();
  const lines = trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(content, "utf8");
  const violations = [];
  if (lines > maxLines) {
    violations.push(`lines ${lines} > limit ${maxLines}`);
  }
  if (bytes > maxBytes) {
    violations.push(`bytes ${bytes} > limit ${maxBytes}`);
  }
  return {
    ok: violations.length === 0,
    lines,
    bytes,
    maxLines,
    maxBytes,
    violations,
  };
}

function parsePositiveInt(flag, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid value for ${flag}: ${raw}`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    file: resolve(repoRoot, "DEV.md"),
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--file") {
      opts.file = resolve(process.cwd(), argv[(i += 1)]);
    } else if (arg === "--max-lines") {
      opts.maxLines = parsePositiveInt("--max-lines", argv[(i += 1)]);
    } else if (arg === "--max-bytes") {
      opts.maxBytes = parsePositiveInt("--max-bytes", argv[(i += 1)]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const content = readFileSync(opts.file, "utf8");
  const result = checkDevGuide(content, opts);
  const label = relative(repoRoot, opts.file) || opts.file;
  if (!result.ok) {
    console.error(
      `[error] ${label} exceeds budget (${result.violations.join("; ")}). Move long guides to YOAO-Labs/YOAO-Docs, owning app/directory README.md, or docs/ci/ and keep ${label} as a short command quick-reference.`,
    );
    process.exit(1);
  }
  console.log(
    `DEV.md budget OK: ${result.lines}/${result.maxLines} lines, ${result.bytes}/${result.maxBytes} bytes`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "../..");
const PROPER_NOUNS = new Set(["Claude", "Code", "Python", "Playwright", "VitePress", "MinIO"]);
const RE_FILE = /^(?:ci|[a-z0-9]+(?:-[a-z0-9]+)+)\.yml$/;
const RE_MATRIX_ID = /(^| )\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}(?= |$)/;
const isAcronym = (word) => /^[A-Z][A-Z0-9]{1,4}$/.test(word);

function checkWord(word, index) {
  if (isAcronym(word) || PROPER_NOUNS.has(word) || /^\d+$/.test(word)) return null;
  const lower = word.toLowerCase();
  const capitalized = word[0] === word[0].toUpperCase() && word.slice(1) === lower.slice(1);
  if (capitalized) return index === 0 ? null : `"${word}" should be lowercase in sentence case`;
  if (word === lower) return index === 0 ? `first word "${word}" must start uppercase` : null;
  return `"${word}" has mixed casing`;
}

function scalar(raw) {
  const match = raw.match(/^(?:"([^"\\]*)"|'((?:[^']|'')*)'|([^'"#][^#]*?))(?:\s+#.*)?\s*$/);
  return match ? (match[1] ?? match[2]?.replaceAll("''", "'") ?? match[3]).trim() : "";
}

export function checkWorkflows(files) {
  const findings = [];
  const seen = new Map();
  const localCalls = new Map();
  for (const { file, text } of files) {
    const path = `.github/workflows/${file}`;
    const report = (line, msg) => findings.push({ path, line, msg });
    const sentence = (name, line, maxLength) => {
      if (name.length > maxLength) report(line, `name must be at most ${maxLength} characters`);
      if (!/^[A-Za-z][A-Za-z0-9-]*(?: (?:[A-Za-z][A-Za-z0-9-]*|[0-9]+))*$/.test(name)) {
        report(line, "name must be static words in sentence case");
        return;
      }
      name.split(" ").forEach((word, i) => {
        const msg = checkWord(word, i);
        if (msg) report(line, msg);
      });
    };
    if (!RE_FILE.test(file)) report(1, "file name should be `<domain>-<action>.yml` (or ci.yml)");
    const lines = text.split(/\r?\n/);
    const top = lines.findIndex((line) => /^name:/.test(line));
    const workflowName = top < 0 ? "" : scalar(lines[top].slice(5).trim());
    if (top < 0) report(1, "missing top-level `name:`");
    else sentence(workflowName, top + 1, 20);

    const start = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
    if (start < 0) {
      report(1, "missing block-style `jobs:` mapping");
      continue;
    }
    let job = null;
    let count = 0;
    let inStrategy = false;
    const finish = () => {
      if (!job) return;
      if (!job.name) {
        report(job.line, `job "${job.id}" must set an explicit name`);
        return;
      }
      const { name, line } = job.name;
      const matrixId = RE_MATRIX_ID.test(name);
      if (job.matrix && !matrixId) {
        report(line, "matrix job name must contain a short `${{ matrix.<key> }}` ID");
      } else if (!job.matrix && matrixId) {
        report(line, "matrix ID expression requires a matrix job");
      }
      const staticName = name.replace(RE_MATRIX_ID, "").trim();
      sentence(staticName, line, 24);
      if (
        workflowName &&
        (staticName === workflowName || staticName.startsWith(`${workflowName} `))
      ) {
        report(line, "job name must omit the workflow name prefix");
      }
      if (!name) return;
      const template = name.replace(RE_MATRIX_ID, "$1${{ matrix.$2 }}");
      if (seen.has(template))
        report(line, `duplicate job name "${template}"; already used at ${seen.get(template)}`);
      else seen.set(template, `${path}:${line}`);
    };
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      if (/^\S/.test(line)) break;
      const key = line.match(/^  ([A-Za-z_][A-Za-z0-9_-]*):\s*(?:#.*)?$/);
      if (key) {
        finish();
        job = { id: key[1], line: i + 1, name: null, matrix: false };
        inStrategy = false;
        count++;
        continue;
      }
      if (!job || !/^ {4,}\S/.test(line)) {
        report(i + 1, "use block-style jobs with two-space keys and four-space properties");
        continue;
      }
      const property = line.match(/^ {4}(\S+?)\s*:\s*(.*)$/);
      if (property) {
        const field = scalar(property[1]);
        inStrategy = field === "strategy";
        if (inStrategy && !/^(?:#.*)?$/.test(property[2])) {
          report(i + 1, "use a block-style strategy mapping");
        }
        if (field === "name") {
          if (job.name) report(i + 1, `job "${job.id}" has duplicate name properties`);
          job.name = { name: scalar(property[2]), line: i + 1 };
        }
        if (field === "uses") {
          if (file === "ci.yml") {
            report(i + 1, "CI jobs must run inline to keep check names at two levels");
          }
          const callee = scalar(property[2]).match(
            /^\.\/\.github\/workflows\/([^/]+\.ya?ml)$/,
          )?.[1];
          if (callee) {
            if (!localCalls.has(callee)) localCalls.set(callee, new Map());
            localCalls.get(callee).set(path, i + 1);
          }
        }
      } else if (inStrategy && /^ {5,}(?:matrix|"matrix"|'matrix')\s*:/.test(line)) {
        job.matrix = true;
      }
    }
    finish();
    if (!count) report(start + 1, "jobs must contain block-style job entries");
  }
  for (const [callee, callers] of localCalls) {
    if (callers.size !== 1) continue;
    const [[path, line]] = callers;
    findings.push({
      path,
      line,
      msg: `inline \`${callee}\` because it has only one calling workflow`,
    });
  }
  return findings;
}

export function main(args = process.argv.slice(2)) {
  const strict = args.includes("--strict");
  const workflowsDir = join(repoRoot, ".github", "workflows");
  const files = readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(join(workflowsDir, file), "utf8") }));
  const findings = checkWorkflows(files);
  for (const f of findings) {
    process.stdout.write(
      `::${strict ? "error" : "warning"} file=${f.path},line=${f.line}::workflow naming: ${f.msg}\n`,
    );
  }
  process.stdout.write(
    findings.length
      ? `Workflow 命名检查: 发现 ${findings.length} 处问题。\n`
      : "Workflow 命名检查: 全部合规。\n",
  );
  return strict && findings.length > 0 ? 1 : 0;
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === scriptPath
) {
  process.exitCode = main();
}

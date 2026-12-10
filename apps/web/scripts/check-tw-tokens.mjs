#!/usr/bin/env node

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SCAN_DIR = join(ROOT, "src");
const CI = !!process.env.GITHUB_ACTIONS;

const SEMANTIC_HUES = [
  "sky",
  "emerald",
  "violet",
  "amber",
  "rose",
  "red",
  "green",
  "blue",
  "yellow",
  "orange",
  "purple",
  "indigo",
  "teal",
  "cyan",
];

function walkSourceFiles(dir, predicate, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) {
      if (name === "node_modules" || name === "dist" || name === "coverage") continue;
      walkSourceFiles(p, predicate, out);
    } else if (s.isFile() && predicate(name)) {
      out.push(p);
    }
  }
  return out;
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

function extractClassNameChunks(text) {
  const chunks = [];
  const re = /className\s*=\s*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    let i = m.index + m[0].length;
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < text.length && text[j] !== quote) {
        if (text[j] === "\\") j++;
        j++;
      }
      chunks.push({ value: text.slice(i + 1, j), index: i + 1, isLiteral: true });
      re.lastIndex = j + 1;
    } else if (ch === "{") {
      let depth = 0;
      let j = i;
      for (; j < text.length; j++) {
        const c = text[j];
        if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) break;
        }
      }
      chunks.push({ value: text.slice(i + 1, j), index: i + 1, isLiteral: false });
      re.lastIndex = j + 1;
    }
  }
  return chunks;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

const BARE_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|color)\s*\(/;
const ARBITRARY_COLOR_RE =
  /\b(?:bg|text|border|ring|ring-offset|fill|stroke|from|via|to|outline|shadow|decoration|caret|accent|divide)-\[\s*(#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|color)\s*\(|var\(--)/;
const STATUS_CLASS_BY_HUE = {
  rose: "danger",
  amber: "caution",
  emerald: "positive",
  violet: "info",
  sky: "info-alt",
};
const STATUS_TEXT_RE = new RegExp(
  `\\b(?:[a-z-]+:)*!?text-(${Object.keys(STATUS_CLASS_BY_HUE).join("|")})-600(?:/[0-9]+)?!?\\b`,
  "g",
);
const STATUS_SOFT_BG_RE = new RegExp(
  `\\b(?:[a-z-]+:)*!?bg-(${Object.keys(STATUS_CLASS_BY_HUE).join("|")})-500/10!?\\b`,
  "g",
);
const ARBITRARY_TEXT_SIZE_RE = /(?:^|[\s"'`])((?:[^\s"'`]+:)*!?text-\[[0-9.]+px\]!?)(?=$|[\s"'`])/g;
const WORKBENCH_SOURCE_RE = /^src\/(?:pages\/Workbench|components\/workbench)\//;
const NONSTANDARD_TEXT_SIZE_RE =
  /(?<![\w-])text-(?:(?:3xs|micro|2xs|ui|base|md|lg|xl|[2-9]xl|stat|control-xl)(?![\w-])|\[(?:length:|size:|(?:\d*\.)?\d+(?:%|[a-z]+)|(?:calc|min|max|clamp)\()[^\]\s]*\]|\((?:length|size):[^)\s]+\))/g;
const UI_FONT_SIZE = String.raw`(?:inherit|1em|var\(--sc-text-(?:xs|sm|heading)\))`;
const CSS_FONT_SIZE_RE = new RegExp(
  String.raw`^(?:${UI_FONT_SIZE}|var\(--sc-workbench-(?:meta|body|title),\s*${UI_FONT_SIZE}\))(?:\s*!important)?$`,
);
const DISALLOWED_FONT_WEIGHT_RE =
  /(?:^|[\s"'`])((?:[^\s"'`]+:)*!?font-(?:thin|extralight|light|bold|extrabold|black)!?)(?=$|[\s"'`])/g;
const UNDEFINED_MONO_CLASS_RE = /(?:^|\s)((?:[^\s]+:)*!?mono!?)(?=$|\s)/g;
const STATIC_FONT_MONO_TAG_RE =
  /<([a-zA-Z][\w.-]*)\b[^>]*\bclassName\s*=\s*"([^"]*\bfont-mono\b[^"]*)"[^>]*>([^<]*)</g;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const PILL_RELAXED_LEADING_RE = /(?:^|\s)(leading-(?:relaxed|normal|loose|\[[^\]]+\]))(?=$|\s)/;
const RAW_Z_INDEX_RE =
  /(?:^|[\s"'`])((?:[^\s"'`]+:)*!?z-(?:\[[0-9]+\]|[1-9][0-9]*)!?)(?=$|[\s"'`])/g;
const SHADCN_CSS = "src/styles/shadcn.css";
const ALLOWED_SHADCN_TAILWIND_PALETTE_RE =
  /^--color-(rose|amber|emerald|violet|sky)-(400|500|600)$/;
const AUTH_LAYOUT_RE = /^src\/pages\/(?:Login|Register|Unauthorized)\//;
const OVERSIZED_PAD_RE =
  /(?:^|[\s"'`])((?:[^\s"'`]+:)*!?(?:p-(?:[6-9]|[1-9]\d+)(?:\.\d+)?|px-(?:[6-9]|[1-9]\d+)(?:\.\d+)?|py-(?:[8-9]|[1-9]\d+)(?:\.\d+)?|(?:sm:|md:|lg:)py-7(?:\.\d+)?)!?)(?=$|[\s"'`])/g;
const CSS_OVERSIZED_PADDING_RE =
  /^\s*padding\s*:([^;{}]*\b(?:2[4-9]|[3-9]\d|\d{3,})px\b[^;{}]*);/gm;
const STRING_LITERAL_RE = /"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g;

function extractStringLiterals(expr) {
  const literals = [];
  for (const match of expr.matchAll(STRING_LITERAL_RE)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    const cleaned = raw.replace(/\$\{[^}]*\}/g, " ");
    literals.push(cleaned);
  }
  return literals;
}

function checkChunk(value, isLiteral) {
  const issues = [];

  if (BARE_COLOR_RE.test(value)) {
    const hit = value.match(BARE_COLOR_RE);
    issues.push({ kind: "bare-color", detail: hit[0].trim() });
  }
  if (ARBITRARY_COLOR_RE.test(value)) {
    const hit = value.match(ARBITRARY_COLOR_RE);
    issues.push({ kind: "arbitrary-color", detail: hit[0].trim() });
  }

  const hueRe = new RegExp(`\\b(!)?(text|bg|border)-(${SEMANTIC_HUES.join("|")})-600\\b`, "g");
  let hm;
  while ((hm = hueRe.exec(value)) !== null) {
    const [, , prefix, hue] = hm;
    const darkRe = new RegExp(`dark:[a-z!:-]*${prefix}-${hue}-400\\b`);
    if (!darkRe.test(value)) {
      issues.push({
        kind: "dark-pair",
        detail: `${prefix}-${hue}-600 缺 dark:${prefix}-${hue}-400`,
      });
    }
  }

  for (const match of value.matchAll(DISALLOWED_FONT_WEIGHT_RE)) {
    issues.push({
      kind: "font-weight",
      detail: `${match[1]} 超出字重规范，请使用 font-normal / font-medium / font-semibold (400/500/600)`,
    });
  }

  const classTexts = isLiteral ? [value] : extractStringLiterals(value);
  for (const text of classTexts) {
    for (const match of text.matchAll(UNDEFINED_MONO_CLASS_RE)) {
      issues.push({
        kind: "undefined-mono-class",
        detail: `${match[1]} 不是已定义的样式类，请改用 font-mono（纯 ASCII）或 tabular-nums（数值/中文混排）`,
      });
    }
  }

  return issues;
}

function checkStatusSemanticHints(value) {
  const hints = [];

  for (const match of value.matchAll(STATUS_TEXT_RE)) {
    const hue = match[1];
    hints.push({
      kind: "status-color",
      detail: `${match[0]} 可替换为 text-status-${STATUS_CLASS_BY_HUE[hue]}`,
    });
  }
  for (const match of value.matchAll(STATUS_SOFT_BG_RE)) {
    const hue = match[1];
    hints.push({
      kind: "status-color",
      detail: `${match[0]} 可替换为 bg-status-${STATUS_CLASS_BY_HUE[hue]}-soft`,
    });
  }

  return hints;
}

function checkScaleSemanticHints(value) {
  const hints = [];

  for (const match of value.matchAll(ARBITRARY_TEXT_SIZE_RE)) {
    hints.push({
      kind: "font-scale",
      detail: `${match[1]} 可替换为 text-2xs/text-xs/text-sm 或命名字号 token`,
    });
  }
  for (const match of value.matchAll(RAW_Z_INDEX_RE)) {
    hints.push({
      kind: "z-scale",
      detail: `${match[1]} 可替换为语义 z-* utility`,
    });
  }

  return hints;
}

function checkTypography(text, file) {
  if (file === SHADCN_CSS || WORKBENCH_SOURCE_RE.test(file)) return [];

  const matches = [...text.matchAll(NONSTANDARD_TEXT_SIZE_RE)];
  if (file.endsWith(".css")) {
    for (const match of text.matchAll(/(?<![\w-])font-size:\s*([^;{}]+)/g)) {
      if (!CSS_FONT_SIZE_RE.test(match[1].trim())) matches.push(match);
    }
  } else {
    for (const match of text.matchAll(/\bfontSize:\s*(?:\d+(?:\.\d+)?|["']([^"']+)["'])/g)) {
      if (!CSS_FONT_SIZE_RE.test(match[1] ?? "")) matches.push(match);
    }
  }

  return matches.map((match) => ({
    file,
    line: lineOf(text, match.index),
    kind: "font-scale",
    detail: `${match[0].trim()} 请使用 text-xs / text-sm / text-heading 或对应的 --sc-text-* token`,
  }));
}

function checkSpacingRules(text, file) {
  const findings = [];

  if (!AUTH_LAYOUT_RE.test(file)) {
    for (const match of text.matchAll(OVERSIZED_PAD_RE)) {
      findings.push({
        file,
        line: lineOf(text, match.index),
        kind: "container-padding",
        detail: `${match[1]} 超出容器内边距规范，请使用 --sc-pad-shell / box / panel / page / empty token`,
      });
    }
  }

  for (const match of text.matchAll(STRING_LITERAL_RE)) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    const isInteractiveControl = /\b(?:cursor-pointer|appearance-none|inline-flex)\b/.test(value);
    if (
      isInteractiveControl &&
      /(?:^|\s)text-sm(?=$|\s)/.test(value) &&
      /(?:^|\s)py-(?:1\.5|2)(?=$|\s)/.test(value) &&
      /\b(?:border|bg-card|rounded-md|rounded-sm|rounded)\b/.test(value) &&
      !/(?:^|\s)(?:(?:min-)?h-\S+|leading-none|flex-col|flex-wrap|resize-y)(?=$|\s)/.test(value)
    ) {
      findings.push({
        file,
        line: lineOf(text, match.index),
        kind: "control-line-height",
        detail:
          "单行控件同时使用 text-sm 与 py-1.5/py-2 且未设 h-(--sc-ctrl-h-*) 或 leading-none，会导致正文行高撑高控件",
      });
    }

    const isCompactPill =
      /(?:^|\s)rounded-full(?=$|\s)/.test(value) &&
      /(?:^|\s)(?:inline-flex|flex)(?=$|\s)/.test(value) &&
      /(?:^|\s)text-(?:2xs|xs|sm)(?=$|\s)/.test(value) &&
      !/(?:^|\s)(?:flex-col|flex-wrap|whitespace-normal)(?=$|\s)/.test(value);
    if (isCompactPill) {
      const relaxed = value.match(PILL_RELAXED_LEADING_RE);
      const hasFixedOrNone = /(?:^|\s)(?:leading-none|(?:min-)?h-\S+|size-\S+)(?=$|\s)/.test(value);
      const hasCompactPad = /(?:^|\s)py-(?:px|0\.5|1)(?=$|\s)/.test(value);
      if (relaxed) {
        findings.push({
          file,
          line: lineOf(text, match.index),
          kind: "pill-line-height",
          detail: `单行胶囊使用了 ${relaxed[1]}，请改为 leading-none 或显式高度以对齐中英基线`,
        });
      } else if (hasCompactPad && !hasFixedOrNone) {
        findings.push({
          file,
          line: lineOf(text, match.index),
          kind: "pill-line-height",
          detail: "单行胶囊未设 leading-none 或显式高度 h-*，会继承正文行高导致中英混排偏移",
        });
      }
    }
  }

  for (const match of text.matchAll(STATIC_FONT_MONO_TAG_RE)) {
    const body = match[3] ?? "";
    if (CJK_CHAR_RE.test(body)) {
      findings.push({
        file,
        line: lineOf(text, match.index),
        kind: "cjk-in-mono",
        detail:
          "font-mono 仅用于纯 ASCII，含中文文案请改用 font-sans tabular-nums 或按条件挂 font-mono",
      });
    }
  }

  return findings;
}

function checkCss() {
  const files = walkSourceFiles(SCAN_DIR, (name) => name.endsWith(".css"));
  const usages = [];

  for (const file of files) {
    const filePath = relative(ROOT, file).replaceAll(sep, "/");
    const text = stripComments(readFileSync(file, "utf8"));
    usages.push(...checkTypography(text, filePath));
    if (!AUTH_LAYOUT_RE.test(filePath) && !filePath.startsWith("src/styles/")) {
      for (const match of text.matchAll(CSS_OVERSIZED_PADDING_RE)) {
        usages.push({
          kind: "container-padding",
          detail: `padding:${match[1]} 超出容器内边距规范，请改用 var(--sc-pad-*) token`,
          file: filePath,
          line: lineOf(text, match.index),
        });
      }
    }
    for (const match of text.matchAll(/var\(\s*(--color-[a-z0-9-]+)/g)) {
      if (filePath === SHADCN_CSS && ALLOWED_SHADCN_TAILWIND_PALETTE_RE.test(match[1])) {
        continue;
      }
      usages.push({
        kind: "legacy-css-token",
        detail: `${match[1]} is a legacy CSS token; use --sc-* in CSS`,
        file: filePath,
        line: lineOf(text, match.index),
      });
    }
  }

  return usages;
}

function main() {
  const files = walkSourceFiles(
    SCAN_DIR,
    (name) => /\.[jt]sx?$/.test(name) && !name.includes(".test."),
  );
  const findings = [];
  const warnings = [];

  for (const file of files) {
    const filePath = relative(ROOT, file).replaceAll(sep, "/");
    const text = stripComments(readFileSync(file, "utf8"));
    findings.push(...checkTypography(text, filePath));
    findings.push(...checkSpacingRules(text, filePath));
    if (!file.endsWith(".tsx")) continue;
    for (const { value, index, isLiteral } of extractClassNameChunks(text)) {
      const issues = checkChunk(value, isLiteral);
      for (const issue of issues) {
        findings.push({
          file: filePath,
          line: lineOf(text, index),
          ...issue,
        });
      }
      for (const warning of checkStatusSemanticHints(value)) {
        warnings.push({
          file: filePath,
          line: lineOf(text, index),
          ...warning,
        });
      }
      for (const warning of checkScaleSemanticHints(value)) {
        warnings.push({
          file: filePath,
          line: lineOf(text, index),
          ...warning,
        });
      }
    }
  }
  findings.push(...checkCss());

  if (findings.length === 0) {
    printWarnings(warnings);
    console.log(
      "✓ check-tw-tokens: className 无裸色 / 任意色值，字号、字重与间距符合规范，CSS 无旧 --color-* 引用。",
    );
    process.exit(0);
  }

  const byKind = {};
  for (const f of findings) (byKind[f.kind] ??= []).push(f);

  const KIND_LABEL = {
    "bare-color": "裸色字面 (#hex / rgb / oklch) 写进 className",
    "arbitrary-color": "Tailwind 任意色值 util-[...] (绕过 token / 调色板)",
    "dark-pair": "语义色缺暗色配对 (设计规范 §2.2)",
    "font-scale": "非 Workbench 界面超出字号规范",
    "font-weight": "字重超出 400 / 500 / 600 规范",
    "legacy-css-token": "CSS 引用了旧 --color-* token",
    "container-padding": "容器内边距超出 --sc-pad-* 分层规范",
    "control-line-height": "单行控件叠加正文行高与 py-* 导致高度虚胖",
    "pill-line-height": "单行胶囊/徽章行高不规范导致中英混排偏移",
    "undefined-mono-class": "使用了未定义的裸 mono 类名",
    "cjk-in-mono": "中文文本直接落入 font-mono",
  };

  printWarnings(warnings);
  console.warn(`✗ check-tw-tokens (blocking): ${findings.length} 处违反样式规范\n`);
  for (const kind of [
    "bare-color",
    "arbitrary-color",
    "dark-pair",
    "font-scale",
    "font-weight",
    "legacy-css-token",
    "container-padding",
    "control-line-height",
    "pill-line-height",
    "undefined-mono-class",
    "cjk-in-mono",
  ]) {
    const list = byKind[kind];
    if (!list?.length) continue;
    console.warn(`▶ ${kind} (${list.length}): ${KIND_LABEL[kind]}`);
    for (const f of list) {
      console.warn(`  ${f.file}:${f.line}  ${f.detail}`);
      if (CI) {
        const msg = `[check-tw-tokens] ${KIND_LABEL[kind]}: ${f.detail}`;
        console.log(`::warning file=apps/web/${f.file},line=${f.line}::${msg}`);
      }
    }
    console.warn("");
  }

  console.warn(
    "修复指引: 中性色走 --sc-* (bg-background/text-foreground/border-border), " +
      "语义彩色走固定调色板 + 柔底 /10 + dark:提亮. 见设计规范 §2.2/§2.4. ",
  );
  process.exit(1);
}

function printWarnings(warnings) {
  if (warnings.length === 0) return;

  const WARNING_KIND_LABEL = {
    "status-color": "状态色应走 text-status-* / bg-status-*-soft",
    "font-scale": "任意字号应走紧凑字号 scale",
    "z-scale": "z-index 应走语义 z-* utility",
  };

  console.warn(`⚠ check-tw-tokens (warning): ${warnings.length} 处样式可继续语义化\n`);
  for (const f of warnings) {
    console.warn(`  ${f.file}:${f.line}  ${f.detail}`);
    if (CI) {
      const msg = `[check-tw-tokens] ${WARNING_KIND_LABEL[f.kind] ?? "样式可语义化"}: ${f.detail}`;
      console.log(`::warning file=apps/web/${f.file},line=${f.line}::${msg}`);
    }
  }
  console.warn("");
}

main();

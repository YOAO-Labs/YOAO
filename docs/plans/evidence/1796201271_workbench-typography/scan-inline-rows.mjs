import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../../../../apps/web/", import.meta.url));
const ts = createRequire(join(web, "package.json"))("typescript");
const src = join(web, "src");
const theme = readFileSync(join(src, "styles/shadcn.css"), "utf8");
const cssBlock = (text, selector) => text.split(`${selector} {`)[1]?.split("}")[0] ?? "";
const properties = (block) =>
  Object.fromEntries(
    [...block.matchAll(/([\w-]+):\s*([^;{}]+);/g)].map(([, k, v]) => [k, v.trim()]),
  );
const base = {
  ...properties(cssBlock(theme, "@theme inline")),
  ...properties(cssBlock(theme, ":root")),
};
const workbench = { ...base, ...properties(cssBlock(theme, '[data-density="workbench"]')) };
const cssCache = new Map();
function cssModule(path) {
  if (!cssCache.has(path)) {
    const css = readFileSync(path, "utf8");
    cssCache.set(
      path,
      Object.fromEntries(
        [...css.matchAll(/^\.([\w-]+)\s*\{([^{}]*)\}/gm)].map(([, k, rules]) => [
          k,
          properties(rules),
        ]),
      ),
    );
  }
  return cssCache.get(path);
}
function pixels(value, vars, size) {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?px$/.test(value)) return parseFloat(value);
  if (/^\d*\.?\d+rem$/.test(value)) return 16 * parseFloat(value);
  if (/^\d*\.?\d+$/.test(value)) return size === undefined ? undefined : size * Number(value);
  const ref = /^var\((--[\w-]+)(?:,\s*([^()]+))?\)$/.exec(value);
  if (ref) return pixels(vars[ref[1]] ?? ref[2], vars, size);
}
const inline = /^(span|strong|b|em|i|code|kbd|small|a|label|button|output)$/;
function scan(file, source, vars) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const modules = new Map();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause?.name) continue;
    const name = statement.moduleSpecifier.text;
    if (name.endsWith(".module.css"))
      modules.set(
        statement.importClause.name.text,
        cssModule(name.startsWith("@/") ? join(src, name.slice(2)) : resolve(dirname(file), name)),
      );
  }
  const facts = new Map();
  function layout(node) {
    if (facts.has(node)) return facts.get(node);
    const tag = node.openingElement.tagName.getText(tree);
    const attr = node.openingElement.attributes.properties.find(
      (a) => a.name?.text === "className",
    )?.initializer;
    const expr = attr && ts.isJsxExpression(attr) ? attr.expression : attr;
    const args = expr && ts.isCallExpression(expr) ? expr.arguments : [expr];
    const tokens = new Set();
    const css = {};
    for (const arg of args) {
      if (!arg) continue;
      const literals = ts.isStringLiteralLike(arg)
        ? [arg.text]
        : ts.isTemplateExpression(arg)
          ? [arg.head.text, ...arg.templateSpans.map((s) => s.literal.text)]
          : [];
      for (const literal of literals) for (const t of literal.split(/\s+/)) tokens.add(t);
      if (ts.isPropertyAccessExpression(arg))
        Object.assign(css, modules.get(arg.expression.getText(tree))?.[arg.name.text]);
    }
    const sizes = [...tokens];
    const densitySize =
      vars === workbench &&
      sizes.find((t) => t.startsWith("workbench:text-") && vars[`--${t.slice(10)}`]);
    const sizeToken = densitySize
      ? densitySize.slice(10)
      : sizes.find((t) => t.startsWith("text-") && vars[`--${t}`]);
    const leading = [...tokens].find((t) => t.startsWith("leading-"))?.slice(8);
    const stack =
      tokens.has("flex-col") ||
      tokens.has("flex-col-reverse") ||
      css["flex-direction"]?.startsWith("column");
    const row =
      tag === "tr" ||
      (!stack &&
        (tokens.has("flex") || tokens.has("inline-flex") || /^(inline-)?flex$/.test(css.display)));
    const skip =
      tokens.has("sr-only") ||
      tokens.has("hidden") ||
      tokens.has("invisible") ||
      tokens.has("absolute") ||
      css.display === "none" ||
      css.position === "absolute";
    const result = {
      tag,
      row,
      skip,
      stack,
      size: sizeToken ? vars[`--${sizeToken}`] : css["font-size"],
      height: leading
        ? ({ none: "1", tight: "1.25", snug: "1.375", normal: "1.5", relaxed: "1.625", loose: "2" }[
            leading
          ] ?? (/^\d+(\.\d+)?$/.test(leading) ? `${Number(leading) * 4}px` : undefined))
        : sizeToken
          ? vars[`--${sizeToken}--line-height`]
          : css["line-height"],
    };
    facts.set(node, result);
    return result;
  }
  function metric(node, parent) {
    const f = layout(node);
    const size = f.size ? pixels(f.size, vars) : parent.size;
    return { size, height: f.height ? pixels(f.height, vars, size) : parent.height };
  }
  function label(child) {
    if (ts.isJsxText(child)) return child.text.trim();
    if (!ts.isJsxExpression(child) || !child.expression) return "";
    const e = child.expression;
    if (ts.isStringLiteralLike(e)) return e.text.trim();
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return `{${e.getText(tree)}}`;
    return "";
  }
  function content(child, style, direct) {
    if (!ts.isJsxElement(child)) {
      const text = label(child);
      return text ? [{ text, ...style }] : [];
    }
    const f = layout(child);
    if (
      f.skip ||
      f.stack ||
      !/^[a-z]/.test(f.tag) ||
      f.tag === "svg" ||
      (!direct && !inline.test(f.tag))
    )
      return [];
    const next = metric(child, style);
    return child.children.flatMap((n) =>
      ts.isJsxElement(n) && !inline.test(f.tag) ? [] : content(n, next, false),
    );
  }
  const found = [];
  let rows = 0;
  function visit(node, inherited = {}) {
    if (!ts.isJsxElement(node)) {
      ts.forEachChild(node, (child) => visit(child, inherited));
      return;
    }
    const f = layout(node);
    const style = metric(node, inherited);
    if (f.skip) return;
    if (f.row) {
      rows++;
      const groups = node.children
        .map((child) => content(child, style, true))
        .filter((group) => group.length);
      const different = (a, b, key) =>
        a[key] !== undefined && b[key] !== undefined && a[key] !== b[key];
      if (
        groups.some((g, i) =>
          groups
            .slice(i + 1)
            .some((h) =>
              g.some((a) => h.some((b) => different(a, b, "size") || different(a, b, "height"))),
            ),
        )
      ) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
        found.push({
          line,
          samples: groups.map((g) =>
            g.map((t) => `${t.text} [${t.size ?? "?"}/${t.height ?? "?"}]`).join(" "),
          ),
        });
      }
    }
    for (const child of node.children) visit(child, /^[a-z]/.test(f.tag) ? style : {});
  }
  visit(tree);
  return { found, rows };
}
const control = (children, extra = "") =>
  scan("control.tsx", `<div className="flex text-xs ${extra}">${children}</div>`, workbench).found
    .length;
assert.equal(control('AI 待审<span className="text-sm">选择</span>'), 1);
assert.equal(control('AI 待审<span className="leading-6">选择</span>'), 1);
assert.equal(control('AI 待审<span className="font-semibold">选择</span>'), 0);
assert.equal(
  control(
    '<div className="flex flex-col"><span className="text-sm">标题</span><small className="text-xs">说明</small></div>',
  ),
  0,
);
assert.equal(
  control(
    '选择<span className={`text-xs ${enabled ? "text-foreground" : "text-muted-foreground"}`}>AI 待审</span>',
  ),
  0,
);
assert.equal(control('选择<span className="text-xs workbench:text-sm">AI 待审</span>'), 1);
const files = ts.sys.readDirectory(
  src,
  [".tsx"],
  [
    "**/__tests__/**",
    "**/__fixtures__/**",
    "**/test/**",
    "**/mocks/**",
    "**/*.test.tsx",
    "**/*.spec.tsx",
    "**/*.stories.tsx",
  ],
);
let rowCount = 0;
let candidates = 0;
for (const file of files.sort()) {
  const fileName = relative(web, file);
  const { found, rows } = scan(
    file,
    readFileSync(file, "utf8"),
    fileName.startsWith("src/pages/Workbench/") ? workbench : base,
  );
  rowCount += rows;
  candidates += found.length;
  for (const hit of found) console.log(`${fileName}:${hit.line}\t${hit.samples.join(" | ")}`);
}
console.error(
  `${files.length} production TSX files; ${cssCache.size} imported CSS Modules; ${rowCount} explicit horizontal containers; ${candidates} candidate rows.`,
);

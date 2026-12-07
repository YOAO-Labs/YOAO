import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = fileURLToPath(new URL("../src/", import.meta.url));
const files = ts.sys.readDirectory(src, [".ts", ".tsx"], ["**/api/generated/**"]).map((file) => ({
  full: file,
  rel: relative(src, file).split(sep).join("/"),
}));

const bannedSymbols = new Set([
  "ListPagination",
  "TrainingListPagination",
  "PickerPage",
  "useOffsetListPagination",
  "useListPageState",
]);
const bannedLucideIcons = new Set(["Filter", "FilterIcon", "Funnel", "FunnelIcon"]);

const violations = [];

for (const { full, rel } of files) {
  const text = readFileSync(full, "utf8");
  const isTest = /\.(?:test|spec)\.[tj]sx?$/.test(rel);
  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (/(?:^|\/)(?:ListPagination|useOffsetListPagination|useListPageState)$/.test(mod)) {
        violations.push(`${rel}: forbidden legacy pagination import "${mod}"`);
      }
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (bannedSymbols.has(imported)) {
            violations.push(`${rel}: forbidden legacy pagination symbol "${imported}"`);
          }
          if (mod === "lucide-react" && bannedLucideIcons.has(imported)) {
            violations.push(
              `${rel}: forbidden funnel icon "${imported}" from lucide-react (use SlidersHorizontal)`,
            );
          }
        }
      }
    }

    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      bannedSymbols.has(node.name.text)
    ) {
      violations.push(`${rel}: forbidden legacy pagination declaration "${node.name.text}"`);
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      bannedSymbols.has(node.name.text)
    ) {
      violations.push(`${rel}: forbidden legacy pagination declaration "${node.name.text}"`);
    }

    if (!isTest && ts.isJsxAttribute(node)) {
      const attrName = ts.isIdentifier(node.name) ? node.name.text : "";
      if (attrName === "data-list-pagination") {
        violations.push(`${rel}: forbidden legacy attribute "data-list-pagination"`);
      }
      if (
        attrName === "name" &&
        node.initializer &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text === "filter" &&
        (ts.isJsxOpeningElement(node.parent.parent) ||
          ts.isJsxSelfClosingElement(node.parent.parent)) &&
        ts.isIdentifier(node.parent.parent.tagName) &&
        node.parent.parent.tagName.text === "Icon"
      ) {
        violations.push(`${rel}: forbidden legacy <Icon name="filter"> (use slidersHorizontal)`);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
}

if (violations.length > 0) {
  for (const item of violations) {
    console.error(item);
  }
  process.exit(1);
}

console.log(
  `Verified zero legacy pagination symbols and funnel icons across ${files.length} files.`,
);

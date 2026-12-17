import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const standaloneDirectories = new Set(["Login", "Register", "Unauthorized", "Workbench"]);
const embeddedPages = new Set([
  "pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx",
  "pages/AIPreAnnotate/AIPreAnnotatePage.tsx",
  "pages/AIPreAnnotate/GlobalFailuresImportPage.tsx",
  "pages/AIPreAnnotate/GlobalPipelineLibraryPage.tsx",
  "pages/Dashboard/AnnotatorDashboard.tsx",
  "pages/Dashboard/ReviewerDashboard.tsx",
  "pages/ModelMarket/VideoTrackerJobsPage.tsx",
  "pages/Training/TrainingCreatePage.tsx",
]);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const pageFiles = ts.sys
  .readDirectory(src, [".tsx"], undefined, ["pages/**/*Page.tsx", "pages/Dashboard/*Dashboard.tsx"])
  .map((file) => relative(src, file).split(sep).join("/"))
  .filter((path) => !standaloneDirectories.has(path.split("/")[1]));
const files = new Set([
  ...pageFiles,
  "pages/AIPreAnnotate/AIPreAnnotateLayout.tsx",
  ...embeddedPages,
]);
const pageModuleBase = resolve(src, "components/layout/Page");
const navModule = resolve(src, "components/shell/navigation.ts");
const navModuleBase = resolve(src, "components/shell/navigation");

const program = ts.createProgram(
  [...files].map((path) => resolve(src, path)),
  { jsx: ts.JsxEmit.Preserve, noResolve: true, noLib: true, types: [] },
);
const checker = program.getTypeChecker();

function resolveImportTarget(declaration) {
  const source = declaration.moduleSpecifier.text;
  if (source.startsWith("@/")) return resolve(src, source.slice(2));
  if (source.startsWith(".")) return resolve(dirname(declaration.getSourceFile().fileName), source);
  return undefined;
}

function getImportedSymbol(tag, targetBase) {
  const qualified = ts.isPropertyAccessExpression(tag);
  const local = qualified ? tag.expression : tag;
  if (!ts.isIdentifier(local) || (!qualified && /^[a-z]/.test(local.text))) return undefined;
  const binding = checker.getSymbolAtLocation(local)?.declarations?.[0];
  if (!binding) return undefined;
  const exported =
    qualified && ts.isNamespaceImport(binding)
      ? tag.name.text
      : !qualified && ts.isImportSpecifier(binding) && !binding.isTypeOnly
        ? (binding.propertyName ?? binding.name).text
        : undefined;
  if (!exported) return undefined;
  const declaration = ts.findAncestor(binding, ts.isImportDeclaration);
  if (!declaration || declaration.importClause?.isTypeOnly) return undefined;
  const target = resolveImportTarget(declaration);
  if (
    target !== targetBase &&
    target !== `${targetBase}.tsx` &&
    target !== `${targetBase}.ts` &&
    !target?.startsWith(`${targetBase}${sep}`)
  ) {
    return undefined;
  }
  return exported;
}

function isNavLabelAccess(expr) {
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== "label") return false;
  const inner = expr.expression;
  if (!ts.isPropertyAccessExpression(inner)) return false;
  const navId = inner.expression;
  if (!ts.isIdentifier(navId)) return false;
  const binding = checker.getSymbolAtLocation(navId)?.declarations?.[0];
  if (!binding) return false;
  if (!ts.isImportSpecifier(binding) || binding.isTypeOnly) return false;
  if ((binding.propertyName ?? binding.name).text !== "NAV") return false;
  const declaration = ts.findAncestor(binding, ts.isImportDeclaration);
  if (!declaration || declaration.importClause?.isTypeOnly) return false;
  const target = resolveImportTarget(declaration);
  return target === navModuleBase || target === navModule;
}

function inspectFile(source, embedded) {
  const navigationPage = source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return false;
    const target = resolveImportTarget(statement);
    return (
      (target === navModuleBase || target === navModule) &&
      bindings.elements.some(
        (binding) => !binding.isTypeOnly && (binding.propertyName ?? binding.name).text === "NAV",
      )
    );
  });
  const errors = [];
  let hasPage = false;
  let hasPageHeader = false;

  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (
        (embedded || navigationPage) &&
        ts.isIdentifier(node.tagName) &&
        node.tagName.text === "h1"
      ) {
        const rule = embedded ? "in an embedded view" : "on navigation pages; use PageHeader";
        errors.push(`line ${lineOf(node)}: raw <h1> is forbidden ${rule}`);
      }

      const exported = getImportedSymbol(node.tagName, pageModuleBase);
      if (exported === "Page") {
        hasPage = true;
        if (embedded) errors.push(`line ${lineOf(node)}: embedded views must not render <Page>`);
        for (const attr of node.attributes.properties) {
          if (ts.isJsxSpreadAttribute(attr)) {
            errors.push(`line ${lineOf(attr)}: pass <Page> props explicitly`);
          } else if (attr.name.text === "className") {
            errors.push(
              `line ${lineOf(attr)}: <Page> must not pass className; use layout or width`,
            );
          } else if (
            (attr.name.text === "layout" || attr.name.text === "width") &&
            (!attr.initializer || !ts.isStringLiteral(attr.initializer))
          ) {
            errors.push(
              `line ${lineOf(attr)}: <Page> ${attr.name.text} must be a fixed string literal`,
            );
          }
        }
      } else if (exported === "PageHeader" && navigationPage) {
        hasPageHeader = true;
        const titleAttr = node.attributes.properties.find(
          (attr) => ts.isJsxAttribute(attr) && attr.name.text === "title",
        );
        if (!titleAttr || !titleAttr.initializer || !ts.isJsxExpression(titleAttr.initializer)) {
          errors.push(`line ${lineOf(node)}: PageHeader title must be NAV.<id>.label`);
        } else if (
          !titleAttr.initializer.expression ||
          !isNavLabelAccess(titleAttr.initializer.expression)
        ) {
          errors.push(`line ${lineOf(titleAttr)}: PageHeader title must be NAV.<id>.label`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);

  if (!embedded && !hasPage)
    errors.push("must import and render <Page> from @/components/layout/Page");
  if (!embedded && navigationPage && !hasPageHeader)
    errors.push("must import and render <PageHeader> for the NAV title");
  return errors;
}

for (const path of files) {
  const source = program.getSourceFile(resolve(src, path));
  if (!source) {
    console.error(`${path}: file not found`);
    process.exitCode = 1;
    continue;
  }
  const errors = inspectFile(source, embeddedPages.has(path));
  for (const err of errors) {
    console.error(`${path}: ${err}`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  console.log(
    `Verified page shell structure on ${files.size - embeddedPages.size} page(s) and ${embeddedPages.size} embedded view(s).`,
  );
}

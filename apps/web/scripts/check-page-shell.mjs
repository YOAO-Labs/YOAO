import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const managedPages = [
  "pages/Datasets/DatasetsPage.tsx",
  "pages/Dashboard/AdminDashboard.tsx",
  "pages/Dashboard/AdminProjectsDashboard.tsx",
  "pages/Dashboard/DashboardPage.tsx",
  "pages/Dashboard/ViewerDashboard.tsx",
  "pages/Users/UsersPage.tsx",
  "pages/ModelMarket/ModelMarketPage.tsx",
  "pages/Training/TrainingPage.tsx",
  "pages/Storage/StoragePage.tsx",
  "pages/AIPreAnnotate/AIPreAnnotateLayout.tsx",
  "pages/Admin/AdminPeoplePage.tsx",
  "pages/Settings/SettingsPage.tsx",
  "pages/ProjectTemplates/ProjectTemplatesPage.tsx",
  "pages/Bugs/BugsPage.tsx",
  "pages/Audit/AuditPage.tsx",
  "pages/Me/MyPerformancePage.tsx",
  "pages/Admin/AnalyticsPage.tsx",
  "pages/Admin/SystemHealthPage.tsx",
  "pages/Annotate/AnnotatePage.tsx",
  "pages/Review/ReviewPage.tsx",
  "pages/Dashboard/EmployeeDashboard.tsx",
];

export const forbidRawH1Only = [
  "pages/Dashboard/AnnotatorDashboard.tsx",
  "pages/Dashboard/ReviewerDashboard.tsx",
];

const src = fileURLToPath(new URL("../src/", import.meta.url));
const pageModule = resolve(src, "components/layout/Page.tsx");
const pageModuleBase = resolve(src, "components/layout/Page");
const navModule = resolve(src, "components/shell/navigation.ts");
const navModuleBase = resolve(src, "components/shell/navigation");

const program = ts.createProgram(
  [...managedPages, ...forbidRawH1Only].map((path) => resolve(src, path)),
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

function inspectFile(source) {
  const errors = [];
  let hasPage = false;
  let hasPageHeader = false;

  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (ts.isIdentifier(node.tagName) && node.tagName.text === "h1") {
        errors.push(`line ${lineOf(node)}: raw <h1> is forbidden; render title via PageHeader`);
      }

      const exported = getImportedSymbol(node.tagName, pageModuleBase);
      if (exported === "Page") {
        hasPage = true;
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr) && attr.name.text === "className") {
            errors.push(`line ${lineOf(attr)}: <Page> must not pass className; use layout prop`);
          }
        }
      } else if (exported === "PageHeader") {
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

  if (!hasPage) errors.push("must import and render <Page> from @/components/layout/Page");
  if (!hasPageHeader)
    errors.push("must import and render <PageHeader> from @/components/layout/Page");
  return errors;
}

for (const path of managedPages) {
  const source = program.getSourceFile(resolve(src, path));
  if (!source) {
    console.error(`${path}: file not found`);
    process.exitCode = 1;
    continue;
  }
  const errors = inspectFile(source);
  for (const err of errors) {
    console.error(`${path}: ${err}`);
    process.exitCode = 1;
  }
}

for (const path of forbidRawH1Only) {
  const source = program.getSourceFile(resolve(src, path));
  if (!source) {
    console.error(`${path}: file not found`);
    process.exitCode = 1;
    continue;
  }
  const errors = [];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  function visit(node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "h1"
    ) {
      errors.push(`line ${lineOf(node)}: raw <h1> is forbidden in embedded view`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const err of errors) {
    console.error(`${path}: ${err}`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  console.log(
    `Verified page shell structure on ${managedPages.length} page(s) and ${forbidRawH1Only.length} subview(s).`,
  );
}

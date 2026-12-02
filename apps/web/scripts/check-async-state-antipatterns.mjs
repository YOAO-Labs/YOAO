import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCRIPT_PATH = import.meta.url.startsWith("file:")
  ? fileURLToPath(import.meta.url)
  : resolve(process.cwd(), "scripts/check-async-state-antipatterns.mjs");
export const WEB_ROOT = resolve(SCRIPT_PATH, "../..");
export const SRC_ROOT = resolve(WEB_ROOT, "src");

export const LEGACY_ALLOWLIST = new Map([
  [
    "pages/Workbench/state/useWorkbenchShellModel.tsx::settimeout-zero-nav-rollback::setTimeout0:navigate",
    1,
  ],
  [
    "pages/Workbench/state/useWorkbenchState.ts::nested-set-state-in-updater::setSelectedIds->setSelectedIdRaw",
    2,
  ],
  ["hooks/useCursorListPagination.ts::render-phase-set-state::useCursorListPagination:setState", 1],
  ["hooks/useListPageState.ts::render-phase-set-state::useListPageState:setState", 1],
  ["hooks/useListPagination.ts::render-phase-set-state::useListPagination:setState", 1],
  ["hooks/useOffsetListPagination.ts::render-phase-set-state::useOffsetListPagination:setState", 1],
]);

const NON_SETTER_GLOBALS = new Set(["setTimeout", "setInterval", "setImmediate"]);

const NAV_ROLLBACK_IDENTIFIERS = new Set(["navigate", "setSearchParams", "navigateTask"]);
const NAV_ROLLBACK_METHODS = new Set([
  "push",
  "replace",
  "back",
  "go",
  "pushState",
  "replaceState",
  "assign",
]);
const NAV_ROLLBACK_RECEIVERS = new Set(["history", "location", "router"]);

function toPosix(filePath) {
  return filePath.split(sep).join("/");
}

function isHookOrComponentName(name) {
  if (!name) return false;
  return /^use[A-Z]/.test(name) || /^[A-Z]/.test(name);
}

function getFunctionName(node) {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.text;
  }
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return null;
}

function isUseStateOrReducerCall(expr) {
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text === "useState" || callee.text === "useReducer";
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "React"
  ) {
    return callee.name.text === "useState" || callee.name.text === "useReducer";
  }
  return false;
}

function collectLocalStateSetters(fnBody) {
  const setters = new Set();
  function walk(node) {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isArrayBindingPattern(node.name) &&
      node.initializer &&
      isUseStateOrReducerCall(node.initializer)
    ) {
      const second = node.name.elements[1];
      if (second && ts.isBindingElement(second) && ts.isIdentifier(second.name)) {
        setters.add(second.name.text);
      }
    }
    ts.forEachChild(node, walk);
  }
  ts.forEachChild(fnBody, walk);
  return setters;
}

function isStateSetterIdentifierName(name, localSetters) {
  if (localSetters.has(name)) return true;
  if (NON_SETTER_GLOBALS.has(name)) return false;
  return /^set[A-Z][A-Za-z0-9_]*$/.test(name);
}

function isSetTimeoutZeroCall(call) {
  const callee = call.expression;
  const isSetTimeout =
    (ts.isIdentifier(callee) && callee.text === "setTimeout") ||
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "setTimeout" &&
      ts.isIdentifier(callee.expression) &&
      (callee.expression.text === "window" || callee.expression.text === "globalThis"));
  if (!isSetTimeout) return false;
  if (call.arguments.length === 0) return false;
  if (call.arguments.length === 1) return true;
  const delayArg = call.arguments[1];
  return ts.isNumericLiteral(delayArg) && Number(delayArg.text) === 0;
}

function findNavRollbackCall(rootNode) {
  let found = null;
  function walk(node) {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && NAV_ROLLBACK_IDENTIFIERS.has(callee.text)) {
        found = callee.text;
        return;
      }
      if (ts.isPropertyAccessExpression(callee) && NAV_ROLLBACK_METHODS.has(callee.name.text)) {
        const receiverText = callee.expression.getText();
        const tail = receiverText.split(".").pop();
        if (tail && NAV_ROLLBACK_RECEIVERS.has(tail)) {
          found = `${receiverText}.${callee.name.text}`;
          return;
        }
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(rootNode);
  return found;
}

function isPromiseZeroTickRollback(call) {
  const firstArg = call.arguments[0];
  if (!firstArg || !ts.isIdentifier(firstArg)) return null;
  const enclosingExecutor = ts.findAncestor(
    call,
    (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n),
  );
  if (!enclosingExecutor) return null;
  const param0 = enclosingExecutor.parameters[0];
  if (!param0 || !ts.isIdentifier(param0.name) || param0.name.text !== firstArg.text) {
    return null;
  }
  const newExpr = enclosingExecutor.parent;
  if (
    !newExpr ||
    !ts.isNewExpression(newExpr) ||
    !ts.isIdentifier(newExpr.expression) ||
    newExpr.expression.text !== "Promise"
  ) {
    return null;
  }
  const outerFn = ts.findAncestor(
    newExpr,
    (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n),
  );
  if (!outerFn || !outerFn.body) return null;
  const directNav = findNavRollbackCall(outerFn.body);
  if (directNav) return directNav;
  let hasContextRollback = false;
  function scanOuter(n) {
    if (hasContextRollback) return;
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      /^(applyContext|restoreRoute|rollbackNav|revertRoute)/.test(n.expression.text)
    ) {
      hasContextRollback = true;
      return;
    }
    ts.forEachChild(n, scanOuter);
  }
  scanOuter(outerFn.body);
  return hasContextRollback ? "promise-tick-rollback" : null;
}

function lineNumberOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

export function scanSourceText(relPath, content) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const violations = [];

  function checkRenderPhaseSetters(fnNode, fnName, localSetters) {
    if (!fnNode.body || localSetters.size === 0) return;

    function walkSync(node) {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node)
      ) {
        return;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const calleeName = node.expression.text;
        if (localSetters.has(calleeName)) {
          violations.push({
            file: relPath,
            line: lineNumberOf(sourceFile, node),
            rule: "render-phase-set-state",
            symbol: `${fnName}:${calleeName}`,
            message: `Synchronous ${calleeName}() called during render phase of ${fnName}`,
          });
        }
      }
      ts.forEachChild(node, walkSync);
    }

    ts.forEachChild(fnNode.body, walkSync);
  }

  function checkUpdaterCallback(updaterFn, outerSetterName, localSetters) {
    if (!updaterFn.body) return;

    function walkUpdater(node) {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        return;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const calleeName = node.expression.text;
        if (isStateSetterIdentifierName(calleeName, localSetters)) {
          violations.push({
            file: relPath,
            line: lineNumberOf(sourceFile, node),
            rule: "nested-set-state-in-updater",
            symbol: `${outerSetterName}->${calleeName}`,
            message: `Nested state setter ${calleeName}() called inside ${outerSetterName}() updater callback`,
          });
        }
      }
      ts.forEachChild(node, walkUpdater);
    }

    if (ts.isBlock(updaterFn.body)) {
      ts.forEachChild(updaterFn.body, walkUpdater);
    } else {
      walkUpdater(updaterFn.body);
    }
  }

  function visit(node, inheritedSetters) {
    let activeSetters = inheritedSetters;
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)) &&
      node.body &&
      ts.isBlock(node.body)
    ) {
      const localSetters = collectLocalStateSetters(node.body);
      if (localSetters.size > 0) {
        activeSetters = new Set([...inheritedSetters, ...localSetters]);
      }
      const fnName = getFunctionName(node);
      if (fnName && isHookOrComponentName(fnName) && localSetters.size > 0) {
        checkRenderPhaseSetters(node, fnName, localSetters);
      }
    }

    if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        isStateSetterIdentifierName(node.expression.text, activeSetters) &&
        node.arguments.length >= 1
      ) {
        const arg0 = node.arguments[0];
        if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) {
          checkUpdaterCallback(arg0, node.expression.text, activeSetters);
        }
      }

      if (isSetTimeoutZeroCall(node)) {
        const firstArg = node.arguments[0];
        const navSymbol =
          firstArg && (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg))
            ? findNavRollbackCall(firstArg.body)
            : isPromiseZeroTickRollback(node);
        if (navSymbol) {
          violations.push({
            file: relPath,
            line: lineNumberOf(sourceFile, node),
            rule: "settimeout-zero-nav-rollback",
            symbol: `setTimeout0:${navSymbol}`,
            message: `setTimeout(..., 0) calls navigation rollback (${navSymbol})`,
          });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, activeSetters));
  }

  visit(sourceFile, new Set());
  return violations;
}

function collectFilesRecursively(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "__tests__") continue;
    const full = resolve(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFilesRecursively(full, out);
    } else if (
      (name.endsWith(".ts") || name.endsWith(".tsx")) &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test.tsx") &&
      !name.endsWith(".spec.ts") &&
      !name.endsWith(".spec.tsx") &&
      !name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
}

export function discoverTargetFiles(srcRoot = SRC_ROOT) {
  const files = [];
  collectFilesRecursively(resolve(srcRoot, "stores"), files);
  collectFilesRecursively(resolve(srcRoot, "hooks"), files);

  const pagesDir = resolve(srcRoot, "pages");
  let pageDirs = [];
  try {
    pageDirs = readdirSync(pagesDir);
  } catch {
    pageDirs = [];
  }
  for (const pageName of pageDirs) {
    const pagePath = resolve(pagesDir, pageName);
    if (!statSync(pagePath).isDirectory()) continue;
    collectFilesRecursively(resolve(pagePath, "state"), files);
    collectFilesRecursively(resolve(pagePath, "hooks"), files);
  }
  return files.sort();
}

export function violationKey(v) {
  return `${v.file}::${v.rule}::${v.symbol}`;
}

export function auditWorkspace(srcRoot = SRC_ROOT, allowlist = LEGACY_ALLOWLIST) {
  const files = discoverTargetFiles(srcRoot);
  const allViolations = [];
  for (const fullPath of files) {
    const relPath = toPosix(relative(srcRoot, fullPath));
    const content = readFileSync(fullPath, "utf8");
    allViolations.push(...scanSourceText(relPath, content));
  }

  const counts = new Map();
  for (const v of allViolations) {
    const key = violationKey(v);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const unexpected = [];
  const staleAllowlist = [];

  for (const v of allViolations) {
    const key = violationKey(v);
    const allowedCount = allowlist.get(key) ?? 0;
    if (allowedCount === 0) {
      unexpected.push(v);
    }
  }

  for (const [key, count] of counts.entries()) {
    const allowedCount = allowlist.get(key) ?? 0;
    if (allowedCount > 0 && count > allowedCount) {
      unexpected.push({
        file: key.split("::")[0],
        line: 0,
        rule: key.split("::")[1],
        symbol: key.split("::")[2],
        message: `Violation count grew from allowlisted ${allowedCount} to ${count} (ratchet forbids growth)`,
      });
    }
  }

  for (const [key, allowedCount] of allowlist.entries()) {
    const actualCount = counts.get(key) ?? 0;
    if (actualCount < allowedCount) {
      staleAllowlist.push({
        key,
        allowedCount,
        actualCount,
      });
    }
  }

  return {
    scannedFiles: files.length,
    allViolations,
    unexpected,
    staleAllowlist,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = auditWorkspace();
  if (result.unexpected.length > 0) {
    console.error("✗ check-async-state-antipatterns found unexpected violations:\n");
    for (const v of result.unexpected) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}  (key: ${violationKey(v)})`);
    }
    process.exitCode = 1;
  }
  if (result.staleAllowlist.length > 0) {
    console.error(
      "\n✗ check-async-state-antipatterns ratchet failure: remove resolved entries from LEGACY_ALLOWLIST:\n",
    );
    for (const entry of result.staleAllowlist) {
      console.error(
        `  ${entry.key}: allowlisted=${entry.allowedCount}, actual=${entry.actualCount}`,
      );
    }
    process.exitCode = 1;
  }
  if (!process.exitCode) {
    console.log(
      `✓ check-async-state-antipatterns: scanned ${result.scannedFiles} files (${result.allViolations.length} allowlisted legacy baseline, 0 new violations).`,
    );
  }
}

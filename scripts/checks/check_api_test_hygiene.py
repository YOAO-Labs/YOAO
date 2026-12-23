#!/usr/bin/env python3
"""Check API test naming conventions, config path integrity, and suspected orphan files.

Blocking checks (non-zero exit):
  1. Dev-coded filenames and AST test function/method names under apps/api/tests/.
  2. Confirmed stale concrete test paths in CI sharding, ignore lists, and docs impact map.

Advisory checks (reported, exit 0 when no blocking errors exist):
  3. Stale API test snapshot entries in .prettierignore.
  4. Suspected orphan helper modules and fixture files under apps/api/tests/.
"""

from __future__ import annotations

import argparse
import ast
from dataclasses import dataclass, field
import json
from pathlib import Path
import re
import sys


DEV_TOKEN_RE = re.compile(
    r"(?:^|_)"
    r"(?:"
    r"slice\d+[a-z]?"
    r"|w\d+[a-z]?"
    r"|ism\d*"
    r"|m\d+[a-z]"
    r"|phase\d+"
    r"|wave\d+"
    r"|pr\d+"
    r"|p\d+[ab]"
    r"|p[12]_\d+"
    r"|r\d+"
    r"|d\d+[a-z]"
    r"|bo\d{4}"
    r")"
    r"(?:_|$)",
    re.IGNORECASE,
)

OPAQUE_FILENAME_RE = re.compile(
    r"(?:^|_)(?:review_fixes)(?:_|$)|_(?:polish|expanded)$",
    re.IGNORECASE,
)

GLOB_CHARS = frozenset("*?[]")
IGNORED_DIR_NAMES = frozenset(
    {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
)
IGNORED_TOP_FILES = frozenset(
    {"__init__.py", "conftest.py", "ci-shard-plan.json", "pytest.ini", "README.md"}
)
ENTRY_SUPPORT_FILES = frozenset({"pytest_sharding.py", "plan_shards.py"})


@dataclass
class HygieneReport:
    blocking: list[str] = field(default_factory=list)
    advisory: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.blocking


def _has_glob(path_str: str) -> bool:
    return any(ch in path_str for ch in GLOB_CHARS)


def _check_naming(repo_root: Path, report: HygieneReport) -> None:
    tests_dir = repo_root / "apps" / "api" / "tests"
    if not tests_dir.is_dir():
        return

    for path in sorted(tests_dir.glob("test_*.py")):
        rel = path.relative_to(repo_root).as_posix()
        stem = path.stem

        fname_match = DEV_TOKEN_RE.search(stem) or OPAQUE_FILENAME_RE.search(stem)
        if fname_match:
            token = fname_match.group(0).strip("_")
            report.blocking.append(
                f"{rel}: dev-coded or opaque filename token '{token}'; "
                "rename to test_<domain>_<capability>.py"
            )

        try:
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=rel)
        except (OSError, SyntaxError) as exc:
            report.blocking.append(f"{rel}: failed to parse Python AST: {exc}")
            continue

        _check_ast_test_names(tree.body, rel, report)


def _check_ast_test_names(
    nodes: list[ast.stmt], rel: str, report: HygieneReport, *, class_prefix: str = ""
) -> None:
    for node in nodes:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("test_"):
                match = DEV_TOKEN_RE.search(node.name)
                if match:
                    token = match.group(0).strip("_")
                    qualname = f"{class_prefix}{node.name}"
                    report.blocking.append(
                        f"{rel}:{node.lineno}: {qualname} contains dev-coded token '{token}'; "
                        "rename to describe trigger condition and expected behavior"
                    )
        elif isinstance(node, ast.ClassDef):
            _check_ast_test_names(
                node.body, rel, report, class_prefix=f"{class_prefix}{node.name}."
            )


def _validate_api_rel_path(
    repo_root: Path, source_label: str, raw_path: str, report: HygieneReport
) -> None:
    normalized = raw_path.strip()
    if not normalized or _has_glob(normalized) or normalized.endswith("/"):
        return
    api_root = repo_root / "apps" / "api"
    if normalized.startswith("apps/api/tests/"):
        target = repo_root / normalized
    elif normalized.startswith("tests/"):
        target = api_root / normalized
    else:
        return
    if not target.exists():
        report.blocking.append(
            f"{source_label}: stale test path '{normalized}' does not exist"
        )


def _extract_quoted_test_paths(text: str) -> list[str]:
    return re.findall(r"""["'](tests/test_[^"'\\]+\.py)["']""", text)


def _check_config_paths(repo_root: Path, report: HygieneReport) -> None:
    shard_plan_path = repo_root / "apps" / "api" / "tests" / "ci-shard-plan.json"
    if shard_plan_path.is_file():
        label = "apps/api/tests/ci-shard-plan.json"
        try:
            plan = json.loads(shard_plan_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            report.blocking.append(f"{label}: invalid JSON: {exc}")
        else:
            for shard in plan.get("shards", []):
                for entry in shard:
                    _validate_api_rel_path(
                        repo_root, f"{label} (shards)", entry, report
                    )
            pr_cfg = plan.get("pr", {})
            for entry in pr_cfg.get("full_only", []):
                _validate_api_rel_path(
                    repo_root, f"{label} (pr.full_only)", entry, report
                )
            for shard in pr_cfg.get("shards", []):
                for entry in shard:
                    _validate_api_rel_path(
                        repo_root, f"{label} (pr.shards)", entry, report
                    )

    plan_ci_path = repo_root / "scripts" / "ci" / "plan-ci.mjs"
    if plan_ci_path.is_file():
        text = plan_ci_path.read_text(encoding="utf-8")
        block = re.search(
            r"CI_IGNORED_API_TESTS\s*=\s*new Set\(\[(.*?)\]\)", text, re.DOTALL
        )
        if block:
            for entry in _extract_quoted_test_paths(block.group(1)):
                _validate_api_rel_path(
                    repo_root,
                    "scripts/ci/plan-ci.mjs (CI_IGNORED_API_TESTS)",
                    entry,
                    report,
                )

    ci_yml_path = repo_root / ".github" / "workflows" / "ci.yml"
    if ci_yml_path.is_file():
        text = ci_yml_path.read_text(encoding="utf-8")
        for match in re.finditer(r"--ignore=(tests/[^\s\\'\"`]+)", text):
            _validate_api_rel_path(
                repo_root, ".github/workflows/ci.yml (--ignore)", match.group(1), report
            )

    sharding_test_path = (
        repo_root / "apps" / "api" / "tests" / "test_pytest_sharding.py"
    )
    if sharding_test_path.is_file():
        text = sharding_test_path.read_text(encoding="utf-8")
        block = re.search(
            r"CI_IGNORED_MODULES\s*=\s*frozenset\(\s*\{(.*?)\}\s*\)", text, re.DOTALL
        )
        if block:
            for entry in _extract_quoted_test_paths(block.group(1)):
                _validate_api_rel_path(
                    repo_root,
                    "apps/api/tests/test_pytest_sharding.py (CI_IGNORED_MODULES)",
                    entry,
                    report,
                )

    docs_map_path = repo_root / ".github" / "docs-impact-map.json"
    if docs_map_path.is_file():
        label = ".github/docs-impact-map.json"
        try:
            data = json.loads(docs_map_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            report.blocking.append(f"{label}: invalid JSON: {exc}")
        else:
            for rule in data.get("rules", []):
                rule_id = rule.get("id", "<unknown>")
                for field_name in ("codeMatchers", "recommendDocs", "acceptDocs"):
                    for entry in rule.get(field_name, []):
                        if isinstance(entry, str) and entry.startswith(
                            "apps/api/tests/"
                        ):
                            _validate_api_rel_path(
                                repo_root,
                                f"{label} ({rule_id}.{field_name})",
                                entry,
                                report,
                            )

    prettier_path = repo_root / ".prettierignore"
    if prettier_path.is_file():
        for lineno, raw_line in enumerate(
            prettier_path.read_text(encoding="utf-8").splitlines(), start=1
        ):
            line = raw_line.strip()
            if (
                not line
                or line.startswith("#")
                or not line.startswith("apps/api/tests/")
            ):
                continue
            if _has_glob(line) or line.endswith("/"):
                continue
            if not (repo_root / line).exists():
                report.advisory.append(
                    f".prettierignore:{lineno}: stale API test snapshot rule '{line}'"
                )


def _extract_python_module_refs(
    path: Path, tests_dir: Path
) -> tuple[set[str], set[str]]:
    """Return (referenced_module_names, raw_string_tokens) from a Python file."""
    modules: set[str] = set()
    strings: set[str] = set()
    try:
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(path))
    except (OSError, SyntaxError):
        return modules, strings

    rel_parent = path.parent.relative_to(tests_dir).as_posix()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.startswith("tests."):
                    modules.add(alias.name.removeprefix("tests."))
                else:
                    modules.add(alias.name)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level > 0:
                prefix = "" if rel_parent == "." else f"{rel_parent.replace('/', '.')}."
                if mod:
                    modules.add(f"{prefix}{mod}")
                    for alias in node.names:
                        modules.add(f"{prefix}{mod}.{alias.name}")
                else:
                    for alias in node.names:
                        modules.add(f"{prefix}{alias.name}")
            elif mod == "tests":
                for alias in node.names:
                    modules.add(alias.name)
            elif mod.startswith("tests."):
                base = mod.removeprefix("tests.")
                modules.add(base)
                for alias in node.names:
                    modules.add(f"{base}.{alias.name}")
            elif mod:
                modules.add(mod)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            val = node.value
            if val.startswith("tests."):
                modules.add(val.removeprefix("tests."))
            if any(
                hint in val
                for hint in (
                    "fixtures",
                    ".py",
                    ".json",
                    ".mjs",
                    ".yaml",
                    ".yml",
                    ".txt",
                    ".bin",
                    ".png",
                    ".jpg",
                    ".mp4",
                    ".pcd",
                )
            ):
                strings.add(val)

    return modules, strings


def _collect_external_text_refs(repo_root: Path) -> str:
    chunks: list[str] = []
    for base in (
        repo_root / "scripts",
        repo_root / ".github",
        repo_root / "apps" / "api" / "pyproject.toml",
        repo_root / "apps" / "api" / "pytest.ini",
    ):
        if base.is_file():
            try:
                chunks.append(base.read_text(encoding="utf-8", errors="ignore"))
            except OSError:
                pass
        elif base.is_dir():
            for child in base.rglob("*"):
                if child.is_file() and child.suffix in {
                    ".py",
                    ".mjs",
                    ".js",
                    ".sh",
                    ".yml",
                    ".yaml",
                    ".json",
                    ".toml",
                }:
                    if any(part in IGNORED_DIR_NAMES for part in child.parts):
                        continue
                    try:
                        chunks.append(
                            child.read_text(encoding="utf-8", errors="ignore")
                        )
                    except OSError:
                        pass
    return "\n".join(chunks)


def _check_suspected_orphans(repo_root: Path, report: HygieneReport) -> None:
    tests_dir = repo_root / "apps" / "api" / "tests"
    if not tests_dir.is_dir():
        return

    all_py_files: dict[str, Path] = {}
    for py_file in sorted(tests_dir.rglob("*.py")):
        if any(part in IGNORED_DIR_NAMES for part in py_file.parts):
            continue
        rel = py_file.relative_to(tests_dir)
        if rel.name == "__init__.py":
            continue
        mod_name = ".".join(rel.with_suffix("").parts)
        all_py_files[mod_name] = py_file

    external_text = _collect_external_text_refs(repo_root)

    roots: set[str] = set()
    for mod_name, py_file in all_py_files.items():
        rel = py_file.relative_to(tests_dir)
        if (
            rel.name.startswith("test_")
            or rel.name == "conftest.py"
            or rel.name in ENTRY_SUPPORT_FILES
        ):
            roots.add(mod_name)
        elif rel.as_posix() in external_text or mod_name in external_text:
            roots.add(mod_name)

    reachable: set[str] = set()
    queue = list(roots)
    collected_strings: set[str] = set()
    while queue:
        current = queue.pop()
        if current in reachable:
            continue
        reachable.add(current)
        py_file = all_py_files.get(current)
        if py_file is None:
            continue
        mod_refs, str_refs = _extract_python_module_refs(py_file, tests_dir)
        collected_strings.update(str_refs)
        for ref in mod_refs:
            parts = ref.split(".")
            for i in range(len(parts), 0, -1):
                candidate = ".".join(parts[:i])
                if candidate in all_py_files and candidate not in reachable:
                    queue.append(candidate)
                    break

    for mod_name in sorted(set(all_py_files) - reachable):
        py_file = all_py_files[mod_name]
        rel = py_file.relative_to(tests_dir).as_posix()
        if (
            any(rel in s or py_file.name in s for s in collected_strings)
            or rel in external_text
        ):
            continue
        report.advisory.append(
            f"apps/api/tests/{rel}: suspected orphan support module "
            "(manual review required for dynamic imports or subprocess entrypoints)"
        )

    fixtures_dir = tests_dir / "fixtures"
    if fixtures_dir.is_dir():
        all_text_blob = "\n".join(collected_strings) + "\n" + external_text
        for item in sorted(fixtures_dir.iterdir()):
            if item.name in IGNORED_DIR_NAMES or item.name == "__init__.py":
                continue
            rel = item.relative_to(tests_dir).as_posix()
            if item.is_file() and item.suffix == ".py":
                mod_name = ".".join(item.relative_to(tests_dir).with_suffix("").parts)
                if mod_name in reachable:
                    continue
            if item.name in all_text_blob or rel in all_text_blob:
                continue
            if item.is_dir():
                if any(
                    child.name in all_text_blob
                    for child in item.rglob("*")
                    if child.is_file() and child.name != "README.md"
                ):
                    continue
            report.advisory.append(
                f"apps/api/tests/{rel}: suspected orphan fixture "
                "(manual review required for dynamic path construction)"
            )


def run_check(repo_root: Path) -> HygieneReport:
    report = HygieneReport()
    _check_naming(repo_root, report)
    _check_config_paths(repo_root, report)
    _check_suspected_orphans(repo_root, report)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check apps/api/tests naming, config paths, and suspected orphans."
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[2],
        help="Repository root directory (defaults to current repository).",
    )
    args = parser.parse_args(argv)
    report = run_check(args.repo_root.resolve())

    if report.blocking:
        print("API test hygiene check FAILED (blocking violations):", file=sys.stderr)
        for item in report.blocking:
            print(f"  [error] {item}", file=sys.stderr)

    if report.advisory:
        print("API test hygiene advisory report (non-blocking):")
        for item in report.advisory:
            print(f"  [advisory] {item}")

    if report.ok:
        print(
            f"API test hygiene check passed "
            f"(0 blocking, {len(report.advisory)} advisory)."
        )
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

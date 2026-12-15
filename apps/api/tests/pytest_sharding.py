"""可选的 pytest 测试分片与 PR 子集路由：``--shard-index`` / ``--shard-count`` / ``--shard-tier``。

分区规则：

- 分区键 = test item 的 nodeid 中第一个 ``::`` 之前的部分，即模块路径
  （例如 ``tests/test_foo.py``）。同一模块的所有测试必然落在同一分片。
- 默认按 sha256(key) 的前八个字节取模。提供 ``--shard-plan`` 时，按
  ``--shard-tier`` 读取 ``full``（顶层 ``shards``）或 ``pr``（``pr.shards`` 与
  ``pr.full_only``）。其他模块仍按相同的哈希分区。
- 在 ``pr`` 层级下，``pr.full_only`` 列表中的模块在 ``pytest_ignore_collect``
  阶段直接跳过而不导入；经 ``--include-tests`` 显式指定的改动测试文件会回拉进
  PR 子集并落入唯一分片。
- 两种方式都不依赖 PYTHONHASHSEED、收集顺序或本次选集，分片内保持原顺序。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import pytest


@dataclass(frozen=True)
class ShardSelection:
    """已校验的分片范围。"""

    index: int
    count: int
    tier: str = "full"


@dataclass(frozen=True)
class ShardPlan:
    """已校验的分片与子集计划。"""

    assigned: dict[str, int]
    full_only: frozenset[str]


def normalize_module_path(raw: str) -> str:
    """将模块路径规整为相对 apps/api 的 POSIX 路径。"""
    cleaned = raw.strip().replace("\\", "/")
    if cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if cleaned.startswith("apps/api/"):
        cleaned = cleaned[len("apps/api/") :]
    return cleaned


def parse_shard_selection(
    index: int | None, count: int | None, tier: str = "full"
) -> ShardSelection | None:
    """校验 CLI 分片参数；都不给返回 None，非法组合抛 UsageError。"""
    if tier not in {"full", "pr"}:
        raise pytest.UsageError(f"--shard-tier 必须是 'full' 或 'pr'，得到 {tier!r}。")
    if index is None and count is None:
        return None
    if index is None or count is None:
        raise pytest.UsageError(
            "--shard-index 与 --shard-count 必须同时提供（分片需要完整的范围）。"
        )
    if count <= 0:
        raise pytest.UsageError(f"--shard-count 必须是正整数，得到 {count}。")
    if not 0 <= index < count:
        raise pytest.UsageError(
            f"--shard-index 必须满足 0 <= index < count，得到 "
            f"index={index}, count={count}。"
        )
    return ShardSelection(index=index, count=count, tier=tier)


def shard_key(nodeid: str) -> str:
    """分区键：nodeid 中第一个 ``::`` 之前的模块路径。"""
    return normalize_module_path(nodeid.split("::", 1)[0])


def shard_index_for_nodeid(nodeid: str, count: int) -> int:
    """nodeid 所属分片下标；count 由调用方保证为正。"""
    digest = hashlib.sha256(shard_key(nodeid).encode()).digest()
    return int.from_bytes(digest[:8], "big") % count


def parse_include_tests(raw_values: Iterable[str] | None) -> frozenset[str]:
    """解析 ``--include-tests``（支持重复传参、逗号分隔与 ``@文件路径``）。"""
    if not raw_values:
        return frozenset()
    result: set[str] = set()
    for entry in raw_values:
        if not entry:
            continue
        for token in entry.split(","):
            item = token.strip()
            if not item:
                continue
            if item.startswith("@"):
                source = Path(item[1:])
                try:
                    lines = source.read_text(encoding="utf-8").splitlines()
                except OSError as exc:
                    raise pytest.UsageError(f"--include-tests {source}: {exc}") from exc
                for line in lines:
                    normalized = normalize_module_path(line)
                    if normalized:
                        result.add(normalized)
            else:
                normalized = normalize_module_path(item)
                if normalized:
                    result.add(normalized)
    return frozenset(result)


def load_shard_plan(path: Path, count: int, tier: str = "full") -> ShardPlan:
    """读取并校验分片计划（支持 full 与 pr 两层）。"""
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("shard plan root must be a JSON object")
        if tier == "full":
            groups = payload["shards"]
            raw_full_only: list[str] = []
        elif tier == "pr":
            section = payload["pr"]
            if not isinstance(section, dict):
                raise ValueError("pr section must be a JSON object")
            declared_count = section.get("shard_count", len(section.get("shards", [])))
            if declared_count != count:
                raise ValueError(
                    f"pr.shard_count={declared_count} disagrees with --shard-count {count}"
                )
            groups = section["shards"]
            raw_full_only = section.get("full_only", [])
            if not isinstance(raw_full_only, list):
                raise ValueError("pr.full_only must be a list of module paths")
        else:
            raise ValueError(f"unsupported tier: {tier!r}")

        if not isinstance(groups, list) or len(groups) != count:
            raise ValueError(f"expected {count} shard groups")
        assigned: dict[str, int] = {}
        for index, group in enumerate(groups):
            if not isinstance(group, list):
                raise ValueError(f"shard {index} must list module paths")
            for module in group:
                if not isinstance(module, str) or not module.strip():
                    raise ValueError(f"invalid module: {module!r}")
                normalized = normalize_module_path(module)
                if normalized in assigned:
                    raise ValueError(f"repeated module in shards: {normalized!r}")
                assigned[normalized] = index
        full_only_set: set[str] = set()
        for module in raw_full_only:
            if not isinstance(module, str) or not module.strip():
                raise ValueError(f"invalid full_only module: {module!r}")
            normalized = normalize_module_path(module)
            if normalized in full_only_set:
                raise ValueError(f"repeated full_only module: {normalized!r}")
            if normalized in assigned:
                raise ValueError(
                    f"module cannot appear in both pr.shards and pr.full_only: {normalized!r}"
                )
            full_only_set.add(normalized)
        return ShardPlan(assigned=assigned, full_only=frozenset(full_only_set))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise pytest.UsageError(f"--shard-plan {path}: {exc}") from exc


def _read_plan(path: Path, count: int) -> dict[str, int]:
    return load_shard_plan(path, count, tier="full").assigned


def module_selected_for_tier(
    module: str,
    *,
    tier: str,
    full_only: frozenset[str],
    include_tests: frozenset[str],
) -> bool:
    """判断模块在当前层级下是否进入执行集合。"""
    normalized = normalize_module_path(module)
    if tier == "pr" and normalized in full_only and normalized not in include_tests:
        return False
    return True


def shard_bucket_for_module(
    module: str, count: int, assigned: dict[str, int] | None = None
) -> int:
    """计算模块所属的确定性分片下标。"""
    normalized = normalize_module_path(module)
    if assigned and normalized in assigned:
        return assigned[normalized]
    return shard_index_for_nodeid(normalized, count)


def partition_modules(
    modules: Iterable[str],
    count: int,
    *,
    tier: str = "full",
    assigned: dict[str, int] | None = None,
    full_only: Iterable[str] = (),
    include_tests: Iterable[str] = (),
) -> tuple[list[list[str]], list[str]]:
    """把模块全集划入 count 个分片，并返回 (shards, skipped_full_only)。"""
    if count <= 0:
        raise ValueError(f"count must be positive, got {count}")
    full_only_set = frozenset(normalize_module_path(m) for m in full_only)
    include_set = frozenset(normalize_module_path(m) for m in include_tests)
    shards: list[list[str]] = [[] for _ in range(count)]
    skipped: list[str] = []
    seen: set[str] = set()
    for raw in modules:
        module = normalize_module_path(raw)
        if module in seen:
            raise ValueError(f"duplicate input module: {module!r}")
        seen.add(module)
        if not module_selected_for_tier(
            module, tier=tier, full_only=full_only_set, include_tests=include_set
        ):
            skipped.append(module)
            continue
        bucket = shard_bucket_for_module(module, count, assigned)
        shards[bucket].append(module)
    return shards, skipped


def verify_partition_completeness(
    modules: Iterable[str],
    count: int,
    *,
    tier: str = "full",
    assigned: dict[str, int] | None = None,
    full_only: Iterable[str] = (),
    include_tests: Iterable[str] = (),
) -> dict[str, object]:
    """校验分片无遗漏、无重复且每片非空。"""
    normalized_universe = sorted({normalize_module_path(m) for m in modules})
    full_only_set = frozenset(normalize_module_path(m) for m in full_only)
    include_set = frozenset(normalize_module_path(m) for m in include_tests)
    shards, skipped = partition_modules(
        normalized_universe,
        count,
        tier=tier,
        assigned=assigned,
        full_only=full_only_set,
        include_tests=include_set,
    )
    expected_selected = {
        m
        for m in normalized_universe
        if tier != "pr" or m not in full_only_set or m in include_set
    }
    observed_all: list[str] = [m for group in shards for m in group]
    observed_set = set(observed_all)
    duplicates = sorted(m for m in observed_set if observed_all.count(m) > 1)
    missing = sorted(expected_selected - observed_set)
    extra = sorted(observed_set - expected_selected)
    empty_shards = [idx for idx, group in enumerate(shards) if not group]
    pulled_back = sorted(
        m for m in include_set if m in full_only_set and m in set(normalized_universe)
    )
    missing_pulled_back = sorted(set(pulled_back) - observed_set)
    ok = (
        not duplicates
        and not missing
        and not extra
        and not empty_shards
        and not missing_pulled_back
    )
    return {
        "ok": ok,
        "tier": tier,
        "shard_count": count,
        "universe_count": len(normalized_universe),
        "selected_count": len(observed_set),
        "skipped_full_only_count": len(skipped),
        "shard_sizes": [len(group) for group in shards],
        "shards": shards,
        "skipped_full_only": skipped,
        "pulled_back": pulled_back,
        "duplicates": duplicates,
        "missing": missing,
        "extra": extra,
        "empty_shards": empty_shards,
        "missing_pulled_back": missing_pulled_back,
    }


def partition_items(
    items,
    selection: ShardSelection,
    assigned=None,
    *,
    full_only: frozenset[str] = frozenset(),
    include_tests: frozenset[str] = frozenset(),
):
    """按当前分片与层级拆分 items，保持各自相对顺序：返回 ``(kept, deselected)``。"""
    kept = []
    deselected = []
    modules = assigned.copy() if assigned else {}
    for item in items:
        module = shard_key(item.nodeid)
        if not module_selected_for_tier(
            module,
            tier=selection.tier,
            full_only=full_only,
            include_tests=include_tests,
        ):
            deselected.append(item)
            continue
        bucket = modules.get(module)
        if bucket is None:
            bucket = modules[module] = shard_index_for_nodeid(module, selection.count)
        (kept if bucket == selection.index else deselected).append(item)
    return kept, deselected


def pytest_addoption(parser):
    group = parser.getgroup("sharding", "test sharding")
    group.addoption(
        "--shard-index",
        action="store",
        type=int,
        default=None,
        metavar="INT",
        help="当前分片下标（0 <= index < count）；必须与 --shard-count 同时使用。",
    )
    group.addoption(
        "--shard-count",
        action="store",
        type=int,
        default=None,
        metavar="INT",
        help="分片总数（正整数）；必须与 --shard-index 同时使用。",
    )
    group.addoption(
        "--shard-plan",
        type=Path,
        default=None,
        metavar="JSON",
        help="从历史 JUnit 生成的模块分配表，需与分片总数和层级一致。",
    )
    group.addoption(
        "--shard-tier",
        action="store",
        default="full",
        choices=("full", "pr"),
        help="分片层级：full 使用全部模块；pr 跳过 pr.full_only（除非经 --include-tests 回拉）。",
    )
    group.addoption(
        "--include-tests",
        action="append",
        default=[],
        metavar="PATH",
        help="在 pr 层级强制回拉的改动测试文件（可重复、逗号分隔或 @清单文件）。",
    )


def _selection_from_config(config: pytest.Config) -> ShardSelection | None:
    return parse_shard_selection(
        config.getoption("shard_index"),
        config.getoption("shard_count"),
        config.getoption("shard_tier"),
    )


def _shard_state(
    config: pytest.Config,
) -> tuple[ShardSelection | None, ShardPlan, frozenset[str], Path]:
    state = getattr(config, "_yoao_shard_state", None)
    if state is None:
        selection = _selection_from_config(config)
        path = config.getoption("shard_plan")
        tier = config.getoption("shard_tier")
        include_tests = parse_include_tests(config.getoption("include_tests"))
        if path is not None and selection is None:
            raise pytest.UsageError(
                "--shard-plan 需要同时提供 --shard-index 和 --shard-count"
            )
        if tier == "pr" and path is None:
            raise pytest.UsageError("--shard-tier=pr 需要提供 --shard-plan")
        if path is not None and selection is not None:
            plan = load_shard_plan(path, selection.count, tier=selection.tier)
        else:
            plan = ShardPlan(assigned={}, full_only=frozenset())
        state = (selection, plan, include_tests, Path(config.rootpath).resolve())
        config._yoao_shard_state = state
    return state


def pytest_configure(config: pytest.Config) -> None:
    _shard_state(config)


def pytest_ignore_collect(collection_path: Path, config: pytest.Config) -> bool | None:
    selection, plan, include_tests, rootpath = _shard_state(config)
    if selection is None:
        return None
    path = Path(collection_path)
    name = path.name
    if (
        path.suffix != ".py"
        or name in {"conftest.py", "__init__.py"}
        or not (name.startswith("test_") or name.endswith("_test.py"))
        or not path.is_file()
    ):
        return None
    try:
        module = normalize_module_path(path.resolve().relative_to(rootpath).as_posix())
    except ValueError:
        return None
    if not module_selected_for_tier(
        module,
        tier=selection.tier,
        full_only=plan.full_only,
        include_tests=include_tests,
    ):
        return True
    if selection.count == 1:
        return None
    bucket = shard_bucket_for_module(module, selection.count, plan.assigned)
    return True if bucket != selection.index else None


def pytest_collection_modifyitems(config: pytest.Config, items: list) -> None:
    selection, plan, include_tests, _ = _shard_state(config)
    if selection is None:
        return
    kept, deselected = partition_items(
        items,
        selection,
        plan.assigned,
        full_only=plan.full_only,
        include_tests=include_tests,
    )
    if deselected:
        config.hook.pytest_deselected(items=deselected)
    items[:] = kept

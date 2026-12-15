"""Build balanced full (4-shard) and PR (3-shard) pytest plans from full JUnit reports."""

from __future__ import annotations

import argparse
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import re
import sys
from xml.etree import ElementTree

from tests.pytest_sharding import (
    shard_index_for_nodeid,
    verify_partition_completeness,
)


_UUID4 = re.compile(
    r"\b[0-9a-f]{8}-?[0-9a-f]{4}-?4[0-9a-f]{3}-?[89ab][0-9a-f]{3}-?[0-9a-f]{12}\b"
)


def _parameter_shape(key: tuple[str, str]) -> tuple[str, str]:
    classname, name = key
    function, bracket, params = name.partition("[")
    return classname, function + bracket + _UUID4.sub("<uuid4>", params)


def module_times(collection: Path, reports: list[Path]) -> Counter[str]:
    expected: set[tuple[str, str]] = set()
    modules: dict[str, str] = {}
    for nodeid in collection.read_text(encoding="utf-8").splitlines():
        head, bracket, params = nodeid.partition("[")
        module, *names = head.split("::")
        if names and module.startswith("tests/") and module.endswith(".py"):
            classname = ".".join([module[:-3].replace("/", "."), *names[:-1]])
            modules[classname] = module
            expected.add((classname, names[-1] + bracket + params))
    seconds: Counter[str] = Counter()
    observed: set[tuple[str, str]] = set()
    seen: dict[str, int] = {}
    for index, report in enumerate(reports):
        cases: set[tuple[str, str]] = set()
        for case in ElementTree.parse(report).iter("testcase"):
            classname, name = case.get("classname", ""), case.attrib["name"]
            if classname not in modules:
                raise ValueError(
                    f"{report}: no collected class for {classname}::{name}"
                )
            module = modules[classname]
            if seen.setdefault(module, index) != index:
                raise ValueError(f"{module} occurs in more than one report")
            cases.add((classname, name))
            seconds[module] += Decimal(case.attrib["time"])
        if not cases:
            raise ValueError(f"{report}: no test cases")
        observed.update(cases)
    missing, extra = expected - observed, observed - expected
    if missing or extra:
        left = Counter(map(_parameter_shape, missing))
        right = Counter(map(_parameter_shape, extra))
        if left != right or any(n != 1 for n in left.values()):
            raise ValueError(
                f"JUnit cases differ from collection: {len(missing)} missing, {len(extra)} extra"
            )
        print(
            f"{len(missing)} parameter IDs differ only by generated UUIDs",
            file=sys.stderr,
        )
    return seconds


def allocate(
    seconds: dict[str, Decimal], count: int, longest: int
) -> tuple[list[list[str]], list[Decimal]]:
    heavy = sorted(seconds, key=lambda module: (-seconds[module], module))[:longest]
    loads = [Decimal(0)] * count
    for module in seconds.keys() - set(heavy):
        loads[shard_index_for_nodeid(module, count)] += seconds[module]
    moves: list[list[str]] = [[] for _ in range(count)]
    for module in heavy:
        target = min(range(count), key=loads.__getitem__)
        loads[target] += seconds[module]
        if target != shard_index_for_nodeid(module, count):
            moves[target].append(module)
    return moves, loads


def build_pr_subset(
    seconds: dict[str, Decimal],
    *,
    pr_shards: int = 3,
    budget_seconds: Decimal = Decimal("1260"),
    longest: int = 40,
) -> tuple[dict[str, object], list[Decimal]]:
    if pr_shards < 1:
        raise ValueError(f"pr_shards must be positive, got {pr_shards}")
    ordered = sorted(seconds, key=lambda module: (-seconds[module], module))
    total = sum(seconds.values(), Decimal(0))
    full_only: list[str] = []
    remaining = dict(seconds)
    for module in ordered:
        if total <= budget_seconds or len(remaining) <= pr_shards:
            break
        full_only.append(module)
        total -= remaining.pop(module)
    moves, loads = allocate(remaining, pr_shards, min(longest, len(remaining)))
    assigned = {module: idx for idx, group in enumerate(moves) for module in group}
    audit = verify_partition_completeness(
        seconds.keys(),
        pr_shards,
        tier="pr",
        assigned=assigned,
        full_only=full_only,
    )
    if not audit["ok"]:
        raise ValueError(f"Generated PR partition failed completeness audit: {audit}")
    return (
        {
            "shard_count": pr_shards,
            "budget_seconds": int(budget_seconds),
            "full_only": sorted(full_only),
            "shards": moves,
        },
        loads,
    )


def build_plan(
    source: str,
    seconds: dict[str, Decimal],
    *,
    full_shards: int = 4,
    longest: int = 80,
    pr_shards: int = 3,
    pr_budget_seconds: int = 1260,
) -> tuple[dict[str, object], list[Decimal], list[Decimal]]:
    full_moves, full_loads = allocate(seconds, full_shards, longest)
    full_assigned = {
        module: idx for idx, group in enumerate(full_moves) for module in group
    }
    full_audit = verify_partition_completeness(
        seconds.keys(), full_shards, tier="full", assigned=full_assigned
    )
    if not full_audit["ok"]:
        raise ValueError(
            f"Generated full partition failed completeness audit: {full_audit}"
        )
    pr_section, pr_loads = build_pr_subset(
        seconds,
        pr_shards=pr_shards,
        budget_seconds=Decimal(str(pr_budget_seconds)),
        longest=min(longest, max(1, len(seconds) // 2)),
    )
    plan = {
        "source": source,
        "longest": longest,
        "shards": full_moves,
        "pr": pr_section,
    }
    return plan, full_loads, pr_loads


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="URL of the measured attempt")
    parser.add_argument(
        "--collection",
        required=True,
        type=Path,
        help="pytest -o addopts= --collect-only -q output from the measured revision",
    )
    parser.add_argument(
        "--longest",
        required=True,
        type=int,
        help="number of slow modules to redistribute",
    )
    parser.add_argument(
        "--pr-shards",
        type=int,
        default=3,
        help="number of PR backend shards (default: 3)",
    )
    parser.add_argument(
        "--pr-budget-seconds",
        type=int,
        default=1260,
        help="total PR JUnit time budget in seconds across PR shards (default: 1260)",
    )
    parser.add_argument(
        "reports",
        nargs=4,
        type=Path,
        metavar="JUNIT",
        help="four pytest-results.xml files, in shard order",
    )
    args = parser.parse_args(argv)
    if args.longest < 1:
        parser.error("--longest must be positive")
    times = module_times(args.collection, args.reports)
    plan, full_loads, pr_loads = build_plan(
        args.source,
        times,
        full_shards=len(args.reports),
        longest=args.longest,
        pr_shards=args.pr_shards,
        pr_budget_seconds=args.pr_budget_seconds,
    )
    print(json.dumps(plan, indent=2))
    print(
        "Estimated full JUnit seconds:",
        *(round(s) for s in full_loads),
        file=sys.stderr,
    )
    print(
        "Estimated PR JUnit seconds:",
        *(round(s) for s in pr_loads),
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

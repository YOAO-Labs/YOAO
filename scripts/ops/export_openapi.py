"""Export FastAPI OpenAPI schema to a versioned snapshot.

用法：
    cd apps/api && uv run python ../../scripts/ops/export_openapi.py            # 写入 snapshot
    cd apps/api && uv run python ../../scripts/ops/export_openapi.py --check    # CI 用，不一致即 fail

输出：
    apps/api/openapi.snapshot.json    # 仓库内的唯一版本化契约

文档站（YOAO-Labs/YOAO-Docs）在构建前由 sync-openapi.mjs 将该 snapshot
复制到 public/openapi.json，不再维护第二份跟踪副本。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _check_snapshot(snapshot_path: Path, schema: object) -> int:
    try:
        current = json.loads(snapshot_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        print(f"::error::snapshot 不存在：{snapshot_path}")
    except json.JSONDecodeError as exc:
        print(f"::error::OpenAPI snapshot 不是有效的 JSON：{exc}")
    else:
        if json.dumps(current, sort_keys=True) == json.dumps(schema, sort_keys=True):
            print("✓ openapi snapshot 与当前路由一致")
            return 0
        print("::error::OpenAPI snapshot 与当前路由不一致。")

    print(
        "请运行 pnpm openapi:export，然后把 apps/api/openapi.snapshot.json 一并提交。"
    )
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Export FastAPI OpenAPI snapshot")
    parser.add_argument(
        "--check",
        action="store_true",
        help="不写文件，仅比对当前 schema 是否与 snapshot 一致；不一致返回非零退出码",
    )
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    api_dir = repo_root / "apps" / "api"
    if str(api_dir) not in sys.path:
        sys.path.insert(0, str(api_dir))
    from app.main import app

    schema = app.openapi()
    snapshot_path = api_dir / "openapi.snapshot.json"
    if args.check:
        return _check_snapshot(snapshot_path, schema)

    schema_str = json.dumps(schema, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    snapshot_path.write_text(schema_str, encoding="utf-8")
    print(f"✓ wrote {snapshot_path.relative_to(repo_root)}")

    return 0


if __name__ == "__main__":
    sys.exit(main())

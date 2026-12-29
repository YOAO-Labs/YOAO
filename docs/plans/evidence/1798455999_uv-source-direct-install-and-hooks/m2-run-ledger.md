# M2 运行证据台账（固定源码快照部署与独立环境管理）

- Plan: [1798455999_uv-source-direct-install-and-hooks.md](../../1798455999_uv-source-direct-install-and-hooks.md)
- Date: 2026-12-28
- Environment: 本机 Linux x86_64（无 Docker / 无插件 Release 访问权限），`uv 0.11.29`

## 1. 单元测试与信任边界验证

| 测试套件                                   | 命令                                                                                               | 结果                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| SDK `uv_venv` 快照、固定提交、复用与锁校验 | `cd packages/python-sdk && uv run pytest tests/test_plugin_uv.py -q`                               | 19/19 passed                                                                               |
| API 部署与 SSH 部署非 PG 套件              | `cd apps/api && uv run pytest tests/test_plugin_deployments.py tests/test_plugin_ssh_deploy.py -q` | 62/62 passed（2 项 `test_postgres_*` 因测试库 `alembic_version` 权限报错，与本次改动无关） |
| M2 新增来源互斥、信任派生与队列边界测试    | `cd apps/api && uv run pytest tests/test_plugin_deployments.py -k m2_uv_source -q`                 | 1/1 passed                                                                                 |

覆盖要点：

- `git_source` 与 `local_source`（及旧包参数）严格互斥；
- 客户端无法自报 `official`：官方目录由服务端解析固定 `commit_sha` 并派生 `source_tier="official"`；非官方 `git_source` / `local_source` 须经 `approved_source_snapshot=True` 明确授权且不继承官方自动审批；
- 分支移动后仍按固定 `commit_sha` 检出并校验 `rev-parse HEAD == commit_sha`；
- 本地源码目录越界（不在 `allowed_build_roots`）、符号链接、摘要不匹配、锁文件过期、缺失 extra 均被拒绝。

## 2. 本机无 Docker / 无插件 Release 实测（安装 -> 移动原目录 -> 停止 -> 重启 -> 卸载）

- 测试插件：`YOAO-Plugins/plugins/inference/rapidocr`（`1.0.0`，CPU，离线 `--offline`）
- 流程与实测指标：
  - 从受控本地工作区复制到实例私有快照目录 `instances/inst-rapidocr/source`，校验 `source_tree_sha256` 一致；
  - 独立环境热安装耗时：`0.85s`（`rebuilt=True`，0 次访问 GitHub Release）；
  - 真实入口启动并通过 `/health`（`version=1.0.0`），随后停止进程；
  - **移走原本地工作区目录**后重启实例：健康环境复用耗时 **`0.0006s`**（`rebuilt=False`，Git 拉取次数 = `0`，`uv sync` 次数 = `0`，网络下载次数 = `0`），重启后仍正常提供 `1.0.0` 服务；
  - 卸载仅删除实例目录 `inst-rapidocr`，用户源码目录与共享 `UV_CACHE_DIR` 完好保留。
- 多 Python 版本共存与冷/热/复用耗时对比（结合 M1 同一节点实测）：
  - `rapidocr` CPU：CPython `3.13.18`，热缓存离线同步 `0.16s`–`0.85s`，重启复用 `0.0006s`；
  - `sam3` CUDA：CPython `3.12.11`，国内南大 PyTorch cu128 镜像冷安装（含 2.8 GB wheel）`96.07s`，热缓存干净重建 `3.39s`，重启复用 `0.0005s`。

## 3. 尚未完成的远端实测项

- 已配对 SSH 节点真机安装 / 停止 / 重启 / 卸载：`stage_remote_uv_source_snapshot()` 与 `deploy_remote_uv()` 已接入 `scripts/ops/plugin_ssh_deployer.py` 与 `plugin-deployer-runner.py`，待在有真实已配对 SSH 节点的隔离环境中补录远端真机回执。

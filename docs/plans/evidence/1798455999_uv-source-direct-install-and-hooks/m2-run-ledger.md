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

## 3. 已配对 SSH 真机（2026-12-31）

隔离平台与工作站2（Linux amd64）核对主机指纹后配对。使用 `YOAO-Plugins` 的 `99a5ad7e9b8e24398fd449ee80aefed0f3413691` 导出的 RapidOCR `1.0.0` 受控目录，不用本地 SDK 覆盖。源码 SHA-256 为 `5bf0c642bdd76281eec6426f2b72db138852d21238ceddfed8b272481942033e`，锁 SHA-256 为 `4019722b9822c2fb6030b6795ec792bd149fd8391c0d599ea04fc4c09a1c9e57`。

| 操作             | 平台作业                               | 实测                                                                                               |
| ---------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 安装             | `42204f04-b5ae-4366-b8f5-83db6f76687f` | CPU、Python 3.13、`uv_venv`，端口 18172，代次 1                                                    |
| 移走原目录后停机 | `01954838-882c-419c-99a1-01bd76c0092a` | 端口不再监听                                                                                       |
| 重启             | `361055e2-14ec-4e75-a5d1-8f7f23b5f689` | 原端口恢复，代次 2，`rebuilt_venv=false`，`pyvenv.cfg` 的 inode 和修改时间均未变，源码与锁摘要不变 |
| 卸载             | `a1c574cc-f679-4d7d-b6cb-fdf21d00114f` | 实例退役、私有目录移除、端口释放，移走的用户目录仍在                                               |

- 远端默认 Python 3.10.12 不能执行源码校验。改为由 uv 从已安装的 Python 3.11 及以上解释器中选择控制端助手，未更改系统 Python。受控目录预检由 HTTP 422 变为 200。
- 该回执证明 SSH 进程生命周期与原目录解耦。首次安装的平台到远端探测通过，反向探测未通过，不把本次安装计为远端项目推理。主机本身装有 Docker，未撤销其公网访问权限；没有调用 Docker 或提供插件 Release 安装包，不等于在该主机强制封禁二者后复测。

## 4. 同一配对节点的强制隔离复验（2026-12-31）

工作站2 上的验收进程使用独立挂载和网络命名空间，不改变主机防火墙或 Docker 配置。部署器通过既有 SSH 配对和指纹校验执行命令，测试传输层限定每条远端命令进入同一命名空间。实测 Docker 命令和套接字不可用，只有回环接口，路由表为空，外部路由查询返回 `Network is unreachable`。平台探活通过仅接受验收主机连接的入站转发完成。

- 普通源码目录在冷缓存下因无法访问 `flatbuffers` 的 wheel 而失败。改用 [M4 的 RapidOCR 离线包](m4-run-ledger.md)，传输前后 SHA-256 一致。首次因缺少精确的 Python 3.12.13 拒绝安装，没有自动下载解释器。将该解释器单独放入临时目录后，复用原归档和锁，不修改系统 Python。
- 安装 `0f9e31cc-58ae-4770-80a2-28eec37057f4` → 移走原目录和归档 → 停止 `d37d1cd8-f248-47e1-8579-24d2c0e1bbcc` → 重启 `785eb842-5ce8-4b88-acc0-86b44137000f` → 卸载 `51577fe6-318d-487f-9d82-440fb01b3569`。四个作业均成功。端口在命名空间内依次为监听、释放、监听、释放。
- 重启代次 2、`rebuilt_venv=false`、源码摘要与第 3 节一致；`pyvenv.cfg` 的 inode 和修改时间未变。卸载后私有目录消失，原归档仍在。验收结束后撤销配对，`authorized_keys` 与配对前逐字节相同，移除临时解释器、转发和验收缓存。
